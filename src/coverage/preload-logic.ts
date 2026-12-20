/**
 * Testable logic extracted from coverage-preload.ts
 *
 * This file contains pure functions that can be tested independently
 * of the runtime environment. The actual preload script imports and
 * uses these functions.
 */

import { appendFileSync, closeSync, constants, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { MutantCoverage } from '@stryker-mutator/api/core';
import type { CandidateObservation, DiscoveryRecord, DryRunPlan, EagerImportFailure, ObservationRecord } from './dry-run-plan.js';
import { captureStack, installLoadSensors, type LoadSensors, type SensorReport } from './load-sensors.js';
import type { CoverageFileData, LateHitEntry } from './types.js';

// Re-exported so the coverage-preload template — which imports everything it
// needs from this module via the `__PRELOAD_LOGIC_PATH__` placeholder — can
// reference the type without a second relative import that wouldn't resolve
// correctly once the template is copied to its temp-dir location.
export type { LateHitEntry } from './types.js';
export type { DryRunPlan } from './dry-run-plan.js';
// The load sensors live in a module of their own (dependencies injected, unit-tested
// with stand-ins); the template reaches them through this module (startLoadSensors),
// so the prebuilt bundle inlines them with the rest of the logic.
export type { LoadSensors, SensorReport } from './load-sensors.js';

/** The `Error` constructor as it was when the preload loaded: the load sensors take stacks through it, and a suite may replace the global. */
const PreloadError = Error;

/**
 * The node:fs functions the preload calls, captured when this module loads,
 * which is before any test file runs.
 *
 * The preload runs inside the suite's own process, and test suites spy on
 * node:fs (`spyOn(fs, 'appendFileSync')`). Called through the live ESM import
 * binding, a spy a test leaves installed would swallow the coverage write in
 * the preload's final afterAll, with no error — the dry run would then find no
 * coverage file. Calls go through this object instead; this module's own
 * tests spy on it, not on node:fs.
 *
 * They are captured here even though a mutant run rarely writes: loading
 * node:fs costs each `bun test` child about 2 ms (bun 1.4.2), but looking it up
 * only when writing (`require`, `process.getBuiltinModule`) would return the
 * module object a spy on node:fs's default export patches, and would lose the
 * hit-limit sentinel to such a spy.
 */
export const preloadFs = { appendFileSync, closeSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeSync };

/**
 * The `__stryker__` global shared with Stryker-instrumented code. Field names
 * are the instrumenter's (INSTRUMENTER_CONSTANTS in @stryker-mutator/api/core).
 */
export interface StrykerNamespace {
    mutantCoverage?: MutantCoverage
    currentTestId?:  string
    activeMutant?:   string
    /** Hits of the active mutant so far; the instrumenter only counts (and limits) while this is defined. */
    hitCount?:       number
    /** The instrumenter throws once {@link hitCount} exceeds this. */
    hitLimit?:       number
}

// ============================================================================
// Configuration
// ============================================================================

export interface PreloadConfig {
    syncPort?:      string
    /** The token the runner's sync server expects in the path, see {@link awaitRunnerReady}. */
    syncToken?:     string
    coverageFile?:  string
    activeMutant?:  string
    /** Stryker's hit limit for the active mutant (mutant runs only), see {@link installHitLimit}. */
    hitLimit?:      number
    /** This run's secret for signing the hit-limit sentinel, see {@link formatHitLimitSentinel}. */
    hitLimitToken?: string
    /** Write only the test keys to the coverage file, no hit (see {@link COVERAGE_KEYS_ONLY_ENV}). */
    keysOnly?:      boolean
}

/**
 * Env var set to '1' for a dry run with coverageAnalysis 'off': its coverage file
 * gets only the test keys ({@link testKeysOnly}), which say which test file ran
 * each test, and no hit, since Stryker is given no coverage.
 */
export const COVERAGE_KEYS_ONLY_ENV = '__STRYKER_COVERAGE_KEYS_ONLY__';

/** Env var carrying the per-run token the hit-limit sentinel must include. */
export const HIT_LIMIT_TOKEN_ENV = '__STRYKER_HIT_LIMIT_TOKEN__';

/** Env var carrying the token the dry run's sync server expects in the path the child dials. */
export const SYNC_TOKEN_ENV = '__STRYKER_SYNC_TOKEN__';

export function getPreloadConfig(): PreloadConfig {
    return {
        syncPort:      process.env.__STRYKER_SYNC_PORT__,
        syncToken:     process.env[SYNC_TOKEN_ENV],
        coverageFile:  process.env.__STRYKER_COVERAGE_FILE__,
        activeMutant:  process.env.__STRYKER_ACTIVE_MUTANT__,
        hitLimit:      parseHitLimit(process.env.__STRYKER_HIT_LIMIT__),
        hitLimitToken: process.env[HIT_LIMIT_TOKEN_ENV],
        keysOnly:      process.env[COVERAGE_KEYS_ONLY_ENV] === '1',
    };
}

/**
 * Parse the `__STRYKER_HIT_LIMIT__` value. Stryker computes the limit as 100 ×
 * the mutant's dry-run hit count, so anything other than a positive integer
 * means no usable limit — and no limit is the safe reading: it can only cost
 * time, never misreport a mutant.
 */
export function parseHitLimit(raw: string | undefined): number | undefined {
    const limit = Number(raw);
    return Number.isInteger(limit) && limit > 0 ? limit : undefined;
}

export function shouldCollectCoverage(config: PreloadConfig): boolean {
    return !config.activeMutant && !!config.coverageFile;
}

// ============================================================================
// Dry-run sync: wait for the runner's 'ready'
// ============================================================================

/**
 * The part of the preload's sync WebSocket that {@link waitForSyncReady} uses
 * (bun's browser-style WebSocket).
 */
export interface SyncReadySocket {
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void
    addEventListener(type: 'error', listener: () => void): void
    addEventListener(type: 'close', listener: (event: { code?: number, reason?: string }) => void): void
}

/** How {@link waitForSyncReady} ended: ready, or what went wrong before it. */
export type SyncReadyOutcome = { ready: true } | { ready: false, problem: string };

/**
 * Wait for the runner's 'ready' on the dry run's sync socket.
 *
 * The runner sends 'ready' only once its inspector is connected,
 * `TestReporter.enable` has been answered and its drain handler is
 * registered: from then on it observes every test event. A test that runs
 * before that is invisible to the runner, and its result and per-test coverage
 * are lost or paired with the wrong test. So this wait has no deadline of its
 * own: it ends with 'ready', or with the socket failing or closing first, which
 * the caller must treat as fatal. A runner that never gets ready is not left
 * waiting forever either: the runner bounds its inspector requests and kills
 * the child on failure, and its run timeout covers the child's whole life.
 *
 * Listeners are added synchronously, before the caller yields, so no message
 * can arrive unheard. They stay attached but change nothing once the promise
 * has settled.
 */
export function waitForSyncReady(socket: SyncReadySocket): Promise<SyncReadyOutcome> {
    return new Promise((resolve) => {
        socket.addEventListener('message', (event) => {
            if(event.data === 'ready') {
                resolve({ ready: true });
            }
        });
        socket.addEventListener('error', () => {
            resolve({ ready: false, problem: 'failed with a connection error' });
        });
        socket.addEventListener('close', (event) => {
            const reason = event.reason ? `, reason "${event.reason}"` : '';
            resolve({ ready: false, problem: `closed (code ${event.code ?? 'unknown'}${reason})` });
        });
    });
}

/**
 * The runner's sync server address. Dialled at the literal loopback address
 * the server binds (127.0.0.1), never "localhost", which may resolve to ::1.
 * The child dials it with its run's token appended (see {@link awaitRunnerReady});
 * messages name it without.
 */
function syncAddress(syncPort: string): string {
    return `ws://127.0.0.1:${syncPort}/sync`;
}

/** A sync socket {@link awaitRunnerReady} can wait on and close. */
export type RunnerReadySocket = SyncReadySocket & { close(): void };

/** Dependencies of {@link awaitRunnerReady}. */
export interface RunnerReadyDeps {
    /** The runner's sync port (`__STRYKER_SYNC_PORT__`). */
    syncPort:    string
    /** The runner's sync token (`__STRYKER_SYNC_TOKEN__`), the last segment of the path dialled. */
    syncToken:   string
    /** Keep the socket open after 'ready' (for the drain handshake) and return it; otherwise close it and return null. */
    keepOpen:    boolean
    /** Opens the socket. @default a WebSocket */
    openSocket?: (url: string) => RunnerReadySocket
    /** Ends this process with the message. @default print it on stderr and exit with code 1 */
    fail?:       (message: string) => never
}

/**
 * The whole of the dry-run preload's wait for 'ready': dial the runner's sync
 * server, wait with {@link waitForSyncReady} (no deadline), and end the process
 * through `fail` with {@link formatSyncNotReadyMessage} if the socket cannot be
 * opened, errors, or closes first. The template only calls this, so the
 * no-deadline rule lives in one tested place.
 */
export async function awaitRunnerReady(deps: RunnerReadyDeps): Promise<RunnerReadySocket | null> {
    const openSocket = deps.openSocket ?? ((url: string): RunnerReadySocket => new WebSocket(url));
    const fail = deps.fail ?? ((message: string): never => {
        // eslint-disable-next-line no-console -- the child's stderr is how this reaches the dry run's error
        console.error(message);
        // eslint-disable-next-line n-js/no-process-exit, unicorn/no-process-exit -- running the tests now would silently lose their results and coverage
        process.exit(1);
    });
    let socket: RunnerReadySocket;
    let outcome: SyncReadyOutcome;
    try {
        // The token keeps this child off another run's sync server: once this run's
        // server has closed, the OS can hand its port to a sync server of another
        // run, which would otherwise release this child with its own 'ready'.
        socket = openSocket(`${syncAddress(deps.syncPort)}/${deps.syncToken}`);
        // Listeners are added before this await yields, so no message can arrive unheard.
        outcome = await waitForSyncReady(socket);
    } catch (error) {
        // A WebSocket constructor's error quotes the URL it was given, token and all: the
        // message ends up on stderr and in the dry run's error, so the token is cut out.
        const reason = redactToken(error instanceof Error ? error.message : String(error), deps.syncToken);
        return fail(formatSyncNotReadyMessage(deps.syncPort, `could not be opened (${reason})`));
    }
    if(!outcome.ready) {
        return fail(formatSyncNotReadyMessage(deps.syncPort, outcome.problem));
    }
    if(deps.keepOpen) {
        return socket;
    }
    socket.close();
    return null;
}

/** `text` with every occurrence of the sync token replaced by `[redacted]`. */
function redactToken(text: string, token: string): string {
    return token === '' ? text : text.replaceAll(token, '[redacted]');
}

/**
 * The line the preload prints before exiting when {@link waitForSyncReady}
 * ends without 'ready'. It reaches the user inside the dry run's error, which
 * carries the child's stderr.
 */
export function formatSyncNotReadyMessage(syncPort: string, problem: string): string {
    return [
        `[Stryker] stryker-bun-runner: the dry run's sync connection to the runner (${syncAddress(syncPort)}) ${problem}`,
        'before the runner signalled that it is ready to observe the tests. Exiting without running any test: tests run now',
        'would not be seen by the runner\'s inspector, so their results and per-test coverage would be lost.',
    ].join(' ');
}

// ============================================================================
// The drain handshake's request
// ============================================================================

/**
 * The message the preload sends on the sync socket when its tests are done:
 * `drain-request <n>`, `<n>` being the number of times this preload's
 * beforeEach ran in this evaluation of the preload: once per test attempt,
 * retries included, unless an earlier project preload's beforeEach threw, which
 * makes it smaller on a run that is failing anyway. The runner adds the counts up
 * across evaluations (one per test file under `--isolate`) and answers once it
 * has received every test event they imply. parseDrainRequest in
 * src/utils/sync-server.ts reads it.
 */
export function formatDrainRequest(startedTests: number): string {
    return `drain-request ${startedTests}`;
}

// ============================================================================
// Opt-in preload timings (STRYKER_BUN_PROFILE)
// ============================================================================

/** Env var the runner sets on a profiled dry run's child: the preload then reports its timings (see {@link formatPreloadTimings}). */
export const PRELOAD_TIMINGS_ENV = '__STRYKER_PRELOAD_TIMINGS__';

/** The epoch time in milliseconds, to the sub-millisecond, for the preload's `at.*` timings. */
export function preloadEpochNow(): number {
    return performance.timeOrigin + performance.now();
}

/** Start of the stderr line carrying the preload's timings. */
export const PRELOAD_TIMINGS_PREFIX = '[Stryker Timings] ';

/**
 * The stderr line reporting the preload's timings: epoch milliseconds for
 * points in time (`at.*`), milliseconds for durations (`ms.*`), and sizes
 * (`bytes.*`, counts). It starts with a newline because bun may have just
 * written a partial line.
 */
export function formatPreloadTimings(timings: Record<string, number>): string {
    return `\n${PRELOAD_TIMINGS_PREFIX}${JSON.stringify(timings)}\n`;
}

/** The timings of the last {@link formatPreloadTimings} line in `stderr`, or undefined when it has none (or it is malformed). */
export function readPreloadTimings(stderr: string): Record<string, number> | undefined {
    const start = stderr.lastIndexOf(`\n${PRELOAD_TIMINGS_PREFIX}`);
    if(start === -1) {
        return undefined;
    }
    const jsonStart = start + 1 + PRELOAD_TIMINGS_PREFIX.length;
    const end = stderr.indexOf('\n', jsonStart);
    try {
        const parsed: unknown = JSON.parse(stderr.slice(jsonStart, end === -1 ? stderr.length : end));
        if(typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
            return undefined;
        }
        return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, number] => typeof entry[1] === 'number'));
    } catch{
        return undefined;
    }
}

