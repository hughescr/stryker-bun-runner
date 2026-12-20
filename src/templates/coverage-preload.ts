/**
 * Coverage preload script
 * This script is loaded before tests run to collect mutation coverage data
 * Note: This is a template file with a placeholder import that gets replaced at runtime
 */

import { beforeEach, afterEach, afterAll, describe, test, it } from 'bun:test';
import {
    getPreloadConfig,
    shouldCollectCoverage as shouldCollect,
    initializeStrykerNamespace,
    setActiveMutant,
    installHitLimit,
    HIT_LIMIT_TOKEN_ENV,
    RUNTIME_MUTANT_ENV,
    SYNC_TOKEN_ENV,
    DRY_RUN_PLAN_ENV,
    WATCH_LIST_ENV,
    readDryRunPlan,
    formatDryRunPlanMessage,
    describeImportError,
    buildDryRunRecord,
    mergeDryRunRecords,
    readEarlierRecord,
    writePrivateFileAtomically,
    startLoadSensors,
    moduleCache,
    instrumentedCodeHasRun,
    setUpWitness,
    serializeCoverageData,
    testKeysOnly,
    StaticGapTracker,
    writeCoverageToFile,
    guardAgainstOrphaning,
    orphanDebugLog,
    awaitRunnerReady,
    LIFELINE_FD_ENV,
    ORPHAN_DEBUG_ENV,
    PRELOAD_TIMINGS_ENV,
    formatPreloadTimings,
    formatDrainRequest,
    preloadEpochNow,
    preloadFs,
    type StrykerNamespace,
    type LateHitEntry,
    type DryRunPlan,
    type LoadSensors
} from '__PRELOAD_LOGIC_PATH__';

// Opt-in timings for STRYKER_BUN_PROFILE (the runner sets PRELOAD_TIMINGS_ENV on a
// profiled dry run only): epoch-ms points and summed durations, reported on stderr
// once the drain handshake is over. Undefined, and never touched, otherwise.
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- PRELOAD_TIMINGS_ENV from placeholder import
const timings: Record<string, number> | undefined = process.env[PRELOAD_TIMINGS_ENV] ? {} : undefined;
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- from placeholder import
const nowEpoch: () => number = preloadEpochNow;
if(timings) {
    timings['at.preloadStart'] = nowEpoch();
}

// ============================================================================
// Section 0: Orphan prevention
// ============================================================================
// Every bun test child loads this preload script (dryRun AND mutant runs), so
// the lifeline is watched unconditionally, regardless of coverage collection.
// If the Stryker worker that spawned this process dies (including via
// SIGKILL, which gives it no chance to kill its children), this process would
// otherwise run forever, or until its own --timeout is reached — see
// "Orphan prevention" in docs/internals.md. The watch is left in place for the life of the process:
// it arms no timer and does not keep bun test from exiting. Only if the
// lifeline is unavailable does it fall back to polling process.ppid on an
// unref'd interval, saying so on stderr when STRYKER_BUN_RUNNER_DEBUG is set.
guardAgainstOrphaning({
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- LIFELINE_FD_ENV from placeholder import
    fdValue:    process.env[LIFELINE_FD_ENV],
    getPpid:    () => process.ppid,
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- from placeholder import
    log:        orphanDebugLog(process.env[ORPHAN_DEBUG_ENV], (text: string) => process.stderr.write(text)),
    onOrphaned: () => {
        console.warn('[Stryker] Parent process is no longer running — terminating to avoid an orphaned bun test process');
        // eslint-disable-next-line n-js/no-process-exit, unicorn/no-process-exit -- deliberate self-termination once orphaned; nothing else can stop this process from running forever
        process.exit(1);
    },
});

// Patch .concurrent() to be regular sequential execution
// This ensures accurate coverage tracking during mutation testing
// Users can still use .concurrent() for faster normal test runs
// Use Object.defineProperty to override readonly properties
Object.defineProperty(describe, 'concurrent', { value: describe, writable: true, configurable: true });
Object.defineProperty(test, 'concurrent', { value: test, writable: true, configurable: true });
Object.defineProperty(it, 'concurrent', { value: it, writable: true, configurable: true });

interface StrykerGlobal {
    [key: string]:       unknown
    __stryker__?:        StrykerNamespace
    __mutantCoverage__?: {
        'static': Record<string, number>
        perTest:  Record<string, Record<string, number>>
    }
}

