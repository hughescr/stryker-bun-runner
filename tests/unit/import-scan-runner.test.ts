/**
 * Unit tests for coverage/import-scan-runner: how the runner launches the import
 * scan helper and what it makes of every way the helper can end. The helper is a
 * fake child process here; tests/00-integration/import-scan-integration.test.ts
 * runs the real one.
 */

import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import type { ImportScanInput, ImportScanResult } from '../../src/coverage/dry-run-plan.js';
import {
    failedScanResult,
    HAND_OFF_BUDGET,
    HAND_OFF_GRACE_MS,
    IMPORT_SCAN_STDERR_LIMIT_BYTES,
    IMPORT_SCAN_TIMEOUT_MS,
    type ImportScanReport,
    MAX_LAUNCHERS,
    parseImportScanOutput,
    resolveBunExecutable,
    resolveImportScanScript,
    runImportScan,
    scanOutputLimits
} from '../../src/coverage/import-scan-runner.js';
import { HAND_OFF_BUDGET as HELPER_HAND_OFF_BUDGET, MAX_LAUNCHERS as HELPER_MAX_LAUNCHERS, MAX_MUTANT_ID_LENGTH } from '../../src/coverage/import-scan.js';
import { mockSpawn, resetChildProcessMocks, resetFsMocks } from '../test-preload.js';

const A = '/project/src/a.ts';
const B = '/project/src/b.ts';
const C = '/project/src/c.ts';
const E = [A, B, C];
const T1 = '/project/a.test.ts';
const T2 = '/project/b.test.ts';
const T3 = '/project/c.test.ts';
/** What parseImportScanOutput reads of the scan's input: E, and the test files the launchers index. */
const INPUT = { eager: E, tests: [T1, T2, T3] };

const RESULT: ImportScanResult = { answer: 'static', mandatory: [A], named: [C], handed: [{ file: B, ids: ['7', '8'] }], reasons: [], notes: ['tsconfig: /project/tsconfig.json'], scannedFiles: 4, elapsedMs: 2.5 };

/** The helper's two lines for `result`: the answer (the result without H), then the hand-off line, with `notes` of its own. */
function helperOutput(result: ImportScanResult = RESULT, notes: string[] = []): string {
    const { handed, ...answer } = result;
    return `${JSON.stringify(answer)}\n${JSON.stringify({ handed, notes, elapsedMs: 0.5 })}\n`;
}

/** The helper's answer line for `result`, with its newline. */
function answerLine(result: ImportScanResult = RESULT): string {
    const { handed: _handed, ...answer } = result;
    return `${JSON.stringify(answer)}\n`;
}

/** `result` without H, with the reason, and a note giving it. */
const withoutHandOffs = (why: string, result: ImportScanResult = RESULT): ImportScanResult => ({ ...result, handed: [], notes: [...result.notes, `hand-offs not read: ${why}`], handOffProblem: why });

describe('resolveImportScanScript', () => {
    it('is the bundled helper in dist/templates for code running from dist', () => {
        expect(resolveImportScanScript('/pkg/dist')).toBe('/pkg/dist/templates/import-scan.js');
        expect(resolveImportScanScript('/pkg/dist/chunks')).toBe('/pkg/dist/chunks/templates/import-scan.js');
    });

    it('is the TypeScript source beside the module otherwise', () => {
        expect(resolveImportScanScript('/repo/src/coverage')).toBe('/repo/src/coverage/import-scan.ts');
    });
});

describe('resolveBunExecutable: which separators make a bun path have a directory part', () => {
    /** Run `body` with `path.sep` as a Windows machine has it; the module reads it on every call, and it is put back whatever happens. */
    const withSeparator = (separator: string, body: () => void): void => {
        const original = path.sep;
        (path as { sep: string }).sep = separator;
        try {
            body();
        } finally {
            (path as { sep: string }).sep = original;
        }
    };

    it('does not take a backslash for a directory separator where the separator is a slash', () => {
        expect(path.sep).toBe('/');
        expect(resolveBunExecutable(String.raw`bin\bun`, '/work')).toBe(String.raw`bin\bun`);
    });

    it('takes a backslash for a directory separator where the separator is a backslash, and still takes a slash', () => {
        withSeparator('\\', () => {
            expect(resolveBunExecutable(String.raw`bin\bun`, '/work')).toBe(String.raw`/work/bin\bun`);
            expect(resolveBunExecutable('bin/bun', '/work')).toBe('/work/bin/bun');
        });
    });

    it('leaves a bare name to the PATH lookup where the separator is a backslash', () => {
        withSeparator('\\', () => {
            expect(resolveBunExecutable('bun', '/work')).toBe('bun');
            expect(resolveBunExecutable('bun.exe', '/work')).toBe('bun.exe');
        });
    });
});

describe('failedScanResult', () => {
    it('is a dynamic answer with the failure as its only reason, and nothing established', () => {
        expect(failedScanResult('why')).toEqual({ answer: 'dynamic', mandatory: [], named: [], handed: [], reasons: ['why'], notes: [], scannedFiles: 0, elapsedMs: 0 });
    });
});