// ============================================================================
// Stryker Namespace Initialization
// ============================================================================

export function initializeStrykerNamespace(globalObj: Record<string, unknown>): StrykerNamespace {
    const g = globalObj as { __stryker__?: StrykerNamespace, __mutantCoverage__?: MutantCoverage };
    // Stryker disable next-line ObjectLiteral: structure verified by tests; line 61 fallback is only for existing __stryker__ without coverage
    g.__stryker__ ??= { mutantCoverage: { 'static': {}, perTest: {} } };
    const strykerGlobal = g.__stryker__;
    strykerGlobal.mutantCoverage ??= { 'static': {}, perTest: {} };
    g.__mutantCoverage__ = strykerGlobal.mutantCoverage;
    return strykerGlobal;
}

export function setActiveMutant(strykerNamespace: StrykerNamespace, activeMutant: string): void {
    strykerNamespace.activeMutant = activeMutant;
}

// ============================================================================
// Hit limit (Stryker's infinite-loop protection)
// ============================================================================

/**
 * Marker the preload writes on the child's stderr when the active mutant
 * exceeds its hit limit; the runner (bun-test-runner.ts) reads it back and
 * scores the mutant as a Timeout.
 */
export const HIT_LIMIT_SENTINEL = '__STRYKER_HIT_LIMIT_REACHED__';

/**
 * The stderr line reporting `hitCount`. It starts with a newline because bun
 * may have just written a partial line, and the runner only accepts the
 * sentinel at the start of a line.
 *
 * `token` is the random secret the runner generated for this run and passed in
 * {@link HIT_LIMIT_TOKEN_ENV}. The runner only accepts a sentinel carrying it, so
 * test output that happens to print a sentinel-shaped line cannot turn a
 * surviving mutant into a Timeout.
 */