// Get environment variables
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
const config = getPreloadConfig();
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment -- Config from placeholder import
const { syncPort, syncToken, coverageFile, activeMutant, runtimeOnly, hitLimit, hitLimitToken, keysOnly } = config;
delete process.env[RUNTIME_MUTANT_ENV];
// Hide the hit-limit token from the test files, so that their output cannot carry a
// sentinel the runner accepts by accident. See formatHitLimitSentinel. This is no
// defence against project code set on forging one (a project preload that runs
// before this one reads the environment first); it need not be.
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- HIT_LIMIT_TOKEN_ENV from placeholder import
delete process.env[HIT_LIMIT_TOKEN_ENV];
// Likewise the sync token: only this preload dials the sync server, so the test
// files (and a run of this runner inside them) never see it. The project's own
// [test].preload scripts load before this one, though, and can read both tokens.
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- SYNC_TOKEN_ENV from placeholder import
delete process.env[SYNC_TOKEN_ENV];
// The dry-run plan and the mutant-run watch list are this preload's alone too: a
// run of this runner inside the tests must not find the outer run's files.
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- DRY_RUN_PLAN_ENV from placeholder import
const planFile: string | undefined = process.env[DRY_RUN_PLAN_ENV];
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- DRY_RUN_PLAN_ENV from placeholder import
delete process.env[DRY_RUN_PLAN_ENV];
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- WATCH_LIST_ENV from placeholder import
const watchListFile: string | undefined = process.env[WATCH_LIST_ENV];
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- WATCH_LIST_ENV from placeholder import
delete process.env[WATCH_LIST_ENV];

// The dry-run plan (DryRunPlan in src/coverage/dry-run-plan.ts): which files to import
// before the tests (publish), or a plain run that observes what the tests load (discover).
// Only a dry-run child gets one; with none, nothing is imported and no sensor installed,
// which is what every mutant run gets. The plan is a file of its own, not part of this
// preload, so the mutant runs (every other child) never parse a list whose length grows
// with the number of mutated files. A plan that cannot be read or is malformed stops the
// child before any test: running the tests with nothing imported first would publish
// coverage the runner did not ask for.
let plan: DryRunPlan | null = null;
if(planFile !== undefined && !activeMutant) {
    try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
        plan = readDryRunPlan(planFile);
    } catch (error) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- from placeholder import
        preloadFs.writeSync(2, `${formatDryRunPlanMessage(planFile, error instanceof Error ? error.message : String(error))}\n`);
        // eslint-disable-next-line n-js/no-process-exit, unicorn/no-process-exit -- no test may run without the plan
        process.exit(1);
    }
}
// A discovery run is a natural run of the tests: started without the inspector or the sync
// server, it waits for nobody, imports nothing first, and collects coverage (for the ids it
// reaches) whether or not it was given a coverage file to write.
// eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- DryRunPlan from placeholder import
const discovering = plan?.mode === 'discover';

// Skip coverage collection during mutant runs (only need pass/fail)
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
const shouldCollectCoverage: boolean = shouldCollect(config) || discovering;

// ============================================================================
// Section 1: WebSocket Sync (receive test start events)
// ============================================================================
let ws: WebSocket | null = null;

// Bound on how long the final afterAll (below) waits for the runner's drain
// acknowledgment before giving up and proceeding as if drained — see
// "Inspector-stream drain handshake" further down.
// The runner now sends 'drained' once its own wait settles — INCLUDING when
// it gave up (silence or absolute ceiling) — so this timer only ever governs
// if the sync channel itself is dead or unresponsive. Deliberately ABOVE the
// runner-side absolute ceiling (DRAIN_ACK_ABSOLUTE_CEILING_MS in
// src/drain-handshake.ts) so a stuck wait is always governed by that shorter
// ceiling first.
const DRAIN_ACK_TIMEOUT_MS = 40_000;
// The final afterAll's own timeout. Without one it inherits the suite's per-test
// timeout (bun's 5 s default, or --timeout), which a drain wait that falls back
// to the runner's 4 s silence bound can outlast: bun then fails the hook and, under
// --isolate, starts the next test file while the runner is still serving this
// file's drain request. So it is set above the wait's own bound, with room for
// what the hook does first (writing the coverage file and the dry-run record).
// No user test's or hook's timeout changes: bun applies this to this hook only.
const DRAIN_HOOK_TIMEOUT_MS = DRAIN_ACK_TIMEOUT_MS + 20_000;

