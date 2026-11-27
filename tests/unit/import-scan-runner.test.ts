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
import { afterEach, beforeEach, describe, expect, it, jest, mock } from 'bun:test';
import type { ImportScanInput, ImportScanResult } from '../../src/coverage/dry-run-plan.js';
import {
    failedScanResult,
    IMPORT_SCAN_STDERR_LIMIT_BYTES,
    IMPORT_SCAN_TIMEOUT_MS,
    type ImportScanReport,
    parseImportScanOutput,
    resolveBunExecutable,
    resolveImportScanScript,
    runImportScan,
    scanOutputLimits
} from '../../src/coverage/import-scan-runner.js';
import { mockSpawn, resetChildProcessMocks, resetFsMocks } from '../test-preload.js';

const A = '/project/src/a.ts';
const B = '/project/src/b.ts';
const C = '/project/src/c.ts';
const E = [A, B, C];

const RESULT: ImportScanResult = { answer: 'static', mandatory: [A], named: [C], reasons: [], notes: ['tsconfig: /project/tsconfig.json'], scannedFiles: 4, elapsedMs: 2.5 };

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
        expect(failedScanResult('why')).toEqual({ answer: 'dynamic', mandatory: [], named: [], reasons: ['why'], notes: [], scannedFiles: 0, elapsedMs: 0 });
    });
});

describe('parseImportScanOutput', () => {
    const output = (fields: Record<string, unknown>): string => JSON.stringify({ ...RESULT, ...fields });

    it('reads a valid result, putting the file lists in E\'s order', () => {
        expect(parseImportScanOutput(output({ mandatory: [C, A], named: [B] }), E)).toEqual({ result: { ...RESULT, mandatory: [A, C], named: [B] } });
    });

    it('accepts each of the three answers', () => {
        for(const answer of ['full', 'static', 'dynamic']) {
            expect(parseImportScanOutput(output({ answer }), E)).toEqual({ result: { ...RESULT, answer } as ImportScanResult });
        }
    });

    it('accepts zero counts', () => {
        expect(parseImportScanOutput(output({ scannedFiles: 0, elapsedMs: 0 }), E)).toEqual({ result: { ...RESULT, scannedFiles: 0, elapsedMs: 0 } });
    });

    it('refuses output that is not a JSON object', () => {
        expect(parseImportScanOutput('', E)).toEqual({ problem: expect.stringMatching(/^its output is not JSON \(.+\)$/) as unknown as string });
        expect(parseImportScanOutput('[]', E)).toEqual({ problem: 'its output is not a JSON object' });
        expect(parseImportScanOutput('null', E)).toEqual({ problem: 'its output is not a JSON object' });
        expect(parseImportScanOutput('"static"', E)).toEqual({ problem: 'its output is not a JSON object' });
    });

    it('refuses an answer that is not full, static or dynamic', () => {
        expect(parseImportScanOutput(output({ answer: 'legacy' }), E)).toEqual({ problem: 'its answer "legacy" is not full, static or dynamic' });
        expect(parseImportScanOutput(output({ answer: undefined }), E)).toEqual({ problem: 'its answer undefined is not full, static or dynamic' });
    });

    it('refuses file lists that are not lists of strings of E', () => {
        expect(parseImportScanOutput(output({ mandatory: '/project/src/a.ts' }), E)).toEqual({ problem: 'its mandatory list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ mandatory: ['/elsewhere.ts'] }), E)).toEqual({ problem: 'its mandatory list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ named: [1] }), E)).toEqual({ problem: 'its named list is not a list of files of the eager list' });
        expect(parseImportScanOutput(output({ named: [A, '/elsewhere.ts'] }), E)).toEqual({ problem: 'its named list is not a list of files of the eager list' });
    });

    it('refuses reasons and notes that are not lists of strings', () => {
        expect(parseImportScanOutput(output({ reasons: 'why' }), E)).toEqual({ problem: 'its reasons are not a list of strings' });
        expect(parseImportScanOutput(output({ notes: [null] }), E)).toEqual({ problem: 'its notes are not a list of strings' });
    });

    it('refuses counts that are not non-negative numbers', () => {
        expect(parseImportScanOutput(output({ scannedFiles: -1 }), E)).toEqual({ problem: 'its scannedFiles is not a non-negative number' });
        expect(parseImportScanOutput(output({ scannedFiles: '4' }), E)).toEqual({ problem: 'its scannedFiles is not a non-negative number' });
        expect(parseImportScanOutput(output({ elapsedMs: -0.5 }), E)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
        expect(parseImportScanOutput(output({ elapsedMs: null }), E)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
        expect(parseImportScanOutput('{"answer":"static","mandatory":[],"named":[],"reasons":[],"notes":[],"scannedFiles":1,"elapsedMs":1e999}', E)).toEqual({ problem: 'its elapsedMs is not a non-negative number' });
    });
});

/** The failure of a launch, once it has ended. */
async function failureOf(report: Promise<ImportScanReport>): Promise<string | null> {
    const { failure } = await report;
    return failure;
}

/* eslint-disable unicorn/prefer-event-target -- it stands in for a ChildProcess, which is an EventEmitter with EventEmitter streams */
/** A child process the test drives by hand. */
class FakeChild extends EventEmitter {
    readonly stdout = Object.assign(new EventEmitter(), { destroy: mock(() => undefined) });
    readonly stderr = Object.assign(new EventEmitter(), { destroy: mock(() => undefined) });
    /* eslint-enable unicorn/prefer-event-target -- end of the stand-ins */
    readonly kill = mock((_signal?: NodeJS.Signals) => true);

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
        input = { eager: E, roots: ['/project/a.test.ts'], always: [], tsconfig: null, projectDir: '/project' };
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
        expect(JSON.parse(await readFile(inputFile, 'utf8'))).toEqual(input);
        expect(await readFile(configFile, 'utf8')).toBe('');