export function formatHitLimitSentinel(token: string, hitCount: number): string {
    return `\n${HIT_LIMIT_SENTINEL} ${token} ${hitCount}\n`;
}

/**
 * Arm the instrumenter's hit limit for this (single-mutant) process.
 *
 * Instrumented code calls `stryMutAct_9fa48(id)` at every mutant switch; for
 * the active mutant it does `if (ns.hitCount !== void 0 && ++ns.hitCount >
 * ns.hitLimit) throw new Error('Stryker: Hit count limit reached (…)')`. So
 * setting `hitCount = 0` and `hitLimit` here is all it takes for a mutant that
 * loops forever to throw out of its loop within ~100 × its dry-run hits instead
 * of spinning until the runner's timeout.
 *
 * The thrown error alone is not enough for the runner: the test may catch it,
 * and a failing test would otherwise be scored Killed. So the runner also needs
 * the count, and it needs it even though, under `--bail`, bun exits on the
 * first failure without running afterAll hooks or process 'exit' handlers
 * (verified with bun 1.4.2). `hitCount` is therefore an accessor whose setter
 * reports the first hit past the limit synchronously, from inside the
 * instrumenter's own `++ns.hitCount`, before the error is even thrown.
 *
 * The same setter carries the mutant-run witness (see {@link setUpWitness}):
 * `onFirstHit` runs once, synchronously, at the first execution of the active
 * mutant. A run that has a witness but no hit limit is armed with an infinite
 * limit, which counts and never throws.
 *
 * @param token - This run's sentinel token, see {@link formatHitLimitSentinel}.
 * @param report - Receives {@link formatHitLimitSentinel}'s line once; defaults
 *   to a synchronous write to fd 2, which nothing in bun buffers or drops.
 * @param onFirstHit - Called once, at the first hit; what it throws is swallowed, never thrown into the mutated code.
 */
export function installHitLimit(
    strykerNamespace: StrykerNamespace,
    hitLimit: number,
    token: string,
    report: (line: string) => void = (line) => {
        // eslint-disable-next-line n/no-sync -- must reach stderr before bun's bail exit, which runs no async work
        preloadFs.writeSync(2, line);
    },
    onFirstHit?: () => void
): void {
    let hitCount = 0;
    let reported = false;
    let firstHitSeen = onFirstHit === undefined;
    strykerNamespace.hitLimit = hitLimit;
    Object.defineProperty(strykerNamespace, 'hitCount', {
        configurable: true,
        enumerable:   true,
        get:          () => hitCount,
        set:          (value: number) => {
            hitCount = value;
            if(!firstHitSeen) {
                firstHitSeen = true;
                try {
                    onFirstHit?.();
                } catch{
                    // The witness must never fail the mutated code that triggered it.
                }
            }
            if(!reported && hitCount > hitLimit) {
                reported = true;
                report(formatHitLimitSentinel(token, hitCount));
            }
        },
    });
}

// ============================================================================
// Coverage Data Formatting
// ============================================================================

// Runtime coverage objects come from globalThis.__stryker__ and may have
// partially-initialised fields (perTest/static may be missing even though
// the MutantCoverage type declares them as required).  Widen the parameter
// type here so TypeScript treats the guards below as necessary.
interface PartialMutantCoverage {
    'static'?: MutantCoverage['static']
    perTest?:  MutantCoverage['perTest']
}

/**
 * Detects cross-test async coverage bleed: mutant coverage recorded in a gap
 * window, the span between one test's afterEach ({@link open}) and the next
 * test's beforeEach ({@link close}), while no test is running.
 *
 * The instrumenter records a hit made while no test is running into
 * `mutantCoverage.static`, reading that property afresh on every hit
 * (`var c = cov.static` in Stryker's `stryCov_9fa48`). So for the gap the
 * tracker installs an empty bucket in its place, and when the gap closes it
 * puts the real bucket back, adds the gap's hits to it and reports which
 * mutants were hit. Every hit lands in the real static bucket with its count,
 * exactly as without the tracker; the work per test is proportional to the
 * hits made in the gap, not to the size of the static bucket (a snapshot and
 * diff of the whole bucket per test cost the dry run about 170 ms on a
 * 2,000-test suite).
 *
 * A mutant hit again in a later gap is reported again: each gap starts empty.
 *
 * The swap is only safe under two conditions:
 *
 * 1. The coverage is read (written out) only with no gap open: while one is,
 *    `mutantCoverage.static` is the gap bucket, not the real one. So
 *    {@link serializeCoverageData} takes the tracker and closes any open gap first.
 * 2. Nothing may hold the gap bucket past {@link close} and write to it later:
 *    hits made to it after the close are lost. The instrumenter never holds it
 *    (it reads `cov.static` on every hit); code that grabs
 *    `__stryker__.mutantCoverage.static` itself and keeps it would.
 */
export class StaticGapTracker {
    /** The real static bucket while a gap bucket is installed in its place. */
    private held: Record<string, number> | undefined;

    constructor(private readonly coverage: { 'static': Record<string, number> }) {}

    /** A test ended: route static hits into a fresh gap bucket until {@link close}. */
    public open(): void {
        this.close();
        this.held = this.coverage.static;
        this.coverage.static = {};
    }

    /**
     * End the gap, if one is open: put the real static bucket back with the gap's
     * hits added to it.
     *
     * @returns The ids of the mutants hit during the gap; [] when none were or no gap was open.
     */
    public close(): string[] {
        const held = this.held;
        if(held === undefined) {
            return [];
        }
        const gap = this.coverage.static;
        this.coverage.static = held;
        this.held = undefined;
        const ids = Object.keys(gap);
        for(const id of ids) {
            held[id] = (held[id] ?? 0) + gap[id];
        }
        return ids;
    }
}

/**
 * The coverage file's line (without its newline) for `mutantCoverage` and the
 * bleed observations: `{"perTest":…,"static":…}`, plus `"lateHits"` when
 * there are any. Hit counts are kept, not just the covered ids: Stryker sums
 * them per mutant to size each mutant run's hitLimit (100 × dry-run hits).
 *
 * Serialised straight from the live objects, with no copy: the string is the
 * snapshot, so hits recorded afterwards cannot change it. (Copying every
 * per-test record first cost about 30 ms on a 2,000-test suite.)
 *
 * `gapTracker`, when given, is the tracker swapping `mutantCoverage.static`:
 * any gap it has open is closed first, so the real static bucket is written.
 */
export function serializeCoverageData(
    mutantCoverage: PartialMutantCoverage | undefined,
    lateHits: readonly LateHitEntry[] = [],
    gapTracker?: StaticGapTracker
): string {
    // An open gap has the gap bucket in place of the static one: put the real one
    // back, with the gap's hits, before reading it (see StaticGapTracker).
    gapTracker?.close();
    const data: CoverageFileData = {
        perTest:  mutantCoverage?.perTest ?? {},
        'static': mutantCoverage?.static ?? {},
        ...(lateHits.length > 0 ? { lateHits: lateHits as LateHitEntry[] } : {}),
    };
    return JSON.stringify(data);
}

/**
 * The test keys of `mutantCoverage` without a single hit: every perTest key, in
 * the order the tests started, with an empty record, and an empty static bucket.
 * A dry run with coverageAnalysis 'off' (see {@link COVERAGE_KEYS_ONLY_ENV})
 * writes this in place of the coverage: the runner pairs each key with a test
 * start to learn which test file ran each test, and uses no hit.
 */
