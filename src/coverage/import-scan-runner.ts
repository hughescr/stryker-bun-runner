/**
 * Runner side of the static import scan: write the scan's input, run the scan
 * helper (import-scan.ts) in a short-lived `bun` process, and read its answer.
 *
 * The helper is started so that nothing of the project runs in it: from the
 * runner's private directory (no project bunfig.toml there), with `--no-macros`,
 * with `--config=` an empty file (so no bunfig, whose top-level `preload` plain
 * `bun` honours, is read), and without `BUN_OPTIONS` and `NODE_OPTIONS` (either can
 * add a preload). `--no-install` keeps bun from installing a package it cannot
 * resolve, which it otherwise does for a project without a node_modules directory.
 * It is given {@link IMPORT_SCAN_TIMEOUT_MS} and then killed, and it is killed as
 * soon as it prints more than the runner reads ({@link scanOutputLimits}); either
 * way its streams are destroyed and the answer is `dynamic` at once, whatever
 * still holds its pipes open.
 *
 * Anything that goes wrong before the helper's answer is in (the files cannot be
 * written, bun cannot be started, the helper fails, times out, prints too much or
 * prints something that is not a valid answer) gives a `dynamic` result whose reason
 * says what happened: the runner then observes a run instead of trusting a scan it
 * does not have. The helper prints its answer on a line of its own before it starts
 * its hand-off work (H), which has its own budget and its own time limit after the
 * answer: whatever goes wrong with that work leaves H empty, with the reason in
 * `handOffProblem`, and the answer as it is.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import type { Socket } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePrivateDir, writePrivateFile } from '../utils/private-temp-dir.js';
import type { HandedFile, HandOffBudget, ImportScanInput, ImportScanResult } from './dry-run-plan.js';

/**
 * How long the helper may run before it is killed and the answer is `dynamic` (the design's cap). It takes tens of
 * milliseconds on real projects; the rest is room for a very large one, and for a machine whose CPU other processes
 * share (issue #18). Only a helper that hangs costs all of it.
 */
export const IMPORT_SCAN_TIMEOUT_MS = 30_000;

/**
 * The budget of the helper's hand-off work that the runner hands it (the helper's own
 * HAND_OFF_BUDGET in import-scan.ts holds the same values; a unit test keeps them equal).
 * See the helper for how the values were chosen.
 */
export const HAND_OFF_BUDGET: HandOffBudget = { wallMs: 5000, files: 1000, ids: 100_000 };

/**
 * How much longer than the hand-off budget's wall time the runner waits, after the answer's
 * line, for the hand-off line: the helper checks its budget between files, so one file
 * read past it, and the printing of the line, fit here. Then the helper is killed, and the
 * answer is used without H.
 */
export const HAND_OFF_GRACE_MS = 250;

/** The longest mutant id the helper reads (MAX_MUTANT_ID_LENGTH in import-scan.ts; a unit test keeps them equal), which bounds the hand-off line. */
const MAX_MUTANT_ID_LENGTH = 32;

/** The most launcher entries the helper prints, all files of H together (MAX_LAUNCHERS in import-scan.ts; a unit test keeps them equal), which bounds the hand-off line. */
export const MAX_LAUNCHERS = 100_000;

/** Room on the hand-off line, for each file of E, for the key of its launchers, the brackets of their list and `"every":true`. */
const LAUNCHERS_KEY_BYTES = 32;

/** How much of the helper's stderr a failure reason quotes. */
const STDERR_EXCERPT_CHARS = 2000;

/** The most the runner reads of the helper's stderr: it prints one short message, and only when it fails. */
export const IMPORT_SCAN_STDERR_LIMIT_BYTES = 64 * 1024;

/** Room in the stdout limit, for each of the helper's two lines, for the fields other than its lists of files and ids (reasons, notes, counts). */
const STDOUT_BASE_BYTES = 1024 * 1024;

/**
 * The most the runner reads of each of the helper's streams for `input`. A valid
 * answer lists each file of E at most once, each as a JSON string (at most six
 * bytes per character of the path, for escapes), and so does a valid hand-off line,
 * with at most the budget's number of ids, each at most {@link MAX_MUTANT_ID_LENGTH}
 * characters, and at most {@link MAX_LAUNCHERS} launchers, each an index into the input's
 * tests: stdout is bounded by those plus room for the reasons and notes.
 */