        const text = JSON.stringify({ ...RESULT, mandatory: [C, A] });
        child.finish({ stdout: [text.slice(0, 10), text.slice(10)] });
        const done = await report;

        expect(done.result).toEqual({ ...RESULT, mandatory: [A, C] });
        expect(done.failure).toBeNull();
        expect(done.wallMs).toBeGreaterThanOrEqual(0);
        expect(done.wallMs).toBeLessThanOrEqual(performance.now() - before);
    });

    it('removes the input file and the empty config afterwards', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        const { args } = await spawned;
        const { inputFile, configFile } = filesOf(args);
        child.finish({ stdout: [JSON.stringify(RESULT)] });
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
            fake.finish({ stdout: [JSON.stringify({ ...RESULT, mandatory: [A], named: [] })] });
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
        child.finish({ stdout: [JSON.stringify(RESULT)] });

        expect(await failureOf(report)).toBeNull();
    });

    it('starts a relative bun path with a directory part from the worker\'s cwd, as the test child does, and leaves a bare name and an absolute path alone', async () => {
        const report = runImportScan(input, { bunPath: './node_modules/.bin/bun', workDir, scriptPath: '/x.js' });
        const { command, options } = await spawned;
        child.finish({ stdout: [JSON.stringify(RESULT)] });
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
        child.finish({ stdout: [JSON.stringify(RESULT)] });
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
            child.finish({ stdout: [JSON.stringify(RESULT)] });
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

        expect(await report).toEqual({ result: failedScanResult(failure), failure, wallMs: expect.any(Number) });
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

    it('bounds stdout by the size of E, and stderr by a fixed limit', () => {
        const small = scanOutputLimits(input);
        const large = scanOutputLimits({ ...input, eager: [...E, `/project/${'x'.repeat(1000)}.ts`] });

        expect(small.stderr).toBe(IMPORT_SCAN_STDERR_LIMIT_BYTES);
        expect(small.stdout).toBeGreaterThan(1024 * 1024);
        expect(large.stdout - small.stdout).toBe(6 * (Buffer.byteLength(`/project/${'x'.repeat(1000)}.ts`) + 3));
        // A real result for E fits: every file listed once, with room to spare.
        const everything = JSON.stringify({ ...RESULT, mandatory: E, named: [], reasons: ['r'.repeat(10_000)] });
        expect(Buffer.byteLength(everything)).toBeLessThan(small.stdout);
    });

    it('reads a real answer that arrives in many chunks within the default limit', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        const text = JSON.stringify(RESULT);
        child.finish({ stdout: [...text] });

        expect(child.kill).not.toHaveBeenCalled();
        expect(await failureOf(report)).toBeNull();
    });

    it('is dynamic when the answer cannot be used', async () => {
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;
        child.finish({ stdout: [JSON.stringify({ ...RESULT, mandatory: ['/elsewhere.ts'] })] });

        expect(await failureOf(report)).toBe('the scan helper\'s answer cannot be used: its mandatory list is not a list of files of the eager list');
    });

    it('kills the helper with SIGKILL at the time limit, 5 s by default, and is dynamic', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });
        await spawned;

        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS - 1);
        expect(child.kill).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(IMPORT_SCAN_TIMEOUT_MS).toBe(5000);
        expect(await failureOf(report)).toBe('the scan helper did not finish within 5000 ms');
    });

    it('answers at the time limit without waiting for the helper to close, and stops reading its output', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50 });
        await spawned;
        child.stdout.emit('data', Buffer.from('{"answer":'));
        jest.advanceTimersByTime(50);

        // No close: something else (a grandchild of a wrapper script) may hold the pipes open.
        expect(await report).toEqual({ result: failedScanResult('the scan helper did not finish within 50 ms'), failure: 'the scan helper did not finish within 50 ms', wallMs: expect.any(Number) });
        expect(child.kill.mock.calls).toEqual([['SIGKILL']]);
        expect(child.stdout.destroy).toHaveBeenCalledTimes(1);
        expect(child.stderr.destroy).toHaveBeenCalledTimes(1);
        child.finish({ code: 0, stdout: [JSON.stringify(RESULT)] });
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

    it('takes another time limit when given one, and clears its timer when the helper ends in time', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50 });
        await spawned;
        child.finish({ stdout: [JSON.stringify(RESULT)] });
        expect(await failureOf(report)).toBeNull();

        jest.advanceTimersByTime(IMPORT_SCAN_TIMEOUT_MS);
        expect(child.kill).not.toHaveBeenCalled();
    });

    it('applies a given time limit', async () => {
        jest.useFakeTimers();
        const report = runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js', timeoutMs: 50 });
        await spawned;
        jest.advanceTimersByTime(50);
        child.finish({ code: null, signal: 'SIGKILL' });

        expect(await failureOf(report)).toBe('the scan helper did not finish within 50 ms');
    });

    it('is dynamic, without starting bun, when the work directory is not private', async () => {
        await mkdir(workDir);
        await chmod(workDir, 0o777);

        const report = await runImportScan(input, { bunPath: 'bun', workDir, scriptPath: '/x.js' });

        expect(report.failure).toStartWith('the scan\'s input could not be written (');
        expect(report.result).toEqual(failedScanResult(report.failure!));
        expect(mockSpawn).not.toHaveBeenCalled();
    });
});
