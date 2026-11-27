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
 * Anything that goes wrong (the files cannot be written, bun cannot be started,
 * the helper fails, times out, prints too much or prints something that is not a
 * valid result) gives a `dynamic` result whose reason says what happened: the
 * runner then observes a run instead of trusting a scan it does not have.
 */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensurePrivateDir, writePrivateFile } from '../utils/private-temp-dir.js';
import type { ImportScanInput, ImportScanResult } from './dry-run-plan.js';

/** How long the helper may run before it is killed and the answer is `dynamic` (the design's cap). It takes tens of milliseconds on real projects. */
export const IMPORT_SCAN_TIMEOUT_MS = 5000;

/** How much of the helper's stderr a failure reason quotes. */
const STDERR_EXCERPT_CHARS = 2000;

/** The most the runner reads of the helper's stderr: it prints one short message, and only when it fails. */
export const IMPORT_SCAN_STDERR_LIMIT_BYTES = 64 * 1024;

/** Room in the stdout limit for the result's fields other than its file lists (reasons, notes, counts). */
const STDOUT_BASE_BYTES = 1024 * 1024;

/**
 * The most the runner reads of each of the helper's streams for `input`. A valid
 * result lists each file of E at most once, each as a JSON string (at most six
 * bytes per character of the path, for escapes), so stdout is bounded by the size
 * of E plus room for the reasons and notes.
 */
export function scanOutputLimits(input: ImportScanInput): { readonly stdout: number, readonly stderr: number } {
    const eagerBytes = input.eager.reduce((sum, file) => sum + Buffer.byteLength(file) + 3, 0);
    return { stdout: STDOUT_BASE_BYTES + (6 * eagerBytes), stderr: IMPORT_SCAN_STDERR_LIMIT_BYTES };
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
    readonly result:  ImportScanResult
    /** Why the helper's answer could not be used, or null when it could. The runner logs a failure at info, a result at debug. */
    readonly failure: string | null
    /** Monotonic wall time of the launch in milliseconds, from writing the input to reading the answer. */
    readonly wallMs:  number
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
    return { answer: 'dynamic', mandatory: [], named: [], reasons: [reason], notes: [], scannedFiles: 0, elapsedMs: 0 };
}

const isStringArray = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === 'string');

/**
 * Read the helper's stdout as an {@link ImportScanResult}, checking every field:
 * the answer is one of the three, the file lists hold only strings of E (they
 * are returned in E's order), the reasons and notes are strings, the counts are
 * non-negative numbers.
 *
 * @returns the result, or a description of what is wrong with the output
 */