export function scanOutputLimits(input: ImportScanInput): { readonly stdout: number, readonly stderr: number } {
    const eagerBytes = input.eager.reduce((sum, file) => sum + Buffer.byteLength(file) + 3, 0);
    const idBytes = (input.handOffBudget ?? HAND_OFF_BUDGET).ids * ((6 * MAX_MUTANT_ID_LENGTH) + 3);
    // An index has as many digits as the number of tests at most, and a comma.
    const launcherBytes = (MAX_LAUNCHERS * (String(input.tests.length).length + 1)) + (LAUNCHERS_KEY_BYTES * input.eager.length);
    return { stdout: (2 * STDOUT_BASE_BYTES) + (12 * eagerBytes) + idBytes + launcherBytes, stderr: IMPORT_SCAN_STDERR_LIMIT_BYTES };
}

/**
 * The executable to start for `bunPath`, as the test child would find it: a
 * relative path with a directory part (`./node_modules/.bin/bun`) against `cwd`
 * (the test child is started from the worker's cwd, not from the helper's private
 * directory); a bare name (`bun`) is left to the PATH lookup, and an absolute
 * path as it is.
 */
export function resolveBunExecutable(bunPath: string, cwd: string): string {
    const hasDirectory = bunPath.includes('/') || (path.sep === '\\' && bunPath.includes('\\'));
    return hasDirectory && !path.isAbsolute(bunPath) ? path.resolve(cwd, bunPath) : bunPath;
}

/** Environment variables that can make `bun` load code before the helper's own (a `--preload` in `BUN_OPTIONS`, a `--require` in `NODE_OPTIONS`). */
const PRELOADING_ENV = ['BUN_OPTIONS', 'NODE_OPTIONS'];

/** How to start the helper. */
export interface ImportScanLaunch {
    /** The bun executable (`bun.bunPath`). */
    readonly bunPath:     string
    /** A private directory of this run: the helper's working directory, and where its input file and empty config are written. */
    readonly workDir:     string
    /** The helper script; by default the one beside this module ({@link resolveImportScanScript}). */
    readonly scriptPath?: string
    /** The helper's time limit in milliseconds; {@link IMPORT_SCAN_TIMEOUT_MS} by default. */
    readonly timeoutMs?:  number
    /** The most the runner reads of each stream before it kills the helper; {@link scanOutputLimits} by default. */
    readonly maxBytes?:   { readonly stdout: number, readonly stderr: number }
}

/** What a scan launch produced. */
export interface ImportScanReport {
    /** The helper's result; when `failure` is set, a `dynamic` result whose only reason is the failure. */
    readonly result:   ImportScanResult
    /** Why the helper's answer could not be used, or null when it could. The runner logs a failure at info, a result at debug. */
    readonly failure:  string | null
    /** Monotonic wall time of the launch in milliseconds, from writing the input to reading all of the helper's output (the hand-off line included). */
    readonly wallMs:   number
    /** The same, up to the answer's line: the scan's time as its messages give it, the hand-off work not counted ({@link wallMs} when there is no answer). */
    readonly answerMs: number
}

/**
 * The helper script for the module directory this code runs from: the bundled
 * `templates/import-scan.js` in dist/ (built by scripts/build-preload.ts), the
 * TypeScript source beside this module otherwise.
 *
 * @param moduleDir - Directory of this module (`import.meta.url`'s directory)
 */
export function resolveImportScanScript(moduleDir: string): string {
    // The same test as resolvePreloadTemplate's, so the scan and the preload always come from the same build.
    const isBundled = moduleDir.endsWith('dist') || moduleDir.includes('dist/');
    return isBundled ? path.join(moduleDir, 'templates/import-scan.js') : path.join(moduleDir, 'import-scan.ts');
}

/** The `dynamic` result that stands for a scan that gave no usable answer. */
export function failedScanResult(reason: string): ImportScanResult {
    return { answer: 'dynamic', mandatory: [], named: [], handed: [], reasons: [reason], notes: [], scannedFiles: 0, elapsedMs: 0 };
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === 'string');