describe('parseImportScanOutput', () => {
    const output = (fields: Record<string, unknown>): string => helperOutput({ ...RESULT, ...fields });

    it('reads a valid result, putting the file lists in E\'s order, and adds the hand-off line\'s notes to the answer\'s', () => {
        expect(parseImportScanOutput(output({ mandatory: [C, A], named: [B] }), INPUT)).toEqual({ result: { ...RESULT, mandatory: [A, C], named: [B] } });
        const handed = [{ file: C, ids: ['9'] }, { file: A, ids: [] }];
        expect(parseImportScanOutput(output({ handed }), INPUT)).toEqual({ result: { ...RESULT, handed: [{ file: A, ids: [] }, { file: C, ids: ['9'] }] } });
        expect(parseImportScanOutput(helperOutput(RESULT, ['hand-offs read in 3 ms over 2 files']), INPUT)).toEqual({ result: { ...RESULT, notes: [...RESULT.notes, 'hand-offs read in 3 ms over 2 files'] } });
    });

    it('keeps the answer, without H and with a note, when the hand-off line is missing, cut short, not on a line of its own, or not usable', () => {
        const notOwnLine = 'the scan helper did not print them on a line of their own';
        expect(parseImportScanOutput(answerLine(), INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        expect(parseImportScanOutput(answerLine().trimEnd(), INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        expect(parseImportScanOutput(`${answerLine()}{"handed":[`, INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        expect(parseImportScanOutput(`${helperOutput()}{}\n`, INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        // More after the hand-off line's newline: an empty line, or a line without its newline.
        expect(parseImportScanOutput(`${helperOutput()}\n`, INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        expect(parseImportScanOutput(`${helperOutput()}{}`, INPUT)).toEqual({ result: withoutHandOffs(notOwnLine) });
        expect(parseImportScanOutput(helperOutput(), INPUT, 'it was cut')).toEqual({ result: withoutHandOffs('it was cut') });
        const unusable = (problem: string): ImportScanResult => withoutHandOffs(`the scan helper's hand-off line cannot be used: ${problem}`);
        const notJson = parseImportScanOutput(`${answerLine()}nope\n`, INPUT);
        expect('result' in notJson && notJson.result.notes.at(-1)).toMatch(/^hand-offs not read: the scan helper's hand-off line cannot be used: its hand-off line is not JSON \(.+\)$/);
        expect('result' in notJson && notJson.result.handed).toEqual([]);
        expect(parseImportScanOutput(`${answerLine()}[]\n`, INPUT)).toEqual({ result: unusable('its hand-off line is not a JSON object') });
    });

    it('reads why the helper discarded H, and takes a reason that is not a string for a line that cannot be used', () => {
        const line = (handOffProblem: unknown): string => `${answerLine()}${JSON.stringify({ handed: [], notes: ['hand-offs not read: why'], handOffProblem, elapsedMs: 0.5 })}\n`;
        expect(parseImportScanOutput(line('why'), INPUT)).toEqual({ result: withoutHandOffs('why') });
        expect(parseImportScanOutput(line(null), INPUT)).toEqual({ result: withoutHandOffs('the scan helper\'s hand-off line cannot be used: its handOffProblem is not a string') });
        const read = parseImportScanOutput(helperOutput(), INPUT);
        expect('result' in read && 'handOffProblem' in read.result).toBe(false);
    });

    it('reads the launchers of each file as the test files their indices name, none for a file only every test is known to start, and every beside them', () => {
        const handed = [{ file: C, ids: ['9'], launchers: [0, 2], every: true }, { file: A, ids: [] }, { file: B, ids: ['1'], launchers: [1] }];
        expect(parseImportScanOutput(output({ handed }), INPUT)).toEqual({
            result: { ...RESULT, handed: [{ file: A, ids: [] }, { file: B, ids: ['1'], launchers: [T2] }, { file: C, ids: ['9'], launchers: [T1, T3], every: true }] },
        });
    });

    it('refuses a hand-off line whose files are not each a file of E once with its mutant ids and the test files that start it', () => {
        const handedProblem = 'its handed list is not a list of files of the eager list, each once with its mutant ids and the test files that start it';
        for(const handed of [
            undefined, B, [B], [null], [{ file: '/elsewhere.ts', ids: [] }], [{ file: B, ids: [] }, { file: B, ids: [] }], [{ file: B }], [{ file: B, ids: '7' }],
            [{ file: B, ids: [7] }], [{ file: B, ids: [''] }], [{ file: B, ids: ['7', '7'] }], [{ file: B, ids: ['x'.repeat(33)] }], [{ ids: [] }],
            // Launchers: a list of distinct indices of the input's tests, ascending, and not an empty one (no launcher is written as none).
            [{ file: B, ids: [], launchers: null }], [{ file: B, ids: [], launchers: 0 }], [{ file: B, ids: [], launchers: [] }], [{ file: B, ids: [], launchers: [3] }],
            [{ file: B, ids: [], launchers: [-1] }], [{ file: B, ids: [], launchers: [0.5] }], [{ file: B, ids: [], launchers: ['0'] }], [{ file: B, ids: [], launchers: [1, 1] }],
            [{ file: B, ids: [], launchers: [2, 0] }], [{ file: B, ids: [], launchers: [Number.MAX_SAFE_INTEGER + 1] }],
            // Every: only `true`, and only beside launchers.
            [{ file: B, ids: [], every: true }], [{ file: B, ids: [], launchers: [0], every: false }], [{ file: B, ids: [], launchers: [0], every: 1 }],
        ]) {
            expect(parseImportScanOutput(output({ handed }), INPUT)).toEqual({ result: withoutHandOffs(`the scan helper's hand-off line cannot be used: ${handedProblem}`) });
        }
        // Thirty-two characters is the longest id the helper reads.
        expect(parseImportScanOutput(output({ handed: [{ file: B, ids: ['x'.repeat(32)] }] }), INPUT)).toEqual({ result: { ...RESULT, handed: [{ file: B, ids: ['x'.repeat(32)] }] } });
    });

    it('refuses a hand-off line whose notes or time are not as the helper prints them', () => {
        const line = (fields: Record<string, unknown>): string => `${answerLine()}${JSON.stringify({ handed: [], notes: [], elapsedMs: 1, ...fields })}\n`;
        const unusable = (problem: string): unknown => ({ result: withoutHandOffs(`the scan helper's hand-off line cannot be used: ${problem}`) });
        expect(parseImportScanOutput(line({ notes: 'x' }), INPUT)).toEqual(unusable('its notes are not a list of strings') as never);
        expect(parseImportScanOutput(line({ notes: undefined }), INPUT)).toEqual(unusable('its notes are not a list of strings') as never);
        expect(parseImportScanOutput(line({ elapsedMs: -1 }), INPUT)).toEqual(unusable('its elapsedMs is not a non-negative number') as never);
        expect(parseImportScanOutput(line({ elapsedMs: undefined }), INPUT)).toEqual(unusable('its elapsedMs is not a non-negative number') as never);
        // A line without reasons needs none: they are the answer's.
        expect(parseImportScanOutput(line({}), INPUT)).toEqual({ result: { ...RESULT, handed: [] } });
    });

    it('accepts each of the three answers', () => {
        for(const answer of ['full', 'static', 'dynamic']) {
            expect(parseImportScanOutput(output({ answer }), INPUT)).toEqual({ result: { ...RESULT, answer } as ImportScanResult });
        }
    });

    it('accepts zero counts', () => {
        expect(parseImportScanOutput(output({ scannedFiles: 0, elapsedMs: 0 }), INPUT)).toEqual({ result: { ...RESULT, scannedFiles: 0, elapsedMs: 0 } });
    });

    it('refuses output that is not a JSON object', () => {
        expect(parseImportScanOutput('', INPUT)).toEqual({ problem: expect.stringMatching(/^its output is not JSON \(.+\)$/) as unknown as string });
        expect(parseImportScanOutput('[]', INPUT)).toEqual({ problem: 'its output is not a JSON object' });
        expect(parseImportScanOutput('null', INPUT)).toEqual({ problem: 'its output is not a JSON object' });
        expect(parseImportScanOutput('"static"', INPUT)).toEqual({ problem: 'its output is not a JSON object' });
    });

    it('refuses an answer that is not full, static or dynamic', () => {
        expect(parseImportScanOutput(output({ answer: 'legacy' }), INPUT)).toEqual({ problem: 'its answer "legacy" is not full, static or dynamic' });
        expect(parseImportScanOutput(output({ answer: undefined }), INPUT)).toEqual({ problem: 'its answer undefined is not full, static or dynamic' });
    });

    it('refuses file lists that are not lists of strings of E', () => {
        expect(parseImportScanOutput(output({ mandatory: '/project/src/a.ts' }), INPUT)).toEqual({ problem: 'its mandatory list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ mandatory: ['/elsewhere.ts'] }), INPUT)).toEqual({ problem: 'its mandatory list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ named: [1] }), INPUT)).toEqual({ problem: 'its named list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ named: [A, '/elsewhere.ts'] }), INPUT)).toEqual({ problem: 'its named list is not a list of files of the eager list' });
    });

    it('refuses reasons and notes that are not lists of strings', () => {
        expect(parseImportScanOutput(output({ reasons: 'why' }), INPUT)).toEqual({ problem: 'its reasons are not a list of strings' });
        // An answer must have its reasons, even none.
        expect(parseImportScanOutput(output({ reasons: undefined }), INPUT)).toEqual({ problem: 'its reasons are not a list of strings' });
        expect(parseImportScanOutput(output({ notes: [null] }), INPUT)).toEqual({ problem: 'its notes are not a list of strings' });
    });

    it('refuses counts that are not non-negative numbers', () => {
        expect(parseImportScanOutput(output({ scannedFiles: -1 }), INPUT)).toEqual({ problem: 'its scannedFiles is not a non-negative number' });
        expect(parseImportScanOutput(output({ scannedFiles: '4' }), INPUT)).toEqual({ problem: 'its scannedFiles is not a non-negative number' });
        expect(parseImportScanOutput(output({ elapsedMs: -0.5 }), INPUT)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
        expect(parseImportScanOutput(output({ elapsedMs: null }), INPUT)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
        expect(parseImportScanOutput('{"answer":"static","mandatory":[],"named":[],"handed":[],"reasons":[],"notes":[],"scannedFiles":1,"elapsedMs":1e999}', INPUT)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
    });
});

/** The failure of a launch, once it has ended. */
async function failureOf(report: Promise<ImportScanReport>): Promise<string | null> {
    const { failure } = await report;
    return failure;
}

/** A child process the test drives by hand. It stands in for a ChildProcess, which is an EventEmitter with EventEmitter streams. */
// eslint-disable-next-line unicorn/prefer-event-target -- a ChildProcess stand-in (see above)
class FakeChild extends EventEmitter {
    // eslint-disable-next-line unicorn/prefer-event-target -- a ChildProcess stream stand-in
    readonly stdout = Object.assign(new EventEmitter(), { destroy: mock(() => undefined), unref: mock(() => undefined) });
    // eslint-disable-next-line unicorn/prefer-event-target -- a ChildProcess stream stand-in
    readonly stderr = Object.assign(new EventEmitter(), { destroy: mock(() => undefined), unref: mock(() => undefined) });
    readonly kill = mock((_signal?: NodeJS.Signals) => true);
    readonly unref = mock(() => undefined);

    /** Print `stdout` (in the chunks given) and `stderr`, then close with `code` or `signal`. */
    finish({ stdout = [], stderr = '', code = 0, signal = null }: { stdout?: string[], stderr?: string, code?: number | null, signal?: NodeJS.Signals | null }): void {
        for(const chunk of stdout) {
            this.stdout.emit('data', Buffer.from(chunk));
        }
        if(stderr !== '') {
            this.stderr.emit('data', Buffer.from(stderr));
        }
        this.emit('close', code, signal);
    }
}

describe('runImportScan', () => {
    let root: string;
    let workDir: string;
    let child: FakeChild;
    /** Resolves when the helper is spawned, with what it was spawned with. */
    let spawned: Promise<{ command: string, args: string[], options: { cwd: string, env: Record<string, string | undefined>, stdio: unknown } }>;
    let input: ImportScanInput;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-runner-')));
        workDir = path.join(root, 'run');
        input = { eager: E, roots: [T1, T2, T3], tests: [T1, T2, T3], always: [], tsconfig: null, projectDir: '/project' };
        child = new FakeChild();
        spawned = new Promise((resolve) => {
            mockSpawn.mockImplementation(((command: string, args: string[], options: { cwd: string, env: Record<string, string | undefined>, stdio: unknown }) => {
                resolve({ command, args, options });
                return child as unknown as ChildProcess;
            }) as unknown as typeof mockSpawn);
        });
    });

    afterEach(async () => {
        jest.useRealTimers();
        resetChildProcessMocks();
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    /** The input file and the empty config of the launch that spawned with `args`. */
    const filesOf = (args: readonly string[]): { inputFile: string, configFile: string } => ({ inputFile: args[4], configFile: args[2].slice('--config='.length) });

    it('starts bun on the helper from the work directory with no macros, no auto-install and an empty config, and reads its answer', async () => {
        const before = performance.now();
        const report = runImportScan(input, { bunPath: '/opt/bun', workDir, scriptPath: '/pkg/dist/templates/import-scan.js' });
        const { command, args, options } = await spawned;
        const { inputFile, configFile } = filesOf(args);

        expect(command).toBe('/opt/bun');
        expect(path.dirname(inputFile)).toBe(workDir);
        expect(path.basename(inputFile)).toMatch(new RegExp(String.raw`^import-scan-${process.pid}-[0-9a-f]{16}\.json$`));
        expect(configFile).toBe(inputFile.replace(/\.json$/, '.bunfig.toml'));
        expect(args).toEqual(['--no-macros', '--no-install', `--config=${configFile}`, '/pkg/dist/templates/import-scan.js', inputFile]);
        expect(options.cwd).toBe(workDir);
        expect(options.stdio).toEqual(['ignore', 'pipe', 'pipe']);
        // The input, with the default hand-off budget.
        expect(JSON.parse(await readFile(inputFile, 'utf8'))).toEqual({ ...input, handOffBudget: { wallMs: 5000, files: 1000, ids: 100_000 } });
        expect(await readFile(configFile, 'utf8')).toBe('');

        const text = helperOutput({ ...RESULT, mandatory: [C, A] });
        child.finish({ stdout: [text.slice(0, 10), text.slice(10)] });
        const done = await report;

        expect(done.result).toEqual({ ...RESULT, mandatory: [A, C] });
        expect(done.failure).toBeNull();
        expect(done.wallMs).toBeGreaterThanOrEqual(0);
        expect(done.wallMs).toBeLessThanOrEqual(performance.now() - before);
        expect(done.answerMs).toBeGreaterThanOrEqual(0);
        expect(done.answerMs).toBeLessThanOrEqual(done.wallMs);
    });

    it('hands the helper the input\'s own hand-off budget when it has one', async () => {
        const budget = { wallMs: 5, files: 2, ids: 3 };
        const report = runImportScan({ ...input, handOffBudget: budget }, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        const { args } = await spawned;

        expect(JSON.parse(await readFile(filesOf(args).inputFile, 'utf8'))).toEqual({ ...input, handOffBudget: budget });
        child.finish({ stdout: [helperOutput()] });
        expect(await failureOf(report)).toBeNull();
    });

    it('keeps the runner\'s hand-off budget and the longest id equal to the helper\'s own', () => {
        expect(HAND_OFF_BUDGET).toEqual(HELPER_HAND_OFF_BUDGET);
        expect(HAND_OFF_BUDGET).toEqual({ wallMs: 5000, files: 1000, ids: 100_000 });
        // The whole run's limit leaves room for the hand-off work after an answer that took long.
        expect(IMPORT_SCAN_TIMEOUT_MS).toBeGreaterThan(2 * (HAND_OFF_BUDGET.wallMs + HAND_OFF_GRACE_MS));
        expect(HAND_OFF_GRACE_MS).toBe(250);
        expect(MAX_MUTANT_ID_LENGTH).toBe(32);
        expect(MAX_LAUNCHERS).toBe(HELPER_MAX_LAUNCHERS);
        expect(MAX_LAUNCHERS).toBe(100_000);
    });

    it('times the answer at the end of its line, before the hand-off line', async () => {
        let now = 1000;
        const clock = spyOn(performance, 'now').mockImplementation(() => now);
        try {
            const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
            await spawned;
            now = 1005;
            // A line on stderr is not the answer's.
            child.stderr.emit('data', Buffer.from('a warning\n'));
            now = 1010;
            // The answer's line ends in the second chunk.
            const line = answerLine();
            child.stdout.emit('data', Buffer.from(line.slice(0, 5)));
            now = 1020;
            child.stdout.emit('data', Buffer.from(line.slice(5)));
            now = 1050;
            child.finish({ stdout: [helperOutput().slice(line.length)] });
            const done = await report;

            expect(done.result).toEqual(RESULT);
            expect(done.answerMs).toBe(20);
            expect(done.wallMs).toBe(50);
        } finally {
            clock.mockRestore();
        }
    });

    it('takes the whole launch for the answer\'s time when the helper failed before its answer', async () => {
        let now = 1000;
        const clock = spyOn(performance, 'now').mockImplementation(() => now);
        try {
            const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
            await spawned;
            now = 1040;
            child.finish({ code: 1 });
            const done = await report;

            expect(done.failure).toBe('the scan helper exited with code 1');
            expect(done.answerMs).toBe(40);
            expect(done.wallMs).toBe(40);
        } finally {
            clock.mockRestore();
        }
    });

    it('removes the input file and the empty config afterwards', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        const { args } = await spawned;
        const { inputFile, configFile } = filesOf(args);
        child.finish({ stdout: [helperOutput()] });
        await report;

        await expect(readFile(inputFile, 'utf8')).rejects.toThrow();
        await expect(readFile(configFile, 'utf8')).rejects.toThrow();
    });

    it('gives two launches of one process in one work directory files of their own', async () => {
        const children = [new FakeChild(), new FakeChild()];
        const launches: string[][] = [];
        const bothSpawned = new Promise<void>((resolve) => {
            mockSpawn.mockImplementation(((_command: string, args: string[]) => {
                launches.push(args);
                if(launches.length === 2) {
                    resolve();
                }
                return children[launches.length - 1] as unknown as ChildProcess;
            }) as unknown as typeof mockSpawn);
        });
        const first = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        const second = runImportScan({ ...input, eager: [A] }, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await bothSpawned;
        const [one, two] = launches.map(args => filesOf(args));

        expect(one.inputFile).not.toBe(two.inputFile);
        expect(one.configFile).not.toBe(two.configFile);
        // The two launches may reach spawn in either order; each file holds its own launch's input.
        const written = await Promise.all([one, two].map(async (files) => {
            const text = await readFile(files.inputFile, 'utf8');
            return JSON.parse(text) as ImportScanInput;
        }));
        expect(written.map(entry => entry.eager.length).toSorted((x, y) => x - y)).toEqual([1, 3]);
        for(const fake of children) {
            fake.finish({ stdout: [helperOutput({ ...RESULT, mandatory: [A], named: [], handed: [] })] });
        }
        expect(await failureOf(first)).toBeNull();
        expect(await failureOf(second)).toBeNull();
    });

    it('still answers when a file cannot be removed afterwards', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        const { args } = await spawned;
        const { inputFile } = filesOf(args);
        // A directory where the input file was: removing it without `recursive` fails.
        await rm(inputFile);
        await mkdir(inputFile);
        child.finish({ stdout: [helperOutput()] });

        expect(await failureOf(report)).toBeNull();
    });

    it('starts a relative bun path with a directory part from the worker\'s cwd, as the test child does, and leaves a bare name and an absolute path alone', async () => {
        const report = runImportScan(input, { bunPath: './node_modules/.bin/bun', workDir, scriptPath: '/x.js' });
        const { command, options } = await spawned;
        child.finish({ stdout: [helperOutput()] });
        await report;

        expect(command).toBe(path.join(process.cwd(), 'node_modules/.bin/bun'));
        expect(options.cwd).toBe(workDir);
        expect(resolveBunExecutable('bin/bun', '/work')).toBe('/work/bin/bun');
        expect(resolveBunExecutable('../bun', '/work/a')).toBe('/work/bun');
        expect(resolveBunExecutable('bun', '/work')).toBe('bun');
        expect(resolveBunExecutable('/opt/bun', '/work')).toBe('/opt/bun');
    });

    it('uses the helper beside this module by default', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir });
        const { args } = await spawned;
        child.finish({ stdout: [helperOutput()] });
        await report;

        expect(args[3]).toBe(path.resolve(import.meta.dir, '../../src/coverage/import-scan.ts'));
    });

    it('passes the environment on without BUN_OPTIONS and NODE_OPTIONS, which could add a preload', async () => {
        const saved = { BUN_OPTIONS: process.env.BUN_OPTIONS, NODE_OPTIONS: process.env.NODE_OPTIONS, SCAN_TEST_MARK: process.env.SCAN_TEST_MARK };
        process.env.BUN_OPTIONS = '--preload ./evil.js';
        process.env.NODE_OPTIONS = '--require ./evil.js';
        process.env.SCAN_TEST_MARK = 'kept';
        try {
            const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
            const { options } = await spawned;
            child.finish({ stdout: [helperOutput()] });
            await report;

            expect('BUN_OPTIONS' in options.env).toBe(false);
            expect('NODE_OPTIONS' in options.env).toBe(false);
            expect(options.env.SCAN_TEST_MARK).toBe('kept');
            expect(process.env.BUN_OPTIONS).toBe('--preload ./evil.js');
        } finally {
            for(const [name, value] of Object.entries(saved)) {
                if(value === undefined) {
                    delete process.env[name];
                } else {
                    process.env[name] = value;
                }
            }
        }
    });

    it('is dynamic with the exit code and the helper\'s stderr when it fails', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stderr: '  stryker-bun-runner import scan: bad input\n', code: 1 });
        const failure = 'the scan helper exited with code 1: stryker-bun-runner import scan: bad input';

        expect(await report).toEqual({ result: failedScanResult(failure), failure, wallMs: expect.any(Number), answerMs: expect.any(Number) });
    });

    it('quotes at most 2000 characters of stderr, and nothing when stderr is empty', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stderr: `${'x'.repeat(2000)}y`, code: 3 });

        expect(await failureOf(report)).toBe(`the scan helper exited with code 3: ${'x'.repeat(2000)}`);
    });

    it('says only the exit code when stderr is empty', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ code: 2 });

        expect(await failureOf(report)).toBe('the scan helper exited with code 2');
    });

    it('names the signal that ended the helper', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stderr: 'partial', code: null, signal: 'SIGTERM' });

        expect(await failureOf(report)).toBe('the scan helper was ended by SIGTERM: partial');
    });

    it('is dynamic when bun cannot be started', async () => {
        const report = runImportScan(input, { bunPath: '/no/bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.emit('error', new Error('spawn /no/bun ENOENT'));
        child.finish({ code: null });

        expect(await failureOf(report)).toBe('the scan helper could not be started (spawn /no/bun ENOENT)');
    });

    it('is dynamic, without rejecting, when spawn() throws synchronously', async () => {
        mockSpawn.mockImplementation(() => {
            throw new TypeError('The argument \'file\' cannot be empty');
        });

        const report = await runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });

        expect(report.failure).toBe('the scan helper could not be started (The argument \'file\' cannot be empty)');
        expect(report.result).toEqual(failedScanResult(report.failure!));
    });

    it('is dynamic, without rejecting, when spawn() throws something that is not an Error', async () => {
        mockSpawn.mockImplementation(() => {
            throw 'no';
        });

        expect(await failureOf(runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' }))).toBe('the scan helper could not be started (no)');
    });

    it('kills the helper with SIGKILL as soon as stdout goes past its limit, and is dynamic', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', maxBytes: { stdout: 10, stderr: 100 } });
        await spawned;
        child.stdout.emit('data', Buffer.from('0123456789'));
        expect(child.kill).not.toHaveBeenCalled();
        child.stdout.emit('data', Buffer.from('a'));
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        child.stdout.emit('data', Buffer.from('more'));
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(await failureOf(report)).toBe('the scan helper printed more than 10 bytes on stdout');
    });

    it('kills the helper as soon as stderr goes past its limit, and is dynamic', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', maxBytes: { stdout: 100, stderr: 5 } });
        await spawned;
        child.stderr.emit('data', Buffer.from('123456'));
        child.finish({ stdout: [JSON.stringify(RESULT).slice(0, 50)], code: null, signal: 'SIGKILL' });

        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        expect(await failureOf(report)).toBe('the scan helper printed more than 5 bytes on stderr');
    });

    it('bounds stdout by the size of E, the hand-off budget\'s ids and the launchers, and stderr by a fixed limit', () => {
        const small = scanOutputLimits(input);
        const large = scanOutputLimits({ ...input, eager: [...E, `/project/${'x'.repeat(1000)}.ts`] });
        const fewerIds = scanOutputLimits({ ...input, handOffBudget: { ...HAND_OFF_BUDGET, ids: HAND_OFF_BUDGET.ids - 1 } });
        const tenTests = Array.from({ length: 10 }, (_, index) => `/project/t${index}.test.ts`);
        const moreTests = scanOutputLimits({ ...input, roots: tenTests, tests: tenTests });

        expect(small.stderr).toBe(IMPORT_SCAN_STDERR_LIMIT_BYTES);
        // Two lines' room of 1 MiB each, every file of E in each line, the budget's ids, and the launchers: each an index
        // with as many digits as the number of tests and a comma, and for each file of E the key of its list and `every`.
        const eagerBytes = E.reduce((sum, file) => sum + Buffer.byteLength(file) + 3, 0);
        expect(small.stdout).toBe((2 * 1024 * 1024) + (12 * eagerBytes) + (HAND_OFF_BUDGET.ids * ((6 * 32) + 3)) + (MAX_LAUNCHERS * 2) + (32 * E.length));
        // Each file of E can be in both lines, and have launchers; each id is at most 32 characters, escaped.
        expect(large.stdout - small.stdout).toBe((12 * (Buffer.byteLength(`/project/${'x'.repeat(1000)}.ts`) + 3)) + 32);
        expect(small.stdout - fewerIds.stdout).toBe((6 * 32) + 3);
        expect(moreTests.stdout - small.stdout).toBe(MAX_LAUNCHERS);
        // A real output for E fits: every file listed once in each line, with the budget's ids and the most launchers, with room to spare.
        const ids = Array.from({ length: HAND_OFF_BUDGET.ids / E.length }, (_, index) => `"${'\u0001'.repeat(32 - String(index).length)}${index}"`);
        const launchers = Array.from({ length: MAX_LAUNCHERS / 5 }, (_, index) => index);
        const handed = E.map((file, index) => (index === 0 ? { file, ids } : { file, ids, launchers, every: true }));
        const everything = helperOutput({ ...RESULT, mandatory: E, named: [], reasons: ['r'.repeat(10_000)], handed } as unknown as ImportScanResult);
        expect(Buffer.byteLength(everything)).toBeLessThan(scanOutputLimits({ ...input, roots: launchers.map(String), tests: launchers.map(String) }).stdout);
    });

    it('reads a real answer that arrives in many chunks within the default limit', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        const text = helperOutput();
        // One chunk per character: only the hand-off line's end, the last one, ends the run.
        const chunks = [...text];
        for(const chunk of chunks.slice(0, -1)) {
            child.stdout.emit('data', Buffer.from(chunk));
        }
        expect(child.kill).not.toHaveBeenCalled();
        child.finish({ stdout: chunks.slice(-1) });
        const done = await report;

        expect(done.result).toEqual(RESULT);
        expect(done.failure).toBeNull();
    });

    it('keeps an answer whose line is in when stdout then goes past its limit, without H', async () => {
        const line = answerLine();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', maxBytes: { stdout: line.length + 5, stderr: 100 } });
        await spawned;
        // One chunk with the end of the answer and more than the limit leaves.
        child.stdout.emit('data', Buffer.from(`${line}{"handed":[1,2,3]}\n`));
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(await report).toEqual({ result: withoutHandOffs(`the scan helper printed more than ${line.length + 5} bytes on stdout`), failure: null, wallMs: expect.any(Number), answerMs: expect.any(Number) });
    });

    it('is dynamic when stdout goes past its limit inside the answer\'s line, even when the rest of the line came in the same chunk', async () => {
        const line = answerLine();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', maxBytes: { stdout: line.length - 2, stderr: 100 } });
        await spawned;
        child.stdout.emit('data', Buffer.from(line.slice(0, 5)));
        child.stdout.emit('data', Buffer.from(`${line.slice(5)}{}\n`));
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(await failureOf(report)).toBe(`the scan helper printed more than ${line.length - 2} bytes on stdout`);
    });

    it('keeps an answer whose line is in when the helper then fails or is ended, without H', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stdout: [answerLine()], stderr: 'stryker-bun-runner import scan: boom', code: 1 });
        const done = await report;

        expect(done.result).toEqual(withoutHandOffs('the scan helper exited with code 1: stryker-bun-runner import scan: boom'));
    });

    it('gives the hand-off line the budget\'s wall time and the grace after the answer, then kills the helper and keeps the answer without H', async () => {
        jest.useFakeTimers();
        const report = runImportScan({ ...input, handOffBudget: { wallMs: 100, files: 10, ids: 10 } }, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        // Before the answer's line ends, only the whole run's limit applies.
        child.stdout.emit('data', Buffer.from(answerLine().slice(0, 5)));
        jest.advanceTimersByTime(1000);
        child.stdout.emit('data', Buffer.from(answerLine().slice(5)));
        jest.advanceTimersByTime(100 + HAND_OFF_GRACE_MS - 1);
        expect(child.kill).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        expect(child.stdout.destroy).toHaveBeenCalledTimes(1);

        expect(await report).toEqual({ result: withoutHandOffs('the scan helper did not finish them within 350 ms of its answer'), failure: null, wallMs: expect.any(Number), answerMs: expect.any(Number) });
        // The whole run's timer was cleared with it.
        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('keeps the answer without H when the whole run\'s limit comes first after the answer', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 400 });
        await spawned;
        jest.advanceTimersByTime(300);
        child.stdout.emit('data', Buffer.from(answerLine()));
        jest.advanceTimersByTime(100);
        const done = await report;

        expect(done.result).toEqual(withoutHandOffs('the scan helper did not finish within 400 ms'));
        // The hand-off timer went with it.
        jest.advanceTimersByTime(1000);
        expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('clears the hand-off timer and the whole run\'s when the helper ends in time', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.stdout.emit('data', Buffer.from(answerLine()));
        child.finish({ stdout: [helperOutput().slice(answerLine().length)] });
        const done = await report;
        expect(done.result).toEqual(RESULT);

        // Never killed: neither when its hand-off line was in, nor by a timer later.
        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('keeps the answer without H when the helper exits 0 after the answer\'s line alone', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stdout: [answerLine()], code: 0 });
        const { result, failure } = await report;

        expect({ result, failure }).toEqual({ result: withoutHandOffs('the scan helper did not print them on a line of their own'), failure: null });
    });

    it('is dynamic when the helper exits 0 having printed nothing', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ code: 0 });

        expect(await failureOf(report)).toMatch(/^the scan helper's answer cannot be used: its output is not JSON/);
    });

    it('clears both timers when the helper ends in time without a hand-off line', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stdout: [answerLine()], code: 1 });
        await report;

        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('answers with H as soon as the hand-off line is in, while the pipes stay open, and lets the process go without a signal', async () => {
        jest.useFakeTimers();
        const handed = [{ file: B, ids: ['7'] }];
        const text = helperOutput({ ...RESULT, handed });
        const report = runImportScan({ ...input, handOffBudget: { wallMs: 100, files: 10, ids: 10 } }, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        // Both lines, the second one split, and no close: a wrapper's grandchild may hold the pipes open.
        const second = answerLine().length + 3;
        child.stdout.emit('data', Buffer.from(text.slice(0, second)));
        expect(child.kill).not.toHaveBeenCalled();
        child.stdout.emit('data', Buffer.from(text.slice(second)));
        const done = await report;

        expect(done).toEqual({ result: { ...RESULT, handed }, failure: null, wallMs: expect.any(Number), answerMs: expect.any(Number) });
        // Not signalled, and its streams not closed under it (a wrapper may still clean up as it exits); only nothing of it holds the event loop.
        expect(child.kill).not.toHaveBeenCalled();
        expect(child.stdout.destroy).not.toHaveBeenCalled();
        expect(child.stderr.destroy).not.toHaveBeenCalled();
        expect(child.unref).toHaveBeenCalledTimes(1);
        expect(child.stdout.unref).toHaveBeenCalledTimes(1);
        expect(child.stderr.unref).toHaveBeenCalledTimes(1);
        // Both timers went with it, and what arrives later is not read.
        child.finish({ stdout: ['more\n'] });
        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('answers with both lines in one chunk, and takes a hand-off line that cannot be used for no H', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.stdout.emit('data', Buffer.from(`${answerLine()}{"handed":7}\n`));
        const { result } = await report;

        expect(result).toEqual(withoutHandOffs('the scan helper\'s hand-off line cannot be used: its handed list is not a list of files of the eager list, each once with its mutant ids and the test files that start it'));
    });

    it('reads the launchers of the hand-off line as indices of the input\'s tests', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.stdout.emit('data', Buffer.from(`${answerLine()}${JSON.stringify({ handed: [{ file: B, ids: ['7'], launchers: [0, 2] }], notes: [], elapsedMs: 1 })}\n`));
        const { result } = await report;

        expect(result.handed).toEqual([{ file: B, ids: ['7'], launchers: [T1, T3] }]);
    });

    it('waits for the end of a hand-off line that is cut short, and keeps the answer without H when the helper then ends', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.stdout.emit('data', Buffer.from(`${answerLine()}{"handed":[`));
        child.finish({ code: 1 });
        const { result } = await report;

        expect(result).toEqual(withoutHandOffs('the scan helper exited with code 1'));
    });

    it('is dynamic when the answer cannot be used', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stdout: [helperOutput({ ...RESULT, mandatory: ['/elsewhere.ts'] })] });

        expect(await failureOf(report)).toBe('the scan helper\'s answer cannot be used: its mandatory list is not a list of files of the eager list');
    });

    it('kills the helper with SIGKILL at the time limit, 30 s by default, and is dynamic', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;

        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS - 1);
        expect(child.kill).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(IMPORT_SCAN_TIMEOUT_MS).toBe(30_000);
        expect(await failureOf(report)).toBe('the scan helper did not finish within 30000 ms');
    });

    it('answers at the time limit without waiting for the helper to close, and stops reading its output', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50 });
        await spawned;
        child.stdout.emit('data', Buffer.from('{"answer":'));
        jest.advanceTimersByTime(50);

        // No close: something else (a grandchild of a wrapper script) may hold the pipes open.
        expect(await report).toEqual({ result: failedScanResult('the scan helper did not finish within 50 ms'), failure: 'the scan helper did not finish within 50 ms', wallMs: expect.any(Number), answerMs: expect.any(Number) });
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
        expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
        child.finish({ code: 0, stdout: [helperOutput()] });
        expect(child.kill).toHaveBeenCalledTimes(1);
    });

    it('answers when a stream goes past its limit without waiting for the helper to close, and clears its timer', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50, maxBytes: { stdout: 100, stderr: 5 } });
        await spawned;
        child.stderr.emit('data', Buffer.from('123456'));

        expect(await failureOf(report)).toBe('the scan helper printed more than 5 bytes on stderr');
        expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
        expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
        jest.advanceTimersByTime(50);
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
    });

    it('clears the timer of a given time limit when the helper ends in time', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50 });
        await spawned;
        child.finish({ stdout: [answerLine()], code: 1 });
        expect(await failureOf(report)).toBeNull();

        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('is dynamic, without starting bun, when the work directory is not private', async () => {
        await mkdir(workDir);
        // ast-grep-ignore: file-permissions -- deliberately unsafe: the input under test
        await chmod(workDir, 0o777);

        const report = await runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });

        expect(report.failure).toStartWith('the scan\'s input could not be written (');
        expect(report.result).toEqual(failedScanResult(report.failure!));
        expect(mockSpawn).not.toHaveBeenCalled();
    });
});