// Per-file test counters for per-test coverage tracking.
//
// Bun runs multiple test files sequentially inside the same worker process,
// sharing a single preload module instance.  A module-level counter would
// increment globally across all files, making position N for file B mean
// "the (N)th test of ALL files combined" rather than "the (N)th test of B".
// The coverage mapper expects per-file counters that restart at 1 for each
// file, so we keep a Map<filePrefix, count> and reset per-file naturally.
//
// Bun.main is read DYNAMICALLY inside beforeEach (not at module init time)
// because it changes to reflect the currently-executing test file.
const perFileCounters = new Map<string, number>();

// Helper: extract a stable relative file prefix from a Bun.main absolute path.
// Strips the Stryker sandbox prefix so keys are portable across runs.
//
// Under `inPlace: true` there IS no sandbox segment to strip, and the old
// fallback here collapsed the path to its basename. That is not a portable
// prefix, it is an unmatchable one: Stryker resolves a test's fileName against
// its input files, so `example.spec.ts` became `<projectRoot>/example.spec.ts`
// matched nothing. Three symptoms followed from that one line — "Test file … not
// found in input files" warnings, spurious "Interior coverage gap detected"
// warnings (the prefix is compared for equality against the inspector's
// normalised URL), and an incremental report whose differ saw every test as
// changed (+N -N) and so reused almost nothing.
//
// Falling back to the path relative to cwd fixes all three: monorepo task
// runners invoke per-project builds with cwd set to the project root, which is
// exactly what Stryker keys its input files on. Kept in lockstep with
// normalizeTestFilePath, which must produce the same string for the equality
// check above to hold.
function extractFilePrefix(bunMain: string): string {
    if(!bunMain) {
        return 'unknown';
    }
    // Stryker disable next-line Regex: sandbox path extraction pattern
    const sandboxMatch = /\.stryker-tmp\/sandbox-[^/]+\/(.+)$/.exec(bunMain);
    if(sandboxMatch) {
        return sandboxMatch[1];
    }
    const cwd = process.cwd();
    // Stryker disable next-line ConditionalExpression,BlockStatement,StringLiteral: inPlace path; covered by the preload-logic tests for cwd-relative prefixes
    if(bunMain.startsWith(`${cwd}/`)) {
        return bunMain.slice(cwd.length + 1);
    }
    // Last resort for a path outside cwd entirely (helper files, node_modules).
    return bunMain.replace(/^.*\//, '');
}

// ============================================================================
// Cross-test async coverage-bleed detection (gap-window count-delta)
// ============================================================================
// Detects fire-and-forget promise chains (or other async work) that keep
// recording mutant coverage into the `static` bucket after their originating
// test's afterEach has fired — i.e. between one test ending and the next
// test beginning ("the gap window"). Diagnostic only: see
// emitCoverageBleedWarnings in bun-test-runner.ts for how this surfaces as a
// warning; it never changes coverage attribution.
//
// lastEndedTestId / lastFilePrefix are updated in afterEach, which also opens
// the gap window (gapTracker, created in Section 2: a StaticGapTracker swaps an
// empty bucket in for the static one), and consumed in the NEXT beforeEach,
// which closes it and learns which mutants were hit in it — see both hooks below.
let lastEndedTestId: string | undefined;
let lastFilePrefix: string | undefined;
const lateHits: LateHitEntry[] = [];
// beforeEach's cache of extractFilePrefix for the test file running now: Bun.main
// changes only when bun moves on to the next file.
let lastBunMain: string | undefined;
let currentFilePrefix = '';

// Only the dry run sets a sync port. No test may start before the runner says
// 'ready', which it does once its inspector is connected, TestReporter is
// enabled and its drain handler is registered: a test that runs earlier is
// invisible to the runner, and its result and per-test coverage are lost or
// paired with the wrong test. So the wait has no deadline (the runner bounds its
// own side and stops this process if it fails), and a sync channel that fails
// or closes first ends this process with a message instead of running the
// tests unobserved; the message reaches the user in the dry run's error.
// All of that is awaitRunnerReady's (preload-logic); keep this a bare call, with
// no timer, sleep or race of its own (tests/unit/preload-logic.test.ts checks).
// The socket is kept open for the drain handshake only when collecting coverage
// (every dry run does: with coverageAnalysis 'off' it records the test keys only).
// A discovery run has no runner to wait for (it is started without the sync server).
if(syncPort && !discovering) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
    // A missing token dials a path no sync server serves, so the wait fails loudly.
    ws = await awaitRunnerReady({ syncPort, syncToken: syncToken ?? '', keepOpen: shouldCollectCoverage });
    if(timings) {
        timings['at.preloadReady'] = nowEpoch();
    }
}