/** A line of the helper's output as a JSON object, or what is wrong with it. */
function jsonObject(line: string, what: string): { readonly value: Record<string, unknown> } | { readonly problem: string } {
    let value: unknown;
    try {
        value = JSON.parse(line);
    } catch (error) {
        return { problem: `its ${what} is not JSON (${(error as Error).message})` };
    }
    if(typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { problem: `its ${what} is not a JSON object` };
    }
    return { value: value as Record<string, unknown> };
}

/** What the helper's first line holds: the result without H. */
type ScanAnswer = Omit<ImportScanResult, 'handed'>;

/**
 * Read the helper's first line, the answer (the result without H), checking every field:
 * the answer is one of the three, the file lists hold only strings of E (they are
 * returned in E's order), the reasons and notes are strings, the counts are
 * non-negative numbers.
 *
 * @returns the answer, or a description of what is wrong with the line
 */
export function parseScanAnswer(line: string, eagerList: readonly string[]): { readonly answer: ScanAnswer } | { readonly problem: string } {
    const parsed = jsonObject(line, 'output');
    if('problem' in parsed) {
        return parsed;
    }
    const output = parsed.value as Partial<Record<keyof ScanAnswer, unknown>>;
    const problem = answerProblem(output, new Set(eagerList));
    if(problem !== undefined) {
        return { problem };
    }
    const { answer, mandatory, named, reasons, notes, scannedFiles, elapsedMs } = output as ScanAnswer;
    const mandatorySet = new Set(mandatory);
    const namedSet = new Set(named);
    return {
        answer: {
            answer,
            mandatory: eagerList.filter(file => mandatorySet.has(file)),
            named:     eagerList.filter(file => namedSet.has(file)),
            reasons,
            notes,
            scannedFiles,
            elapsedMs,
        },
    };
}

/** What is wrong with the fields of a parsed answer, or undefined when they are all as {@link ImportScanResult} declares. */
function answerProblem(output: Partial<Record<keyof ScanAnswer, unknown>>, eager: ReadonlySet<string>): string | undefined {
    if(output.answer !== 'full' && output.answer !== 'static' && output.answer !== 'dynamic') {
        return `its answer ${JSON.stringify(output.answer)} is not full, static or dynamic`;
    }
    for(const name of ['mandatory', 'named'] as const) {
        const list = output[name];
        if(!isStringArray(list) || !list.every(file => eager.has(file))) {
            return `its ${name} list is not a list of files of the eager list`;
        }
    }
    return notesProblem(output, ['reasons', 'notes']) ?? countsProblem(output, ['scannedFiles', 'elapsedMs']);
}

/** What is wrong with a line's lists of strings `names` (the answer's `reasons` and `notes`, the hand-off line's `notes`): each must be one. */
function notesProblem(output: Readonly<Record<string, unknown>>, names: readonly string[]): string | undefined {
    for(const name of names) {
        if(!isStringArray(output[name])) {
            return `its ${name} are not a list of strings`;
        }
    }
    return undefined;
}

/** What is wrong with a line's counts `names`: each must be a non-negative finite number. */
function countsProblem(output: Readonly<Record<string, unknown>>, names: readonly string[]): string | undefined {
    for(const name of names) {
        const value = output[name];
        if(typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            return `its ${name} is not a non-negative number`;
        }
    }
    return undefined;
}

/** The hand-off line's part of the result: H, the notes of the hand-off work, and why H is empty or incomplete, if it is. */
export interface ScanHandOffs {
    readonly handed:          readonly HandedFile[]
    readonly notes:           readonly string[]
    readonly handOffProblem?: string
}

/** Whether `ids` is a list of mutant ids as the helper reads them: strings of 1 to {@link MAX_MUTANT_ID_LENGTH} characters, each once. */
function isIdList(ids: unknown): ids is string[] {
    return isStringArray(ids) && ids.every(id => id !== '' && id.length <= MAX_MUTANT_ID_LENGTH) && new Set(ids).size === ids.length;
}

/**
 * `launchers` as the test files it names: absent for every test, else a non-empty list of
 * distinct indices into `tests`, in ascending order; undefined when it is neither.
 */