export function testKeysOnly(mutantCoverage: PartialMutantCoverage | undefined): CoverageFileData {
    const perTest: Record<string, Record<string, number>> = {};
    for(const key of Object.keys(mutantCoverage?.perTest ?? {})) {
        perTest[key] = {};
    }
    return { perTest, 'static': {} };
}

// ============================================================================
// File Writing
// ============================================================================

/** Append (one line per test file of the run), creating if absent, and never through a symlink planted at the path (O_NOFOLLOW fails with ELOOP). */
// eslint-disable-next-line no-bitwise -- open(2) flags are a bitmask
const COVERAGE_APPEND_FLAGS = constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW;

/**
 * Append `data` as one line: a string is taken as already serialised (see {@link serializeCoverageData}).
 * Synchronous: it runs in an afterAll hook, and the write must complete before the process exits.
 */
export function writeCoverageToFile(coverageFile: string, data: CoverageFileData | string): void {
    const line = typeof data === 'string' ? data : JSON.stringify(data);
    // mode applies only when the open creates the file: owner-only, like everything else in the runner's private temp dir.
    // eslint-disable-next-line n/no-sync -- must complete before the process exits (see above)
    const fd = preloadFs.openSync(coverageFile, COVERAGE_APPEND_FLAGS, 0o600);
    try {
        // eslint-disable-next-line n/no-sync -- must complete before the process exits (see above)
        preloadFs.appendFileSync(fd, `${line}\n`, 'utf8');
    } finally {
        // eslint-disable-next-line n/no-sync -- must complete before the process exits (see above)
        preloadFs.closeSync(fd);
    }
}

// ============================================================================
// The dry-run plan
// ============================================================================

/**
 * Env var naming the dry-run plan file ({@link DryRunPlan}) of a dry-run child.
 * The preload reads it before any test and removes it from `process.env`, so a
 * run of this runner inside the tests never sees it. Unset in mutant runs: the
 * preload then imports nothing and installs no sensors.
 */
export const DRY_RUN_PLAN_ENV = '__STRYKER_DRY_RUN_PLAN__';

/** The fields of a {@link DryRunPlan}; a plan file with any other is refused. */
const PLAN_FIELDS = new Set(['mode', 'eager', 'candidates', 'recordFile', 'nonce']);

/** Whether `value` is a list of paths: an array of non-empty strings. */
function isPathList(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(entry => typeof entry === 'string' && entry !== '');
}

/** Whether `value` is null or a non-empty string. */
function isNullOrText(value: unknown): value is string | null {
    return value === null || (typeof value === 'string' && value !== '');
}

/** The first field of `plan` that is missing or of the wrong type, as a problem, or undefined when every field is right. */
function planFieldProblem(plan: Record<string, unknown>): string | undefined {
    const unexpected = Object.keys(plan).find(key => !PLAN_FIELDS.has(key));
    if(unexpected !== undefined) {
        return `unexpected field ${JSON.stringify(unexpected)}`;
    }
    if(plan.mode !== 'publish' && plan.mode !== 'discover') {
        return 'mode is neither "publish" nor "discover"';
    }
    if(!isPathList(plan.eager)) {
        return 'eager is not an array of paths';
    }
    if(plan.candidates !== null && !isPathList(plan.candidates)) {
        return 'candidates is neither null nor an array of paths';
    }
    if(!isNullOrText(plan.recordFile)) {
        return 'recordFile is neither null nor a path';
    }
    if(!isNullOrText(plan.nonce)) {
        return 'nonce is neither null nor a non-empty string';
    }
    return undefined;
}

/** The first combination of fields the runner never writes, as a problem, or undefined. */
function planCombinationProblem(plan: DryRunPlan): string | undefined {
    if(plan.mode === 'discover') {
        if(plan.eager.length > 0) {
            return 'a discover plan imports nothing first, but eager is not empty';
        }
        if(plan.candidates === null || plan.recordFile === null || plan.nonce === null) {
            return 'a discover plan needs candidates, a recordFile and a nonce';
        }
    }
    if((plan.recordFile === null) !== (plan.nonce === null)) {
        return 'a plan carries a nonce exactly when it has a recordFile';
    }
    if(plan.candidates !== null && plan.recordFile === null) {
        return 'candidates are watched, but there is no recordFile to report on';
    }
    return undefined;
}

/** The first thing wrong with `value` as a {@link DryRunPlan}, or undefined when it is one. */
function planProblem(value: unknown): string | undefined {
    if(typeof value !== 'object' || value === null || Array.isArray(value)) {
        return 'not a JSON object';
    }
    return planFieldProblem(value as Record<string, unknown>) ?? planCombinationProblem(value as DryRunPlan);
}

/**
 * Read and check the dry-run plan at `file`.
 *
 * Throws, with the problem as the error's message, when the file cannot be read
 * or is not exactly a {@link DryRunPlan}: every field present with its type, no
 * other field, and the combinations the runner writes (a `discover` plan
 * imports nothing first and has candidates, a record file and a nonce; a plan
 * has a nonce exactly when it has a record file; watched candidates need a
 * record file). The
 * preload then stops with {@link formatDryRunPlanMessage}: running the tests
 * with nothing imported first because the plan was unreadable would publish
 * coverage the runner did not ask for.
 *
 * @param read - Reads the file as UTF-8; defaults to the preload's captured `readFileSync`
 */
// eslint-disable-next-line n/no-sync -- read at the preload's top level, before any test, through the captured primitive
export function readDryRunPlan(file: string, read: (file: string) => string = planFile => preloadFs.readFileSync(planFile, 'utf8')): DryRunPlan {
    let text: string;
    try {
        text = read(file);
    } catch (error) {
        throw new Error(describeError(error), { cause: error });
    }
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new Error('not valid JSON', { cause: error });
    }
    const problem = planProblem(value);
    if(problem !== undefined) {
        throw new Error(problem);
    }
    return value as DryRunPlan;
}

/** The line the preload prints on stderr before exiting non-zero when {@link readDryRunPlan} refused the plan (M-plan). */
export function formatDryRunPlanMessage(file: string, problem: string): string {
    return `[Stryker] Cannot read the dry-run plan ${file} (${problem}); stopping instead of running the tests with nothing imported first.`;
}

// ============================================================================
// The load sensors and the dry run's records
// ============================================================================

/** `require.cache`, the module cache bun keeps for ES modules and CommonJS alike. Only ever probed with `key in cache`. */
export function moduleCache(): object {
    return createRequire(import.meta.url).cache;
}

/**
 * Install the load sensors (see load-sensors.ts) on this process for
 * `candidates`, returning the `namespace` from `globalThis.__stryker__`, with the
 * real dependencies: the module cache, the captured `realpathSync`,
 * `Bun.fileURLToPath`, an 8-frame stack through the `Error` captured at load,
 * and `performance.now`. Call it before the import loop; never throws.
 *
 * `Bun.fileURLToPath` rather than node:url's, which it matches: importing
 * node:url costs every `bun test` child about 0.7 ms (bun 1.4.5), mutant runs
 * included, for a conversion only the dry run's sensors need.
 *
 * @param currentTest - The coverage key of the test running now, or null
 */
export function startLoadSensors(candidates: readonly string[], namespace: StrykerNamespace, currentTest: () => string | null): LoadSensors {
    // Through globalThis: the declaration bundle is compiled without bun's types.
    const bun = (globalThis as unknown as { Bun: { fileURLToPath: (url: string) => string } }).Bun;
    return installLoadSensors({
        global:        globalThis,
        namespace,
        candidates,
        cache:         moduleCache(),
        // eslint-disable-next-line n/no-sync -- inside a getter the header calls synchronously: there is no other way
        realpath:      file => preloadFs.realpathSync(file),
        fileURLToPath: url => bun.fileURLToPath(url),
        readStack:     () => captureStack(PreloadError),
        now:           () => performance.now(),
        currentTest,
    });
}