// ============================================================================
// Section 2: Initialize Stryker Namespace
// ============================================================================
const g = globalThis as unknown as StrykerGlobal;
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
const strykerGlobal = initializeStrykerNamespace(g as Record<string, unknown>);
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- StrykerGlobal from placeholder import
const mutantCoverage = strykerGlobal.mutantCoverage!;
// eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
const gapTracker = new StaticGapTracker(mutantCoverage);

// Set active mutant for mutant runs
if(activeMutant) {
    // The witness (setUpWitness) must not claim a load the mutant may have caused: if a
    // project preload already ran instrumented code, the mutant may have run with it.
    // Read before setActiveMutant, which sets the field a header would have set.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
    const instrumentedBefore = watchListFile !== undefined && instrumentedCodeHasRun(strykerGlobal);
    if(runtimeOnly) {
        // Children that copy process.env at spawn time must see the same mutant as the test process.
        beforeEach(() => {
            setActiveMutant(strykerGlobal, activeMutant);
            process.env.__STRYKER_ACTIVE_MUTANT__ = activeMutant;
        });
        afterEach(() => {
            strykerGlobal.activeMutant = undefined;
            delete process.env.__STRYKER_ACTIVE_MUTANT__;
        });
    } else {
        setActiveMutant(strykerGlobal, activeMutant);
    }
    // The witness: with a watch list (files the dry run neither imported nor saw load), the
    // first execution of the mutant looks them up in the module cache and reports any found
    // on one line signed with the run's token. The list is read here, once, before any test.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
    const onFirstHit: (() => void) | undefined = watchListFile !== undefined && hitLimitToken
        ? setUpWitness({ file: watchListFile, token: hitLimitToken, disarmed: instrumentedBefore, cache: moduleCache() })
        : undefined;
    // Stryker's infinite-loop protection: arm the instrumenter's hit limit before any
    // instrumented code loads. One bun child runs one mutant, so the count starts at 0
    // here and never needs resetting. See installHitLimit. Armed only with the
    // run's token: without it the runner could not recognise the report. A witness
    // without a hit limit is armed with an infinite one, which only counts.
    if(hitLimitToken && (hitLimit !== undefined || onFirstHit !== undefined)) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
        installHitLimit(strykerGlobal, hitLimit ?? Number.POSITIVE_INFINITY, hitLimitToken, undefined, onFirstHit);
    }
}