function launcherFiles(launchers: unknown, tests: readonly string[]): { readonly files?: readonly string[] } | undefined {
    if(launchers === undefined) {
        return {};
    }
    if(!Array.isArray(launchers) || launchers.length === 0) {
        return undefined;
    }
    const files: string[] = [];
    let last = -1;
    for(const index of launchers as unknown[]) {
        if(!Number.isSafeInteger(index) || (index as number) <= last || (index as number) >= tests.length) {
            return undefined;
        }
        last = index as number;
        files.push(tests[last]);
    }
    return { files };
}

/**
 * One entry of the hand-off line's `handed` as a {@link HandedFile}: a file of `eager`, its mutant ids
 * ({@link isIdList}), its launchers as the files of `tests` they index ({@link launcherFiles}), absent for every
 * test, and `every` absent or `true` beside them; undefined when it is not so.
 */
function handedEntry(entry: unknown, eager: ReadonlySet<string>, tests: readonly string[]): HandedFile | undefined {
    // A primitive has no such fields either; only null and undefined cannot be destructured.
    const { file, ids, launchers, every } = (entry ?? {}) as Record<string, unknown>;
    const starters = launcherFiles(launchers, tests);
    if(typeof file !== 'string' || !eager.has(file) || !isIdList(ids) || starters === undefined) {
        return undefined;
    }
    if(starters.files === undefined) {
        return every === undefined ? { file, ids } : undefined;
    }
    if(every === undefined) {
        return { file, ids, launchers: starters.files };
    }
    return every === true ? { file, ids, launchers: starters.files, every: true } : undefined;
}

/**
 * Read the helper's second line, the hand-offs (`handed`, a list of `{ file, ids }`, each
 * with `launchers` unless only every test is known to start it, and `every: true` beside
 * them when every test can start it too, with its notes and its time), checking every
 * field: each file is a string of E, listed once (they are returned in E's order), its ids
 * are mutant ids ({@link isIdList}), its launchers indices into `testList`
 * ({@link launcherFiles}, returned as the files they name), `every` absent or `true` beside
 * launchers, the notes are strings and the time is a non-negative number.
 *
 * @param testList - The scan input's `tests`
 * @returns H and its notes, or a description of what is wrong with the line
 */
export function parseScanHandOffs(line: string, eagerList: readonly string[], testList: readonly string[]): { readonly handOffs: ScanHandOffs } | { readonly problem: string } {
    const parsed = jsonObject(line, 'hand-off line');
    if('problem' in parsed) {
        return parsed;
    }
    const output = parsed.value;
    const eager = new Set(eagerList);
    const { handed } = output;
    const notHanded = { problem: 'its handed list is not a list of files of the eager list, each once with its mutant ids and the test files that start it' };
    if(!Array.isArray(handed)) {
        return notHanded;
    }
    const byFile = new Map<string, HandedFile>();
    for(const entry of handed as unknown[]) {
        const read = handedEntry(entry, eager, testList);
        if(read === undefined || byFile.has(read.file)) {
            return notHanded;
        }
        byFile.set(read.file, read);
    }
    const problem = notesProblem(output, ['notes']) ?? countsProblem(output, ['elapsedMs']);
    if(problem !== undefined) {
        return { problem };
    }
    const { handOffProblem } = output;
    if(handOffProblem !== undefined && typeof handOffProblem !== 'string') {
        return { problem: 'its handOffProblem is not a string' };
    }
    return {
        handOffs: {
            handed: eagerList.filter(file => byFile.has(file)).map(file => byFile.get(file)!),
            notes:  output.notes as string[],
            ...handOffProblem === undefined ? {} : { handOffProblem },
        },
    };
}

/** The note that says why H was discarded, as the helper words its own. */
function handOffsNotRead(why: string): string {
    return `hand-offs not read: ${why}`;
}

/**
 * Read the helper's whole output as an {@link ImportScanResult}: the answer's line
 * ({@link parseScanAnswer}), then the hand-off line ({@link parseScanHandOffs}). An answer
 * that cannot be used is a problem; a hand-off line that is missing, cut short
 * (`handOffFailure`: the helper did not finish it, see runImportScan) or cannot be used
 * leaves H empty, with a note ("hand-offs not read: …") added to the answer's notes, and
 * changes nothing else.
 *
 * @param input - The scan's input: its `eager` list and its `tests`
 * @returns the result, or a description of what is wrong with the answer
 */
