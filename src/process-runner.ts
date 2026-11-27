/**
 * Bun process spawning utilities
 * Handles spawning and managing Bun test processes
 */

import { type ChildProcess, type SpawnOptions, spawn } from 'node:child_process';
import { COVERAGE_KEYS_ONLY_ENV, DRY_RUN_PLAN_ENV, LIFELINE_FD_ENV, PRELOAD_TIMINGS_ENV, SYNC_TOKEN_ENV, WATCH_LIST_ENV } from './coverage/preload-logic.js';
import type { RunProfile } from './run-profile.js';
import { killProcessGroup } from './utils/process-group.js';
import { getProcessRssBytes } from './utils/process-rss.js';
import { PROJECT_DIR_ENV } from './utils/project-dir.js';
import { buildTestFileArgs } from './utils/test-file-args.js';

/**
 * Grace period (ms) between sending SIGTERM and escalating to SIGKILL if the
 * child hasn't exited. Shared by the timeout, AbortSignal, and memory-ceiling
 * kill paths so all three follow one consistent escalation policy.
 */
const KILL_GRACE_PERIOD_MS = 500;

/**
 * How long (ms) to wait, once the child itself has exited, for its stdout and
 * stderr to close. They close with the child unless a process it started still
 * holds them, and one that left the child's process group is out of reach of
 * every kill here: it could hold them, and with them the run, open
 * indefinitely. Past this the run's result is taken with the output read so
 * far ({@link BunProcessResult.outputIncomplete}). A few seconds: the length of
 * the SIGTERM→SIGKILL escalation four times over, ample for a dying group to
 * let go of the pipes under load.
 */
export const STDIO_CLOSE_GRACE_MS = 4 * KILL_GRACE_PERIOD_MS;

/**
 * The child's descriptor for its parent lifeline: the fourth entry of the
 * spawn's stdio array. Named to the child in {@link LIFELINE_FD_ENV}.
 */
const LIFELINE_FD = 3;

/**
 * Environment variable carrying this runner's spawn nesting depth into every
 * `bun test` child, so a child can tell that it is itself running underneath a
 * runner-spawned process.
 *
 * A process that was not spawned by this runner has no such variable and is
 * therefore depth 0; the `bun test` it spawns is depth 1, and so on.
 */
export const SPAWN_DEPTH_ENV = '__STRYKER_BUN_RUNNER_DEPTH__';

/**
 * Default ceiling on `bun test` spawn nesting — see
 * {@link BunTestRunOptions.maxSpawnDepth}.
 */
export const DEFAULT_MAX_SPAWN_DEPTH = 1;

/**
 * Environment variable naming the file the opt-in run profile appends to (see
 * src/run-profile.ts). A profiled run removes it from its child's environment,
 * so a runner the suite itself drives does not append to the same file.
 */
export const PROFILE_ENV = 'STRYKER_BUN_PROFILE';

/**
 * Read the current process's spawn depth from an environment value.
 *
 * Anything that is not a positive integer — absent, empty, malformed, negative
 * — reads as depth 0. Depth is a safety ceiling, and the safe reading of a
 * corrupt value is "assume we are at the top", which keeps a legitimate
 * first-level spawn working rather than refusing everything.
 */
/**
 * Remove ANSI escape sequences (CSI and the OSC-8 hyperlink form) from `text`.
 *
 * Only used to normalise bun's own stderr before scraping structured facts out
 * of it — never applied to output forwarded to a user.
 */