// ============================================================================
// Section 3: Eager Module Imports (deterministic static coverage)
// ============================================================================
// Import the plan's files (L) during preload, while strykerGlobal.currentTestId
// is undefined, so their module-level mutants deterministically record to the
// `static` bucket instead of the `perTest` entry of whichever test happened to
// trigger the import first.
//
// When the plan watches candidates (the files of the eager list outside L, or all of
// it in a discovery run), the load sensors are installed first (src/coverage/load-sensors.ts),
// so candidates loaded by the imports below, by the test files or inside tests are
// seen, and the record says when. They change nothing the tests or the coverage see.
//
// This block is skipped during mutant runs (shouldCollectCoverage is false)
// so mutant runs do not pay the startup cost of importing every source file,
// or of reading the plan.
let sensors: LoadSensors | null = null;
const eagerFailures: { file: string, error: string }[] = [];
if(shouldCollectCoverage && plan !== null) {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
    sensors = plan.candidates === null ? null : startLoadSensors(plan.candidates, strykerGlobal, () => strykerGlobal.currentTestId ?? null);
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- DryRunPlan from placeholder import
    const EAGER_MODULES: string[] = plan.eager;
    for(const modPath of EAGER_MODULES) {
        try {
            // eslint-disable-next-line no-await-in-loop -- Sequential eager imports are intentional; parallel import would race on module-level side effects
            await import(modPath);
        } catch(err) {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
            eagerFailures.push({ file: modPath, error: describeImportError(err) });
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- err.message may exist at runtime
            console.warn(`[Stryker] Eager import failed for ${modPath}:`, err);
        }
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- from placeholder import
    sensors?.markEagerEnd();
    if(timings) {
        timings['at.eagerImported'] = nowEpoch();
        timings.eagerModules = EAGER_MODULES.length;
    }
} else if(timings) {
    // A profiled dry run with nothing to import first gets no plan: it imported 0 files, now.
    timings['at.eagerImported'] = nowEpoch();
    timings.eagerModules = 0;
}
// Test attempts begun, counted by this preload's beforeEach (retries included): a
// discovery run's record carries it, for the runner to compare with bun's pass count,
// and the drain request (see drainAndClose) tells the runner how many start events to expect.
let startedTests = 0;

/** Write the plan's record (src/coverage/dry-run-plan.ts), if it names a file. Never throws. */
const writeDryRunRecord = () => {
    // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- DryRunPlan from placeholder import
    if(plan === null || plan.recordFile === null) {
        return;
    }
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- DryRunPlan from placeholder import
    const recordFile: string = plan.recordFile;
    try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
        const report = sensors === null ? null : sensors.finish();
        if(timings && report !== null) {
            // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- from placeholder import
            timings['ms.sensors'] = report.sensorMs;
        }
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
        const record = buildDryRunRecord(plan, { sensors: report, eagerFailures, startedTests, coverage: strykerGlobal.mutantCoverage });
        // Under --isolate this preload runs again for each test file, in the same process: a record
        // of this launch (its nonce) that an earlier file's evaluation wrote is merged into, so that
        // the record covers the whole launch. Without --isolate the read finds no file.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
        const merged = mergeDryRunRecords(readEarlierRecord(recordFile), record);
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
        writePrivateFileAtomically(recordFile, JSON.stringify(merged));
    } catch (error) {
        // One self-contained line, like the coverage write's: the runner surfaces '[Stryker Coverage]' lines.
        console.error(`[Stryker Coverage] Failed to write the dry-run record to ${recordFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
};

// ============================================================================
// Section 4: Coverage Writing Logic
// ============================================================================

// Shared coverage writing logic
const writeCoverageData = () => {
    if(!shouldCollectCoverage || !coverageFile) {
        return;
    }

    // Test names are resolved by coverage-mapper from the inspector data, not here.
    // With coverageAnalysis 'off' (keysOnly) only the test keys are written: they tell the
    // runner which test file ran each test; no hit is written, since Stryker gets no coverage.
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
    const recorded = keysOnly ? testKeysOnly(strykerGlobal.mutantCoverage) : strykerGlobal.mutantCoverage;
    // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
    const data: string = serializeCoverageData(recorded, keysOnly ? [] : lateHits, gapTracker);
    if(timings) {
        timings['at.coverageFormatted'] = nowEpoch();
        timings['bytes.coverage'] = data.length;
    }

    try {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
        writeCoverageToFile(coverageFile, data);
        if(timings) {
            timings['at.coverageWritten'] = nowEpoch();
        }
    } catch (error) {
        // One self-contained line: the runner surfaces stderr lines starting with
        // '[Stryker Coverage]', and console.error(prefix, error) would put bun's code
        // frame on this line and the actual ENOENT/EACCES text several lines below it.
        console.error(`[Stryker Coverage] Failed to write coverage to ${coverageFile}: ${error instanceof Error ? error.message : String(error)}`);
    }
};

// ============================================================================
// Inspector-stream drain handshake
// ============================================================================
// Block (bounded) on a drain acknowledgment from the runner BEFORE closing the
// sync socket / allowing this process to exit. Without this, nothing
// synchronizes "the runner has received and processed every inspector event"
// with "this child process is allowed to exit" — a contended CPU (e.g. a
// 2-core CI box) can leave the runner's InspectorClient with an unprocessed
// backlog at the moment this process exits, silently truncating the inspector
// stream that dry run's completeness gate depends on.
//
// This IS a single bounded `await`, and an `await` genuinely yields this
// process's event loop for up to DRAIN_ACK_TIMEOUT_MS — it is not a no-op with
// respect to timer/microtask starvation, and does not pretend to be. What makes
// it safe is ordering, not avoidance: the final afterAll below writes the
// coverage snapshot to disk before calling this, so anything that executes
// during the wait cannot alter what was persisted. It must stay the LAST
// coverage-adjacent step before ws.close() — no coverage-relevant work should
// be added after it starts. Separately, it does NOT drain THIS process's own
// microtask/timer queue on purpose (that risk is documented in the LIMITATION
// comment in that afterAll); it only waits on a message sent FROM the parent
// runner process.
const drainAndClose = async (): Promise<void> => {
    if(ws && ws.readyState === WebSocket.OPEN) {
        try {
            await new Promise<void>((resolve) => {
                const wsForDrain = ws!;
                const timeout = setTimeout(() => {
                    console.warn('[Stryker] Timeout waiting for drain acknowledgment');
                    resolve();
                }, DRAIN_ACK_TIMEOUT_MS);

                wsForDrain.onmessage = (event) => {
                    if(event.data === 'drained') {
                        clearTimeout(timeout);
                        resolve();
                    }
                };

                wsForDrain.onerror = () => {
                    clearTimeout(timeout);
                    resolve();
                };

                try {
                    if(timings) {
                        timings['at.drainRequested'] = nowEpoch();
                    }
                    // With the number of times this evaluation's beforeEach ran: under --isolate bun
                    // stops answering the runner's inspector commands after the first test
                    // file, so the runner proves it has every event from the counts instead.
                    // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- Placeholder import replaced at runtime
                    wsForDrain.send(formatDrainRequest(startedTests));
                } catch {
                    clearTimeout(timeout);
                    resolve();
                }
            });
        } catch (error) {
            console.warn('[Stryker] Error during drain handshake:', error);
        }
    }
    if(timings) {
        timings['at.drained'] = nowEpoch();
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- from placeholder import
        preloadFs.writeSync(2, formatPreloadTimings(timings));
    }

    ws?.close();
};

// ============================================================================
// Section 5: Test Hooks (for per-test coverage tracking)
// ============================================================================
if(shouldCollectCoverage) {
    beforeEach(() => {
        const hookStart = timings ? performance.now() : 0;
        startedTests++;
        // Assign a stable, per-file test ID by combining the normalized test
        // file path with a per-file counter.
        //
        // Key design constraints:
        //   1. Bun runs multiple test files sequentially in one worker process,
        //      so the preload module is initialized ONCE for the whole run.
        //   2. However, Bun.main IS updated to the currently-running test file
        //      by the time each beforeEach fires.
        //   3. The coverage-mapper expects counters to restart at 1 per file
        //      (e.g. "tests/foo.test.ts@@test-1", "tests/bar.test.ts@@test-1"),
        //      so we track a separate counter per file prefix.
        //
        // @ts-expect-error -- Bun global is available at runtime but not in TS typings
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- Bun global accessed at runtime
        const bunMain = String((globalThis as unknown as { Bun?: { main?: string } }).Bun?.main ?? '');
        if(bunMain !== lastBunMain) {
            lastBunMain = bunMain;
            currentFilePrefix = extractFilePrefix(bunMain);
        }
        const filePrefix = currentFilePrefix;

        // Gap-window bleed check: this beforeEach is the END of the gap window that
        // started when the previous test's afterEach ran (see afterEach below). Closing
        // it puts the real static bucket back with the gap's hits added; any mutant hit
        // in the gap executed while no test was active — i.e. after the previous test
        // ended. The gap is always closed, so its hits always reach the static bucket.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
        const bledMutantIds: string[] = gapTracker.close();
        if(filePrefix !== lastFilePrefix) {
            // FILE-BOUNDARY SKIP: this test starts a new file relative to the last one
            // that ended. A new file's module-level code (imports, describe-level setup)
            // legitimately executes in this gap and would be indistinguishable from real
            // bleed from here, so we deliberately do not diff across a file boundary.
            // This trades missed cross-file leaks for zero file-boundary false positives,
            // which is the safer default for a diagnostic-only warning.
            lastEndedTestId = undefined;
        } else if(lastEndedTestId !== undefined && bledMutantIds.length > 0) {
            lateHits.push({ testId: lastEndedTestId, mutantIds: bledMutantIds });
        }

        const prevCount = perFileCounters.get(filePrefix) ?? 0;
        const nextCount = prevCount + 1;
        perFileCounters.set(filePrefix, nextCount);
        const testId = `${filePrefix}@@test-${nextCount}`;
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access -- StrykerGlobal from placeholder import
        strykerGlobal.currentTestId = testId;
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- MutantCoverage from placeholder import
        mutantCoverage.perTest[testId] ??= {};
        if(timings) {
            timings['at.firstTest'] ??= nowEpoch();
            timings['ms.beforeEach'] = (timings['ms.beforeEach'] ?? 0) + (performance.now() - hookStart);
            timings.tests = (timings.tests ?? 0) + 1;
        }
    });

    afterEach(() => {
        const hookStart = timings ? performance.now() : 0;
        // Record the gap-window START: which test just ended, and open the gap, so
        // the static hits until the NEXT beforeEach (above) are told apart — see
        // "Cross-test async coverage-bleed detection" above.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment -- StrykerGlobal from placeholder import
        const endedTestId: string | undefined = strykerGlobal.currentTestId;
        lastEndedTestId = endedTestId;
        if(endedTestId) {
            // The LAST '@@': the file prefix may contain one itself (a directory such as tests/x@@y/).
            const sepIdx = endedTestId.lastIndexOf('@@');
            lastFilePrefix = sepIdx === -1 ? endedTestId : endedTestId.slice(0, sepIdx);
        }
        // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
        gapTracker.open();

        // Clear currentTestId so any subsequent code records to static
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access -- StrykerGlobal from placeholder import
        strykerGlobal.currentTestId = undefined;
        if(timings) {
            timings['ms.afterEach'] = (timings['ms.afterEach'] ?? 0) + (performance.now() - hookStart);
        }
    });

    afterAll(async () => {
        if(timings) {
            timings['at.afterAll'] = nowEpoch();
            timings.afterAlls = (timings.afterAlls ?? 0) + 1;
        }
        // Final gap check, best-effort: catches bleed that has already recorded a
        // counter delta by the time afterAll runs, with no following beforeEach
        // left to catch it any other way. This preload's afterAll fires once per
        // WORKER PROCESS (empirically verified — Bun runs multiple test files
        // sequentially in one worker sharing this preload module instance), so
        // this is the single final opportunity to detect trailing bleed before
        // coverage is written below. Under --isolate bun evaluates this preload,
        // and runs this hook, once per test file instead (measured on bun 1.4.5):
        // the coverage file is appended to, and the dry-run record merged, each time.
        //
        // LIMITATION: this only sees hits that execute before afterAll itself
        // runs. A queued timer or promise continuation that is still pending
        // when afterAll fires (and settles afterward, e.g. during process
        // teardown) is never observed — there is no later hook to diff against.
        // Fully catching trailing leaks would need a deliberate strict-drain
        // mode (draining the microtask/timer queue before treating the run as
        // over) — deliberately out of scope here (event-loop starvation risk);
        // see "Coverage bleed" in docs/internals.md. Closing the gap also puts its
        // hits into the static bucket, which must happen before the write below.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access -- Placeholder import replaced at runtime
        const trailingBleed: string[] = gapTracker.close();
        if(lastEndedTestId !== undefined && trailingBleed.length > 0) {
            lateHits.push({ testId: lastEndedTestId, mutantIds: trailingBleed });
        }

        // Coverage must be finalized — gap check above, then the write itself —
        // BEFORE the drain-ack wait below, not after. The wait yields this
        // process's event loop for up to DRAIN_ACK_TIMEOUT_MS; if it ran first,
        // any stray timer or promise continuation left behind by the last test
        // could fire during that yield, touch mutantCoverage.static, and leak
        // into the persisted snapshot — reintroducing exactly the class of risk
        // the gap-window bleed check above exists to catch. Writing first means
        // the snapshot is already on disk before that window even opens, so
        // nothing that runs during the wait can affect what was persisted.
        writeCoverageData();
        // Clear the accumulator now that it has been written out.
        lateHits.length = 0;
        // The plan's record goes out next, still before the wait below and for the same
        // reason: the sensors' last look and the record are final before anything a
        // stray timer does during that wait. In a discovery run this is the only output.
        writeDryRunRecord();

        // Last: the drain handshake (see drainAndClose), once the snapshot is on disk.
        await drainAndClose();
    }, DRAIN_HOOK_TIMEOUT_MS);
}