export function parseImportScanOutput(stdout: string, input: Pick<ImportScanInput, 'eager' | 'tests'>, handOffFailure?: string): { readonly result: ImportScanResult } | { readonly problem: string } {
    // A whole output is the answer's line, the hand-off line, and nothing after the hand-off line's newline.
    const lines = stdout.split('\n');
    const parsed = parseScanAnswer(lines[0], input.eager);
    if('problem' in parsed) {
        return parsed;
    }
    const { answer } = parsed;
    const withoutHandOffs = (why: string): { readonly result: ImportScanResult } => ({ result: { ...answer, handed: [], notes: [...answer.notes, handOffsNotRead(why)], handOffProblem: why } });
    if(handOffFailure !== undefined) {
        return withoutHandOffs(handOffFailure);
    }
    if(lines.length !== 3 || lines[2] !== '') {
        return withoutHandOffs('the scan helper did not print them on a line of their own');
    }
    const handOffs = parseScanHandOffs(lines[1], input.eager, input.tests);
    if('problem' in handOffs) {
        return withoutHandOffs(`the scan helper's hand-off line cannot be used: ${handOffs.problem}`);
    }
    return { result: { ...answer, ...handOffs.handOffs, notes: [...answer.notes, ...handOffs.handOffs.notes] } };
}

/** How the helper process ended. */
interface HelperExit {
    readonly stdout:     string
    readonly stderr:     string
    readonly exitCode:   number | null
    readonly signal:     NodeJS.Signals | null
    readonly timedOut:   boolean
    /** Killed because the hand-off line did not follow the answer's line within the time given for it. */
    readonly cut:        boolean
    /** The stream that went past its limit (the helper was then killed), if one did. */
    readonly overflow:   'stdout' | 'stderr' | undefined
    /** Set when the process could not be started. */
    readonly error:      Error | undefined
    /** When (performance.now()) the end of the answer's line arrived, if it did. */
    readonly answeredAt: number | undefined
    /** Answered when the end of the hand-off line arrived, before the helper closed its pipes. */
    readonly complete:   boolean
}

/** How many line ends (`\n`) `chunk` holds. */
function lineEnds(chunk: Buffer): number {
    let count = 0;
    for(let at = chunk.indexOf(0x0A); at !== -1; at = chunk.indexOf(0x0A, at + 1)) {
        count++;
    }
    return count;
}

/** One of the helper's output streams, collected up to a byte limit. */
class BoundedStream {
    private readonly chunks: Buffer[] = [];
    private bytes = 0;

    constructor(private readonly limit: number) {}

    /**
     * Keep `chunk`; false once the stream goes past its limit, keeping only the part of the
     * chunk within it (so that a whole first line before it is still read). What arrives after
     * that is never read: the run is answered at the overflow.
     */
    add(chunk: Buffer): boolean {
        const room = this.limit - this.bytes;
        this.bytes += chunk.length;
        if(this.bytes > this.limit) {
            this.chunks.push(chunk.subarray(0, room));
            return false;
        }
        this.chunks.push(chunk);
        return true;
    }

    text(): string {
        return Buffer.concat(this.chunks).toString('utf8');
    }
}

/** The time limits of a helper run: the whole run's, and how long the hand-off line may take after the answer's. */
interface HelperLimits {
    readonly timeoutMs: number
    readonly handOffMs: number
    readonly maxBytes:  { readonly stdout: number, readonly stderr: number }
}

/**
 * Start the helper and collect its output. At `timeoutMs`, at `handOffMs` after the
 * end of the answer's line (the first `\n` on stdout), or when a stream goes past its
 * limit, it is killed with SIGKILL, its streams are destroyed and the exit is
 * answered at once, without waiting for `close`: a process that keeps the pipes open
 * (the grandchild of a wrapper script given as `bun.bunPath`) cannot hold the answer
 * back. For the same reason, once the hand-off line's end (the second `\n`) is in, the
 * exit is answered at once: the helper has printed all it has to say. It is not signalled
 * then (a wrapper script given as `bun.bunPath` may still have cleanup to do as it exits,
 * such as removing a lock), only let go: the timers are cleared, what it prints later is
 * dropped, and the process and its streams are unreferenced, so that neither keeps this
 * process's event loop alive while the process ends by itself. Never rejects.
 */