export function parseImportScanOutput(stdout: string, eagerList: readonly string[]): { readonly result: ImportScanResult } | { readonly problem: string } {
    let value: unknown;
    try {
        value = JSON.parse(stdout);
    } catch (error) {
        return { problem: `its output is not JSON (${(error as Error).message})` };
    }
    if(typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { problem: 'its output is not a JSON object' };
    }
    const output = value as Partial<Record<keyof ImportScanResult, unknown>>;
    const problem = outputProblem(output, new Set(eagerList));
    if(problem !== undefined) {
        return { problem };
    }
    const { answer, mandatory, named, reasons, notes, scannedFiles, elapsedMs } = output as ImportScanResult;
    const mandatorySet = new Set(mandatory);
    const namedSet = new Set(named);
    return {
        result: {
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

/** What is wrong with the fields of a parsed helper output, or undefined when they are all as {@link ImportScanResult} declares. */
function outputProblem(output: Partial<Record<keyof ImportScanResult, unknown>>, eager: ReadonlySet<string>): string | undefined {
    if(output.answer !== 'full' && output.answer !== 'static' && output.answer !== 'dynamic') {
        return `its answer ${JSON.stringify(output.answer)} is not full, static or dynamic`;
    }
    for(const name of ['mandatory', 'named'] as const) {
        const list = output[name];
        if(!isStringArray(list) || !list.every(file => eager.has(file))) {
            return `its ${name} list is not a list of files of the eager list`;
        }
    }
    for(const name of ['reasons', 'notes'] as const) {
        if(!isStringArray(output[name])) {
            return `its ${name} are not a list of strings`;
        }
    }
    for(const name of ['scannedFiles', 'elapsedMs'] as const) {
        const value = output[name];
        if(typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            return `its ${name} is not a non-negative number`;
        }
    }
    return undefined;
}

/** How the helper process ended. */
interface HelperExit {
    readonly stdout:   string
    readonly stderr:   string
    readonly exitCode: number | null
    readonly signal:   NodeJS.Signals | null
    readonly timedOut: boolean
    /** The stream that went past its limit (the helper was then killed), if one did. */
    readonly overflow: 'stdout' | 'stderr' | undefined
    /** Set when the process could not be started. */
    readonly error:    Error | undefined
}

/** One of the helper's output streams, collected up to a byte limit. */
class BoundedStream {
    private readonly chunks: Buffer[] = [];
    private bytes = 0;

    constructor(private readonly limit: number) {}

    /** Keep `chunk`; false (and nothing kept) once the stream would go past its limit. */
    add(chunk: Buffer): boolean {
        this.bytes += chunk.length;
        if(this.bytes > this.limit) {
            return false;
        }
        this.chunks.push(chunk);
        return true;
    }

    text(): string {
        return Buffer.concat(this.chunks).toString('utf8');
    }
}

/**
 * Start the helper and collect its output. At `timeoutMs`, or when a stream goes
 * past its limit, it is killed with SIGKILL, its streams are destroyed and the
 * exit is answered at once, without waiting for `close`: a process that keeps the
 * pipes open (the grandchild of a wrapper script given as `bun.bunPath`) cannot
 * hold the answer back. Never rejects.
 */
function runHelper(bunPath: string, args: readonly string[], cwd: string, timeoutMs: number, maxBytes: { readonly stdout: number, readonly stderr: number }): Promise<HelperExit> {
    const env: Record<string, string | undefined> = { ...process.env };
    for(const name of PRELOADING_ENV) {
        delete env[name];
    }
    return new Promise((resolve) => {
        const streams = { stdout: new BoundedStream(maxBytes.stdout), stderr: new BoundedStream(maxBytes.stderr) };
        let timedOut = false;
        let overflow: HelperExit['overflow'];
        let error: Error | undefined;
        // The first call settles the promise; a later one (the close after an abandoned run) changes nothing.
        const ended = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
            resolve({ stdout: streams.stdout.text(), stderr: streams.stderr.text(), exitCode, signal, timedOut, overflow, error });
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
        const timer = setTimeout(() => {
            timedOut = true;
            abandon();
        }, timeoutMs);
        const collect = (name: 'stdout' | 'stderr') => (chunk: Buffer): void => {
            if(!streams[name].add(chunk) && overflow === undefined) {
                overflow = name;
                clearTimeout(timer);
                abandon();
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

/** Why a helper run gave no answer, or undefined when it exited 0 in time. */
function helperFailure(exit: HelperExit, timeoutMs: number, maxBytes: { readonly stdout: number, readonly stderr: number }): string | undefined {
    if(exit.error !== undefined) {
        return `the scan helper could not be started (${exit.error.message})`;
    }
    if(exit.overflow !== undefined) {
        return `the scan helper printed more than ${maxBytes[exit.overflow]} bytes on ${exit.overflow}`;
    }
    if(exit.timedOut) {
        return `the scan helper did not finish within ${timeoutMs} ms`;
    }
    if(exit.exitCode !== 0) {
        const how = exit.exitCode === null ? `was ended by ${exit.signal}` : `exited with code ${exit.exitCode}`;
        const said = exit.stderr.trim().slice(0, STDERR_EXCERPT_CHARS);
        return said === '' ? `the scan helper ${how}` : `the scan helper ${how}: ${said}`;
    }
    return undefined;
}

/**
 * Run the import scan over `input` and return what it answered.
 *
 * Writes the input and an empty bunfig into `launch.workDir` under names unique
 * to this launch (both removed again afterwards), starts `bun --no-macros
 * --no-install --config=<empty file> <script> <input file>` there, and reads its
 * stdout. A relative `bunPath` names the executable the test child would start
 * ({@link resolveBunExecutable}). Never rejects: every failure is a `dynamic`
 * result with the failure as its reason (see {@link ImportScanReport}).
 */
export async function runImportScan(input: ImportScanInput, launch: ImportScanLaunch): Promise<ImportScanReport> {
    const started = performance.now();
    const timeoutMs = launch.timeoutMs ?? IMPORT_SCAN_TIMEOUT_MS;
    const maxBytes = launch.maxBytes ?? scanOutputLimits(input);
    const scriptPath = launch.scriptPath ?? resolveImportScanScript(path.dirname(fileURLToPath(import.meta.url)));
    // Unique per launch: two scans of one worker process in one run directory must not share their files.
    const stem = path.join(launch.workDir, `import-scan-${process.pid}-${randomBytes(8).toString('hex')}`);
    const inputFile = `${stem}.json`;
    const configFile = `${stem}.bunfig.toml`;
    const report = (result: ImportScanResult, failure: string | null): ImportScanReport => ({ result, failure, wallMs: performance.now() - started });
    const fail = (failure: string): ImportScanReport => report(failedScanResult(failure), failure);
    try {
        try {
            await ensurePrivateDir(launch.workDir);
            await writePrivateFile(inputFile, JSON.stringify(input));
            await writePrivateFile(configFile, '');
        } catch (error) {
            return fail(`the scan's input could not be written (${(error as Error).message})`);
        }
        const bunPath = resolveBunExecutable(launch.bunPath, process.cwd());
        const exit = await runHelper(bunPath, ['--no-macros', '--no-install', `--config=${configFile}`, scriptPath, inputFile], launch.workDir, timeoutMs, maxBytes);
        const failure = helperFailure(exit, timeoutMs, maxBytes);
        if(failure !== undefined) {
            return fail(failure);
        }
        const parsed = parseImportScanOutput(exit.stdout, input.eager);
        return 'problem' in parsed ? fail(`the scan helper's answer cannot be used: ${parsed.problem}`) : report(parsed.result, null);
    } finally {
        // Leftovers in the private directory are harmless and are removed with it; a failed removal (or a file that was never written) must not reject.
        await Promise.all([inputFile, configFile].map(file => rm(file).catch(() => undefined)));
    }
}