/** The text an eager import's error is recorded with: `<name>: <message>` for an Error, its own text otherwise. Never throws. */
export function describeImportError(error: unknown): string {
    try {
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } catch{
        return 'an error that cannot be described';
    }
}

/**
 * Every mutant id with a count above zero in the static bucket or any per-test
 * bucket, each once: static first, then the tests in the order they were
 * recorded.
 */
export function reachedMutantIds(mutantCoverage: PartialMutantCoverage | undefined): string[] {
    const reached = new Set<string>();
    for(const counts of [mutantCoverage?.static ?? {}, ...Object.values(mutantCoverage?.perTest ?? {})]) {
        for(const [id, count] of Object.entries(counts)) {
            if(count > 0) {
                reached.add(id);
            }
        }
    }
    return [...reached];
}

/** What the preload's final hook has to build a record from. */
export interface DryRunRecordParts {
    /** The sensors' report, or null when the plan installed none. */
    readonly sensors:       SensorReport | null
    readonly eagerFailures: readonly EagerImportFailure[]
    /** How many times the preload's beforeEach ran (test attempts). */
    readonly startedTests:  number
    /** The run's coverage, with any gap window closed. */
    readonly coverage:      PartialMutantCoverage | undefined
}

/**
 * The record a dry-run child writes to `plan.recordFile` at its end, with the
 * plan's nonce: an {@link ObservationRecord} for `publish`, a
 * {@link DiscoveryRecord} (with the started-test count and the reached mutant
 * ids) for `discover`.
 */
export function buildDryRunRecord(plan: DryRunPlan, parts: DryRunRecordParts): ObservationRecord | DiscoveryRecord {
    const observation: ObservationRecord = {
        nonce:         plan.nonce ?? '',
        complete:      true,
        observed:      parts.sensors?.observed ?? [],
        problems:      parts.sensors?.problems ?? [],
        eagerFailures: [...parts.eagerFailures],
        sensorMs:      parts.sensors?.sensorMs ?? 0,
    };
    if(plan.mode === 'publish') {
        return observation;
    }
    return { ...observation, startedTests: parts.startedTests, reached: reachedMutantIds(parts.coverage) };
}

/** `entries` with each one kept once, at its first place, by `key`. */
function distinctBy<T>(entries: readonly T[], key: (entry: T) => string): T[] {
    const seen = new Set<string>();
    return entries.filter((entry) => {
        const k = key(entry);
        if(seen.has(k)) {
            return false;
        }
        seen.add(k);
        return true;
    });
}

/**
 * One sighting per file, at its latest time (`later` over `by-eager-end`, whatever
 * the order), the first one at that time, in the order of `observations`. Under
 * bun's `--isolate` every test file's evaluation loads its modules anew, so a file
 * first seen inside a test in any of them had its module-level code run inside
 * that test: it is late for the whole launch, whatever another evaluation saw.
 */
export function latestSightings(observations: readonly CandidateObservation[]): CandidateObservation[] {
    const kept = new Map<string, CandidateObservation>();
    for(const sighting of observations) {
        const known = kept.get(sighting.file);
        if(known === undefined || (known.time === 'by-eager-end' && sighting.time === 'later')) {
            kept.set(sighting.file, sighting);
        }
    }
    return observations.filter(sighting => kept.get(sighting.file) === sighting);
}

/**
 * `Object.hasOwn`, captured when this module loads (before any test file runs),
 * as {@link preloadFs} is: whether `value` has `field` as its own, not through
 * a prototype a test may have polluted.
 */
const hasOwnField: (value: object, field: string) => boolean = Object.hasOwn;

/** `value`'s own `field`, or undefined when it has none of its own (whatever its prototype holds). */
const ownField = (value: object, field: string): unknown => (hasOwnField(value, field) ? (value as Record<string, unknown>)[field] : undefined);