function runHelper(bunPath: string, args: readonly string[], cwd: string, limits: HelperLimits): Promise<HelperExit> {
    const env: Record<string, string | undefined> = { ...process.env };
    for(const name of PRELOADING_ENV) {
        delete env[name];
    }
    const { timeoutMs, handOffMs, maxBytes } = limits;
    return new Promise((resolve) => {
        const streams = { stdout: new BoundedStream(maxBytes.stdout), stderr: new BoundedStream(maxBytes.stderr) };
        let timedOut = false;
        let cut = false;
        let overflow: HelperExit['overflow'];
        let error: Error | undefined;
        let answeredAt: number | undefined;
        let complete = false;
        let newlines = 0;
        let handOffTimer: ReturnType<typeof setTimeout> | undefined;
        // The first call settles the promise; a later one (the close after an abandoned run) changes nothing, and no output is read after it.
        let answered = false;
        const ended = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
            answered = true;
            clearTimeout(handOffTimer);
            resolve({ stdout: streams.stdout.text(), stderr: streams.stderr.text(), exitCode, signal, timedOut, cut, overflow, error, answeredAt, complete });
        };
        let child: ReturnType<typeof spawn>;
        try {
            child = spawn(bunPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
        } catch (spawnError) {
            // spawn() throws synchronously on some arguments (an empty or invalid command, a NUL byte); that is a launch failure too.
            error = spawnError instanceof Error ? spawnError : new Error(String(spawnError));
            ended(null, null);
            return;
        }
        /** Kill the helper, stop reading its output, and answer now. */
        const abandon = (): void => {
            child.kill('SIGKILL');
            child.stdout?.destroy();
            child.stderr?.destroy();
            ended(null, null);
        };
        /** Answer now and let the helper end by itself: no signal, and nothing of it holds the event loop (its later output is dropped by collect). */
        const release = (): void => {
            child.unref();
            for(const stream of [child.stdout, child.stderr]) {
                // A piped stream of a child process is a socket, in node and in bun.
                (stream as Socket | null)?.unref();
            }
            ended(null, null);
        };
        const timer = setTimeout(() => {
            timedOut = true;
            abandon();
        }, timeoutMs);
        const cutHandOffs = (): void => {
            cut = true;
            clearTimeout(timer);
            abandon();
        };
        const collect = (name: 'stdout' | 'stderr') => (chunk: Buffer): void => {
            if(answered) {
                return;
            }
            const kept = streams[name].add(chunk);
            if(name === 'stdout') {
                newlines += lineEnds(chunk);
            }
            if(newlines > 0 && answeredAt === undefined) {
                // The answer is in: the hand-off line gets its own, short, time.
                answeredAt = performance.now();
                handOffTimer = setTimeout(cutHandOffs, handOffMs);
            }
            if(!kept) {
                overflow = name;
                clearTimeout(timer);
                abandon();
            } else if(newlines >= 2) {
                // Both lines are in: answer now, whether or not the pipes close (a wrapper's grandchild may hold them
                // open). The helper has nothing left to say, and is let go rather than killed.
                complete = true;
                clearTimeout(timer);
                release();
            }
        };
        child.stdout?.on('data', collect('stdout'));
        child.stderr?.on('data', collect('stderr'));
        child.on('error', (spawnError: Error) => {
            error = spawnError;
        });
        child.on('close', (exitCode: number | null, signal: NodeJS.Signals | null) => {
            clearTimeout(timer);
            ended(exitCode, signal);
        });
    });
}