export function stripAnsi(text: string): string {
    // The control characters ARE the grammar here: ESC introduces every sequence
    // and BEL terminates an OSC, so matching them is the entire purpose. eslint's
    // directive sits on the code line rather than above it because the Stryker
    // directive below already claims the next-line slot.
    // Stryker disable next-line Regex: the two alternatives are CSI (ESC [ … final byte) and OSC (ESC ] … BEL/ST); covered by the stripAnsi tests
    return text.replaceAll(/\u001B\[[0-9;?]*[\u0020-\u002F]*[\u0040-\u007E]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, ''); // eslint-disable-line sonarjs/no-control-regex -- ESC and BEL are the ANSI grammar being matched, not stray control chars
}

export function readSpawnDepth(raw: string | undefined): number {
    const parsed = Number(raw);
    return Number.isInteger(parsed) ? Math.max(parsed, 0) : 0;
}

export interface BunTestRunOptions {
    /**
   * Path to the bun binary
   */
    bunPath: string

    /**
   * Timeout in milliseconds
   */
    timeout: number

    /**
   * Additional environment variables
   */
    env?: Record<string, string>

    /**
   * Additional bun test arguments
   */
    bunArgs?: string[]

    /**
   * Test name pattern to filter tests
   */
    testNamePattern?: string

    /**
   * Active mutant ID (set as __STRYKER_ACTIVE_MUTANT__ env var)
   */
    activeMutant?: string

    /**
   * Stryker's hit limit for the active mutant (MutantRunOptions.hitLimit), set
   * as the __STRYKER_HIT_LIMIT__ env var for the coverage preload, which arms
   * the instrumenter's infinite-loop protection with it. When undefined the
   * variable is removed, so a child never inherits another run's limit.
   */
    hitLimit?: number

    /**
   * This run's secret for the coverage preload's hit-limit sentinel, set as the
   * __STRYKER_HIT_LIMIT_TOKEN__ env var. The preload signs the sentinel with it
   * and the runner accepts only a sentinel carrying it. When undefined the
   * variable is removed, so a child never inherits another run's token.
   */
    hitLimitToken?: string

    /**
   * Whether to bail on first failure
   */
    bail?: boolean

    /**
   * Path to preload script (will be passed to --preload flag)
   */
    preloadScript?: string

    /**
   * Path where coverage data should be written (set as __STRYKER_COVERAGE_FILE__ env var)
   */
    coverageFile?: string

    /**
   * Have the preload write only the test keys to `coverageFile`, no hit (sets
   * COVERAGE_KEYS_ONLY_ENV to '1'): a dry run with coverageAnalysis 'off'. When
   * not true the variable is removed, so a child never inherits another run's.
   */
    coverageKeysOnly?: boolean

    /**
   * The dry-run plan file the coverage preload follows (set as DRY_RUN_PLAN_ENV):
   * what it imports before the tests, and whether it watches and records loads.
   * Only a dry-run child gets one. When undefined the variable is removed, so a
   * child never inherits another run's plan.
   */
    dryRunPlan?: string

    /**
   * A mutant run's watch list file (set as WATCH_LIST_ENV): the files the
   * preload's witness looks for in the module cache when the active mutant first
   * executes. When undefined the variable is removed, so a child never inherits
   * another run's list.
   */
    watchList?: string

    /**
   * Path to sanitized bunfig.toml (passed as --config to bun test)
   * Overrides the project's bunfig.toml for the child process.
   */
    bunfigPath?: string

    /**
   * Enable bun's inspector: adds --inspect=127.0.0.1:0, so bun binds a
   * loopback port the OS picks and prints it in the URL that
   * {@link onInspectorReady} receives. The host is pinned to 127.0.0.1 (not
   * left bare) so bun's bind address and InspectorClient's dial address are
   * always the same literal string — see the comment at the call site in
   * runBunTests for why this matters.
   */
    inspect?: boolean

    /**
   * Whether to force sequential test execution
   * When true, adds --max-concurrency=1 flag
   */
    sequentialMode?: boolean

    /**
   * Callback invoked when inspector WebSocket URL is detected in stderr
   * Only called when inspect is set
   */
    onInspectorReady?: (url: string) => void

    /**
   * Called with the executable and its arguments, as they are about to be
   * spawned. For diagnostics (the saved output of a failed dry run records
   * the command line); the secrets of a run travel in the environment, never
   * in these arguments. An exception it throws is ignored.
   */
    onSpawn?: (command: readonly string[]) => void

    /**
   * Port for WebSocket synchronization server
   * When provided, sets __STRYKER_SYNC_PORT__ env var for preload script
   */
    syncPort?: number

    /**
   * The sync server's token (SyncServer.token), which the preload puts in the
   * path it dials. Sets __STRYKER_SYNC_TOKEN__ when provided; an inherited one
   * is removed otherwise.
   */
    syncToken?: string

    /**
   * Optional AbortSignal to kill the child process early.
   * When the signal fires, the child is sent SIGTERM (with a short grace period
   * followed by SIGKILL if still running).  The promise resolves with
   * { timedOut: true } to indicate it was aborted rather than completing normally.
   */
    signal?: AbortSignal

    /**
   * Explicit list of test file paths to pass as positional arguments to bun test.
   * When provided, Bun runs only these files in the given order, eliminating
   * readdir-based non-determinism.  Entries may be files or directories, absolute
   * or relative; relative ones resolve against the bun subprocess's cwd (the
   * current one), and every entry reaches bun as a path (absolute, or ./-relative
   * for a list too long for the argv budget) — see where runBunTests appends them
   * for why. When omitted, Bun performs its normal file discovery.
   */
    testFiles?: string[]

    /**
   * When true, adds Bun's `--smol` flag, which trades some speed for a
   * significantly smaller JavaScriptCore heap footprint. Recommended on
   * memory-constrained machines, especially at higher Stryker `concurrency`
   * (peak memory = concurrency × per-run suite footprint).
   */
    smol?: boolean

    /**
   * Soft memory ceiling in bytes for the child process's resident set size
   * (RSS). When set, the child's RSS is polled periodically (see
   * {@link rssCheckIntervalMs}); if it exceeds this value the child is killed
   * (SIGTERM, escalating to SIGKILL) and the run resolves with
   * `timedOut: true` and `memoryLimitExceeded: true` — a clean, attributable
   * failure for that one run rather than system-wide swap exhaustion.
   *
   * This is a polled userspace check, not a kernel-enforced limit: it can
   * overshoot the threshold between polls, and it is only as reliable as the
   * underlying RSS probe (see {@link getProcessRssBytes}). Omit to disable.
   */
    maxChildRss?: number

    /**
   * Poll interval in milliseconds for the {@link maxChildRss} check.
   * @default 1000
   */
    rssCheckIntervalMs?: number

    /**
   * Callback invoked once, at the moment {@link maxChildRss} is exceeded and
   * the kill has been initiated. Receives the observed RSS in bytes. Intended
   * for the caller to log a diagnostic warning.
   */
    onMemoryLimitExceeded?: (rssBytes: number) => void

    /**
   * Maximum `bun test` spawn nesting depth. A call made from a process already
   * at or beyond this depth refuses to spawn and resolves with a non-zero exit
   * code instead, which is what keeps runaway self-spawning finite — see
   * "Recursion containment" in docs/internals.md for the mechanism.
   *
   * @default 1
   */
    maxSpawnDepth?: number

    /**
     * The run's timing profile, set only when profiling is on (see
     * src/run-profile.ts). The child's spawn, stderr, exit and close are
     * reported to it; when undefined nothing is timed or read for it.
     */
    profile?: RunProfile
}

export interface BunProcessResult {
    stdout:   string
    stderr:   string
    exitCode: number | null
    timedOut: boolean

    /**
   * The signal that terminated the child, as reported by the 'close' event
   * (e.g. `'SIGSEGV'` for a crash), or null when it exited normally, never
   * ran, or failed to spawn. When the runner itself killed the child
   * (`timedOut` — which also covers a {@link BunTestRunOptions.maxChildRss}
   * kill) this is the signal the runner sent, so callers must check `timedOut`
   * first to tell a runner-initiated kill from a crash.
   */
    signal: NodeJS.Signals | null

    /**
   * True when the child was killed because it exceeded {@link BunTestRunOptions.maxChildRss}.
   * Always false when `maxChildRss` was not set.
   */
    memoryLimitExceeded: boolean

    /**
   * The message of the error the child process emitted via its `'error'` event
   * (e.g. `spawn bun ENOENT`, `spawn bun EACCES`), or undefined when none was
   * emitted. When set, `bun test` never ran (or could not be managed), so
   * `exitCode` and `signal` are both null and carry no information about the
   * tests — callers must not score such a run as a kill. The same text is also
   * appended to `stderr` as `Process error: ...` for human-readable logs; use
   * this field, not stderr matching, to detect the condition.
   */
    spawnError?: string

    /**
   * True when the child exited but its stdout or stderr was still open
   * {@link STDIO_CLOSE_GRACE_MS} later (held by a process it started), so the
   * result was taken without them: `stdout` and `stderr` hold what was read up
   * to then and may be cut short. Absent otherwise.
   */
    outputIncomplete?: true
}

/**
 * Strip any bail flag the caller put in `bunArgs`, leaving every other entry
 * untouched and in its original order.
 *
 * Bail is fully runner-managed (see {@link BunTestRunOptions.bail}): mutant
 * runs bail unless Stryker's `disableBail` option is set, and dry runs never
 * bail (the full suite must run for coverage). A bail flag the user configured
 * in `bun.bunArgs` would silently re-enable or duplicate that decision if it
 * were merged in as-is, so it must be stripped rather than appended.
 *
 * Strips the bail spellings a user might plausibly write:
 *   - `--bail`     - bare flag (defaults to a threshold of 1)
 *   - `--bail=<N>` - the equals form, the only way to pass an explicit threshold
 *   - `--bail <N>` - a bare `--bail` followed by a purely-numeric token, as if
 *     `<N>` were a space-separated value
 *
 * Bun itself accepts only the first two forms. Passed the third, `<N>` is not
 * read as the flag's value but is misread as a stray positional test-file
 * filter (confirmed empirically: `bun test --bail 2` reports "did not match
 * any test files"), so if a user writes it anyway both tokens are dropped
 * together rather than leaving the numeric token behind as a broken filter.
 */
function stripBailArgs(bunArgs: readonly string[]): string[] {
    const sanitized: string[] = [];
    for(let i = 0; i < bunArgs.length; i++) {
        const arg = bunArgs[i];
        if(arg === '--bail' || arg.startsWith('--bail=')) {
            if(arg === '--bail' && /^\d+$/.test(bunArgs[i + 1])) {
                i += 1;
            }
            continue;
        }
        sanitized.push(arg);
    }
    return sanitized;
}

/**
 * Live children, so a signal arriving at this process can take them down with
 * it. Spawning `detached` removes them from this process's group, which means
 * they no longer die with it on Ctrl-C — see {@link ensureSignalCleanup}.
 */
const liveChildren = new Set<ChildProcess>();

/**
 * Kill every live child when this process is signalled, then re-raise so the
 * default disposition is preserved.
 *
 * Necessary because `detached: true` moves each child out of this process's
 * group, and therefore out of the terminal's foreground group. Stryker's own
 * UnexpectedExitHandler runs in its main process and does not tree-kill the
 * worker pool; workers die on Ctrl-C only because the terminal signals their
 * group directly. Without this, a detached child survives that and is
 * reparented to PID 1 — reintroducing the leak from the other direction.
 */
export function killAllLiveChildren(): void {
    for(const child of liveChildren) {
        killProcessTree(child, 'SIGKILL');
    }
    liveChildren.clear();
}

/** Signals worth reaping on. SIGKILL is absent because it cannot be trapped. */
const CLEANUP_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

const onCleanupSignal = (signal: NodeJS.Signals): void => {
    killAllLiveChildren();
    removeSignalCleanup();
    process.kill(process.pid, signal);
};

/**
 * Attach the signal cleanup handlers, once. Returns true when this call did the
 * attaching, false when they were already in place.
 *
 * Registration state is derived from the listener list rather than a module
 * flag, so it stays observable: a caller (or a test) can detach with
 * {@link removeSignalCleanup} and re-attach, and "did we already register"
 * never drifts from the truth.
 */
export function ensureSignalCleanup(): boolean {
    // Stryker disable next-line ConditionalExpression,BlockStatement: without this guard every spawn adds another listener; covered by 'attaches its signal listeners once and is idempotent thereafter'
    if(process.listeners(CLEANUP_SIGNALS[0]).includes(onCleanupSignal)) {
        return false;
    }
    for(const s of CLEANUP_SIGNALS) {
        process.on(s, onCleanupSignal);
    }
    return true;
}

/** Detach the handlers attached by {@link ensureSignalCleanup}. */
export function removeSignalCleanup(): void {
    for(const s of CLEANUP_SIGNALS) {
        process.off(s, onCleanupSignal);
    }
}

/**
 * Signal a spawned child and everything it spawned in turn.
 *
 * The child leads its own process group (spawned `detached`), so signalling the
 * group reaches processes the test suite itself spawned. Signalling only the
 * direct child — the plain `ChildProcess.kill()` this replaces — leaves those
 * grandchildren alive and reparented to PID 1, where nothing ever reaps them.
 *
 * Falls back to signalling the child directly when the group signal could not
 * be delivered, so this is never weaker than the call it replaced.
 */
function killProcessTree(childProcess: ChildProcess, signal: NodeJS.Signals): boolean {
    const pid = childProcess.pid;
    // Stryker disable next-line ConditionalExpression,EqualityOperator,LogicalOperator,BlockStatement: pid is undefined only when spawn itself failed; both arms are covered by 'signals the process group' and 'falls back to the direct child when the group signal fails'
    if(pid === undefined || !killProcessGroup(pid, signal)) {
        childProcess.kill(signal);
        return false;
    }
    return true;
}

/**
 * Send SIGTERM to a child process, escalating to SIGKILL after a grace period
 * while its leader remains alive. The returned callback handles the other
 * lifecycle: if the leader exits first after a successful group SIGTERM, its
 * descendants are reaped immediately and the stale timer is cancelled.
 *
 * Both signals go to the child's whole process group — see
 * {@link killProcessTree}.
 */
function killWithEscalation(childProcess: ChildProcess, isClosed: () => boolean, gracePeriodMs: number): () => void {
    const pid = childProcess.pid;
    const signalledGroup = killProcessTree(childProcess, 'SIGTERM');
    let hasEscalated = false;
    const escalationHandle = setTimeout(() => {
        // Stryker disable next-line ConditionalExpression,BlockStatement: escalation guard — skipping SIGKILL when the process already exited is covered by 'does not escalate to SIGKILL when the process exits within the grace period'; the escalation-fires case is covered by 'escalates to SIGKILL when the process ignores SIGTERM'
        if(!isClosed()) {
            hasEscalated = true;
            killProcessTree(childProcess, 'SIGKILL');
        }
    }, gracePeriodMs);

    return () => {
        clearTimeout(escalationHandle);
        // The leader can exit on SIGTERM while descendants remain in its group.
        // Reap that already-signalled group immediately, before a delayed timer
        // leaves the dead leader's numeric PID/PGID available for reuse. Never
        // fall back to the direct child here: its exit event proves that handle
        // is no longer a valid signal target.
        if(!hasEscalated && signalledGroup && pid !== undefined) {
            hasEscalated = true;
            killProcessGroup(pid, 'SIGKILL');
        }
    };
}

/**
 * Run bun test with the specified options
 */
export async function runBunTests(options: BunTestRunOptions): Promise<BunProcessResult> {
    // Recursion ceiling, checked before anything else is built: refusing here is
    // what makes runaway self-spawning terminate, and nothing in spawnBunTests
    // is worth computing for a call that will not spawn.
    const spawnDepth = readSpawnDepth(process.env[SPAWN_DEPTH_ENV]);
    const maxSpawnDepth = options.maxSpawnDepth ?? DEFAULT_MAX_SPAWN_DEPTH;
    if(!Number.isSafeInteger(maxSpawnDepth) || maxSpawnDepth < 1) {
        return {
            stdout:              '',
            stderr:              `stryker-bun-runner: invalid maxSpawnDepth=${String(maxSpawnDepth)}; expected a positive integer.`,
            exitCode:            1,
            signal:              null,
            timedOut:            false,
            memoryLimitExceeded: false,
        };
    }
    // Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: removing or inverting this guard restores the unbounded self-spawning it exists to stop; covered by 'refuses to spawn at the depth ceiling'
    if(spawnDepth >= maxSpawnDepth) {
        return {
            stdout:              '',
            stderr:              `stryker-bun-runner: refusing to spawn \`bun test\` at nesting depth ${spawnDepth} (maxSpawnDepth=${maxSpawnDepth}). A test run spawned by this runner tried to spawn another one; this is almost always runaway recursion. See the bun.maxSpawnDepth option.`,
            exitCode:            1,
            signal:              null,
            timedOut:            false,
            memoryLimitExceeded: false,
        };
    }

    return spawnBunTests(options, spawnDepth);
}

/**
 * The child's environment: this process's, the configured extra variables,
 * and the `__STRYKER_*` variables the coverage preload reads.
 */
function buildChildEnv(options: BunTestRunOptions, spawnDepth: number): Record<string, string | undefined> {
    const env: Record<string, string | undefined> = {
        ...process.env,
        ...options.env,
    };

    // Each variable the coverage preload reads is set from this run's options or
    // cleared, never inherited. A run nested inside another one (a test suite that
    // drives this runner, as this package's own integration tests do under Stryker)
    // inherits the outer child's values through process.env: an inherited active
    // mutant switches off the nested dry run's coverage collection, an inherited
    // hit limit arms it in the wrong run (and an inherited token would let it sign
    // a sentinel the outer runner accepts), an inherited coverage file or sync
    // port and token point the nested preload at the outer run's file and sync
    // server, and an inherited plan or watch list makes it import, record or watch
    // for the outer run.
    const preloadVars: Record<string, string | undefined> = {
        __STRYKER_ACTIVE_MUTANT__:   options.activeMutant === '' ? undefined : options.activeMutant,
        __STRYKER_HIT_LIMIT__:       options.hitLimit === undefined ? undefined : String(options.hitLimit),
        __STRYKER_HIT_LIMIT_TOKEN__: options.hitLimitToken,
        __STRYKER_COVERAGE_FILE__:   options.coverageFile === '' ? undefined : options.coverageFile,
        [COVERAGE_KEYS_ONLY_ENV]:    options.coverageKeysOnly === true ? '1' : undefined,
        __STRYKER_SYNC_PORT__:       options.syncPort ? String(options.syncPort) : undefined,
        [SYNC_TOKEN_ENV]:            options.syncToken,
        [DRY_RUN_PLAN_ENV]:          options.dryRunPlan,
        [WATCH_LIST_ENV]:            options.watchList,
        [LIFELINE_FD_ENV]:           String(LIFELINE_FD),
    };
    for(const [name, value] of Object.entries(preloadVars)) {
        if(value === undefined) {
            delete env[name];
        } else {
            env[name] = value;
        }
    }

    // Stamp the child's nesting depth so that, if the suite it runs turns
    // around and drives this runner again, that nested call can see how deep it
    // already is — see maxSpawnDepth.
    env[SPAWN_DEPTH_ENV] = String(spawnDepth + 1);
    // The directory Stryker was started in belongs to Stryker's processes: a run nested in this child records its own.
    delete env[PROJECT_DIR_ENV];
    if(options.profile) {
        delete env[PROFILE_ENV];
    }
    // A profiled dry run's preload reports its own timings on stderr (see formatPreloadTimings).
    if(options.profile && options.syncPort) {
        env[PRELOAD_TIMINGS_ENV] = '1';
    } else {
        delete env[PRELOAD_TIMINGS_ENV];
    }
    return env;
}

/**
 * Build the argv/env and run the child. Split from {@link runBunTests} so the
 * recursion ceiling is decided before any of this work happens.
 */
async function spawnBunTests(options: BunTestRunOptions, spawnDepth: number): Promise<BunProcessResult> {
    const profile = options.profile;
    profile?.beginSpawn(options.bail === true, options.testFiles, options.testNamePattern);
    // Stryker disable next-line StringLiteral: mutating 'test' removes the bun test subcommand → bun exits immediately with no tests run → Timeout
    const args = ['test'];

    // Add inspector debugging if specified
    // Note: We use --inspect (not --inspect-wait) because Bun doesn't support
    // Runtime.runIfWaitingForDebugger to resume after connection.
    // This means tests start immediately, so we must connect quickly.
    // The host is pinned to 127.0.0.1 rather than left bare (`--inspect=<port>`):
    // bun binds a bare --inspect=<port> to ::1 only, but InspectorClient dials
    // whatever host bun echoes back in its "Listening:" banner (see the stderr
    // handler below) through Node's `net.connect`, which resolves the literal
    // string "localhost" to 127.0.0.1 via an internal fast path that ignores
    // /etc/hosts and --dns-result-order. On any host with that v4/v6 split
    // (observed in Docker Desktop for Mac) a bare port produces a deterministic
    // ECONNREFUSED. Pinning bind and dial to the same explicit 127.0.0.1
    // eliminates the mismatch. This is behavioral, not diagnostic, so unlike
    // the disables below it is intentionally left un-disabled and is covered by
    // the exact-arg assertion in process-runner.test.ts (inspector debugging).
    // Port 0 lets bun bind whatever free port the OS hands it; the stderr handler
    // below reads the real port from bun's banner. A port probed free in advance
    // and then released can be bound by another process before bun gets to it,
    // and bun then exits with EADDRINUSE.
    // Stryker disable next-line ConditionalExpression,BlockStatement: all mutations here remove required args, causing dryRun to never emit inspector URL → Timeout
    if(options.inspect) {
        args.push('--inspect=127.0.0.1:0');
    }

    // Override the project bunfig with a sanitized copy to prevent coverage
    // thresholds and onlyFailures from interfering with mutation testing
    // (mutant runs get its copy with onlyFailures on: see mutantRunBunfigPath).
    // NOTE: bun requires the equals form here; `--config PATH` is silently
    // ignored and PATH is then consumed as a positional test-file filter.
    // Stryker disable StringLiteral: mutating --config=/--preload/--test-name-pattern/--max-concurrency removes required flags → coverage/filter broken → Timeout
    if(options.bunfigPath) {
        args.push(`--config=${options.bunfigPath}`);
    }

    // Add preload script if specified
    if(options.preloadScript) {
        args.push('--preload', options.preloadScript);
    }

    // Add test name pattern filter if specified
    if(options.testNamePattern) {
        args.push('--test-name-pattern', options.testNamePattern);
    }

    // Add bail flag if requested
    if(options.bail) {
        args.push('--bail');
    }

    // Force sequential execution if requested
    if(options.sequentialMode) {
        args.push('--max-concurrency=1');
    }
    // Stryker restore StringLiteral

    // Reduce Bun's JavaScriptCore heap growth at the cost of some speed.
    // Useful on memory-constrained machines, especially at higher Stryker
    // `concurrency` — see "Memory containment" in docs/internals.md.
    if(options.smol) {
        args.push('--smol');
    }

    // Add any additional bun args, with any user-supplied bail flag stripped out —
    // bail is fully runner-managed (see stripBailArgs above and options.bail),
    // so a bail flag configured here must never be merged into the spawned argv.
    // Stryker disable next-line EqualityOperator,ConditionalExpression: length >= 0 is equivalent to length > 0 for empty arrays (spreading [] is a no-op); ConditionalExpression would cause spread of undefined
    if(options.bunArgs && options.bunArgs.length > 0) {
        args.push(...stripBailArgs(options.bunArgs));
    }

    // Append explicit test file paths as positional arguments.
    // A path argument to `bun test` tells it exactly which file to load, and path
    // arguments run in the order given — the order the runner relies on for its
    // cheapest-first mutant runs. Only an argument that IS a path counts: bun takes
    // one without a leading `/`, `./` or `../` (`tests/a.test.ts`) as a substring
    // filter, runs every discovered file that contains it (a `dist/tests/a.test.ts`
    // copy too), and runs the matches in its own directory-scan order whatever the
    // argument order (all measured on bun 1.4.2). So every entry is passed absolute,
    // resolved against the cwd the child is spawned in, or, when the list is too
    // long for the argv budget, as a ./-relative path (see buildTestFileArgs).
    // Bun still prints file headers relative to that cwd.
    // Stryker disable next-line EqualityOperator,ConditionalExpression,BlockStatement: length >= 0 equivalent to > 0 for empty arrays; spread of [] is a no-op; BlockStatement: removing body means bun runs all tests instead of targeted subset → coverage non-determinism → Timeout
    if(options.testFiles && options.testFiles.length > 0) {
        args.push(...buildTestFileArgs(options.testFiles).args);
    }

    const env = buildChildEnv(options, spawnDepth);

    // Stryker disable next-line BlockStatement: removing entire Promise body means resolve() never called → Timeout
    return new Promise((resolve) => {
        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let timedOut = false;
        let processKilled = false;
        let memoryLimitExceeded = false;
        let hasClosed = false;
        let rssIntervalHandle: ReturnType<typeof setInterval> | undefined;
        let stdioCloseHandle: ReturnType<typeof setTimeout> | undefined;
        let onLeaderExitDuringTermination: (() => void) | undefined;
        let onAbort: (() => void) | undefined;

        // If an AbortSignal was provided and is already aborted, resolve immediately
        // Stryker disable next-line ConditionalExpression,BlockStatement: abort-before-spawn guard; mutation caught by 'aborts child process when signal fires'
        if(options.signal?.aborted) {
            resolve({ stdout: '', stderr: '', exitCode: null, signal: null, timedOut: true, memoryLimitExceeded: false });
            return;
        }

        // Typed as SpawnOptions (not a tuple) so TypeScript preserves stdout/stderr as
        // Readable | null — the conditional guards below are then genuinely necessary.
        // In practice these are always non-null with stdio:'pipe', but mocks and edge-case
        // spawn failures can produce null streams.
        // `detached: true` makes the child the leader of a new process group, so
        // killWithEscalation can signal the whole group and reach anything the
        // test suite spawned. Without it a grandchild outlives every kill path
        // here and is reparented to PID 1. The child is deliberately not
        // unref()'d: the parent still owns it and must still await its exit.
        // Fd 3 (LIFELINE_FD) is the child's parent lifeline: this process holds
        // the other end and never writes to or closes it, so the child reads
        // end-of-file exactly when this process is gone — see
        // watchParentLifeline in the coverage preload.
        const spawnOpts: SpawnOptions = {
            env,
            stdio:    ['ignore', 'pipe', 'pipe', 'pipe'],
            cwd:      process.cwd(),
            detached: true,
        };
        try {
            options.onSpawn?.([options.bunPath, ...args]);
        } catch{
            // A diagnostic callback must never change how the run behaves: not whether the child is spawned, nor how the run ends.
        }
        const childProcess = spawn(options.bunPath, args, spawnOpts);
        profile?.mark('spawned');

        // Track the child so a signal arriving here takes it down too — being
        // detached, it no longer dies with this process on its own.
        liveChildren.add(childProcess);
        ensureSignalCleanup();

        const beginTermination = (): boolean => {
            // Timeout, abort, and the asynchronous RSS poll can converge in the
            // same turn. Only the first trigger owns the TERM/KILL lifecycle.
            if(processKilled) {
                return false;
            }
            processKilled = true;
            timedOut = true;
            onLeaderExitDuringTermination = killWithEscalation(childProcess, () => hasClosed, KILL_GRACE_PERIOD_MS);
            return true;
        };

        // Set up timeout — escalate SIGTERM→SIGKILL via the shared helper so a
        // process that responds promptly to SIGTERM isn't needlessly SIGKILLed.
        // Stryker disable next-line BlockStatement: removing timeout kill body means child process runs forever → Timeout on the Stryker test for this mutation
        const timeoutHandle = setTimeout(() => {
            beginTermination();
        }, options.timeout);

        // Wire up the AbortSignal if provided.
        // On abort: send SIGTERM for a graceful shutdown; if the process is still
        // alive after the grace period, escalate to SIGKILL.  The promise resolves
        // with timedOut:true to signal the caller that we stopped early.
        // Stryker disable next-line ConditionalExpression,BlockStatement: abort-signal wiring; mutation caught by 'aborts child process when signal fires'
        if(options.signal) {
            // The timeout timer is left running: beginTermination() makes its
            // later firing a no-op, and close/error clear it.
            onAbort = (): void => {
                beginTermination();
            };
            // Stryker disable next-line ObjectLiteral,BooleanLiteral: AbortSignal 'abort' fires at most once per controller (spec guarantee — WHATWG DOM §9.1), so { once: true } is semantically redundant; mutating to {} or { once: false } is equivalent
            options.signal.addEventListener('abort', onAbort, { once: true });
        }

        // Wire up the soft memory ceiling if requested. Polls the child's RSS
        // and kills it (with the same SIGTERM→SIGKILL escalation) if it's
        // exceeded, converting a runaway run into a clean, attributable
        // failure instead of unbounded growth. See BunTestRunOptions.maxChildRss.
        if(options.maxChildRss !== undefined) {
            const rssLimit = options.maxChildRss;
            const checkMemoryCeiling = async (): Promise<void> => {
                // Defensive re-entrancy guard: setInterval ticks are fire-and-forget
                // (not awaited), so in principle a new tick could start while an
                // earlier tick's RSS probe is still pending. In practice, Node/Bun
                // drain the microtask queue between timer macrotasks, so by the time
                // a later tick's synchronous prefix runs, an already-settled earlier
                // tick has already flipped hasClosed/memoryLimitExceeded and cleared
                // the interval — this guard is not reachable under real timer
                // semantics, only defensive against a future change to that ordering.
                // Stryker disable next-line all: unreachable under real timer semantics; see comment above — not exercised by tests
                if(hasClosed || processKilled) {
                    return;
                }
                const pid = childProcess.pid;
                // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: pid can be undefined for a spawn that failed before assignment; covered by 'does not probe RSS when the child has no pid'
                if(pid === undefined) {
                    return;
                }
                const rssBytes = await getProcessRssBytes(pid);
                // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement,LogicalOperator: null probe result (unknown RSS) must not be treated as exceeding the ceiling; covered by 'does not kill when the RSS probe returns null'; the hasClosed re-check guards against the process closing while the probe awaited
                // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- hasClosed is set by the 'close'/'error' handlers, a different closure; TypeScript cannot track that cross-await mutation
                if(rssBytes === null || hasClosed) {
                    return;
                }
                if(rssBytes > rssLimit) {
                    if(!beginTermination()) {
                        return;
                    }
                    memoryLimitExceeded = true;
                    // Stryker disable next-line ConditionalExpression: equivalent mutant — rssIntervalHandle is always defined at this point (assigned synchronously right after this whole maxChildRss block starts, before any tick can run); mutating the guard to `true` only changes clearInterval's argument from a real handle to itself, never to undefined
                    if(rssIntervalHandle) {
                        clearInterval(rssIntervalHandle);
                    }
                    options.onMemoryLimitExceeded?.(rssBytes);
                }
            };
            rssIntervalHandle = setInterval(() => {
                // eslint-disable-next-line @typescript-eslint/no-floating-promises -- fire-and-forget poll tick; errors are already swallowed inside getProcessRssBytes
                checkMemoryCeiling();
            }, options.rssCheckIntervalMs ?? 1000);
            // Don't let the poller keep the event loop alive on its own.
            rssIntervalHandle.unref();
        }

        // Collect stdout silently - don't forward to parent to avoid interfering with Stryker's progress reporter
        if(childProcess.stdout) {
            // Stryker disable next-line BlockStatement: removing this data handler means stdout is never collected; all tests that check result.stdout would fail
            childProcess.stdout.on('data', (data: Buffer) => {
                stdoutChunks.push(data);
            });
        }

        // Collect stderr and watch for inspector WebSocket URL
        // Stryker disable BooleanLiteral,BlockStatement,StringLiteral: all mutations here either prevent stderr collection or inspector URL delivery → dryRun never resolves → Timeout
        let inspectorUrlExtracted = false;
        if(childProcess.stderr) {
            childProcess.stderr.on('data', (data: Buffer) => {
                stderrChunks.push(data);
                profile?.onStderr(data);

                // If inspector is enabled, parse stderr for WebSocket URL
                if(options.inspect && !inspectorUrlExtracted && options.onInspectorReady) {
                    const text = Buffer.concat(stderrChunks).toString();
                    // Look for pattern: "Listening:\n  ws://127.0.0.1:PORT/SESSION_ID"
                    // Bun echoes back whatever host we passed to --inspect (verified: bare
                    // port → "ws://localhost:...", "--inspect=127.0.0.1:P" → "ws://127.0.0.1:...").
                    // The capture group below is host-agnostic and passed to onInspectorReady
                    // (and from there straight into InspectorClient's dial URL) verbatim — so
                    // pinning the bind host to 127.0.0.1 above is sufficient to keep bind and
                    // dial identical; no host rewriting is needed here.
                    // ANSI escapes are stripped before matching. When stderr is an
                    // interactive terminal bun dims the URL, putting `\x1B[2m` between
                    // the newline and `ws://` — precisely where this pattern expects
                    // only whitespace — so the match fails and the run dies with
                    // "Failed to get inspector URL within timeout". Captured from a
                    // real terminal (bun 1.3.14, FORCE_COLOR=1):
                    //   Listening:\n  \x1B[2mws://127.0.0.1:59443/s5nbnuivpe\x1B[0m
                    // Consumers were working around this with FORCE_COLOR=0 in their
                    // Stryker config, which is invisible unless you already know; a
                    // non-TTY run never reproduces it, so it looks like a phantom.
                    // Stryker disable next-line Regex: character classes are defensive for whitespace normalization
                    const match = /Listening:[\t\v\f\r \u00A0\u1680\u2000-\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF]*\n\s*(ws:\/\/\S+)/.exec(stripAnsi(text));
                    if(match) {
                        inspectorUrlExtracted = true;
                        options.onInspectorReady(match[1]);
                    }
                }
            });
        }
        // Stryker restore BooleanLiteral,BlockStatement,StringLiteral

        /** Stop tracking the child and cancel every timer and listener of this run: its result is in. */
        const release = (): void => {
            liveChildren.delete(childProcess);
            clearTimeout(timeoutHandle);
            clearTimeout(stdioCloseHandle);
            if(options.signal && onAbort) {
                options.signal.removeEventListener('abort', onAbort);
            }
            // Stryker disable next-line ConditionalExpression: equivalent mutant — when rssIntervalHandle is undefined (maxChildRss not set), clearInterval(undefined) is a silent no-op in Node/Bun; mutating the guard to `true` cannot introduce an observable difference
            if(rssIntervalHandle) {
                clearInterval(rssIntervalHandle);
            }
        };

        // The exit event fires as soon as the leader is reaped, while close can
        // be delayed by a descendant that inherited one of its stdio streams —
        // indefinitely, by one outside the group that no kill here reaches. So
        // the run ends at close, or STDIO_CLOSE_GRACE_MS after exit with the
        // output read by then, whichever comes first.
        childProcess.on('exit', (code, signal) => {
            profile?.mark('exit');
            onLeaderExitDuringTermination?.();
            stdioCloseHandle = setTimeout(() => {
                release();
                resolve({
                    stdout:           Buffer.concat(stdoutChunks).toString(),
                    stderr:           Buffer.concat(stderrChunks).toString(),
                    exitCode:         processKilled ? null : code,
                    signal:           signal ?? null,
                    timedOut,
                    memoryLimitExceeded,
                    outputIncomplete: true,
                });
            }, STDIO_CLOSE_GRACE_MS);
        });

        // Handle process exit
        // Stryker disable next-line BlockStatement,StringLiteral: Promise.resolve never called without 'close' handler → Timeout
        childProcess.on('close', (code, signal) => {
            profile?.mark('close');
            hasClosed = true;
            onLeaderExitDuringTermination?.();
            release();

            resolve({
                stdout:   Buffer.concat(stdoutChunks).toString(),
                stderr:   Buffer.concat(stderrChunks).toString(),
                exitCode: processKilled ? null : code,
                // `?? null`: a normal exit reports a null signal, but be tolerant of mocks/older callers passing none.
                signal:   signal ?? null,
                timedOut,
                memoryLimitExceeded,
            });
        });

        // Handle process errors
        // Stryker disable next-line BlockStatement: emptying this handler means resolve() is never called on a spawn/child error → Timeout — expected, mirrors the 'close' handler's disable comment above
        childProcess.on('error', (error) => {
            profile?.mark('close');
            hasClosed = true;
            onLeaderExitDuringTermination?.();
            release();
            const stderrOutput = Buffer.concat(stderrChunks).toString();

            resolve({
                stdout:     Buffer.concat(stdoutChunks).toString(),
                stderr:     `${stderrOutput}\nProcess error: ${error.message}`,
                exitCode:   null,
                signal:     null,
                timedOut,
                memoryLimitExceeded,
                spawnError: error.message,
            });
        });
    });
}