const isProblem = (value: object): value is { readonly problem: string } => hasOwnField(value, 'problem');
const isDiscoveryRecord = (record: ObservationRecord | DiscoveryRecord): record is DiscoveryRecord => hasOwnField(record, 'startedTests');
const isEntryObject = (entry: unknown): entry is Record<string, unknown> => typeof entry === 'object' && entry !== null && !Array.isArray(entry);
const isStringEntry = (entry: unknown): boolean => typeof entry === 'string';
const isListOf = (value: unknown, isEntry: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.every(entry => isEntry(entry));

/** The start of the sensor problem a record carries when an earlier record of its launch could not be merged ({@link mergeDryRunRecords}). */
export const EARLIER_RECORD_PROBLEM = 'an earlier record of this launch could not be read';

/**
 * A launch's record so far merged with what one more evaluation of the preload in the
 * same process adds (bun's `--isolate` evaluates it once per test file): a record
 * covers the whole launch. Sightings are kept once per file, at the latest time
 * ({@link latestSightings}); problems and failed imports once
 * each; the sensors' time, the started tests summed; the reached ids united.
 *
 * `previous` is what {@link readEarlierRecord} found. No file is the launch's first
 * write: `next` is returned as it is. A file that could not be read or parsed, or
 * whose content is not a complete record of this launch (another nonce, no object,
 * not marked complete, a field without its type), loses what an earlier evaluation
 * saw, so `next` is returned with a sensor problem that says so and names the field
 * ({@link EARLIER_RECORD_PROBLEM}): the runner then refuses the run.
 *
 * Only own fields are read, of the records and of their entries: the preload runs
 * inside the suite's process, where a test may have put fields on `Object.prototype`.
 */
export function mergeDryRunRecords(previous: EarlierRecord, next: ObservationRecord | DiscoveryRecord): ObservationRecord | DiscoveryRecord {
    if(previous === undefined) {
        return next;
    }
    const earlier = isProblem(previous) ? previous : earlierRecordOf(previous.value, next.nonce, isDiscoveryRecord(next));
    if(isProblem(earlier)) {
        return { ...next, problems: [...next.problems, `${EARLIER_RECORD_PROBLEM}: ${earlier.problem}`] };
    }
    const merged: ObservationRecord = {
        nonce:         next.nonce,
        complete:      true,
        observed:      latestSightings([...earlier.observed, ...next.observed]),
        problems:      [...new Set([...earlier.problems, ...next.problems])],
        eagerFailures: distinctBy([...earlier.eagerFailures, ...next.eagerFailures], failure => `${failure.file}\0${failure.error}`),
        sensorMs:      earlier.sensorMs + next.sensorMs,
    };
    if(!isDiscoveryRecord(next)) {
        return merged;
    }
    return { ...merged, startedTests: earlier.startedTests + next.startedTests, reached: [...new Set([...earlier.reached, ...next.reached])] };
}

/**
 * The parts of an earlier record of the launch with `nonce` that {@link mergeDryRunRecords}
 * merges, or why `previous` is no such record: no JSON object, another nonce, not
 * marked complete, or the first field without its type (with `discovery`, the record
 * of a discovery run, whose started tests and reached ids are checked too). Only
 * own fields count.
 */
function earlierRecordOf(previous: unknown, nonce: string, discovery: boolean): Omit<DiscoveryRecord, 'nonce' | 'complete'> | { readonly problem: string } {
    if(!isEntryObject(previous)) {
        return { problem: 'it is not a JSON object' };
    }
    const field = (name: string): unknown => ownField(previous, name);
    if(field('nonce') !== nonce) {
        return { problem: 'it carries another launch\'s nonce' };
    }
    if(field('complete') !== true) {
        return { problem: 'it is not marked complete' };
    }
    const malformed = malformedEarlierField(field, discovery);
    if(malformed !== undefined) {
        return { problem: `its ${malformed} field is malformed` };
    }
    return {
        observed:      field('observed') as CandidateObservation[],
        problems:      field('problems') as string[],
        eagerFailures: field('eagerFailures') as EagerImportFailure[],
        sensorMs:      field('sensorMs') as number,
        startedTests:  discovery ? field('startedTests') as number : 0,
        reached:       discovery ? field('reached') as string[] : [],
    };
}

/** Whether `entry` is a {@link CandidateObservation}, own field by own field. */
function isSighting(entry: unknown): boolean {
    if(!isEntryObject(entry)) {
        return false;
    }
    const time = ownField(entry, 'time');
    const sensor = ownField(entry, 'sensor');
    const testKey = ownField(entry, 'testKey');
    return typeof ownField(entry, 'file') === 'string' && (time === 'by-eager-end' || time === 'later')
      && (sensor === 'header' || sensor === 'cache') && (testKey === null || typeof testKey === 'string');
}

/** Whether `entry` is an {@link EagerImportFailure}, own field by own field. */
function isImportFailure(entry: unknown): boolean {
    return isEntryObject(entry) && typeof ownField(entry, 'file') === 'string' && typeof ownField(entry, 'error') === 'string';
}

/** Whether `value` is a finite number of at least 0. */
function isDuration(value: unknown): boolean {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** Whether `value` is a whole number that can count something: the runner's rule for the counts it reads back (isCount in dry-run-plan.ts). */
function isCount(value: unknown): boolean {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

/**
 * The first field of an earlier record, read through `field` (its own fields only),
 * that {@link mergeDryRunRecords} could not merge as it is, or undefined when every
 * one has its type: each list with every entry, field by field (the sightings, the
 * problems as strings, the failed imports), the sensors' time; with `discovery`,
 * the started tests and the reached ids.
 */
function malformedEarlierField(field: (name: string) => unknown, discovery: boolean): string | undefined {
    if(!isListOf(field('observed'), isSighting)) {
        return 'observed';
    }
    if(!isListOf(field('problems'), isStringEntry)) {
        return 'problems';
    }
    if(!isListOf(field('eagerFailures'), isImportFailure)) {
        return 'eagerFailures';
    }
    if(!isDuration(field('sensorMs'))) {
        return 'sensorMs';
    }
    if(discovery && !isCount(field('startedTests'))) {
        return 'startedTests';
    }
    if(discovery && !isListOf(field('reached'), isStringEntry)) {
        return 'reached';
    }
    return undefined;
}

/** What {@link readEarlierRecord} found: undefined for no file, the file's parsed JSON, or why it could not be read or parsed. */
export type EarlierRecord = undefined | { readonly value: unknown } | { readonly problem: string };

/**
 * What the record file of this launch already holds, parsed: the record an earlier
 * evaluation of the preload in the same process wrote (bun's `--isolate`), for
 * {@link mergeDryRunRecords}. Only a file that does not exist (`ENOENT`) is
 * undefined, the launch's first write; any other failure to read it, or content
 * that is not JSON, is a problem. Never throws.
 */
export function readEarlierRecord(file: string): EarlierRecord {
    let text: string;
    try {
        // eslint-disable-next-line n/no-sync -- the preload's final hook, through the captured primitive
        text = preloadFs.readFileSync(file, 'utf8');
    } catch (error) {
        return (error as { code?: unknown } | null)?.code === 'ENOENT' ? undefined : { problem: describeImportError(error) };
    }
    try {
        return { value: JSON.parse(text) as unknown };
    } catch (error) {
        return { problem: `it is not JSON (${describeImportError(error)})` };
    }
}

/** Create the temporary file exclusively, owner-only, and never through a symlink at its path. */
// eslint-disable-next-line no-bitwise -- open(2) flags are a bitmask
const PRIVATE_CREATE_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/**
 * Write `data` to `file` atomically and privately: into a fresh owner-only
 * temporary file beside it, `<file>.tmp` (created exclusively, never through a
 * symlink), then renamed over `file`, which replaces whatever is at that path
 * rather than writing through it. A reader therefore sees no file or the whole
 * file, never a part of one. Throws on failure, leaving no temporary file
 * behind. Only one process writes a given `file` (a launch's record), and the
 * runner removes `<file>.tmp` too when the launch is done, in case the child
 * was killed between the two steps. Synchronous: the preload's final hook
 * writes before the process may exit, and only through the captured primitives.
 */
export function writePrivateFileAtomically(file: string, data: string): void {
    const temporary = `${file}.tmp`;
    try {
        // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
        preloadFs.unlinkSync(temporary);
    } catch{
        // Usually absent; anything else makes the exclusive create below fail and say why.
    }
    // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
    const fd = preloadFs.openSync(temporary, PRIVATE_CREATE_FLAGS, 0o600);
    try {
        try {
            // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
            preloadFs.appendFileSync(fd, data, 'utf8');
        } finally {
            // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
            preloadFs.closeSync(fd);
        }
        // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
        preloadFs.renameSync(temporary, file);
    } catch (error) {
        try {
            // eslint-disable-next-line n/no-sync -- the preload's final hook (see above)
            preloadFs.unlinkSync(temporary);
        } catch{
            // Nothing more to clean up.
        }
        throw error;
    }
}

// ============================================================================
// The mutant-run witness
// ============================================================================

/**
 * Env var naming a mutant run's watch list: a JSON array of the files of the
 * eager list that the published dry run neither imported first nor saw load
 * (see {@link WatchedFile}). The preload reads it once, before any test, and
 * removes it from `process.env`.
 */
export const WATCH_LIST_ENV = '__STRYKER_WATCH_LIST__';

/**
 * Marker of the witness's stderr line: `<marker> <token> <JSON array of paths>`,
 * the watched files already in the module cache when the active mutant first
 * executed. Signed with the run's hit-limit token.
 */
export const WITNESS_SENTINEL = '__STRYKER_UNIMPORTED_LOADED__';

/**
 * Marker of the stderr line saying the watch list could not be used, so the
 * witness is off for this run: `<marker> <token> <JSON string: the problem>`.
 */
export const WATCH_LIST_PROBLEM_SENTINEL = '__STRYKER_WATCH_LIST_UNREADABLE__';

/** The witness's line, starting with a newline because bun may have just written a partial line. */
export function formatWitnessLine(token: string, loaded: readonly string[]): string {
    return `\n${WITNESS_SENTINEL} ${token} ${JSON.stringify(loaded)}\n`;
}

/** The line reporting an unusable watch list (see {@link WATCH_LIST_PROBLEM_SENTINEL}). */
export function formatWatchListProblem(token: string, problem: string): string {
    return `\n${WATCH_LIST_PROBLEM_SENTINEL} ${token} ${JSON.stringify(problem)}\n`;
}

/**
 * One entry of a watch list: a file of the eager list as its E string, and its
 * realpath as the runner resolved it when it wrote the list (the E string itself
 * when they are the same or it could not be resolved). The runner resolves them
 * once per dry run, so no mutant run pays for it (17 realpaths cost about
 * 0.18 ms on macOS, more than the whole witness may).
 */
export interface WatchedFile {
    readonly file:     string
    readonly realpath: string
}

/** Whether `value` is a {@link WatchedFile}, with no other field. Runs once per entry in every mutant run with a watch list: plain checks only. */
function isWatchedFile(value: unknown): value is WatchedFile {
    if(typeof value !== 'object' || value === null) {
        return false;
    }
    const { file, realpath } = value as Record<string, unknown>;
    return typeof file === 'string' && file !== '' && typeof realpath === 'string' && realpath !== '' && Object.keys(value).length === 2;
}

/**
 * Read and check a watch list: a JSON array of {@link WatchedFile}s. Throws,
 * with the problem as the message, when it cannot be read or is anything else.
 *
 * @param read - Reads the file as UTF-8; defaults to the preload's captured `readFileSync`
 */
// eslint-disable-next-line n/no-sync -- read at the preload's top level, before any test, through the captured primitive
export function readWatchList(file: string, read: (file: string) => string = listFile => preloadFs.readFileSync(listFile, 'utf8')): WatchedFile[] {
    let text: string;
    try {
        text = read(file);
    } catch (error) {
        throw new Error(describeError(error), { cause: error });
    }
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch (error) {
        throw new Error('not valid JSON', { cause: error });
    }
    if(!Array.isArray(value) || !value.every(entry => isWatchedFile(entry))) {
        throw new Error('not a JSON array of { file, realpath } entries');
    }
    return value;
}

/**
 * Whether instrumented code already ran in this process before the preload
 * set the namespace up: a header set `activeMutant` from the environment, the
 * namespace counted a hit, or it holds coverage. A project preload runs before
 * this one and can load and run mutated code with nothing counting its hits,
 * so the active mutant may already have executed, and may have caused a load.
 * Read the namespace before {@link setActiveMutant}.
 */
export function instrumentedCodeHasRun(strykerNamespace: StrykerNamespace): boolean {
    if(strykerNamespace.activeMutant !== undefined || (typeof strykerNamespace.hitCount === 'number' && strykerNamespace.hitCount > 0)) {
        return true;
    }
    const coverage = strykerNamespace.mutantCoverage as PartialMutantCoverage | undefined;
    return Object.keys(coverage?.static ?? {}).length > 0 || Object.keys(coverage?.perTest ?? {}).length > 0;
}

/** Dependencies of {@link setUpWitness}. */
export interface WitnessDeps {
    /** The watch list file. */
    readonly file:     string
    /** This run's hit-limit token, which signs both of the witness's lines. */
    readonly token:    string
    /** True when the witness must stay off: instrumented code already ran (see {@link instrumentedCodeHasRun}). */
    readonly disarmed: boolean
    /** `require.cache`. Only `key in cache` is used. */
    readonly cache:    object
    /** Reads the file as UTF-8; defaults to the preload's captured `readFileSync`. */
    readonly read?:    (file: string) => string
    /** Writes one line to stderr; defaults to a synchronous write to fd 2. */
    readonly write?:   (line: string) => void
}

/**
 * Set the mutant-run witness up and return its check, the `onFirstHit` of
 * {@link installHitLimit}, or undefined when it stays off.
 *
 * All the file work happens here, once, before any test: the list (each file's
 * E string and the realpath the runner resolved for it) is read and decoded
 * through the preload's captured fs primitives, never the live bindings a test
 * can spy on. The check itself, run at the first execution of the active
 * mutant, only looks each watched file up in `require.cache` under its E string
 * and its realpath, and writes {@link formatWitnessLine}'s one line when it
 * finds any: until the mutant first executes, the run is a natural run of the
 * tests it selects, so a watched file found loaded then was loaded by the
 * tests, not by the mutant.
 *
 * Off when `disarmed`, or when the list is empty. A list that cannot be read or
 * is malformed is reported with {@link formatWatchListProblem} and leaves the
 * witness off; nothing here ever fails the tests.
 */
export function setUpWitness(deps: WitnessDeps): (() => void) | undefined {
    const write = deps.write ?? ((line: string) => {
        // eslint-disable-next-line n/no-sync -- one line that must reach stderr even if bun exits on the next failure
        preloadFs.writeSync(2, line);
    });
    if(deps.disarmed) {
        return undefined;
    }
    let watched: WatchedFile[];
    try {
        watched = readWatchList(deps.file, deps.read);
    } catch (error) {
        try {
            write(formatWatchListProblem(deps.token, `${deps.file}: ${(error as Error).message}`));
        } catch{
            // Nowhere left to report it: the witness simply stays off.
        }
        return undefined;
    }
    if(watched.length === 0) {
        return undefined;
    }
    const { cache, token } = deps;
    return () => {
        const loaded: string[] = [];
        for(const { file, realpath } of watched) {
            if(file in cache || (realpath !== file && realpath in cache)) {
                loaded.push(file);
            }
        }
        if(loaded.length > 0) {
            try {
                write(formatWitnessLine(token, loaded));
            } catch{
                // Never into the mutated code.
            }
        }
    };
}

// ============================================================================
// Orphan prevention: the parent lifeline
// ============================================================================

/**
 * Environment variable through which the runner tells a `bun test` child which
 * of its file descriptors is the parent lifeline: the read end of a pipe whose
 * other end only the spawning runner process holds.
 */
export const LIFELINE_FD_ENV = '__STRYKER_LIFELINE_FD__';

/** Dependencies of {@link watchParentLifeline}. */
export interface ParentLifelineDeps {
    /** The descriptor as the runner named it: `process.env[LIFELINE_FD_ENV]`. */
    fdValue:       string | undefined
    /** Called once the parent is gone. */
    onOrphaned:    () => void
    /**
     * Called, at most once, when the lifeline cannot tell this process anything
     * about its parent, with the reason.
     */
    onUnavailable: (reason: string) => void
    /** Opens the descriptor for reading. Defaults to {@link openLifelineReader}. */
    open?:         (fd: number) => LifelineStream
}

/** An error's code when it has one (EBADF, ENOTSUP), else its message. */
function describeError(error: unknown): string {
    const { code, message } = error as { code?: unknown, message?: unknown };
    return String(code ?? message);
}

/**
 * The lifeline descriptor named by `value`, or undefined when there is none.
 * Descriptors 0–2 are stdio, never a lifeline: stdin is /dev/null for a
 * runner child, and reading it would look like the parent dying at once.
 */
function parseLifelineFd(value: string | undefined): number | undefined {
    if(value === undefined || !/^\d+$/.test(value)) {
        return undefined;
    }
    const fd = Number(value);
    return Number.isSafeInteger(fd) && fd > 2 ? fd : undefined;
}

/**
 * What {@link watchParentLifeline} needs from an open lifeline. A Node
 * `Readable` fits it, and so does {@link openLifelineReader}'s reader.
 */
export interface LifelineStream {
    once(event: 'end', listener: () => void): unknown
    on(event: 'error', listener: (error: unknown) => void): unknown
    resume(): unknown
}

/**
 * The part of `Bun.file` that {@link openLifelineReader} uses. Declared here
 * rather than taken from bun's types, which the declaration bundle is built
 * without.
 */
export type LifelineFile = (fd: number) => { stream: () => { getReader: () => { read: () => Promise<{ done: boolean }> } } };

/**
 * Opens the lifeline descriptor for reading through bun's native file stream,
 * `Bun.file(fd).stream()`. This is {@link watchParentLifeline}'s default.
 *
 * Not `fs.createReadStream`: on bun 1.4.2, a read stream on the lifeline pipe
 * costs every `bun test` child about 18 ms of CPU before its first test. A
 * trivial test file, spawned the way process-runner.ts spawns it, took 29.3 ms
 * with it, 11.6 ms with this reader and 11.3 ms with no lifeline at all. That
 * is more than the whole of a small mutant run's own work, paid on every run.
 * This reader drains whatever the parent writes and arms no timer.
 *
 * When Bun 1.5 tears down a file under `--isolate`, it completes the pending
 * read with `done: true` even if the parent is alive. Bun discards immediates
 * queued by the departing realm. Deliver EOF on the next turn so only a live
 * realm reports it. Capture setImmediate before the suite can replace it.
 *
 * The reader is created before this returns, so a descriptor bun cannot open
 * (EBADF, EISDIR) throws here, and watchParentLifeline reports that as
 * unavailable. A read that fails later emits 'error'.
 *
 * Creating the reader duplicates `fd` (close-on-exec), and the reader reads the
 * duplicate (bun 1.4.2). Closing `fd` itself afterwards is therefore harmless,
 * and the processes a suite spawns do not inherit the duplicate. What would
 * break the watch is something in the process closing the duplicate's number,
 * such as a helper that closes every descriptor from 3 up, or a double close.
 * The pending read then hangs, so the parent goes unwatched (failing open). If
 * the number is then reused, the reader can see another descriptor's
 * end-of-file and exit as if orphaned, or swallow its bytes. Either needs a bug
 * in the suite: the runner hands every child a socketpair (Node and bun hosts
 * alike) and never touches it again.
 *
 * @param file - `Bun.file`; tests pass a stand-in
 */
export function openLifelineReader(fd: number, file?: LifelineFile): LifelineStream {
    const openFile = file ?? ((lifelineFd: number) => (globalThis as unknown as { Bun: { file: LifelineFile } }).Bun.file(lifelineFd));
    const reader = openFile(fd).stream().getReader();
    const deferEnd = setImmediate;
    let onEnd: (() => void) | undefined;
    let onError: ((error: unknown) => void) | undefined;
    const drain = async (): Promise<void> => {
        for(;;) {
            // eslint-disable-next-line no-await-in-loop -- one read at a time: each waits until the parent writes or goes away
            const { done } = await reader.read();
            if(done) {
                if(onEnd) {
                    deferEnd(onEnd);
                }
                return;
            }
        }
    };
    return {
        once(_event, listener) {
            onEnd = listener;
        },
        on(_event, listener) {
            onError = listener;
        },
        resume() {
            drain().catch((error: unknown) => {
                onError?.(error);
            });
        },
    };
}

/**
 * Calls `onOrphaned` when the process that spawned this one dies, so a
 * `bun test` child never outlives the Stryker worker that started it — even
 * when that worker is killed with SIGKILL, which gives it no chance to run any
 * cleanup of its own.
 *
 * The runner spawns each child with an extra pipe and holds the write end
 * without ever closing it. The kernel closes every descriptor of a process
 * that exits, however it exits, so end-of-file on the read end means the
 * parent is gone. This is an I/O event: no timer is involved. A timer-based
 * check (polling `process.ppid`) is lost to any suite that installs bun's fake
 * timers, because bun moves a real interval that ticks while fake timers are
 * installed into the fake-timer queue, where it never fires again on its own
 * (bun 1.4.2). Capturing the real timer functions does not avoid that: the
 * timer itself is moved. Reading also drains anything the parent writes. The
 * default reader is {@link openLifelineReader}.
 *
 * Only end-of-file counts. A descriptor that cannot be opened (EBADF, EISDIR),
 * or a read that fails before end-of-file, says nothing about the parent: that,
 * an unusable `fdValue`, or an `open` that throws is reported through
 * `onUnavailable` instead, so the caller can watch the parent some other way
 * (see {@link guardAgainstOrphaning}).
 */
export function watchParentLifeline(deps: ParentLifelineDeps): void {
    let settled = false;
    const unavailable = (reason: string): void => {
        if(!settled) {
            settled = true;
            deps.onUnavailable(reason);
        }
    };
    const fd = parseLifelineFd(deps.fdValue);
    if(fd === undefined) {
        unavailable(`${LIFELINE_FD_ENV}=${deps.fdValue ?? '(unset)'} names no lifeline descriptor`);
        return;
    }
    const open = deps.open ?? ((lifelineFd: number) => openLifelineReader(lifelineFd));
    let lifeline: LifelineStream;
    try {
        lifeline = open(fd);
    } catch (error) {
        unavailable(`opening fd ${fd} failed: ${describeError(error)}`);
        return;
    }
    lifeline.once('end', () => {
        settled = true;
        deps.onOrphaned();
    });
    lifeline.on('error', (error) => {
        unavailable(`reading fd ${fd} failed: ${describeError(error)}`);
    });
    lifeline.resume();
}

/**
 * Dependencies injected into {@link startOrphanWatchdog}, so the polling
 * logic is testable without real timers or a real process tree.
 */
export interface OrphanWatchdogDeps {
    /** Returns the current parent PID, e.g. `() => process.ppid`. */
    getPpid:       () => number
    /** Called (once) the first time a parent-PID change is observed. */
    onOrphaned:    () => void
    /** Poll interval in milliseconds. @default 1000 */
    intervalMs?:   number
    /**
     * The parent PID to compare against. @default the PID `getPpid` returns
     * when the watchdog starts, which is already wrong if the parent died first.
     */
    originalPpid?: number
}

/**
 * Detects that this process's original parent has died by polling
 * `process.ppid`: POSIX reparents an orphan to the nearest subreaper (commonly
 * PID 1) as soon as its parent exits. Only the fallback for a lifeline this
 * platform cannot provide (see {@link guardAgainstOrphaning}), because the
 * interval is lost to a suite that installs bun's fake timers (see
 * {@link watchParentLifeline}).
 *
 * @returns A function that stops the watchdog.
 */
export function startOrphanWatchdog(deps: OrphanWatchdogDeps): () => void {
    const originalPpid = deps.originalPpid ?? deps.getPpid();
    let fired = false;
    const intervalId = setInterval(() => {
        if(fired || deps.getPpid() === originalPpid) {
            return;
        }
        fired = true;
        deps.onOrphaned();
    }, deps.intervalMs ?? 1000);
    // Never let the watchdog itself keep the process alive once real work
    // (the test run) has otherwise finished.
    intervalId.unref();
    return () => {
        clearInterval(intervalId);
    };
}

/** Dependencies of {@link guardAgainstOrphaning}. */
export interface OrphanGuardDeps {
    /** The lifeline descriptor as the runner named it: `process.env[LIFELINE_FD_ENV]`. */
    fdValue:     string | undefined
    /** Returns the current parent PID, e.g. `() => process.ppid`. */
    getPpid:     () => number
    /** Called once the parent is gone. */
    onOrphaned:  () => void
    /** Receives the one line saying the lifeline was unavailable; see {@link orphanDebugLog}. */
    log?:        (message: string) => void
    /** Opens the lifeline descriptor; see {@link ParentLifelineDeps.open}. */
    open?:       (fd: number) => LifelineStream
    /** Fallback watchdog poll interval in milliseconds. @default 1000 */
    intervalMs?: number
}

/**
 * Exits this process (through `onOrphaned`) when its parent dies: by the
 * timer-free lifeline when it works, and otherwise by the timer-based
 * {@link startOrphanWatchdog}, which still covers every suite that does not
 * use fake timers. The parent PID is read here, before the lifeline is even
 * opened, so a parent that dies before a late lifeline error is still noticed.
 */
export function guardAgainstOrphaning(deps: OrphanGuardDeps): void {
    const originalPpid = deps.getPpid();
    watchParentLifeline({
        fdValue:       deps.fdValue,
        onOrphaned:    deps.onOrphaned,
        open:          deps.open,
        onUnavailable: (reason) => {
            deps.log?.(`[Stryker] parent lifeline unavailable (${reason}); polling the parent PID on a timer instead`);
            startOrphanWatchdog({ getPpid: deps.getPpid, onOrphaned: deps.onOrphaned, intervalMs: deps.intervalMs, originalPpid });
        },
    });
}

/** Environment variable that turns on the child's orphan-prevention debug line. */
export const ORPHAN_DEBUG_ENV = 'STRYKER_BUN_RUNNER_DEBUG';

/**
 * A line logger for {@link guardAgainstOrphaning} when `value` (the
 * {@link ORPHAN_DEBUG_ENV} setting) turns debugging on, else undefined: a
 * fallback that still works is not worth a line in every child's output.
 */
export function orphanDebugLog(value: string | undefined, write: (text: string) => void): ((message: string) => void) | undefined {
    if(value === undefined || value === '' || value === '0' || value === 'false') {
        return undefined;
    }
    return (message) => {
        write(`${message}\n`);
    };
}