/** Why a helper run did not end well, or undefined when it exited 0 in time. */
function helperFailure(exit: HelperExit, limits: HelperLimits): string | undefined {
    if(exit.error !== undefined) {
        return `the scan helper could not be started (${exit.error.message})`;
    }
    if(exit.overflow !== undefined) {
        return `the scan helper printed more than ${limits.maxBytes[exit.overflow]} bytes on ${exit.overflow}`;
    }
    if(exit.timedOut) {
        return `the scan helper did not finish within ${limits.timeoutMs} ms`;
    }
    if(exit.cut) {
        return `the scan helper did not finish them within ${limits.handOffMs} ms of its answer`;
    }
    // Both lines are in: whatever the process does next, it has said all it has to say.
    if(!exit.complete && exit.exitCode !== 0) {
        const how = exit.exitCode === null ? `was ended by ${exit.signal}` : `exited with code ${exit.exitCode}`;
        const said = exit.stderr.trim().slice(0, STDERR_EXCERPT_CHARS);
        return said === '' ? `the scan helper ${how}` : `the scan helper ${how}: ${said}`;
    }
    return undefined;
}

/**
 * Run the import scan over `input` and return what it answered.
 *
 * Writes the input (with the hand-off budget, {@link HAND_OFF_BUDGET} unless `input`
 * has its own) and an empty bunfig into `launch.workDir` under names unique to this
 * launch (both removed again afterwards), starts `bun --no-macros --no-install
 * --config=<empty file> <script> <input file>` there, and reads its stdout: the
 * answer's line, then the hand-off line, which gets the budget's wall time and
 * {@link HAND_OFF_GRACE_MS} after the answer's. Once the answer's line is in,
 * nothing that happens to the hand-off line (a time limit, an overflow, a crash, a
 * line that cannot be used) changes the answer: H is then empty, with a note
 * ({@link parseImportScanOutput}). A relative `bunPath` names the executable the test
 * child would start ({@link resolveBunExecutable}). Never rejects: every other
 * failure is a `dynamic` result with the failure as its reason (see
 * {@link ImportScanReport}).
 */
export async function runImportScan(input: ImportScanInput, launch: ImportScanLaunch): Promise<ImportScanReport> {
    const started = performance.now();
    const scanInput: ImportScanInput = { ...input, handOffBudget: input.handOffBudget ?? HAND_OFF_BUDGET };
    const limits: HelperLimits = {
        timeoutMs: launch.timeoutMs ?? IMPORT_SCAN_TIMEOUT_MS,
        handOffMs: scanInput.handOffBudget!.wallMs + HAND_OFF_GRACE_MS,
        maxBytes:  launch.maxBytes ?? scanOutputLimits(scanInput),
    };
    const scriptPath = launch.scriptPath ?? resolveImportScanScript(path.dirname(fileURLToPath(import.meta.url)));
    // Unique per launch: two scans of one worker process in one run directory must not share their files.
    const stem = path.join(launch.workDir, `import-scan-${process.pid}-${randomBytes(8).toString('hex')}`);
    const inputFile = `${stem}.json`;
    const configFile = `${stem}.bunfig.toml`;
    const report = (result: ImportScanResult, failure: string | null, answeredAt?: number): ImportScanReport => {
        const ended = performance.now();
        return { result, failure, wallMs: ended - started, answerMs: (answeredAt ?? ended) - started };
    };
    const fail = (failure: string): ImportScanReport => report(failedScanResult(failure), failure);
    try {
        try {
            await ensurePrivateDir(launch.workDir);
            await writePrivateFile(inputFile, JSON.stringify(scanInput));
            await writePrivateFile(configFile, '');
        } catch (error) {
            return fail(`the scan's input could not be written (${(error as Error).message})`);
        }
        const bunPath = resolveBunExecutable(launch.bunPath, process.cwd());
        const exit = await runHelper(bunPath, ['--no-macros', '--no-install', `--config=${configFile}`, scriptPath, inputFile], launch.workDir, limits);
        const failure = helperFailure(exit, limits);
        // The answer's line is in once stdout has a newline (a process that could not be started printed nothing).
        const answered = exit.stdout.includes('\n');
        if(failure !== undefined && !answered) {
            return fail(failure);
        }
        const parsed = parseImportScanOutput(exit.stdout, input, failure);
        return 'problem' in parsed ? fail(`the scan helper's answer cannot be used: ${parsed.problem}`) : report(parsed.result, null, exit.answeredAt);
    } finally {
        // Leftovers in the private directory are harmless and are removed with it; a failed removal (or a file that was never written) must not reject.
        // ast-grep-ignore: no-silent-catch-undefined -- must not reject (see above)
        await Promise.all([inputFile, configFile].map(file => rm(file).catch(() => undefined)));
    }
}
