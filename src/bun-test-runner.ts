/**
 * Main TestRunner implementation for Bun
 * Implements the Stryker TestRunner API
 */

import { randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CoverageAnalysis, MutantCoverage, StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { tokens, commonTokens } from '@stryker-mutator/api/plugin';
import {
    DryRunStatus,
    MutantRunStatus,
    TestStatus,
    determineHitLimitReached,
    toMutantRunResult,
    type TestRunner,
    type CompleteDryRunResult,
    type DryRunOptions,
    type DryRunResult,
    type MutantRunOptions,
    type MutantRunResult,
    type TestRunnerCapabilities,
    type SuccessTestResult,
    type FailedTestResult,
    type SkippedTestResult
} from '@stryker-mutator/api/test-runner';
import {
    ABORT_MARKER_FILE,
    campaignFingerprint,
    newGeneration,
    newLaunchFile,
    newRecordFile,
    parseCampaignState,
    readAbortMarker,
    readRecordFile,
    readRegistryCampaign,
    removeQuietly,
    watchListFileFor,
    writeAbortMarker,
    type CampaignState
} from './coverage/dry-run-files.js';
import {
    LISTED_ENTRIES,
    budgetMessage,
    discoveryAfterFailedRunMessage,
    displayError,
    displayName,
    discoveryFailedMessage,
    eagerFailureMessage,
    handOffProblemMessage,
    importListOneRunMessage,
    importListTwoRunMessage,
    lateLoadEntries,
    lateLoadMessage,
    listOverflow,
    listText,
    loadedByListMessage,
    lostMessage,
    missMessage,
    namedMessage,
    publishedFailedMessage,
    refuseMessage,
    scanMessage,
    scanUnusableMessage,
    shownPath,
    staleRegistryMessage,
    unpublishedCampaignMessage,
    witnessMessage,
    type HandedSummary,
    type RunOrdinal
} from './coverage/dry-run-messages.js';
import {
    acceptDiscovery,
    budgetWarning,
    correctStrykerTimeout,
    decideFromScan,
    discoveryPlan,
    eagerFailuresOf,
    legacyReason,
    lostIds,
    oneRunOutcome,
    ownRecord,
    publishPlan,
    readDiscoveryRecord,
    readObservationRecord,
    readWatchListProblem,
    readWitnessReport,
    scanLaunchArguments,
    selectAlways,
    selectList,
    timeoutCorrection,
    twoRunOutcome,
    unscannedTestFiles,
    watchList,
    type AlwaysImportOption,
    type CandidateObservation,
    type DiscoveryRecord,
    type DryRunPlan,
    type DiscoveryVerdict,
    type HandedFile,
    type HandOffBudget,
    type ImportDiscoveryOption,
    type ImportScanInput,
    type LegacyDecision,
    type ListDecision,
    type ObservationRecord,
    type PublishedRunFacts,
    type RecordRead,
    type ScanDecision
} from './coverage/dry-run-plan.js';
import { creditHandedCoverage, handedCredits, holdsAnyId, testsByFile, unreadHandedFiles, type HandedCredit } from './coverage/handed-coverage.js';
import { failedScanResult, HAND_OFF_BUDGET, runImportScan } from './coverage/import-scan-runner.js';
import {
    generatePreloadScript,
    cleanupPreloadScript,
    writeDryRunPlan,
    writeWatchList,
    collectCoverage,
    collectLateHits,
    cleanupCoverageFile,
    resolveEagerModulesFromGlobs,
    withoutSelectedTestFiles,
    mapCoverageToInspectorIds,
    reachedOnly,
    type LateHitEntry
} from './coverage/index.js';
import { HIT_LIMIT_SENTINEL, readPreloadTimings } from './coverage/preload-logic.js';
import { DRAIN_ACK_ABSOLUTE_CEILING_MS, DRAIN_ACK_SILENCE_TIMEOUT_MS, DrainHandshake, formatGapIdList } from './drain-handshake.js';
import { findDryRunDataLoss, type CoverageKeyCounts, type DryRunCompletenessFacts } from './dry-run-completeness.js';
import { InspectorClient, type InspectorCloseInfo } from './inspector/index.js';
import type { TestInfo } from './inspector/types.js';
import { beyondCapText, confirmationTimeout, controlNotRun, creditAfterDisposal, creditFromSoloRuns, creditLoadFailures, indexTestIdsByFile, isCacheableControl, judgeControlRun, judgeSoloRun, parseTestIdsByFile, soloNotRun, TEST_ID_FILE_SEPARATOR, withControl, type ControlVerdict, type LoadFailureCandidate, type LoadFailureCredit, type SoloConfirmation, type SoloResult, type SoloVerdict } from './load-failure-killers.js';
import type { StrykerBunOptions } from './options.js';
import { headWithSummary, parseBunTestOutput, type ParsedTestResults } from './parsers/console-parser.js';
import { describeUnhandledErrors } from './parsers/unhandled-errors.js';
import { runBunTests, STDIO_CLOSE_GRACE_MS, type BunProcessResult } from './process-runner.js';
import { createWorkerProfiler, mutantRunScope, profileInspectorHandlers, type RunProfile, type WorkerProfiler } from './run-profile.js';
import { type DroppedBunfigKey, assertSupportedBunArgs, splitBunConfigArg, stripRandomizeArgs, checkBunVersion, SyncServer, generateSanitizedBunfig, cleanupSanitizedBunfig, mutantRunBunfigPath, readBunfigForScan, expandTestFileEntries, normalizeTestFilePath, normalizeTestName, buildUniqueTestName, buildProjectFileTestName, buildTestNamePattern, TEST_FILE_SUFFIX_RE, discoverTestFiles, findBuildOutputTestFiles, testNamePatternSelector, buildTestFileArgs, MAX_TEST_FILE_ARGS_BYTES, buildDiscoveryOrderIndex, duplicateNumbers, sortDuplicateGroupByLineThenDiscovery, buildPrintedNames, buildPrintedTestIndex, RESULT_TIMING_RE, testsPrintedAs, type PrintedTestIndex, saveDryRunOutput, errorText, redactSecrets, cleanDiagnosticText, escapeControlCharacters, resolveAgainstProject, resolveRunTempDir, touchRunTempDir, RUN_DIR_TOUCH_INTERVAL_MS, writePrivateFile, MutantWarnAggregator, TestFileCoverage, namedAfter, mutantIdsInInstrumentedSource, orderLikelyKillersFirst, type KillerRank, type TestFileCoverageJson } from './utils/index.js';
import { stripAnsi } from './utils/strip-ansi.js';

/**
 * Event-driven wait for the inspector URL bun prints on startup.
 *
 * `onReady` is handed to process-runner's `onInspectorReady`, which calls it
 * when bun's inspector banner is seen. `wait(child, timeoutMs)` then resolves,
 * with no polling, at the first of:
 *  - the URL arriving (`onReady` fires),
 *  - `child` settling (resolved or rejected), or
 *  - `timeoutMs` elapsing.
 * It resolves with the URL, or `null` when none arrived by then. A URL that
 * arrives after `wait` has resolved is never reported: the deadline decides.
 *
 * Child settling is the short-circuit that matters when bun cannot start at
 * all (`spawnError`, e.g. ENOENT) or exits before printing its inspector
 * banner: the URL callback fires from stdout/stderr data, which always
 * precedes the process-close that resolves `child`, so once `child` has
 * settled a URL that was printed has already been delivered and nothing can
 * set one later. Waiting out the rest of `timeoutMs` would only delay the
 * error report.
 *
 * The timeout timer is cleared as soon as the wait resolves, so nothing is
 * left armed.
 */
function createInspectorUrlWaiter(): { onReady: (url: string) => void, wait: (child: Promise<unknown>, timeoutMs: number) => Promise<string | null> } {
    let url: string | null = null;
    let wake: (() => void) | undefined;
    return {
        onReady: (readyUrl: string): void => {
            url = readyUrl;
            wake?.();
        },
        wait: async (child: Promise<unknown>, timeoutMs: number): Promise<string | null> => {
            // The URL can be delivered before `wait` is called.
            if(url) {
                return url;
            }
            let timer: ReturnType<typeof setTimeout> | undefined;
            await new Promise<void>((resolve) => {
                const finish = (): void => {
                    resolve();
                };
                timer = setTimeout(finish, timeoutMs);
                wake = finish;
                child.then(finish).catch(finish);
            });
            clearTimeout(timer);
            return url;
        },
    };
}

/**
 * Error message for a `bun test` child that emitted an `'error'` event
 * (ENOENT, EACCES, …) — the tests never ran, so there is no kill to score.
 * Shared by the dry-run and mutant-run paths so both name the cause identically.
 */
function formatSpawnErrorMessage(spawnError: string): string {
    return `could not start bun test: ${spawnError}`;
}

/**
 * User-facing dry-run error for "bun never printed its inspector URL". Carries
 * what is needed to act on it without digging through logs: the timeout and the
 * option that controls it, how the child ended, and the TAIL of stderr (where
 * e.g. `spawn bun ENOENT` or a preload resolution error lands — the head is
 * usually just startup banner), without secrets ({@link formatStderrTail}).
 */
function formatInspectorTimeoutMessage(
    inspectorTimeoutMs: number,
    child:              { exitCode: number | null, signal?: NodeJS.Signals | null, stderr: string, spawnError?: string, timedOut?: boolean, outputIncomplete?: true },
    secrets:            readonly string[]
): string {
    // The child never ran, so "exit code none" and a stderr tail would bury the real cause.
    if(child.spawnError !== undefined) {
        return formatSpawnErrorMessage(child.spawnError);
    }
    // A timedOut child was SIGTERMed by the runner's own run timeout (it hung without printing the URL), not killed externally.
    let ended = child.signal ? `terminated by signal ${child.signal}` : `exit code ${child.exitCode ?? 'none'}`;
    if(child.timedOut === true) {
        ended = 'killed by the runner after the run timeout (bun.timeout)';
    }
    const prefix = `Timeout waiting for inspector URL after ${inspectorTimeoutMs}ms (raise bun.inspectorTimeout if bun is slow to start)`;
    return `${prefix}; bun test ${ended}; last stderr: ${formatStderrTail(child, secrets)}`;
}

/**
 * The last 1000 characters of a child's stderr, trimmed, for a dry-run error:
 * the tail is where a child's own reason for exiting lands, the head is usually
 * just startup banner. The whole stderr is cleaned first ({@link cleanDiagnosticText}:
 * the inspector's addresses and `secrets` redacted), so that a cut through an
 * address cannot leave part of it unredacted. When the run's result was taken
 * before the child's output closed ({@link BunProcessResult.outputIncomplete}),
 * it says so: the tail may then be missing its end.
 */
function formatStderrTail(child: { stderr: string, outputIncomplete?: true }, secrets: readonly string[]): string {
    const tail = cleanDiagnosticText(child.stderr, secrets).trim().slice(-1000) || '(empty)';
    return child.outputIncomplete
        ? `${tail} (possibly cut short: ${formatOutputIncomplete()})`
        : tail;
}

/**
 * The inspector URL for a log line, without its path: bun's random path is all
 * that keeps another local process from attaching to the child's inspector
 * while it is listening, and debug logs are kept and shared.
 */
function redactInspectorUrl(url: string): string {
    const pathStart = url.indexOf('/', url.indexOf('//') + 2);
    return pathStart === -1 ? url : `${url.slice(0, pathStart)}/[redacted]`;
}

/** Why a child's output may be incomplete: see {@link BunProcessResult.outputIncomplete}. */
function formatOutputIncomplete(): string {
    return `bun test exited, but its output was still held open ${STDIO_CLOSE_GRACE_MS}ms later by a process it started, so the run did not wait for the rest`;
}

/**
 * User-facing dry-run error for an inspector connection (or TestReporter.enable)
 * that failed after bun printed its URL. The usual cause is the child itself
 * exiting, e.g. the coverage preload giving up when its sync channel to the
 * runner is lost, and whether the enable is refused or left unanswered is down
 * to timing; either way the child's stderr says why, so its tail goes with it.
 */
function formatInspectorConnectMessage(error: string, child: { stderr: string, outputIncomplete?: true }, secrets: readonly string[]): string {
    return `Failed to connect to Bun inspector: ${error}; last stderr: ${formatStderrTail(child, secrets)}`;
}

/**
 * The abnormal conditions behind the single post-drain `warn` in
 * {@link BunTestRunner.dryRun}. A healthy dry run — every drain request
 * proven ('ack' or 'events', see src/drain-handshake.ts), no remaining found-id
 * gaps, no duplicate found-id events — yields an empty list and therefore no
 * warn at all (the detailed drain/close/collision numbers are logged at debug
 * either way). Anything else is evidence the inspector stream may be
 * incomplete or merged: the drain-request never arrived, a wait gave up
 * ('silence'/'ceiling'), the round-trip was rejected ('send-rejected') or the
 * connection closed first ('closed'), found-id gaps remain, or the Bun
 * TestReporter id-collision bug was observed (duplicate found-id events). The
 * WebSocket close code is NOT a condition: bun closes the socket with 1006
 * (wasClean false) after the drain ack on every healthy run.
 */
function collectAbnormalDrainProblems(data: {
    /** {@link DrainHandshake.proven}. */
    drainProven:           boolean
    /** {@link DrainHandshake.describe}. */
    drainSummary:          string
    drainRejection:        string | undefined
    finalGaps:             readonly number[]
    duplicateFoundIdCount: number
}): string[] {
    const problems: string[] = [];
    if(!data.drainProven) {
        const rejection = data.drainRejection === undefined ? '' : ` (${data.drainRejection})`;
        problems.push(`drain handshake ${data.drainSummary}${rejection}`);
    }
    // The WebSocket close code is deliberately NOT a problem here. Measured on bun 1.4.2, every
    // healthy dry run ends with close code 1006 / wasClean false / reason "Connection ended" a few
    // ms after the last frame, because the child exits right after the drain ack. A close that
    // loses data before the ack already surfaces as a non-'ack' drain; the close detail stays in
    // the debug diagnostics and the completeness gate's error message.
    if(data.finalGaps.length > 0) {
        problems.push(`${data.finalGaps.length} found-id gap(s) remaining${formatGapIdList(data.finalGaps)}`);
    }
    if(data.duplicateFoundIdCount > 0) {
        problems.push(`${data.duplicateFoundIdCount} duplicate found-id event(s) (Bun TestReporter id-collision bug)`);
    }
    return problems;
}

/** What the dry run's message builders need to know about the child's spawn. */
interface SpawnInfo {
    /** The executable and arguments the child was spawned with, once it was. */
    command?:  readonly string[]
    /** The working directory the child was spawned in (captured then: the sandbox may be gone by the time a failure is reported). */
    cwd:       string
    /** The run's sync token, a secret that must not reach a message or a file. */
    syncToken: string
}

/** `value` when it is a non-empty string, else undefined: the schema rejects an empty option, a partial options object may still carry one. */
function nonEmptyString(value: unknown): string | undefined {
    return typeof value === 'string' && value !== '' ? value : undefined;
}

/** How long the optional save of a failed dry run's output may take before the error goes out without it. */
const SAVE_TIME_LIMIT_MS = 5000;

/** The last line of a completeness error when no output file is configured. */
const OUTPUT_FILE_HINT = 'To save the full output of the bun test process when this happens, set the bun.dryRunOutputFile option to a file path in your Stryker configuration and run again.';

/**
 * Shape of the persisted dryRun registry file (version 2).
 * Version 2 adds testNameIndex: the FINAL test id (dedup ' [N]' suffix
 * included) → Bun's exact internal matching name (TestInfo.bunName), used by
 * buildTestNamePattern's exact-name fast path. Version-1 files are rejected
 * by loadRegistryFile — they can only be stale data from a prior plugin
 * version, and the reader safely degrades to the lossy pattern path.
 */
interface RegistryFileV2 {
    version:              number
    writtenAt:            number
    cachedTestNames:      string[]
    testNameIndex:        [string, string][]
    /**
     * What bun prints for a test, after its file, when that is not simply its id (see
     * buildPrintedNames), so every worker can tell which test a failing test's line names. Optional
     * and additive: without it the names are guessed from the ids.
     */
    printedNames?:        [string, string][]
    /**
     * The exact (absolute) test files Stryker's `testFiles` option selected for the
     * dry run, so workers that never ran dryRun keep to the same selection in their
     * full-suite runs. Optional and additive: absent when Stryker selected none, and
     * ignored when not a non-empty array of strings.
     */
    testFiles?:           string[]
    /**
     * How long each test file's tests took in the dry run, in ms (project-relative file,
     * the id prefix, → the sum of its tests' durations), so every worker can hand bun a
     * mutant run's files cheapest first. Optional and additive, like testFiles: a registry
     * without it (or with a malformed one) still loads, and its mutant runs keep the
     * alphabetical file order.
     */
    testFileDurations?:   [string, number][]
    /**
     * The ids of each test file's tests that ran in the dry run (project-relative file, the id
     * prefix, → its ids; see indexTestIdsByFile), so every worker can credit a test file that
     * failed to load in a mutant run with its tests (see creditFilesThatFailedToLoad). Optional
     * and additive, like testFileDurations: without it (or with one parseTestIdsByFile rejects: a
     * malformed entry, a file listed twice, an id cachedTestNames lacks or that does not start with
     * its file) such a kill keeps an empty killedBy.
     */
    testIdsByFile?:       [string, string[]][]
    /**
     * Which test files' tests executed which mutants in the dry run, static mutants
     * included (see TestFileCoverage): a table of project-relative test files, and per
     * mutant id the indices of its files, so it grows with the covered (mutant, file)
     * pairs at a few bytes each. Every worker uses it to rank a static mutant's files
     * likely killers first. Optional and additive, like testFileDurations: without it
     * (or with a malformed one) the files are ranked by name only.
     */
    mutantTestFiles?:     TestFileCoverageJson
    /**
     * How much each mutant run takes off Stryker's per-mutant timeout for the dry run's
     * extra work (the import scan, a discarded run, a discovery run; see timeoutCorrection
     * in src/coverage/dry-run-plan.ts), in ms. Optional and additive: without a usable
     * value Stryker's timeout is used unchanged.
     */
    timeoutCorrectionMs?: number
    /**
     * The campaign the publishing dry run started: its generation, the files every mutant
     * run's witness watches, and the fingerprint of the files matched by mutate (see
     * src/coverage/dry-run-files.ts). Optional and additive: without it no mutant run
     * watches anything, and no abort marker stops an init().
     */
    campaign?:            CampaignState
}

/** The registry's file name in the run's private directory. */
const REGISTRY_FILE = 'registry.json';

/** How many mutated files are read at once for their mutant ids (see unreadHandOffs). */
const SOURCE_READ_BATCH = 64;

/** Union of the per-test result shapes the runner produces for Stryker. */
type RunnerTestResult = SuccessTestResult | FailedTestResult | SkippedTestResult;

/**
 * What one dry run's launches of the tests share (see BunTestRunner.executeDryRun), K
 * apart: a dry run with coverageAnalysis 'off' has only this, as it imports nothing first.
 */
interface LaunchContext {
    readonly options:          DryRunOptions | undefined
    readonly coverageAnalysis: CoverageAnalysis | undefined
    /** The working directory when the dry run started: the project (or sandbox) directory. */
    readonly cwd:              string
    /**
     * E: every file matched by mutate, less (but for coverageAnalysis 'off', which imports
     * nothing) the files the dry run runs as tests (see withoutSelectedTestFiles).
     */
    readonly eager:            readonly string[]
    /** Every file matched by mutate, as init() resolved it: the campaign's fingerprint covers these, as init() computes it. */
    readonly matched:          readonly string[]
    /** The run's private directory, where the launches' records go. */
    readonly runDir:           string
    /** performance.now() when Stryker called dryRun. */
    readonly startedAt:        number
    readonly profile:          RunProfile | undefined
    /** d (rule 3.6): monotonic ms spent on the import scan, on a discarded run and on a discovery run. */
    extraMs:                   number
    /** How many runs of the tests this dry run has launched. */
    launches:                  number
    /**
     * H: the files of E the import scan found handed to a worker or a child process, with
     * their mutant ids and the test files that start them (set once the scan has answered;
     * none without a scan). They change nothing about the launches: see {@link handedCredits}
     * for what publication does with them.
     */
    handed:                    readonly HandedFile[]
    /** The scan's test files (its input's `tests`), which the launchers of H name; set with H. */
    handOffTests?:             readonly string[]
    /** Whether the import scan was not started, so that H was not read (M1 then says so); set when the dry run decides its shape. */
    scanNotStarted?:           boolean
    /**
     * Why a scan that was started did not read all of H (a limit, or a failure); set once it has ended. {@link handed}
     * then also holds the other files the published run does not import, each credited to every test (see unreadHandedFiles).
     */
    handOffProblem?:           string
}

/** A dry run's {@link LaunchContext} with K, for every coverageAnalysis but 'off'. */
interface DryRunContext extends LaunchContext {
    /** K: the files of E that bun.alwaysImport keeps. */
    readonly always: readonly string[]
    /** The test files the dry run hands bun, as the import scan's roots and E's test-file removal both take them. */
    readonly tests:  DryRunTestFiles
}

/**
 * The test-file arguments the dry run hands bun (undefined when bun finds the test files
 * itself), and what they make bun run (see expandTestFileEntries; undefined with no
 * arguments).
 */
interface DryRunTestFiles {
    readonly entries:  readonly string[] | undefined
    readonly expanded: { readonly files: string[] } | { readonly problem: string } | undefined
}

/** No test-file arguments, as when bun finds the test files itself. */
const NO_TEST_FILES: DryRunTestFiles = { entries: undefined, expanded: undefined };

/** What persisting a Complete published run needs (see BunTestRunner.publishDryRun). */
interface Publication {
    readonly tests:            RunnerTestResult[]
    readonly testNameIndex:    Map<string, string>
    readonly printedNames:     Map<string, string>
    readonly testFileCoverage: TestFileCoverage | undefined
    /** The coverage as the preload recorded it, before mapping (for rule 3.3's lost ids). */
    readonly rawCoverage:      MutantCoverage | undefined
    /** Coverage key (`<file>@@test-<n>`) → test name, for the messages. */
    readonly testNames:        ReadonlyMap<string, string>
    readonly processResult:    { exitCode: number | null, stderr: string }
    readonly parsed:           ParsedTestResults
    readonly totalElapsedMs:   number
}

/** One published run, once its child has exited: the result earlier versions' dry run returned for it, held back until the rules pass. */
interface PublishedPass {
    readonly result:       DryRunResult
    /** Set for a Complete result only. */
    readonly publication?: Publication
}

/** A published run with the plan it ran under. */
interface PublishedLaunch extends PublishedPass {
    /** L: what it imported first. */
    readonly list:      readonly string[]
    /** Its record, when its plan asked for one. */
    readonly record:    RecordRead<ObservationRecord> | undefined
    /** Monotonic ms from writing its plan to reading its record. */
    readonly elapsedMs: number
}

/** The files of one launch of the tests in the dry run, removed when it is done. */
interface LaunchFiles {
    /** Its plan, or undefined without a preload (init() never ran). */
    readonly planFile:   string | undefined
    readonly recordFile: string
}

/** A discovery run, once its child has exited. */
interface DiscoveryLaunch {
    readonly result:  BunProcessResult
    readonly verdict: DiscoveryVerdict
    /** The executable and arguments it was spawned with, once it was. */
    readonly command: readonly string[] | undefined
}

/** Why the two-run path runs: the scan said so, or the one run was discarded (M-miss), or it failed with named files (step 3c). */
type TwoRunCause
    = | { readonly kind: 'scan' }
      | { readonly kind: 'miss' }
      | { readonly kind: 'failed', readonly attempt: PublishedLaunch, readonly named: readonly string[] };

/** What the scan can decide once the legacy shortcut has been ruled out. */
type ShapeDecision = Exclude<ScanDecision, LegacyDecision>;

/** A write of the dry run's shared state that failed, with the file it was writing; its message is the cause's. */
class WriteFailure extends Error {
    constructor(readonly file: string, cause: unknown) {
        // Stryker disable next-line ObjectLiteral: equivalent — buildAndPersistTestRegistry catches every WriteFailure and reads only file and message, never cause
        super(errorText(cause), { cause });
    }
}

/** Run `write`, turning its failure into a {@link WriteFailure} naming `file`. */
async function writingTo<T>(file: string, write: () => Promise<T>): Promise<T> {
    try {
        return await write();
    } catch (error) {
        throw new WriteFailure(file, error);
    }
}

/** M-refuse's problem when the published run of the two-run path left no coverage to check rule 3.3 with. */
const MISSING_COVERAGE_FOR_RULE_3_3 = 'the run that publishes left no coverage data, so the runner cannot check that it reached every mutant the plain run of the tests reached';

/** The words for the first, second and third run of the tests in one dry run. */
const RUN_ORDINALS: readonly RunOrdinal[] = ['first', 'second', 'third'];

/** Whether a published run is green: Complete, with no failed test. */
function isGreen(result: DryRunResult): boolean {
    return result.status === DryRunStatus.Complete && !result.tests.some(test => test.status === TestStatus.Failed);
}

/**
 * Zip per-execution-order bun names onto FINAL test ids.
 *
 * Must run AFTER buildTestsFromInspector's duplicate-name dedup loop: that loop
 * mutates test.id/test.name in place and never reorders the array, so tests[i]
 * still corresponds to bunNames[i]. Keys are the FINAL test.id (' [N]' dedup
 * suffix included) — the exact strings Stryker later echoes back in
 * options.testFilter. Entries whose bunName is undefined (unknown-inspectorId
 * placeholders, TestInfo without bunName) are omitted so those ids stay on the
 * lossy pattern path.
 */
function buildTestNameIndex(
    tests: readonly RunnerTestResult[],
    bunNames: readonly (string | undefined)[]
): Map<string, string> {
    const testNameIndex = new Map<string, string>();
    for(const [i, test] of tests.entries()) {
        const bunName = bunNames[i];
        if(bunName !== undefined) {
            testNameIndex.set(test.id, bunName);
        }
    }
    return testNameIndex;
}

/**
 * Contiguous plain-text fragment of bun's zero-match --test-name-pattern stderr
 * (byte-verified, bun 1.3.14, including under FORCE_COLOR=3): bun ANSI-colors
 * "error:" and the quoted pattern even when piped, but never this fragment.
 * Emitted only when matches across the WHOLE run are 0 — a partial pattern
 * miss exits 0 with no error text (verified live), so this can never fire on
 * a partial miss, only a total one.
 */
// Stryker disable next-line Regex: version-coupled to bun's exact wording; see the doc comment above and mutantRun/checkRuntimeError's behavioral tests
export const ZERO_MATCH_TEST_PATTERN_RE = /matched 0 tests\./;

/**
 * How long the dry run's cleanup waits for an aborted child to exit before it removes the files
 * the child writes: past process-runner's SIGTERM-to-SIGKILL escalation and its stdio grace.
 */
export const CHILD_EXIT_WAIT_MS = 5000;

/**
 * Wait until `child` (a launch's promise, already aborted) settles, or `limitMs` passes, whichever
 * comes first, so that the files a child writes (its record, its coverage) are not removed while it
 * may still write them. Resolves at once for no child. Never rejects.
 */
export async function awaitChildExit(child: Promise<unknown> | undefined, limitMs: number): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        await Promise.race([child, new Promise<void>((resolve) => {
            timer = setTimeout(resolve, limitMs);
        })]);
    } catch{
        // A child whose promise rejects has settled too.
    } finally {
        clearTimeout(timer);
    }
}

/** What a failed test says when neither bun's console recap nor the inspector says why. */
function defaultFailureMessage(testInfo: TestInfo): string {
    return testInfo.status === 'timeout' ? 'Test timed out' : 'Test failed';
}

/**
 * Cap on how many failed-test entries formatInspectorFailureDetails lists
 * individually before collapsing the remainder into a "...and N more" line.
 * Keeps the dry-run error message bounded when a whole suite fails.
 */
const MAX_DRY_RUN_FAILURE_TESTS_LISTED = 20;

/**
 * Cap on how many coverage-bleed warnings emitCoverageBleedWarnings logs
 * individually before collapsing the remainder into a "...and N more" line.
 * Keeps dry-run log output bounded when many tests leak fire-and-forget work.
 */
const MAX_COVERAGE_BLEED_WARNINGS = 25;

/**
 * Per test file, the sum of its tests' durations (ms). The file is the id's prefix
 * (see buildProjectFileTestName), so the keys are exactly the files
 * resolveCoveringTestFiles derives from ids; tests whose id carries no file prefix
 * (console-fallback ids) are left out. Skipped tests count too, with their (near
 * zero) time. A test's duration is bun's own, so time spent loading the file or in
 * its beforeAll hooks is not counted.
 */
function sumDurationsByFile(tests: readonly RunnerTestResult[]): Map<string, number> {
    const durations = new Map<string, number>();
    for(const test of tests) {
        const sepIdx = test.id.indexOf(TEST_ID_FILE_SEPARATOR);
        if(sepIdx !== -1) {
            const file = test.id.slice(0, sepIdx);
            durations.set(file, (durations.get(file) ?? 0) + test.timeSpentMs);
        }
    }
    return durations;
}

/** `bun.bunArgs` (as spawned) for mutant runs: without `--randomize`/`--seed` (see stripRandomizeArgs). */
function mutantRunBunArgs(bunArgs: string[] | undefined): string[] | undefined {
    return bunArgs === undefined ? undefined : stripRandomizeArgs(bunArgs);
}

/** True for a `[file, ms]` registry entry. */
function isFileDurationEntry(entry: unknown): entry is [string, number] {
    return Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'number';
}

/**
 * The registry's testFileDurations as a map, or undefined when it is absent or
 * malformed. It is only advisory (it orders files, it never selects them), so a bad
 * value is ignored rather than invalidating the registry.
 */
function parseTestFileDurations(value: unknown): Map<string, number> | undefined {
    return Array.isArray(value) && value.every(entry => isFileDurationEntry(entry)) ? new Map(value) : undefined;
}

/**
 * How long the completeness gate waits, after {@link InspectorClient.expectClose}
 * is called, for the WebSocket to actually finish closing before snapshotting
 * inspector data — see the drain step in {@link BunTestRunner.dryRun}. This only
 * needs to cover the gap between child-process exit and the WS's own teardown
 * of an already-idle socket (not a real network round-trip), so it is kept short.
 */
const INSPECTOR_DRAIN_TIMEOUT_MS = 1000;

/**
 * Smallest gap between the runner's own kill of a mutant-run child and
 * Stryker's per-mutant timeout. Stryker's TimeoutDecorator starts its timer
 * (options.timeout) in the main process before the run reaches this worker, and
 * when it fires it disposes and restarts the whole worker (~1 s each) instead of
 * just reporting Timeout. The runner therefore kills first. 750 ms covers
 * process-runner's 500 ms SIGTERM→SIGKILL grace (a child that handles SIGTERM
 * only dies at the SIGKILL), plus the child's reaping, the IPC hop and the
 * runner's own pre-spawn work. A child that does not handle SIGTERM is gone
 * within ~20 ms of the kill (measured on bun 1.4.2, sync and async hangs alike).
 */
const STRYKER_TIMEOUT_MARGIN_MIN_MS = 750;
/** Proportional part of the margin: 5% of Stryker's timeout, when that is larger. */
const STRYKER_TIMEOUT_MARGIN_RATIO = 0.05;
/**
 * Upper bound on the margin as a fraction of Stryker's timeout. The 750 ms floor
 * alone would eat three quarters of a 1 s timeout; capping at 25% leaves a small
 * `timeoutMS` at least three quarters of its budget to run in. The cap only binds
 * below 3 s, where the margin is then shorter than the 750 ms SIGTERM-to-SIGKILL
 * cushion, so a child that handles SIGTERM may outlast Stryker's timer.
 */
const STRYKER_TIMEOUT_MARGIN_MAX_RATIO = 0.25;
/** Fraction of bun.timeout a dry run may use before the runner warns that the limit is tight. */
const DRY_RUN_TIMEOUT_WARN_RATIO = 0.8;

/**
 * The runner's own kill limit for a mutant run given Stryker's per-mutant
 * `options.timeout`: that timeout minus max(750 ms, 5%), with the margin capped
 * at 25% of the timeout so a tiny budget still leaves the run most of its time.
 */
function limitFromStrykerTimeout(strykerTimeoutMs: number): number {
    const margin = Math.min(strykerTimeoutMs * STRYKER_TIMEOUT_MARGIN_MAX_RATIO, Math.max(STRYKER_TIMEOUT_MARGIN_MIN_MS, strykerTimeoutMs * STRYKER_TIMEOUT_MARGIN_RATIO));
    return Math.floor(strykerTimeoutMs - margin);
}

/**
 * True when Stryker supplied a usable per-mutant timeout. `MutantRunOptions.timeout`
 * is typed as required, but callers outside Stryker core (and older cores) can
 * leave it out; anything that is not a positive finite number falls back to
 * bun.timeout rather than producing a zero or NaN kill timer.
 */
function isUsableTimeout(timeout: unknown): timeout is number {
    return typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0;
}

/** Prefix the coverage preload (src/templates/coverage-preload.ts) puts on its own stderr diagnostics. */
const PRELOAD_COVERAGE_DIAGNOSTIC_PREFIX = '[Stryker Coverage]';
/** Cap on preload diagnostic lines carried into one log message. */
const MAX_PRELOAD_DIAGNOSTIC_LINES = 20;

/**
 * The coverage preload's `[Stryker Coverage] …` lines from a child's stderr,
 * ANSI-stripped and trimmed, at most {@link MAX_PRELOAD_DIAGNOSTIC_LINES}.
 */
function extractPreloadCoverageDiagnostics(stderr: string): string[] {
    return stripAnsi(stderr)
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.startsWith(PRELOAD_COVERAGE_DIAGNOSTIC_PREFIX))
        .slice(0, MAX_PRELOAD_DIAGNOSTIC_LINES);
}

/**
 * True when any mutant has a positive hit count, per test or statically —
 * Stryker's own test (TestCoverage.from counts only `count > 0`).
 */
function coversAnyMutant(coverage: MutantCoverage): boolean {
    const buckets = [coverage.static, ...Object.values(coverage.perTest)];
    return buckets.some(bucket => Object.values(bucket).some(count => count > 0));
}

/** What a worker keeps of a campaign: its state, the run directory its files are in, and its lists as sets. */
type WorkerCampaign = CampaignState & { readonly dir: string, readonly watched: ReadonlySet<string>, readonly handedFiles: ReadonlySet<string> };

/** {@link WorkerCampaign} for `campaign`, whose files are in `dir`. */
function campaignOf(campaign: CampaignState, dir: string): WorkerCampaign {
    return { ...campaign, dir, watched: new Set(campaign.watchList), handedFiles: new Set(campaign.handed) };
}

/** What publication hands the registry for a new campaign: the timeout correction, W, the files matched by mutate, and the files of H whose mutants it credited. */
interface CampaignInput {
    readonly timeoutCorrectionMs: number
    readonly watched:             readonly string[]
    readonly matched:             readonly string[]
    readonly handed:              readonly string[]
}

/**
 * The warnings a mutant run can emit once per mutant, by kind. Each is logged through
 * {@link MutantWarnAggregator}: the first of a kind at warn, later ones at debug, and a
 * summary line named by these labels at dispose() when a kind affected several mutants.
 */
const MUTANT_WARN_KIND = {
    unresolvedKilledBy:  'failed test names could not be resolved to dry-run test ids',
    noRegistry:          'no exact-name registry available (lossy covering-test patterns)',
    registryMiss:        'testFilter ids missing from exact-name registry (lossy fallback)',
    zeroMatchRetry:      '--test-name-pattern matched 0 tests (retried with the full suite)',
    partialMatchRetry:   'fewer tests ran than --test-name-pattern selects (retried with the full suite)',
    zeroMatchNoRetry:    '--test-name-pattern matched 0 tests with no covering tests left to retry',
    spawnError:          'could not start bun test, scoring as Error rather than Killed',
    signalError:         'bun test terminated by a signal, scoring as Error rather than Killed',
    noEvidence:          'bun test exited non-zero with no failing test and no fail/error count, scoring as Error rather than Killed',
    earlyExit:           'bun test exited 0 before printing its summary, scoring as Error rather than Survived',
    inconclusiveTimeout: 'inconclusive timeout, scoring as Error rather than Timeout',
    registryVersion:     'dryRun registry file has an unexpected version (skipped)',
    registryMalformed:   'dryRun registry file is malformed (treated as absent)',
    registryLoadFailed:  'failed to load the dryRun registry file',
    noKillerIdentified:  'no killing test identifiable, emitting empty killedBy',
    memoryLimit:         'bun test child exceeded maxChildRss, reporting a timeout',
} as const;

/** A zeroed tally of mutant runs per status. */
function emptyMutantRunCounts(): Record<MutantRunStatus, number> {
    return {
        [MutantRunStatus.Killed]:   0,
        [MutantRunStatus.Survived]: 0,
        [MutantRunStatus.Timeout]:  0,
        [MutantRunStatus.Error]:    0,
    };
}

/**
 * A Killed run's failure message when no failing test carried one: the first 1,000 characters of
 * bun's stderr. For a kill with no failing test (`failedNames` empty: an error outside any test) or
 * none identified (`killedBy` empty), followed by bun's summary lines when that cuts them off
 * (headWithSummary), since they say how the run ended; an ordinary kill's failing test is in the
 * head, which is left as bun printed it.
 */
function killedFallbackMessage(result: { exitCode: number | null, stderr: string }, failedNames: readonly string[], killedBy: readonly string[]): string {
    const stderr = stripAnsi(result.stderr).trim();
    const unattributed = failedNames.length === 0 || killedBy.length === 0;
    return `Tests failed with exit code ${result.exitCode}: ${unattributed ? headWithSummary(stderr, 1000) : stderr.slice(0, 1000)}`;
}

/**
 * A fresh secret for one bun child's hit-limit sentinel (see
 * formatHitLimitSentinel in preload-logic.ts): 128 random bits as hex, so it is
 * unguessable and needs no escaping in {@link readReportedHitCount}'s pattern.
 */
function newHitLimitToken(): string {
    return randomBytes(16).toString('hex');
}

/**
 * The active mutant's hit count, if the coverage preload reported it past its
 * hit limit on the child's stderr; undefined otherwise. Only the preload's own
 * line counts: alone on its line and carrying `token`, the secret this run's
 * child was given, so test output that happens to have its shape is not taken for
 * it (project code set on forging it, such as a project preload that reads the
 * environment first, is not guarded against).
 */
function readReportedHitCount(stderr: string, token: string): number | undefined {
    const match = new RegExp(String.raw`^${HIT_LIMIT_SENTINEL} ${token} (\d+)$`, 'm').exec(stderr);
    return match ? Number(match[1]) : undefined;
}

/** {@link dryRunStepMarker} without a profile: records nothing. */
function ignoreStep(): void {
    // Nothing to record: profiling is off.
}

/**
 * Once the dry run's child has exited: take the coverage preload's timings from
 * its stderr into the run's profile, and return the recorder of the runner's own
 * steps after that (RunProfile.at). Without a profile, nothing is read and the
 * recorder does nothing.
 */
function dryRunStepMarker(profile: RunProfile | undefined, stderr: string): (step: string) => void {
    if(profile === undefined) {
        return ignoreStep;
    }
    profile.preloadTimings(readPreloadTimings(stderr));
    return (step) => {
        profile.at(step);
    };
}

/** Per-mutant-run state shared by the first spawn and the zero-match full-suite retry. */
interface MutantRunContext {
    options:           MutantRunOptions
    bunfigPath:        string
    localRegistry:     Set<string>
    /** Number of covering test ids Stryker asked for (0 for a static mutant / full-suite plan, and for a file-scoped run). */
    coveringTestCount: number
    /** Absolute Date.now() by which every spawn of this mutant run must have been killed. */
    deadline:          number
    /** Stryker's options.timeout when it set the deadline; undefined when bun.timeout did. */
    strykerTimeoutMs?: number
    /**
     * Set when Stryker's testFilter was a list of test FILES (its own `testFiles`
     * option) rather than test ids: exactly these files run, with no
     * --test-name-pattern. See {@link BunTestRunner.resolveTestFileFilter}.
     */
    testFileScope?:    string[]
    /**
     * For a run with no covering test ids (static mutant, no coverage, file-scoped), per
     * test file, how many of the mutated source file's mutants its tests executed in the
     * dry run; ranks its files likely killers first. See {@link BunTestRunner.orderForMutantRun}.
     */
    sourceCoverage?:   ReadonlyMap<string, number>
    /** The run's timing profile; set only when profiling is on (see src/run-profile.ts). */
    profile?:          RunProfile
}

/**
 * What differs between the spawns of one mutant run: its own (and its zero-match retry), the run
 * of one file alone, and that file's control run with no mutant (see BunTestRunner.runFileAlone).
 */
interface MutantSpawn {
    /** The mutant the child runs with; undefined for a control run, which runs none. */
    readonly activeMutant:          string | undefined
    /** The child's time limit in ms, from one read of the clock (see runBunTests' timeout). */
    readonly timeout:               number
    readonly testNamePattern:       string | undefined
    readonly testFiles:             string[] | undefined
    readonly hitLimit:              number | undefined
    readonly hitLimitToken:         string
    readonly watchList:             string | undefined
    readonly profile:               RunProfile | undefined
    readonly onMemoryLimitExceeded: (rssBytes: number) => void
}

/** Runs one file of a mutant run alone, with the same mutant, and judges it (see BunTestRunner.runFileAlone). */
type RunFileAlone = (candidate: LoadFailureCandidate) => Promise<SoloVerdict>;

/** What crediting a load failure needs from the spawn whose output is judged (see creditFilesThatFailedToLoad). */
interface LoadFailureSpawn {
    /** Runs one of the spawn's files alone with the same mutant and pattern. */
    readonly runAlone: RunFileAlone
    /** The test ids the spawn's --test-name-pattern certainly selects; undefined when it had none. */
    readonly selects:  ((id: string) => boolean) | undefined
}

/** A Killed run's killedBy, and, when it is empty, why. */
interface Killers {
    readonly killedBy: string[]
    /** Why no killing test was identified; set when killedBy is empty. */
    readonly refusal?: string
}

/**
 * Bun test runner for Stryker mutation testing
 */
export class BunTestRunner implements TestRunner {
    public static readonly inject = tokens(commonTokens.logger, commonTokens.options);

    private readonly bunPath:             string;
    private readonly timeout:             number;
    private readonly inspectorTimeout:    number;
    private readonly env?:                Record<string, string>;
    /** `bun.bunArgs` as the user wrote them; validated at init(). */
    private readonly configuredBunArgs?:  string[];
    /** `bun.bunArgs` as spawned: the user's `--config`/`-c` is removed (the runner passes its own sanitized one). */
    private readonly bunArgs?:            string[];
    /** {@link bunArgs} for mutant runs: without `--randomize`/`--seed`, which only the dry run keeps (see stripRandomizeArgs). */
    private readonly mutantBunArgs?:      string[];
    /**
     * True when the current sanitized bunfig randomizes the test order, which its mutant-run copy (see
     * mutantRunBunfigPath) turns off; only logged (see logRandomizeOffOnce). Set whenever the sanitized bunfig is
     * (re)generated, which every run does first.
     */
    private sanitizedBunfigRandomizes?:   boolean;
    /** True once the "randomized order is off for mutant runs" debug line has been logged; it is shown once per runner. */
    private loggedRandomizeOff = false;
    /** Which argv-budget notes (see {@link fitTestFiles}) have been logged; each is shown once per runner. */
    private readonly loggedFileArgNotes = new Set<'relative' | 'none' | 'oversized'>();
    /**
     * Each test file's dry-run duration in ms (project-relative file → sum of its tests' durations),
     * from this worker's dry run or the shared registry. Mutant runs hand bun their files in
     * ascending order of it; undefined when neither had any, and the order is then left alone.
     */
    private testFileDurations?:           Map<string, number>;
    /**
     * The ids of each test file's tests that ran in the dry run (project-relative file → ids; see
     * indexTestIdsByFile), from this worker's dry run or the shared registry; undefined when
     * neither had a usable one. Credits a test file that failed to load in a mutant run with its
     * tests (see creditFilesThatFailedToLoad).
     */
    private testIdsByFile?:               Map<string, string[]>;
    /**
     * Which test files' tests executed which mutants in the dry run, from this worker's dry
     * run or the shared registry; undefined when neither had any. Ranks a static mutant's
     * files likely killers first (see orderForMutantRun).
     */
    private testFileCoverage?:            TestFileCoverage;
    /**
     * Per instrumented source file (MutantRunOptions.sandboxFileName), per test file, how
     * many of its mutants the test file's tests executed in the dry run. Derived from
     * {@link testFileCoverage} and the file's mutant switches on a static run's first need;
     * cleared when that changes.
     */
    private readonly sourceCoverageCounts = new Map<string, Map<string, number>>();
    /** The user's bunfig named by `--config`/`-c` in `bun.bunArgs`, as written: the source the runner sanitizes and reads `[test].root` from. */
    private readonly sourceBunfig?:       string;
    private readonly testFilesOverride?:  string[];
    private readonly mutateGlobs:         readonly string[];
    private readonly smol:                boolean;
    private readonly maxChildRss?:        number;
    private readonly rssCheckIntervalMs?: number;
    private readonly maxSpawnDepth?:      number;
    /** The file a failed dry run's complete output is written to (bun.dryRunOutputFile), as the user wrote it; undefined when none is configured. */
    private readonly dryRunOutputFile?:   string;
    /** Stryker's coverageAnalysis from the Stryker options; DryRunOptions.coverageAnalysis wins when given. */
    private readonly coverageAnalysis?:   CoverageAnalysis;
    /** Stryker's ignoreStatic: whether the dry run credits each test with the handed mutants credited to every test (see creditHandedCoverage). */
    private readonly ignoreStatic:        boolean;
    private preloadScriptPath?:           string;
    private coverageFilePath?:            string;
    private sanitizedBunfigPath?:         string;
    private sanitizedBunfigCwd?:          string;
    private tempDir?:                     string;
    /** When this worker last marked tempDir in use (see keepRunTempDirFresh). */
    private tempDirTouchedAt = 0;
    /** process.ppid at the first init(): the Stryker main process that owns the run (see assertRunOwnerIsParent). */
    private runOwnerPid?:                 number;
    private cachedTestNames?:             Set<string>;
    /** Every dry-run test by the line bun prints for it, to resolve killedBy; from this worker's dry run or the shared registry. */
    private printedTests?:                PrintedTestIndex;
    private testNameIndex?:               Map<string, string>;
    /** The auto-discovered test files, valid for `cachedTestFilesCwd` only. Written by discovery alone, never by a selection. */
    private cachedTestFiles?:             string[];
    private cachedTestFilesCwd?:          string;
    /**
     * The list mutantRun uses for its "run all tests" runs and for validating covering-test
     * narrowing: the effective selection (Stryker's testFiles, bun.testFiles or discovery).
     * Kept apart from {@link cachedTestFiles} so a selection can never be read back as the discovered set.
     */
    private effectiveTestFiles?:          string[];
    /**
     * The test files Stryker's own `testFiles` option selected (DryRunOptions.testFiles), as
     * exact absolute paths, valid for `cwd`. Set by dryRun (or loaded from the shared registry
     * by a worker that never ran dryRun). While set it wins over bun.testFiles and
     * auto-discovery, for the dry run and for every "run all tests" fallback after it.
     */
    private strykerTestFiles?:            { cwd: string, files: string[] };
    /** True once the "Stryker's testFiles overrides bun.testFiles" warning has been logged. */
    private warnedTestFilesConflict = false;
    /** True once the dist/build-discovery warning has been logged; it is shown once per runner. */
    private warnedBuildOutputTests = false;
    /** True once the "bunfig retry/rerunEach ignored" warning has been logged; it is shown once per runner. */
    private warnedIgnoredBunfigKeys = false;
    private cachedEagerModules?:          string[];
    private cachedEagerModulesCwd?:       string;
    private lastRegistryTmpPath?:         string;
    /** True once `<bunPath> --version` has passed the startup check; later init() calls skip it. */
    private bunChecked = false;
    /** The version the startup check reported; set together with {@link bunChecked}. */
    private bunVersion?:                  string;
    /** True once the start summary has been logged; it is shown once per runner. */
    private loggedStartSummary = false;
    /** Stryker's `disableBail` option as given at construction; undefined when Stryker did not supply it. */
    private readonly disableBail?:        boolean;
    /** Per-mutant warnings: the first of each kind at warn, the rest at debug, one summary per repeated kind at dispose(). */
    private readonly mutantWarnings:      MutantWarnAggregator;
    /** The mutant runs this worker has executed, by the status returned to Stryker. Reset when the end summary is logged. */
    private mutantRunsByStatus = emptyMutantRunCounts();
    /** Mutant runs that had covering tests but ran the full suite anyway (pattern too long, or zero-match retry). Reset with {@link mutantRunsByStatus}. */
    private fullSuiteFallbacks = 0;
    /** Times every run when STRYKER_BUN_PROFILE names a file; undefined otherwise (see src/run-profile.ts). */
    private readonly profiler?:           WorkerProfiler;
    /** `bun.alwaysImport` as given: the files of the eager list every dry run imports first. */
    private readonly alwaysImport?:       AlwaysImportOption;
    /** `bun.importDiscovery` as given (undefined is the default, 'scan'). */
    private readonly importDiscovery?:    ImportDiscoveryOption;
    /** `bun.ignoreUnreadableLaunches` as given: project-relative files whose launches the runner cannot read start no mutated file. */
    private readonly ignoredLaunchFiles?: readonly string[];
    /** Stryker's `incremental` option: the messages that name a remedy then add the --force advice. */
    private readonly incremental:         boolean;
    /** Stryker's `inPlace` option: campaigns of one process then share the run directory (see dry-run-files.ts). */
    private readonly inPlace:             boolean;
    /**
     * What mutant runs take off Stryker's per-mutant timeout (rule 3.6), as this worker's dry
     * run computed it or the registry held it (unchecked: see correctStrykerTimeout); undefined
     * without either.
     */
    private timeoutCorrectionMs?:         unknown;
    /** True once the "no usable timeout correction" debug line has been logged; it is shown once per runner. */
    private loggedUnusableCorrection = false;
    /**
     * The campaign of this worker's dry run or of the registry, the run directory its files are
     * in, and its watch list and the files whose mutants it credited for being handed to a worker
     * or a child process as sets (built once, for every mutant run's witness check and hit limit).
     */
    private campaign?:                    WorkerCampaign;
    /** True once a mutant run's unusable watch list has been warned about; it is shown once per runner. */
    private warnedWatchListProblem = false;

    /**
   * AbortController for whichever `dryRun`/`mutantRun` child process is
   * currently in flight, if any. Lets {@link dispose} kill an orphaned child
   * if Stryker disposes this runner while a run hasn't finished — see
   * "Orphan prevention" in docs/internals.md.
   */
    private currentAbortController?: AbortController;

    /**
     * Set when dispose() begins, and cleared by init(): from then on no run of a file alone (nor a
     * control run) is started, since dispose() is removing the preload and bunfig they use.
     */
    private disposing?: boolean;

    /**
     * The control runs' conclusive verdicts (see judgeControlRun and isCacheableControl), for the
     * life of this runner, by controlRunKey: a control run has no mutant, so its outcome for a
     * file and test-name pattern is the same for every mutant, and each costs one spawn per worker.
     */
    private readonly controlVerdicts = new Map<string, ControlVerdict>();

    /**
   * The drain handshake's silence bound (see src/drain-handshake.ts). Not an
   * option: a subclass in tests/00-integration/isolate-integration.test.ts
   * shortens it, to make a real bun child's fallback wait short.
   */
    protected readonly drainSilenceMs: number = DRAIN_ACK_SILENCE_TIMEOUT_MS;

    /**
     * The import scan's hand-off budget (see HAND_OFF_BUDGET in import-scan-runner.ts). Not an
     * option: a subclass in tests/00-integration/worker-child-integration.test.ts shrinks it,
     * so that a real helper goes over it without hundreds of megabytes of files.
     */
    protected readonly handOffBudget: HandOffBudget = HAND_OFF_BUDGET;

    constructor(
        private readonly logger: Logger,
        options: StrykerOptions
    ) {
        const bunOptions = (options as StrykerBunOptions).bun ?? {};

        this.bunPath = bunOptions.bunPath ?? 'bun';
        this.timeout = bunOptions.timeout ?? 10_000;
        this.inspectorTimeout = bunOptions.inspectorTimeout ?? 5000;
        this.env = bunOptions.env;
        this.configuredBunArgs = bunOptions.bunArgs;
        const split = bunOptions.bunArgs === undefined ? undefined : splitBunConfigArg(bunOptions.bunArgs);
        this.bunArgs = split?.args;
        this.mutantBunArgs = mutantRunBunArgs(this.bunArgs);
        this.sourceBunfig = split?.configPath;
        this.smol = bunOptions.smol ?? false;
        this.maxChildRss = bunOptions.maxChildRss;
        this.rssCheckIntervalMs = bunOptions.rssCheckIntervalMs;
        this.maxSpawnDepth = bunOptions.maxSpawnDepth;
        this.dryRunOutputFile = nonEmptyString(bunOptions.dryRunOutputFile);
        // Treat empty array as undefined — an empty testFiles list is useless and
        // is most likely a configuration mistake.  getOrDiscoverTestFiles() will
        // auto-discover instead.  A warning is logged so the user is not surprised.
        // Stryker disable next-line ConditionalExpression,EqualityOperator: treating [] as undefined is deliberate; a mutation that skips this guard would forward an empty array, causing bun test to receive no files and exit 0 with 0 tests — a silent, hard-to-diagnose failure
        if(bunOptions.testFiles?.length === 0) {
            // Stryker disable next-line StringLiteral: diagnostic warning message
            this.logger.warn('bun.testFiles was set to an empty array — treating as undefined and falling back to auto-discovery');
            this.testFilesOverride = undefined;
        } else {
            this.testFilesOverride = bunOptions.testFiles;
        }
        // StrykerOptions.mutate is declared non-optional but Stryker may not always
        // populate it (e.g. in unit tests that pass a partial options object).
        this.mutateGlobs = (options as { mutate?: string[] }).mutate ?? [];
        // Likewise declared non-optional (Stryker defaults it to 'perTest') but absent in partial options.
        this.coverageAnalysis = (options as { coverageAnalysis?: CoverageAnalysis }).coverageAnalysis;
        // Likewise declared non-optional (Stryker defaults it to false) but absent in partial options.
        this.disableBail = (options as { disableBail?: boolean }).disableBail;
        this.ignoreStatic = (options as { ignoreStatic?: boolean }).ignoreStatic === true;
        this.incremental = (options as { incremental?: boolean }).incremental === true;
        this.inPlace = (options as { inPlace?: boolean }).inPlace === true;
        this.alwaysImport = bunOptions.alwaysImport;
        this.importDiscovery = bunOptions.importDiscovery;
        this.ignoredLaunchFiles = bunOptions.ignoreUnreadableLaunches;
        this.mutantWarnings = new MutantWarnAggregator(logger);
        this.profiler = createWorkerProfiler(logger);

        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('BunTestRunner initialized with options: %o', {
            bunPath:            this.bunPath,
            timeout:            this.timeout,
            inspectorTimeout:   this.inspectorTimeout,
            env:                this.env,
            bunArgs:            this.configuredBunArgs,
            smol:               this.smol,
            maxChildRss:        this.maxChildRss,
            rssCheckIntervalMs: this.rssCheckIntervalMs,
            maxSpawnDepth:      this.maxSpawnDepth,
            dryRunOutputFile:   this.dryRunOutputFile,
        });

        // Warn when absolute testFiles paths are used inside a Stryker sandbox.
        // In a sandbox, cwd is .stryker-tmp/sandbox-XYZ/ and contains copies of
        // the project's source and test files.  Absolute paths bypass the sandbox
        // copy and point at the ORIGINAL (unmutated) files, so mutations are
        // silently ignored.  Relative paths are always preferred in Stryker context.
        // Stryker disable next-line ConditionalExpression,LogicalOperator: sandbox-detection guard — mutation that skips the warn is equivalent (no behaviour change in non-sandbox runs); mutation testing of the warn itself is not meaningful
        if(this.testFilesOverride?.some(p => path.isAbsolute(p))) {
            // Stryker disable next-line StringLiteral: sandbox detection uses .stryker-tmp/sandbox- prefix
            const isSandbox = process.cwd().includes('.stryker-tmp/sandbox-');
            if(isSandbox) {
                this.logger.warn(
                    'bun.testFiles contains absolute path(s) and the current working directory appears to be a Stryker sandbox (%s). '
                    + 'Absolute paths point at the ORIGINAL (unmutated) source files — mutations will be silently bypassed. '
                    + 'Use relative paths so that Bun resolves them against the sandbox copy.',
                    process.cwd()
                );
            }
        }
    }

    /**
     * Single source of truth for the registry file name.
     *
     * Lives in the OS temp directory, not cwd: under Stryker's --inPlace mode
     * cwd IS the user's real project root, and writing there would pollute
     * the user's project. No worker removes it (dispose() deliberately never
     * unlinks the registry itself — see its doc comment); the run's Stryker
     * main process removes the whole directory when it exits
     * (removeRunTempDirsOnExit). Specifically it is the run's
     * private directory (src/utils/private-temp-dir.ts): owned by the current
     * user, mode 0700, re-resolved (and so re-verified) before every write and
     * before the lazy load, so another local user can neither plant nor read a
     * registry.
     *
     * Keyed by sha256(cwd + ':' + ppid) (plus the uid, the pid space and the ppid, in the directory name): every worker process Stryker spawns
     * for one run is a direct child of that run's single Stryker main
     * process, so all of them share BOTH process.cwd() (the sandbox
     * directory) AND process.ppid (the main process's pid) — and therefore
     * independently resolve this SAME path with no coordination required
     * (resolveRunTempDir's numbered slots converge too: each call takes the
     * lowest slot that is already ours). A
     * worker recycled mid-run is still a child of the same main process, so
     * it re-derives the same path too (docs/internals.md documents recycled instances
     * lazily loading the registry). This is the entire sharing contract:
     * writer (buildAndPersistTestRegistry) and reader (loadRegistryFile) both
     * go through this one method rather than reimplementing the formula, so
     * they can never disagree by construction.
     *
     * process.ppid is what makes this safe for this repo's own dogfooding:
     * this plugin's own unit/integration tests run INSIDE a Stryker sandbox as
     * the system under test, as children of the sandbox WORKER process, not
     * of the Stryker main process — so those inner test processes hash a
     * different ppid and land on a different file, and can never clobber the
     * outer run's registry. A worker-unique key (e.g. the STRYKER_MUTATOR_WORKER
     * env var Stryker injects per forked worker) was considered and rejected
     * for the same reason it would break the cross-worker sharing above: it
     * uniquely identifies each worker, not the run.
     *
     * process.cwd() is read directly (not resolved via fs.realpathSync):
     * Stryker's child-process-proxy-worker computes every worker's chdir
     * target via a pure path.resolve() of an identical IPC string, so all
     * workers of a run already get a byte-identical process.cwd() with no
     * symlink divergence to guard against — realpath would only add a
     * syscall (and a new ENOENT failure mode if the sandbox dir is mid-
     * teardown) for no benefit.
     *
     * Reading process.cwd()/process.ppid at call time
     * (rather than caching at construction) ensures the path resolves against
     * Stryker's sandbox directory — which is set by the time these are
     * invoked — rather than the orchestrator's cwd at module-load time.
     */
    private async resolveRegistryPath(): Promise<string> {
        this.assertRunOwnerIsParent();
        return path.join(await resolveRunTempDir(), REGISTRY_FILE);
    }

    /**
     * Refuse to resolve (and so create) the run directory once this worker's parent
     * has changed since init(): the Stryker main process that owned the run has
     * exited, and has removed the directory or will, and this worker has been
     * reparented. Stryker's signal path exits without disposing the workers, so one
     * can still be finishing a run. Under its new parent it would derive, and
     * create, a directory named for a process that never ran Stryker, which no
     * cleanup would ever judge finished.
     */
    private assertRunOwnerIsParent(): void {
        if(this.runOwnerPid !== undefined && process.ppid !== this.runOwnerPid) {
            throw new Error(
                `stryker-bun-runner: the Stryker main process (pid ${this.runOwnerPid}) that owns this run has exited `
                + `(this worker's parent is now pid ${process.ppid}); not recreating the run's temporary directory`
            );
        }
    }

    /**
     * Mark the run directory in use at most every RUN_DIR_TOUCH_INTERVAL_MS, so a
     * live run's directory never looks abandoned to another process's cleanup
     * (see STALE_RUN_DIR_AGE_MS in src/utils/private-temp-dir.ts). One syscall
     * every few minutes; skipped once this worker is orphaned.
     */
    private keepRunTempDirFresh(now: number): void {
        if(this.tempDir === undefined || now - this.tempDirTouchedAt < RUN_DIR_TOUCH_INTERVAL_MS || process.ppid !== this.runOwnerPid) {
            return;
        }
        this.tempDirTouchedAt = now;
        touchRunTempDir(this.tempDir, now);
    }

    /**
   * Narrow a targeted mutant run to just the test FILES its covering tests live
   * in.
   *
   * `--test-name-pattern` filters at the TEST level, not the file level: bun
   * still loads every test file it was given in order to discover which names
   * match, and a run that ends up executing two tests pays that in full, on
   * every mutant. Measured on bun 1.4.2 (4-CPU Linux, the benchmark fixture's
   * 160 instrumented test files), a run selecting two tests takes ~180ms when
   * handed every file and ~18ms when handed only the covering file. Of those
   * ~18ms, ~15ms is the child's startup through the coverage preload (bun itself
   * ~2ms, `bun test`'s own setup ~6ms, our argv and preload ~6ms).
   *
   * Test ids are `<projectFile> > <fullName>` (see buildProjectFileTestName), so
   * the file is already the id's prefix and no extra bookkeeping is needed.
   *
   * Returns undefined — meaning "use the full discovered list" — whenever the
   * narrowing cannot be proven safe:
   * - no filter at all (static mutants, full-suite runs),
   * - any id that carries no parsable file prefix (console-fallback ids), or
   * - any derived file that is not in the discovered list, which would mean the
   *   prefix was something other than a real test file.
   *
   * A wrong narrowing would silently skip a covering test and turn a killed
   * mutant into a survivor, so every uncertain case takes the full list.
   */
    private resolveCoveringTestFiles(filterIds: readonly string[]): string[] | undefined {
        // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: no covering tests means a full-suite run; covered by 'keeps the full file list when there is no test filter'
        if(filterIds.length === 0) {
            return undefined;
        }
        const discovered = this.effectiveTestFiles;
        // Stryker disable next-line ConditionalExpression,BlockStatement: without a discovered list there is nothing to validate against; covered by 'keeps the full file list when discovery produced nothing'
        if(!discovered || discovered.length === 0) {
            return undefined;
        }
        // Ids carry the project-relative file, but the list may hold absolute entries
        // (Stryker's own testFiles arrive as absolute sandbox paths): match on the
        // relative form and hand bun the entry exactly as listed.
        const listedByProjectFile = new Map<string, string>();
        for(const listed of discovered) {
            listedByProjectFile.set(normalizeTestFilePath(listed) ?? listed, listed);
        }
        const files = new Set<string>();
        for(const id of filterIds) {
            const sepIdx = id.indexOf(TEST_ID_FILE_SEPARATOR);
            // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: a fallback-path id has no file prefix; covered by 'keeps the full file list when an id carries no file prefix'
            if(sepIdx === -1) {
                return undefined;
            }
            const file = id.slice(0, sepIdx);
            const listed = listedByProjectFile.get(file);
            if(listed === undefined) {
                return undefined;
            }
            files.add(listed);
        }
        // Alphabetical: the order orderCheapestFirst keeps between files with the same (or no) dry-run time.
        return [...files].toSorted((a, b) => a.localeCompare(b));
    }

    /**
   * `files` in ascending order of their dry-run duration, for a mutant run.
   *
   * Mutant runs bail on the first failing test, and bun runs the files it is given
   * in argument order (measured on bun 1.4.2, for path arguments — see
   * runBunTests). Running the cheapest covering file first means a fast unit test
   * usually kills the mutant before a slow integration file is even loaded.
   *
   * The sort is stable: files that took the same time keep their order (the
   * alphabetical order of the discovered list and of resolveCoveringTestFiles), and
   * files with no recorded duration — every file, when there are no durations at
   * all — go last in their old order. `files` itself is not modified.
   */
    private orderCheapestFirst(files: readonly string[], projectFiles: ReadonlyMap<string, string>): string[] {
        // Each file's cost is looked up once, not on every comparison.
        const costed = files.map(file => ({ file, cost: this.testFileDurations?.get(projectFiles.get(file)!) ?? Number.POSITIVE_INFINITY }));
        // Infinity - Infinity is NaN, which a sort comparator treats as "equal".
        return costed.toSorted((a, b) => a.cost - b.cost).map(entry => entry.file);
    }

    /** Each of `files` mapped to its project-relative path, normalized once, for the orderings of one mutant run to share. */
    private projectFilesOf(files: readonly string[]): Map<string, string> {
        return new Map(files.map(file => [file, normalizeTestFilePath(file) ?? file]));
    }

    /**
   * True when a mutant run hands bun its files likely killers first (see
   * orderForMutantRun) rather than cheapest first: a planned full-suite run (no
   * covering test ids: a static mutant, a mutant with no coverage, or a run scoped
   * to Stryker's testFiles) that bails.
   *
   * - Without bail every file runs whatever the order, so reordering saves nothing.
   * - A targeted run's files all executed the mutant; its first file usually kills
   *   it already (measured: under 3% of killed targeted mutants on the benchmark
   *   fixture needed a second file), so it stays cheapest first.
   * - A full-suite fallback (covering tests, but the pattern was too long or matched
   *   nothing) runs against a deadline Stryker sized for those covering tests only.
   *   Moving a slower file ahead of the killer there could turn a kill into the
   *   inconclusive-timeout Error, so it stays cheapest first.
   */
    private ordersLikelyKillersFirst(options: MutantRunOptions, coveringTestCount: number): boolean {
        return coveringTestCount === 0 && !options.disableBail;
    }

    /**
   * `files` in the order a mutant run hands them to bun: cheapest first (see
   * orderCheapestFirst), then, when {@link ordersLikelyKillersFirst} says so, with
   * the files likeliest to kill this mutant moved to the front, ranked by dry-run
   * coverage of the mutant and of its source file, and by a name match (see
   * likely-killer-order.ts). Files that rank the same keep their cheapest-first
   * order, so with no signal at all the order is cheapest first.
   */
    private orderForMutantRun(files: readonly string[] | undefined, ctx: MutantRunContext): string[] | undefined {
        if(files === undefined) {
            return undefined;
        }
        const projectFiles = this.projectFilesOf(files);
        const cheapest = this.orderCheapestFirst(files, projectFiles);
        if(!this.ordersLikelyKillersFirst(ctx.options, ctx.coveringTestCount)) {
            return cheapest;
        }
        const { id: mutantId, fileName } = ctx.options.activeMutant;
        const mutantFiles = this.testFileCoverage?.filesCovering(mutantId);
        // A mutant without a fileName (Stryker's type says it always has one) matches no test file by name.
        const isNamedAfterSource = namedAfter(fileName);
        const rankOf = (file: string): KillerRank => {
            const projectFile = projectFiles.get(file)!;
            return {
                coverage:      mutantFiles?.has(projectFile) ? 0 : 1,
                sourceMutants: ctx.sourceCoverage?.get(projectFile) ?? 0,
                namedAfter:    isNamedAfterSource(file),
            };
        };
        const ordered = orderLikelyKillersFirst(cheapest, rankOf);
        if(ordered[0] !== cheapest[0]) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Mutant %s: running %s first as its likeliest killer (cheapest first would start with %s)', mutantId, ordered[0], cheapest[0]);
        }
        return ordered;
    }

    /** Replace the dry-run per-file mutant coverage, and drop everything derived from the old one. */
    private setTestFileCoverage(testFileCoverage: TestFileCoverage | undefined): void {
        this.testFileCoverage = testFileCoverage;
        this.sourceCoverageCounts.clear();
    }

    /**
   * Per test file, how many mutants of the instrumented source file `sandboxFileName`
   * its tests executed in the dry run, or undefined without dry-run coverage. The
   * file's mutants are read from its mutant switches (see
   * mutantIdsInInstrumentedSource) once per worker; a file that cannot be read
   * counts as having none, which only leaves that rank unused.
   */
    private async sourceCoverageFor(sandboxFileName: string): Promise<Map<string, number> | undefined> {
        const coverage = this.testFileCoverage;
        if(coverage === undefined) {
            return undefined;
        }
        const cached = this.sourceCoverageCounts.get(sandboxFileName);
        if(cached !== undefined) {
            return cached;
        }
        let mutantIds = new Set<string>();
        try {
            mutantIds = mutantIdsInInstrumentedSource(await fsPromises.readFile(sandboxFileName, 'utf8'));
        } catch (error) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Could not read %s for its mutant ids (%s); its full-suite runs rank test files without same-file coverage', sandboxFileName, error instanceof Error ? error.message : String(error));
        }
        const counts = coverage.coverageCounts(mutantIds);
        this.sourceCoverageCounts.set(sandboxFileName, counts);
        return counts;
    }

    /**
   * Say once, at debug, that mutant runs do not randomize the test order although
   * the project asked for it (in the bunfig, in bun.bunArgs, or both). They run
   * test files cheapest first and tests in source order, so a mutant's verdict
   * never depends on a random order; the dry run keeps the setting.
   */
    private logRandomizeOffOnce(): void {
        const sources: string[] = [];
        if(this.sanitizedBunfigRandomizes) {
            sources.push('the bunfig\'s [test].randomize/seed');
        }
        if(this.mutantBunArgs?.length !== this.bunArgs?.length) {
            sources.push('--randomize/--seed in bun.bunArgs');
        }
        if(this.loggedRandomizeOff || sources.length === 0) {
            return;
        }
        this.loggedRandomizeOff = true;
        this.logger.debug('Randomized test order applies to the dry run only; mutant runs turn it off (%s) and run test files cheapest-first', sources.join(' and '));
    }

    /**
   * Get test runner capabilities
   */
    public capabilities(): TestRunnerCapabilities {
        return {
            reloadEnvironment: true,
        };
    }

    /**
   * The files Stryker's own `testFiles` option selected, when they apply to `cwd`.
   * A selection recorded under another cwd (a different sandbox) names files that
   * are not there, so it is ignored rather than trusted.
   */
    private selectedTestFilesFor(cwd: string): string[] | undefined {
        return this.strykerTestFiles?.cwd === cwd ? this.strykerTestFiles.files : undefined;
    }

    /**
   * Record (or clear) the selection from DryRunOptions.testFiles for this dry run.
   *
   * Stryker (core 9.6+, also 10) fills `testFiles` with the sandbox-absolute paths of
   * the files matching its `testFiles` option, or leaves it undefined. Only a
   * non-empty array counts; an empty one is treated as unset. Relative entries are
   * resolved against the cwd, so bun gets exact paths (a bare relative argument is a
   * substring filter to `bun test`, which would also run e.g. a `dist/` copy).
   *
   * Precedence for the files bun is handed: Stryker's testFiles > bun.testFiles >
   * auto-discovery. When both Stryker's and bun.testFiles select files and they
   * differ, one warning says Stryker's wins.
   */
    private applyDryRunTestFiles(options: DryRunOptions | undefined): void {
        const requested = options?.testFiles;
        const cwd = process.cwd();
        if(requested === undefined || requested.length === 0) {
            this.strykerTestFiles = undefined;
            if(requested !== undefined) {
                this.logger.debug('Stryker passed an empty testFiles array; ignoring it');
            }
        } else {
            const files = [...new Set(requested.map(file => path.resolve(cwd, file)))].toSorted((a, b) => a.localeCompare(b));
            this.strykerTestFiles = { cwd, files };
            this.warnIfTestFilesOverridden(files, cwd);
        }
    }

    /** Where the test files for `cwd` come from, in the precedence of {@link getOrDiscoverTestFiles}, for the log. */
    private testFilesSource(cwd: string): string {
        return this.explicitTestFilesSource(cwd) ?? 'auto-discovery';
    }

    /** Like {@link testFilesSource}, but undefined when the files are auto-discovered rather than chosen by the user. */
    private explicitTestFilesSource(cwd: string): string | undefined {
        if(this.selectedTestFilesFor(cwd) !== undefined) {
            return 'Stryker\'s testFiles option';
        }
        return this.testFilesOverride === undefined ? undefined : 'bun.testFiles';
    }

    /**
     * The test files to hand bun for this spawn, kept within the argv budget (see
     * MAX_TEST_FILE_ARGS_BYTES). `files` is already narrowed and ordered.
     *
     * - Within the budget (as absolute paths, or as the shorter ./-relative ones
     *   runBunTests then picks, said once at debug): `files` as given.
     * - Over it, with auto-discovered files: undefined, so bun finds and runs every
     *   test file itself. That is the full suite, which is what a full-suite run
     *   lists anyway, and a superset of a targeted run's covering files — safe,
     *   because a targeted run keeps its --test-name-pattern; it only loses the
     *   cheapest-first order (said once at info).
     * - Over it, with files the user chose (bun.testFiles, Stryker's testFiles):
     *   `files`, as no other list would keep the selection, and a warning (once)
     *   that bun may fail to start.
     *
     * @param explicitSource - What chose the files, or undefined when they were auto-discovered
     */
    private fitTestFiles(files: string[] | undefined, explicitSource: string | undefined): string[] | undefined {
        if(files === undefined) {
            return undefined;
        }
        const fit = buildTestFileArgs(files);
        if(fit.fits) {
            if(fit.form === 'relative' && !this.loggedFileArgNotes.has('relative')) {
                this.loggedFileArgNotes.add('relative');
                this.logger.debug('The %d test file argument(s) as absolute paths would exceed the %d-byte budget; passing ./-relative paths (%d bytes) instead', files.length, MAX_TEST_FILE_ARGS_BYTES, fit.bytes);
            }
            return files;
        }
        if(explicitSource === undefined) {
            if(!this.loggedFileArgNotes.has('none')) {
                this.loggedFileArgNotes.add('none');
                this.logger.info('The %d test file argument(s) take %d bytes even as ./-relative paths, over the %d-byte budget; passing no file list, so bun finds and runs every test file itself (in its own order, not cheapest first)', files.length, fit.bytes, MAX_TEST_FILE_ARGS_BYTES);
            }
            return undefined;
        }
        if(!this.loggedFileArgNotes.has('oversized')) {
            this.loggedFileArgNotes.add('oversized');
            this.logger.warn(
                'The %d test file argument(s) from %s take %d bytes even as ./-relative paths, over the %d-byte budget, and no other list would keep your selection; spawning bun may fail with E2BIG. List directories rather than individual files, or select fewer files',
                files.length,
                explicitSource,
                fit.bytes,
                MAX_TEST_FILE_ARGS_BYTES
            );
        }
        return files;
    }

    /** Debug-log how many test files the dry run uses and where they came from. Same precedence as {@link getOrDiscoverTestFiles}. */
    private logTestFilesSource(testFiles: readonly string[] | undefined, cwd: string): void {
        this.logger.debug('Dry run test files: %d from %s', testFiles?.length ?? 0, this.testFilesSource(cwd));
    }

    /**
     * Log the one-line start summary (at debug, once per runner): the bun version and path, how
     * many test files the runner hands bun and where they came from, the sanitized bunfig, and
     * whether mutant runs bail. Called at the end of init(), so a re-init in another cwd
     * (Stryker's sandbox rotation) does not repeat it. It is debug, not info, because every
     * Stryker worker process logs its own copy, which at high concurrency reads like many dry runs.
     *
     * @param testFiles the files {@link getOrDiscoverTestFiles} chose; undefined when discovery
     *                  found none and bun is left to discover the tests itself
     */
    private logStartSummary(testFiles: readonly string[] | undefined): void {
        if(this.loggedStartSummary) {
            return;
        }
        this.loggedStartSummary = true;
        const files = testFiles === undefined
            ? 'no test files found by the runner, bun will discover them itself'
            : `${testFiles.length} test file(s) from ${this.testFilesSource(process.cwd())}`;
        const parts = [
            `Bun test runner started: bun ${this.bunVersion} at ${this.bunPath}`,
            files,
            `sanitized bunfig ${this.sanitizedBunfigPath}`,
        ];
        if(this.disableBail !== undefined) {
            parts.push(this.disableBail ? 'bail off' : 'bail on');
        }
        this.logger.debug('%s', parts.join('; '));
    }

    /**
   * Warn, once per runner, that Stryker's testFiles option replaces a differing
   * bun.testFiles. Both are compared as sets of resolved absolute paths, so the same
   * files spelled relative vs absolute, or in another order, are not a conflict.
   */
    private warnIfTestFilesOverridden(selected: readonly string[], cwd: string): void {
        if(this.warnedTestFilesConflict || this.testFilesOverride === undefined) {
            return;
        }
        const configured = [...new Set(this.testFilesOverride.map(file => path.resolve(cwd, file)))];
        const selectedSet = new Set(selected);
        if(configured.length === selectedSet.size && configured.every(file => selectedSet.has(file))) {
            return;
        }
        this.warnedTestFilesConflict = true;
        this.logger.warn(
            'Both Stryker\'s testFiles option and bun.testFiles are set and select different test files; '
            + 'Stryker\'s testFiles option takes precedence and bun.testFiles is ignored. '
            + 'Remove bun.testFiles, or make the two agree, to silence this warning.'
        );
    }

    /**
   * Return the test file list to use for this run.
   * Precedence: the files Stryker's own `testFiles` option selected (see
   * {@link applyDryRunTestFiles}), then `bun.testFiles` (returned verbatim), then
   * auto-discovery; the first two skip discovery entirely. A discovery result is
   * cached after the first real call so that subsequent callers (dryRun, mutantRun)
   * do not re-glob the filesystem.
   */
    private async getOrDiscoverTestFiles(): Promise<string[] | undefined> {
        const selected = this.selectedTestFilesFor(process.cwd());
        if(selected !== undefined) {
            return selected;
        }
        // Stryker disable next-line EqualityOperator,BlockStatement: EqualityOperator: inverts condition, ignoring override → discovery runs on wrong files → Timeout; BlockStatement: removes early return, override ignored → Timeout
        if(this.testFilesOverride !== undefined) {
            return this.testFilesOverride;
        }
        const cwd = process.cwd();
        // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: cache hit — cwd match verified by tests; mutations caught by 'rediscovers test files when cwd changes'
        if(this.cachedTestFiles !== undefined && this.cachedTestFilesCwd === cwd) {
            return this.cachedTestFiles;
        }
        this.cachedTestFiles = await discoverTestFiles(cwd, this.logger, this.sourceBunfig);
        this.cachedTestFilesCwd = cwd;
        this.warnAboutBuildOutputTests(this.cachedTestFiles);
        return this.cachedTestFiles;
    }

    /**
   * Warn, once per runner, when auto-discovery picked up test files below a
   * `dist` or `build` directory. Bun searches those directories too, so a
   * project whose tsc emits `dist/**\/*.test.js` gets the compiled copies run
   * as well: slower, and a stale compiled test can fail the dry run. Parity
   * with `bun test` is kept on purpose; the warning names the ways out.
   */
    private warnAboutBuildOutputTests(discovered: readonly string[] | undefined): void {
        if(this.warnedBuildOutputTests || !discovered) {
            return;
        }
        const buildOutput = findBuildOutputTestFiles(discovered);
        if(buildOutput.length === 0) {
            return;
        }
        this.warnedBuildOutputTests = true;
        const sample = buildOutput.slice(0, 3).join(', ');
        this.logger.warn(
            'Test discovery found %d test file(s) under a "dist" or "build" directory (e.g. %s%s); bun searches those directories too, so compiled copies of your tests will run '
            + '(slower, and a stale compiled test can fail the dry run). To exclude them set [test].root or [test].pathIgnorePatterns in bunfig.toml, '
            + 'or list the tests to run in bun.testFiles. This warning is shown once.',
            buildOutput.length,
            sample,
            buildOutput.length > 3 ? ', …' : ''
        );
    }

    /**
   * Test-file cache hit for a given cwd.
   * Returns the cached list synchronously when available, or undefined to
   * signal that async re-discovery is needed (cwd changed or first call).
   * Used by dryRun() to avoid introducing a microtask yield on the hot path.
   */
    private testFilesCacheHit(cwd: string): string[] | undefined | null {
        const selected = this.selectedTestFilesFor(cwd);
        if(selected !== undefined) {
            return selected;
        }
        if(this.testFilesOverride !== undefined) {
            return this.testFilesOverride;
        }
        // Stryker disable next-line ConditionalExpression,EqualityOperator: cache hit — cwd match; ConditionalExpression→false mutant would return stale cached files whenever cwd changes (returning wrong file list for new sandbox); EqualityOperator→!== mutant would force re-discovery every call even when cwd is unchanged (performance regression); both are caught by 'rediscovers test files when cwd changes between init() and dryRun()'
        return (this.cachedTestFiles !== undefined && this.cachedTestFilesCwd === cwd)
            ? this.cachedTestFiles
            : null;   // null = cache miss, caller must use getOrDiscoverTestFiles()
    }

    /**
   * Initialize the test runner
   */
    // Stryker disable next-line BlockStatement: removing init() body means no preload/bunfig/test-files setup → dryRun hangs → Timeout — expected
    public async init(): Promise<void> {
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('BunTestRunner init starting...');
        // A runner Stryker re-inits after dispose() (sandbox rotation, maxTestRunnerReuse) runs mutants again.
        this.disposing = false;

        // Reject bunArgs that fight the runner's own flags (concurrency, test selection, ...)
        // before doing any work — a loud config error beats silently wrong mutant scores.
        assertSupportedBunArgs(this.configuredBunArgs);

        // Fail fast, with an actionable message, if bun cannot be run or is older than the
        // supported floor — otherwise a missing binary only shows up later as a dry-run
        // "Timeout waiting for inspector URL". Uses the same bunPath/env the real spawn uses.
        // Done once per runner: the binary does not change between sandbox-rotation re-inits.
        if(!this.bunChecked) {
            this.bunVersion = await checkBunVersion(this.bunPath, this.env);
            this.bunChecked = true;
        }

        // If init() is called more than once (Stryker sandbox lifecycle rotation),
        // clean up the preload script and coverage file from the previous init()
        // before generating new ones.  Without this, re-init leaks tmp files on disk.
        if(this.preloadScriptPath) {
            // Stryker disable next-line BlockStatement: cleanup-on-re-init guard; removing body leaks previous preload script file on disk — caught by 'cleans up previous preload script when init() is called again'
            try {
                await cleanupPreloadScript(this.preloadScriptPath);
            } catch (error) {
                // ENOENT or other FS errors are non-fatal; the old file is simply absent
                // Stryker disable next-line StringLiteral: diagnostic log message
                this.logger.debug('Failed to clean up previous preload script on re-init: %s', error instanceof Error ? error.message : String(error));
            }
            this.preloadScriptPath = undefined;
        }
        if(this.coverageFilePath) {
            // Stryker disable next-line BlockStatement: cleanup-on-re-init guard; removing body leaks previous coverage file on disk — caught by 'cleans up previous coverage file when init() is called again'
            try {
                await cleanupCoverageFile(this.coverageFilePath);
            } catch (error) {
                // ENOENT or other FS errors are non-fatal
                // Stryker disable next-line StringLiteral: diagnostic log message
                this.logger.debug('Failed to clean up previous coverage file on re-init: %s', error instanceof Error ? error.message : String(error));
            }
            this.coverageFilePath = undefined;
        }

        // Every temp file of this worker (preload script, coverage data, sanitized
        // bunfig) goes in the run's private directory, verified before anything is
        // written: an unsafe directory (another user's, a symlink, group/other
        // access) fails init loudly rather than letting the preload be swapped.
        // The parent now is the Stryker main process that owns the run and its directory.
        this.runOwnerPid ??= process.ppid;
        const tempDir = await this.ensureRunTempDir();
        // init() just wrote files in it, so the directory is fresh as of now.
        this.tempDirTouchedAt = Date.now();
        // The worker's coverage path: each inspected launch of the dry run takes a fresh coverage
        // file of its own in the same directory (see runInspectedPass).
        this.coverageFilePath = path.join(tempDir, `coverage-${Date.now()}.json`);

        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Generating coverage preload script...');

        // Resolve StrykerOptions.mutate globs to an absolute file list.
        // The resolution is relative to process.cwd(), so if cwd changes between
        // init() calls (Stryker sandbox rotation) we must re-resolve from the new cwd.
        const eagerCwd = process.cwd();
        // Start the test-file discovery now so it overlaps the eager-module glob below (both are
        // read-only directory walks that need nothing from each other) instead of following it:
        // the worker that runs the dry run waits for all of init() first. Awaited at the end.
        const testFilesPending = this.getOrDiscoverTestFiles();
        // If something below throws first, nobody awaits this promise, and its own rejection must not go unhandled.
        // Stryker disable next-line ArrowFunction: equivalent mutant — any handler that returns silences the rejection just as this one does
        // ast-grep-ignore: no-silent-catch-undefined -- only keeps the rejection from going unhandled; the promise is awaited below
        testFilesPending.catch(() => undefined);
        // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: cache hit — cwd match verified by tests; mutations caught by 're-resolves eager modules when cwd changes'
        if(this.cachedEagerModules === undefined || this.cachedEagerModulesCwd !== eagerCwd) {
            this.cachedEagerModules    = await resolveEagerModulesFromGlobs(this.mutateGlobs);
            this.cachedEagerModulesCwd = eagerCwd;
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Resolved %d eager modules from mutate globs', this.cachedEagerModules.length);
        }

        // A worker Stryker starts to replace one whose mutant run the witness stopped must not
        // take the campaign's mutants up again: see rejectIfCampaignStopped. With coverageAnalysis
        // 'off' no mutant run watches anything, so no witness of this campaign can have stopped
        // it, and a marker found is an earlier campaign's.
        if(this.coverageAnalysis !== 'off') {
            await this.rejectIfCampaignStopped(tempDir, this.cachedEagerModules);
        }

        // No dry-run plan yet: the dry run writes one beside the preload for each of its runs.
        this.preloadScriptPath = await generatePreloadScript({
            tempDir,
            coverageFile: this.coverageFilePath,
        });
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Preload script generated at: %s', this.preloadScriptPath);

        // Pre-warm the sanitized bunfig cache so that dryRun/mutantRun can use the
        // cached path synchronously (avoiding async overhead on the hot path).
        // ensureSanitizedBunfig() will regenerate if cwd changes between phases.
        await this.ensureSanitizedBunfig();

        // Pre-warm the test-file list so that dryRun() and mutantRun() can use the
        // cached result without adding an async I/O hop on the fake-timer-sensitive
        // hot path.  If cwd changes between init and dryRun (Stryker sandbox rotation),
        // getOrDiscoverTestFiles() will detect the stale cachedTestFilesCwd key and
        // re-glob from the new cwd before returning.
        const testFiles = await testFilesPending;
        this.logStartSummary(testFiles);
    }

    /**
     * Reject init() with the witness's message (M-witness) while the run directory holds an
     * abort marker of the current campaign.
     *
     * Stryker answers a rejected mutant run by disposing the worker, starting a new one and
     * calling its init(); a rejection there ends the campaign without a report or an
     * incremental file (measured on every supported core). So the worker whose mutant run
     * the witness stopped leaves a marker, and every init() of the same campaign rejects.
     *
     * The marker counts only for the campaign that wrote it: its generation must be the
     * registry's. Without inPlace that settles it, since every campaign has a run directory
     * of its own. With inPlace the files matched by mutate must also be the ones that
     * campaign's dry run saw (the fingerprint the registry then holds, see
     * dry-run-files.ts): that is what lets a later campaign in the same run directory start,
     * as Stryker starts its workers before its dry run replaces the generation, and it has
     * written the instrumented files anew.
     *
     * Costs one failed read per init() when there is no marker.
     */
    private async rejectIfCampaignStopped(runDir: string, eager: readonly string[]): Promise<void> {
        const marker = await readAbortMarker(runDir);
        if(marker === undefined) {
            return;
        }
        const campaign = await readRegistryCampaign(path.join(runDir, REGISTRY_FILE));
        if(campaign?.generation !== marker.generation) {
            this.logger.debug('Ignoring the abort marker in %s: it belongs to an earlier campaign', runDir);
            return;
        }
        // Only an inPlace campaign stores a fingerprint.
        if(campaign.fingerprint !== null && campaign.fingerprint !== await campaignFingerprint(eager)) {
            this.logger.debug('Ignoring the abort marker in %s: the files matched by mutate changed since its campaign\'s dry run, so this is a new campaign', runDir);
            return;
        }
        this.logger.error('%s', marker.message);
        throw new Error(marker.message);
    }

    /** Create/verify the run's private temp directory (see src/utils/private-temp-dir.ts) and remember it as this worker's tempDir. */
    private async ensureRunTempDir(): Promise<string> {
        this.assertRunOwnerIsParent();
        this.tempDir = await resolveRunTempDir();
        return this.tempDir;
    }

    /**
   * Log the bunfig settings the sanitizer dropped or overrode: each at debug with
   * its reason, and the ones mutation runs cannot honour (retry, rerunEach) in
   * one warning, shown once per runner however often the bunfig is regenerated.
   */
    private reportDroppedBunfigKeys(drops: readonly DroppedBunfigKey[]): void {
        for(const drop of drops) {
            this.logger.debug('Sanitized bunfig dropped %s: %s', drop.key, drop.reason);
        }
        const ignored = drops.filter(d => d.warn);
        if(this.warnedIgnoredBunfigKeys || ignored.length === 0) {
            return;
        }
        this.warnedIgnoredBunfigKeys = true;
        const lines = ignored.map(() => '  - %s: it %s').join('\n');
        this.logger.warn(
            `These bunfig settings were ignored for mutation runs (remove them from the bunfig to silence this warning; a per-test { retry } option in test code still applies):\n${lines}`,
            ...ignored.flatMap(d => [d.key.replace(/^test\./, '[test].'), d.reason])
        );
    }

    /**
   * Regenerate the sanitized bunfig if the worker's cwd has changed (or if this
   * is the first spawn). The sanitizer anchors the relative `preload`/`root`
   * paths it forwards at this cwd (bun itself resolves relative bunfig paths
   * against the process cwd, not against the bunfig's directory), so keying on
   * cwd ensures those paths land in the right sandbox. Every setting it did not
   * forward is logged at debug; ignored retry/rerun settings warn once per runner.
   */
    private async ensureSanitizedBunfig(): Promise<string> {
        const cwd = process.cwd();
        // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: cache hit — cwd match verified by tests; mutations are caught by test 'reuses cached bunfig when cwd unchanged'
        if(this.sanitizedBunfigPath && this.sanitizedBunfigCwd === cwd) {
            return this.sanitizedBunfigPath;
        }
        // Stryker disable next-line BlockStatement: cleanup branch covered by 'cleans up old bunfig when cwd changes'
        if(this.sanitizedBunfigPath) {
            await cleanupSanitizedBunfig(this.sanitizedBunfigPath);
        }
        const tempDir = this.tempDir ?? await this.ensureRunTempDir();
        let randomizes = false;
        this.sanitizedBunfigPath = await generateSanitizedBunfig(cwd, tempDir, this.sourceBunfig, (drops) => {
            // A key dropped for mutant runs only means the bunfig randomizes and its mutant-run copy does not.
            randomizes = drops.some(drop => drop.mutantRunsOnly);
            this.reportDroppedBunfigKeys(drops);
        });
        this.sanitizedBunfigRandomizes = randomizes;
        this.sanitizedBunfigCwd  = cwd;
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Sanitized bunfig (re)generated at: %s for cwd: %s', this.sanitizedBunfigPath, cwd);
        return this.sanitizedBunfigPath;
    }

    /**
   * Load the shared dryRun registry written by the one worker that ran dryRun.
   * Populates this.cachedTestNames, this.printedTests, and this.testNameIndex
   * so that subsequent mutantRun calls on this worker can resolve killedBy names
   * and build exact --test-name-pattern alternatives, even for static-coverage
   * mutants where testFilter is empty.
   *
   * Loading is all-or-nothing: a wrong version or a malformed field rejects the
   * whole file (never a half-initialised registry). Failures are non-fatal — the
   * worker falls back to raw console names and the lossy pattern reconstruction,
   * and a warning is logged so the issue is visible.
   *
   * The registry is only ever read from a verified private directory: it is
   * resolved first, outside the try, so a registry another user could have
   * planted is never trusted, and an unsafe temp area (a directory above the
   * run directory) fails the mutant run loudly instead.
   */
    private async loadRegistryFile(mutantId: string): Promise<void> {
        const registryPath = await this.resolveRegistryPath();
        try {
            const raw = await fsPromises.readFile(registryPath, 'utf8');
            const parsed = JSON.parse(raw) as RegistryFileV2;
            if(parsed.version !== 2) {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.mutantWarnings.warn(MUTANT_WARN_KIND.registryVersion, mutantId, 'dryRun registry file has unexpected version %s; skipping', String(parsed.version));
                return;
            }
            const printedNames: unknown = parsed.printedNames ?? [];
            if(!Array.isArray(parsed.cachedTestNames) || !Array.isArray(parsed.testNameIndex) || !Array.isArray(printedNames)) {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.mutantWarnings.warn(
                    MUTANT_WARN_KIND.registryMalformed,
                    mutantId,
                    'dryRun registry file is malformed (cachedTestNames or testNameIndex missing, or one of them or printedNames not an array); treating as absent'
                );
                return;
            }
            // The names of both indexes are read as strings, where a non-string would
            // throw mid-mutantRun.
            if(![...parsed.testNameIndex, ...printedNames as unknown[]].every((entry: unknown) => Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && typeof entry[1] === 'string')) {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.mutantWarnings.warn(
                    MUTANT_WARN_KIND.registryMalformed,
                    mutantId,
                    'dryRun registry file is malformed (testNameIndex or printedNames entry is not a [string, string] pair); treating as absent'
                );
                return;
            }
            this.cachedTestNames = new Set<string>(parsed.cachedTestNames);
            this.printedTests    = buildPrintedTestIndex(this.cachedTestNames, new Map<string, string>(printedNames as [string, string][]));
            this.testNameIndex   = new Map<string, string>(parsed.testNameIndex);
            // The selection Stryker's testFiles option made for the dry run. The field is
            // optional and only advisory (an unusable value just means "no selection"), so it
            // never invalidates the rest of the registry.
            const selectedFiles: unknown = parsed.testFiles;
            if(Array.isArray(selectedFiles) && selectedFiles.length > 0 && selectedFiles.every((file: unknown) => typeof file === 'string')) {
                this.strykerTestFiles = { cwd: process.cwd(), files: selectedFiles };
            }
            this.testFileDurations = parseTestFileDurations(parsed.testFileDurations);
            this.testIdsByFile = parseTestIdsByFile(parsed.testIdsByFile, this.cachedTestNames);
            this.setTestFileCoverage(TestFileCoverage.fromJson(parsed.mutantTestFiles));
            // Both optional and additive, like the fields above; correctStrykerTimeout checks the correction where it is used.
            // With coverageAnalysis 'off' neither is read: its dry run does no extra work to take off
            // the timeouts and leaves no file to watch, so any found are an earlier campaign's.
            if(this.coverageAnalysis !== 'off') {
                this.timeoutCorrectionMs = parsed.timeoutCorrectionMs;
                const campaign = parseCampaignState(parsed.campaign);
                this.campaign = campaign === undefined ? undefined : campaignOf(campaign, path.dirname(registryPath));
            }
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Loaded dryRun registry from %s (%d entries)', registryPath, this.cachedTestNames.size);
        } catch (err) {
            const code = (err as NodeJS.ErrnoException).code;
            // Stryker disable next-line BlockStatement: ENOENT path covered by test 'logs debug when registry file not found'
            if(code === 'ENOENT') {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.logger.debug(
                    'dryRun registry file not found at %s; this worker has no static-coverage registry (expected on non-dryRun workers)',
                    registryPath
                );
            } else {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.mutantWarnings.warn(
                    MUTANT_WARN_KIND.registryLoadFailed,
                    mutantId,
                    'Failed to load dryRun registry from %s: %s',
                    registryPath,
                    err instanceof Error ? err.message : String(err)
                );
            }
        }
    }

    /**
   * Build the failureMessage for a single failed test in the Complete-path result.
   *
   * Base message prefers the parsed-console failure message, then the inspector's
   * error.message, then falls back to a generic string. Stryker core's
   * logFailedTestsInInitialRun prints exactly name+failureMessage for each failed
   * test in the ConfigError initial-run path, so the inspector's error.stack (when
   * present and not already part of the base message) is appended — that's what
   * makes that path actionable instead of a bare one-liner.
   *
   * NOTE this is a genuine, intentional change to the content of the returned
   * DryRunResult (a failed test's failureMessage is longer / carries a stack it
   * didn't before) — not a diagnostic-only, log-line-only change like the two
   * warn helpers below. Test statuses, ids, coverage, and mutantRun behavior
   * are all unaffected; only failureMessage content is enriched.
   */
    private buildFailureMessage(testInfo: TestInfo, parsed: ParsedTestResults): string {
        // Only a failing test's line carries a failure message. Under FORCE_COLOR bun's `✓` lines
        // parse as passing tests too, and one whose name contains this test's must not shadow it.
        const parsedTest = parsed.tests.find(t => t.status === 'failed' && t.name.includes(testInfo.name));
        const baseFailureMessage = parsedTest?.failureMessage ?? testInfo.error?.message ?? defaultFailureMessage(testInfo);
        const stack = testInfo.error?.stack;
        return stack && !baseFailureMessage.includes(stack)
            ? `${baseFailureMessage}\n${stack}`
            : baseFailureMessage;
    }

    /**
   * Build test results from inspector data.
   *
   * Also returns a testNameIndex mapping each FINAL test id (dedup ' [N]'
   * suffix included) to Bun's exact internal matching name (TestInfo.bunName)
   * for --test-name-pattern generation. Tests without a bunName — console-
   * fallback results and unknown-inspectorId placeholders — get no index entry
   * and stay on the lossy pattern reconstruction path (never worse than before).
   * And what bun prints for them (see {@link buildPrintedNames}).
   *
   * @param inspectorIdToProjectFile - Optional mapping from inspector ID to project file path.
   *   When provided, the project file is used for TestResult.id, name, and fileName instead of
   *   testInfo.url. This is important for tests defined via helpers (e.g. RuleTester.run()) where
   *   Bun's inspector reports a url pointing to node_modules rather than the user's test file.
   */
    private buildTestsFromInspector(
        testHierarchy: TestInfo[],
        executionOrder: number[],
        parsed: ParsedTestResults,
        totalElapsedMs: number,
        inspectorIdToProjectFile?: Map<number, string>
    ): { tests: RunnerTestResult[], testNameIndex: Map<string, string>, printedNames: Map<string, string> } {
        if(executionOrder.length === 0) {
            // Fallback: use parsed console output when inspector didn't capture tests.
            // No TestInfo is available here, so no exact bun names either — the
            // returned index is empty and these ids stay on the lossy pattern path.
            const fallbackTests = parsed.tests.map((t) => {
                const normalizedName = normalizeTestName(t.name);
                if(t.status === 'failed') {
                    return {
                        id:             normalizedName,
                        name:           normalizedName,
                        status:         TestStatus.Failed,
                        // Stryker disable next-line StringLiteral: fallback error message has no behavioral impact
                        failureMessage: t.failureMessage ?? 'Test failed',
                        timeSpentMs:    Math.round(t.duration ?? 1),
                    } satisfies FailedTestResult;
                }
                if(t.status === 'skipped') {
                    return {
                        id:          normalizedName,
                        name:        normalizedName,
                        status:      TestStatus.Skipped,
                        timeSpentMs: Math.round(t.duration ?? 1),
                    } satisfies SkippedTestResult;
                }
                return {
                    id:          normalizedName,
                    name:        normalizedName,
                    status:      TestStatus.Success,
                    timeSpentMs: Math.round(t.duration ?? 1),
                } satisfies SuccessTestResult;
            });
            return { tests: fallbackTests, testNameIndex: new Map<string, string>(), printedNames: new Map<string, string>() };
        }

        // Stryker disable next-line EqualityOperator, ConditionalExpression: mutating > 0 to >= 0 is equivalent here because the early return above already handles executionOrder.length === 0, so length is guaranteed > 0 at this point and the else branch is dead code; ConditionalExpression: true is equivalent for the same reason
        const timePerTest = executionOrder.length > 0
            ? Math.max(1, Math.round(totalElapsedMs / executionOrder.length))
            : 1;

        // Create a map for quick lookup
        const testMap = new Map<number, TestInfo>();
        for(const test of testHierarchy) {
            testMap.set(test.id, test);
        }

        // Bun's exact matching names, index-aligned with executionOrder (and thus
        // with `tests` below). Unknown inspector ids yield undefined → no index entry.
        const bunNames = executionOrder.map(inspectorId => testMap.get(inspectorId)?.bunName);

        const printed = executionOrder.map((inspectorId) => {
            const testInfo = testMap.get(inspectorId);
            if(testInfo?.printed === undefined) {
                return undefined;
            }
            const file = inspectorIdToProjectFile?.get(inspectorId) ?? normalizeTestFilePath(testInfo.url);
            return file === undefined ? testInfo.printed : `${file}${TEST_ID_FILE_SEPARATOR}${testInfo.printed}`;
        });

        const tests = executionOrder.map((inspectorId) => {
            const testInfo = testMap.get(inspectorId);
            if(!testInfo) {
                return {
                    id:          `unknown-${inspectorId}`,
                    name:        `unknown-${inspectorId}`,
                    status:      TestStatus.Success,
                    timeSpentMs: timePerTest,
                } satisfies SuccessTestResult;
            }

            // Prefer the project file from the coverage counter key mapping when available.
            // The counter key prefix is always the user's test file (via Bun.main in the preload),
            // so it is correct even when testInfo.url points to node_modules.
            // Skipped and pending tests have no counter keys so they fall back to testInfo.url.
            const projectFile = inspectorIdToProjectFile?.get(inspectorId);
            const uniqueName = projectFile
                ? buildProjectFileTestName(projectFile, testInfo.fullName)
                : buildUniqueTestName(testInfo.fullName, testInfo.url);
            const fileName = projectFile ?? normalizeTestFilePath(testInfo.url);
            const status = testInfo.status;
            const elapsed = testInfo.elapsed === undefined
                ? timePerTest                                // Already in milliseconds
                : Math.round(testInfo.elapsed / 1_000_000); // Convert nanoseconds to milliseconds and round

            const startPosition = testInfo.line === undefined ? undefined : { line: testInfo.line, column: 0 };

            // A timed-out test is a failed one: bun counts it on its ' N fail' line.
            if(status === 'fail' || status === 'timeout') {
                return {
                    id:             uniqueName,
                    name:           uniqueName,
                    fileName,
                    startPosition,
                    status:         TestStatus.Failed,
                    failureMessage: this.buildFailureMessage(testInfo, parsed),
                    timeSpentMs:    elapsed,
                } satisfies FailedTestResult;
            }

            if(status === 'skip' || status === 'todo' || status === 'skipped_because_label') {
                return {
                    id:          uniqueName,
                    name:        uniqueName,
                    fileName,
                    startPosition,
                    status:      TestStatus.Skipped,
                    timeSpentMs: elapsed,
                } satisfies SkippedTestResult;
            }

            return {
                id:          uniqueName,
                name:        uniqueName,
                fileName,
                startPosition,
                status:      TestStatus.Success,
                timeSpentMs: elapsed,
            } satisfies SuccessTestResult;
        });

        // Handle duplicate test names — the same title registered more than once,
        // e.g. two it('same name') calls in one describe, or it.each on older Bun
        // versions. Bun >=1.3.x reports interpolated it.each names (verified live
        // on 1.3.14), so %s template literals no longer collide here; the dedup
        // machinery is retained for genuinely-duplicate titles and older Bun.
        //
        // IMPORTANT: index assignment must be deterministic regardless of WebSocket
        // message arrival order, AND must agree with coverage-mapper.ts's
        // buildDuplicateNameIndex (same physical test → same '[N]' suffix in both the
        // registry and mutantCoverage.perTest). Both sites sort each group of duplicate-named tests by
        // (source line ascending, then TestReporter.found discovery order) BEFORE
        // assigning [0], [1], … — see src/utils/duplicate-suffix.ts for why discovery
        // order (not execution/start order, which bun's --seed can shuffle) is the
        // tie-break that keeps the two call sites in agreement.
        const discoveryOrderIndex = buildDiscoveryOrderIndex(testHierarchy.map(t => t.id));
        const nameCounts = new Map<string, number>();
        for(const test of tests) {
            nameCounts.set(test.name, (nameCounts.get(test.name) ?? 0) + 1);
        }

        // For names that appear multiple times, collect the group (test result paired
        // with its inspector id for the discovery-order tie-break), sort, then assign
        // suffixes in that order so [0] always refers to the earliest occurrence.
        interface DupEntry { test: RunnerTestResult, inspectorId: number }
        const nameGroups = new Map<string, DupEntry[]>();
        for(const [i, test] of tests.entries()) {
            if((nameCounts.get(test.name) ?? 1) > 1) {
                const entry: DupEntry = { test, inspectorId: executionOrder[i] };
                const group = nameGroups.get(test.name);
                if(group) {
                    group.push(entry);
                } else {
                    nameGroups.set(test.name, [entry]);
                }
            }
        }
        for(const [baseName, group] of nameGroups) {
            const sorted = sortDuplicateGroupByLineThenDiscovery(
                group,
                // Stryker disable next-line StringLiteral: equivalent mutant — mutating 'startPosition' to '' makes the check `'' in e.test`, which is always false because test result objects never have an empty-string key; the extracted line resolves to undefined (→ Infinity in the shared sort helper) either way
                e => (('startPosition' in e.test && e.test.startPosition) ? e.test.startPosition.line : undefined),
                e => e.inspectorId,
                discoveryOrderIndex
            );
            // Never a number that gives a test the name of another one, titled like that itself.
            const numbers = duplicateNumbers(baseName, sorted.length, nameCounts);
            for(const [i, { test }] of sorted.entries()) {
                const uniqueName = `${baseName} [${numbers[i]}]`;
                test.id = uniqueName;
                test.name = uniqueName;
            }
        }

        // Zip by index AFTER the dedup loop above — see buildTestNameIndex.
        return { tests, testNameIndex: buildTestNameIndex(tests, bunNames), printedNames: buildPrintedNames(tests.map(test => test.id), printed) };
    }

    /**
   * Run all tests (dry run). Stryker always passes `options`; its
   * `coverageAnalysis` decides what coverage the dry run collects and returns
   * (see executeDryRun), falling back to the Stryker options' value, and its
   * `timeout` (dryRunTimeoutMinutes) only to warn when another run of the tests
   * might not fit (M-budget). bun.timeout bounds each child.
   */
    public async dryRun(options?: DryRunOptions): Promise<DryRunResult> {
        const profile = this.profiler?.startRun('dry');
        const result = await this.executeDryRun(options, profile);
        profile?.finish(result.status);
        return result;
    }

    /**
     * The dry run itself; split from {@link dryRun} so its many returns all reach the profile.
     *
     * Which files of the eager list (E) the run that publishes results imports before the
     * tests, and how that is established:
     *
     * 1. E is empty, or bun.alwaysImport keeps all of it: earlier versions' run, no scan.
     * 2. Otherwise the import scan reads the tests' imports (see decideShape) and answers:
     *    - `full`: what the tests import covers E; one run with E imported first
     *      ({@link runFullShape});
     *    - `static`: something is left out and nothing could load it; one run with the
     *      shortened list, watched by the load sensors ({@link runStaticShape});
     *    - `dynamic`, or bun.importDiscovery 'run': a plain run of the tests is observed
     *      first, then the run that publishes ({@link runTwoRuns}).
     *
     * Every published run is earlier versions' inspected run with its result held back
     * until the rules pass; nothing is persisted before that ({@link publishDryRun}).
     *
     * With coverageAnalysis 'off' none of that applies: Stryker gets no coverage, so one
     * plain inspected run of the tests ({@link runWithoutCoverage}). 'all' takes the
     * same steps as 'perTest' and hands Stryker only which mutants were reached
     * ({@link reachedOnly}).
     */
    private async executeDryRun(options: DryRunOptions | undefined, profile: RunProfile | undefined): Promise<DryRunResult> {
        const startedAt = performance.now();
        const coverageAnalysis = this.resolveCoverageAnalysis(options);
        // Stryker's own `testFiles` option, when set, decides which files this dry run (and the
        // "run everything" fallbacks of later mutant runs) cover; see applyDryRunTestFiles.
        this.applyDryRunTestFiles(options);
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Running dry run with inspector-based coverage collection...');

        const cwd = process.cwd();
        const matched = this.cachedEagerModules ?? [];
        const launchContext: LaunchContext = {
            options,
            coverageAnalysis,
            cwd,
            eager:    matched,
            matched,
            runDir:   this.tempDir ?? tmpdir(),
            startedAt,
            profile,
            extraMs:  0,
            launches: 0,
            handed:   [],
        };
        if(this.inPlace && this.tempDir !== undefined) {
            // inPlace campaigns of one process share the run directory, so a marker of an earlier
            // campaign may be there: once this campaign's dry run has started, it stops nothing.
            await removeQuietly(path.join(this.tempDir, ABORT_MARKER_FILE));
        }
        if(coverageAnalysis === 'off') {
            // Nothing is imported first, so bun.alwaysImport is not evaluated (see runWithoutCoverage).
            return this.runWithoutCoverage(launchContext);
        }
        // With no file matched by mutate there is nothing to take out and nothing to scan (the
        // legacy shortcut below), so the test-file arguments are not expanded.
        const tests = matched.length === 0 ? NO_TEST_FILES : await this.dryRunTestFiles(cwd);
        const { eager, removed } = await this.withoutTestFilesRun(launchContext, tests);
        const always = this.selectAlwaysImported(eager, removed, cwd);
        await this.warnMissingLaunchFiles(cwd);
        const ctx: DryRunContext = { ...launchContext, eager, always, tests };
        const legacy = legacyReason(eager, always);
        if(legacy !== null) {
            this.logger.debug('Dry run: %s, so the runner imports all of them before the tests, with no import scan', legacy === 'empty' ? 'mutate matches no file' : 'bun.alwaysImport keeps every file mutate matches');
            const launch = await this.runPublished(ctx, eager);
            this.warnEagerFailures(ctx, launch.record);
            return this.publishDryRun(ctx, launch);
        }
        const { decision, roots } = await this.decideShape(ctx);
        if(decision.kind === 'full') {
            return this.runFullShape(ctx, decision);
        }
        if(decision.kind === 'static') {
            return this.runStaticShape(ctx, decision, roots);
        }
        return this.runTwoRuns(ctx, { kind: 'scan' });
    }

    /**
     * The dry run for coverageAnalysis 'off': Stryker then runs every test against every
     * mutant and uses no coverage, so nothing the import list, the scan or the plain run
     * would establish is used. One inspected run of the tests, with nothing imported first
     * (bun.alwaysImport is not evaluated). The preload still records a key per test start,
     * with no hit (coverageKeysOnly): that is how a test is credited to the test file that
     * ran it, as with 'perTest', when bun's inspector reports the file of a shared helper
     * that defined it; the completeness gate compares those keys too. Its campaign
     * watches no file: with every test run for every mutant there is no coverage plan that
     * a file the dry run missed could leave incomplete.
     */
    private async runWithoutCoverage(ctx: LaunchContext): Promise<DryRunResult> {
        this.logger.debug('Dry run: coverageAnalysis is \'off\', so the runner imports nothing before the tests, records no mutant coverage and runs the tests once');
        this.noteOptionsWithoutEffect();
        this.beforeLaunch(ctx);
        // L, empty: no file is imported first. It also reaches the completeness error, which names a
        // stack frame's file as one the preload imported only when the file is on this list.
        const imported: readonly string[] = [];
        const pass = await this.runInspectedPass(ctx, imported, undefined);
        // No plan and no record, so nothing to time either (elapsedMs only adds to the timeout correction's d).
        return this.publishDryRun(ctx, { ...pass, list: imported, record: undefined, elapsedMs: 0 });
    }

    /** One info line naming bun.alwaysImport and bun.importDiscovery, when set: with coverageAnalysis 'off' neither has an effect. */
    private noteOptionsWithoutEffect(): void {
        const set = [
            ...this.alwaysImport === undefined ? [] : ['bun.alwaysImport'],
            ...this.importDiscovery === undefined ? [] : ['bun.importDiscovery'],
        ];
        if(set.length > 0) {
            this.logger.info('%s %s no effect with coverageAnalysis \'off\': its dry run imports no mutated file before the tests', set.join(' and '), set.length === 1 ? 'has' : 'have');
        }
    }

    /** The test files this dry run hands bun, and what they expand to: the import scan's roots, and the files E loses. */
    private async dryRunTestFiles(cwd: string): Promise<DryRunTestFiles> {
        const { testFiles } = await this.dryRunFiles(cwd);
        return { entries: testFiles, expanded: testFiles === undefined ? undefined : await expandTestFileEntries(testFiles, cwd, this.logger) };
    }

    /**
     * E: the files matched by mutate less the ones this dry run runs as tests (see
     * withoutSelectedTestFiles), which are said at debug. When an entry cannot be expanded
     * (the scan then does not start), the entries themselves are taken: a directory adds only
     * files with a test suffix, which E never holds.
     */
    private async withoutTestFilesRun(ctx: LaunchContext, tests: DryRunTestFiles): Promise<{ readonly eager: readonly string[], readonly removed: readonly string[] }> {
        const { expanded } = tests;
        let selected: readonly string[] = [];
        if(expanded !== undefined) {
            selected = 'files' in expanded ? expanded.files : tests.entries!.map(entry => path.resolve(ctx.cwd, entry));
        }
        const split = await withoutSelectedTestFiles(ctx.matched, selected);
        if(split.removed.length > 0) {
            this.logger.debug('Dry run: %d file(s) matched by mutate are test files the dry run runs, so they are never imported before the tests: %s', split.removed.length, split.removed.map(file => shownPath(file, ctx.cwd)).join(', '));
        }
        return { eager: split.kept, removed: split.removed };
    }

    /**
     * K: the files of E that bun.alwaysImport keeps, with a warning for each pattern that keeps
     * none: that it names only test files the dry run runs (`removed`), or that it matches nothing.
     */
    private selectAlwaysImported(eager: readonly string[], removed: readonly string[], cwd: string): readonly string[] {
        const selection = selectAlways(eager, this.alwaysImport, cwd);
        for(const pattern of selection.unmatched) {
            const tests = selectAlways(removed, [pattern], cwd).files;
            if(tests.length > 0) {
                this.logger.warn('bun.alwaysImport pattern %s matches only test files the dry run runs (%s), and a test file is never imported before the tests', JSON.stringify(pattern), listText(tests.map(file => shownPath(file, cwd))));
            } else {
                this.logger.warn('bun.alwaysImport pattern %s matches none of the %d files matched by mutate', JSON.stringify(pattern), eager.length);
            }
        }
        return selection.files;
    }

    /** Warns about each entry of bun.ignoreUnreadableLaunches that names no file (a mistyped path, a directory, a glob): the scan ignores no launch for it. */
    private async warnMissingLaunchFiles(cwd: string): Promise<void> {
        const entries = this.ignoredLaunchFiles ?? [];
        const stats = await Promise.all(entries.map(entry => fsPromises.stat(path.resolve(cwd, entry)).catch(() => undefined))); // ast-grep-ignore: no-silent-catch-undefined -- a probe: no file is an answer
        for(const [index, entry] of entries.entries()) {
            if(stats[index]?.isFile() !== true) {
                this.logger.warn('bun.ignoreUnreadableLaunches entry %s names no file, so it has no effect. Each entry is the path of one file, relative to the project directory', JSON.stringify(entry));
            }
        }
    }

    /** `file` relative to the dry run's project directory, as the messages show it (quoted when it must be, see displayName). */
    private projectPathsOf(ctx: DryRunContext, files: readonly string[]): string[] {
        return files.map(file => shownPath(file, ctx.cwd));
    }

    /**
     * How publication credits the mutants of each file of H ({@link handedCredits}), from the published run's `tests`:
     * which test belongs to which file is read from them, except with coverageAnalysis 'all' (where Stryker runs every
     * test for any mutant reached); then, as for a file the scan names no launcher of, every test.
     */
    private handedCreditsOf(ctx: LaunchContext, tests: readonly RunnerTestResult[]): HandedCredit[] {
        // Stryker disable next-line ConditionalExpression: equivalent — the lookup is only skipped when no file of H has launchers, and handedCredits reads it for those alone
        const started = ctx.handed.some(entry => entry.launchers !== undefined);
        const byFile = started && ctx.coverageAnalysis !== 'all' ? testsByFile(tests, ctx.cwd, new Set(ctx.handOffTests)) : undefined;
        return handedCredits(ctx.handed, byFile);
    }

    /** The files of H among `notLoaded` that hold a mutant id, by how publication credits them (M1 names them), as the messages show them. */
    private handedSummary(ctx: DryRunContext, credits: readonly HandedCredit[], notLoaded: readonly string[]): HandedSummary {
        const left = new Set(notLoaded);
        // A file credited because H could not be read is not one the tests are known to hand on: handOffProblemMessage names it.
        const named = credits.filter(credit => credit.ids.length > 0 && credit.unread !== true && left.has(credit.file));
        const started = named.filter(credit => credit.startedBy !== undefined && credit.every === undefined);
        const every = named.filter(credit => credit.startedBy === undefined || credit.every === true);
        return {
            started:   this.projectPathsOf(ctx, started.map(credit => credit.file)),
            testFiles: new Set(started.flatMap(credit => credit.startedBy!.testFiles)).size,
            every:     this.projectPathsOf(ctx, every.map(credit => credit.file)),
        };
    }

    /** Why no hand-off was read, as M1 needs it; undefined when they were. */
    private handOffsUnread(ctx: DryRunContext): 'notStarted' | 'failed' | undefined {
        if(ctx.scanNotStarted === true) {
            return 'notStarted';
        }
        return ctx.handOffProblem === undefined ? undefined : 'failed';
    }

    /**
     * What stands for the files of H that the scan could not find: `files` (those of E that no test was seen to load), as
     * files a worker or a child may run, so that publication credits their mutants to every test (issue #18). Without
     * them, those a worker or a child does run would be NoCoverage because of a time limit. A file that cannot be read
     * has no mutant. They are read a batch at a time, so that many of them cannot use up the process's file descriptors.
     */
    private async unreadHandOffs(files: readonly string[]): Promise<HandedFile[]> {
        const unread: HandedFile[] = [];
        // Stryker disable next-line EqualityOperator: equivalent — `<=` only adds an empty batch when the last one is full
        for(let start = 0; start < files.length; start += SOURCE_READ_BATCH) {
            // eslint-disable-next-line no-await-in-loop -- one batch after the other is the bound
            const sources = await Promise.all(files.slice(start, start + SOURCE_READ_BATCH).map(async (file) => {
                try {
                    return { file, code: await fsPromises.readFile(file, 'utf8') };
                } catch (error) {
                    this.logger.debug('Could not read %s for its mutant ids (%s); its mutants are not credited to any test', file, errorText(error));
                    // Stryker disable next-line StringLiteral: equivalent — the stand-in text of an unreadable file holds no mutant id, whatever it says
                    return { file, code: '' };
                }
            }));
            unread.push(...unreadHandedFiles(sources));
        }
        return unread;
    }

    /** M-unread: warn that the scan could not read all of H, and name the files whose mutants every test is credited with for it. */
    private warnUnreadHandOffs(ctx: LaunchContext, overLimit: boolean): void {
        if(ctx.handOffProblem !== undefined) {
            const credited = ctx.handed.filter(entry => entry.unread === true).map(entry => shownPath(entry.file, ctx.cwd));
            const message = handOffProblemMessage(ctx.handOffProblem, { credited, matched: ctx.eager.length, overLimit }, this.incremental);
            this.logListed('warn', message, [['the files whose mutants every test is credited with', credited]]);
        }
    }

    /** Log `message` at `level`, and at debug, for each list it shortened, the entries it left out (see listText). */
    private logListed(level: 'info' | 'warn' | 'error', message: string, lists: readonly (readonly [what: string, entries: readonly string[]])[]): void {
        this.logger[level]('%s', message);
        for(const [what, entries] of lists) {
            const overflow = listOverflow(entries);
            if(overflow.length > 0) {
                this.logger.debug('The rest of %s: %s', what, overflow.join(', '));
            }
        }
    }

    /**
     * The import scan's verdict for this dry run (the design's step 2), and its M-scan line.
     * The scan is not even started when the runner cannot name its roots or the command line
     * can change what it would model; either way the answer is then `dynamic`. Its time,
     * whatever the outcome, counts towards d (rule 3.6).
     */
    private async decideShape(ctx: DryRunContext): Promise<{ readonly decision: ShapeDecision, readonly roots: readonly string[] }> {
        const started = performance.now();
        // Until the scan is started.
        ctx.scanNotStarted = true;
        try {
            const input = await this.importScanInput(ctx);
            if('problem' in input) {
                this.logger.debug('%s', scanUnusableMessage(input.problem, false));
                // Stryker disable next-line ArrayDeclaration: equivalent — a failed scan's answer is dynamic, and only runStaticShape reads roots
                return { decision: decideFromScan(failedScanResult(input.problem), ctx.eager, ctx.always, this.importDiscovery) as ShapeDecision, roots: [] };
            }
            const report = await runImportScan(input.input, { bunPath: this.bunPath, workDir: ctx.runDir });
            // executeDryRun took the legacy shortcut already, and decideFromScan's legacy test is the same one.
            const decision = decideFromScan(report.result, ctx.eager, ctx.always, this.importDiscovery) as ShapeDecision;
            // H changes nothing about the decision: only publication reads it (see handedCredits).
            ctx.handed = report.result.handed;
            ctx.handOffTests = input.input.tests;
            ctx.scanNotStarted = false;
            ctx.handOffProblem = report.failure ?? report.result.handOffProblem;
            if(report.failure === null) {
                this.logger.debug('%s', scanMessage({
                    answer:       report.result.answer,
                    // The answer's time: the hand-off work after it is not the scan's (its time still counts towards d, below).
                    wallMs:       report.answerMs,
                    scannedFiles: report.result.scannedFiles,
                    matched:      ctx.eager.length,
                    statically:   this.projectPathsOf(ctx, decision.sources.statically),
                    named:        this.projectPathsOf(ctx, decision.sources.named),
                    handed:       this.projectPathsOf(ctx, report.result.handed.map(entry => entry.file)),
                    always:       this.projectPathsOf(ctx, decision.sources.always),
                    reasons:      decision.kind === 'dynamic' ? decision.reasons : report.result.reasons,
                    notes:        report.result.notes,
                    next:         decision.kind,
                }));
            } else {
                this.logger.info('%s', scanUnusableMessage(report.failure, true));
            }
            return { decision, roots: input.input.roots };
        } finally {
            ctx.extraMs += performance.now() - started;
        }
    }

    /**
     * The import scan's input: E, K, the tsconfig, the files of bun.ignoreUnreadableLaunches (against
     * the project directory, as the roots are), and the roots (the test files bun will
     * run, the project's `[test].preload` files and the user's `--preload` files); or why the
     * runner cannot name them exactly, or why its command line, its environment or its bunfig
     * (see bunfigScanProblem) can change what the tests load in a way the scan does not model.
     */
    private async importScanInput(ctx: DryRunContext): Promise<{ readonly input: ImportScanInput } | { readonly problem: string }> {
        const { expanded } = ctx.tests;
        if(expanded === undefined) {
            return { problem: 'the dry run hands bun no list of test files (bun finds them itself), so the runner cannot name the test files to scan' };
        }
        const launch = scanLaunchArguments(this.bunArgs ?? [], { ...process.env, ...this.env }, ctx.cwd);
        if('problem' in launch) {
            return launch;
        }
        if('problem' in expanded) {
            return expanded;
        }
        let bunfig: Awaited<ReturnType<typeof readBunfigForScan>>;
        try {
            bunfig = await readBunfigForScan(ctx.cwd, this.sourceBunfig);
        } catch (error) {
            return { problem: `the bunfig's [test].preload cannot be read (${errorText(error)})` };
        }
        if(bunfig.problem !== undefined) {
            return { problem: bunfig.problem };
        }
        const { preloads } = bunfig;
        // A test file that is also a preload runs for every test file: it is a root, not one of the tests.
        const preloaded = new Set([...preloads, ...launch.preloads]);
        return {
            input: {
                eager:         ctx.eager,
                roots:         [...new Set([...expanded.files, ...preloaded])],
                tests:         expanded.files.filter(file => !preloaded.has(file)),
                always:        ctx.always,
                tsconfig:      await this.applicableTsconfig(ctx.cwd),
                projectDir:    ctx.cwd,
                handOffBudget: this.handOffBudget,
                ...this.ignoredLaunchFiles === undefined ? {} : { ignoredFiles: this.ignoredLaunchFiles.map(file => path.resolve(ctx.cwd, file)) },
            },
        };
    }

    /** The project's tsconfig.json (or, without one, its jsconfig.json), or null when it has neither. */
    private async applicableTsconfig(cwd: string): Promise<string | null> {
        for(const name of ['tsconfig.json', 'jsconfig.json']) {
            const file = path.join(cwd, name);
            // eslint-disable-next-line no-await-in-loop -- the second is looked for only without the first
            const stat = await fsPromises.stat(file).catch(() => undefined); // ast-grep-ignore: no-silent-catch-undefined -- a probe: no file is an answer
            if(stat?.isFile()) {
                return file;
            }
        }
        return null;
    }

    /** The sanitized bunfig and the test-file arguments every run of this dry run hands bun (see the inspected run's own resolution of both). */
    private async dryRunFiles(cwd: string): Promise<{ readonly bunfigPath: string, readonly testFiles: string[] | undefined }> {
        const bunfigPath = await this.ensureSanitizedBunfig();
        const listed = this.testFilesCacheHit(cwd) ?? await this.getOrDiscoverTestFiles();
        return { bunfigPath, testFiles: this.fitTestFiles(listed, this.explicitTestFilesSource(cwd)) };
    }

    /** Before each run of the tests: count it, and warn (M-budget) before a second or third when the rest of Stryker's budget may not hold it. */
    private beforeLaunch(ctx: LaunchContext): void {
        const budgetMs = ctx.options?.timeout;
        const warning = ctx.launches === 0 ? undefined : budgetWarning(performance.now() - ctx.startedAt, budgetMs);
        if(warning !== undefined) {
            this.logger.warn('%s', budgetMessage(warning.usedMs, warning.remainingMs, budgetMs! / 60_000, warning.suggestedMinutes));
        }
        ctx.launches++;
        ctx.profile?.countLaunch();
    }

    /**
     * Launch a published run with `list` (L) imported first: write its plan (the load
     * sensors watch E outside L; a fresh record file), run earlier versions' inspected dry
     * run, and read its record back.
     */
    private async runPublished(ctx: DryRunContext, list: readonly string[]): Promise<PublishedLaunch> {
        if(ctx.handOffProblem !== undefined) {
            // Before the run: its check of the coverage needs to know whether publication will credit any mutant.
            // What the scan did find stays; what stood in for the rest in an earlier run of this dry run does not.
            const found = ctx.handed.filter(entry => entry.unread !== true);
            const known = new Set([...list, ...found.map(entry => entry.file)]);
            const unread = await this.unreadHandOffs(ctx.eager.filter(file => !known.has(file)));
            // eslint-disable-next-line eslint-core/require-atomic-updates -- a dry run's launches follow one another, so nothing else writes ctx meanwhile
            ctx.handed = [...found, ...unread];
        }
        this.beforeLaunch(ctx);
        const started = performance.now();
        const files = this.launchFiles(ctx);
        const nonce = newGeneration();
        const plan = publishPlan(ctx.eager, list, files.recordFile, nonce);
        try {
            // A plan that imports, watches and records nothing is what no plan at all gives the preload.
            const written = plan.eager.length === 0 && plan.candidates === null ? { planFile: undefined } : await this.writePlan(files.planFile, plan);
            if('result' in written) {
                return { result: written.result, list, record: undefined, elapsedMs: performance.now() - started };
            }
            const pass = await this.runInspectedPass(ctx, list, written.planFile);
            const record = plan.recordFile === null ? undefined : ownRecord(await this.readRecord(plan.recordFile, text => readObservationRecord(text, ctx.eager)), nonce);
            return { ...pass, list, record, elapsedMs: performance.now() - started };
        } finally {
            await this.removeLaunchFiles(files);
        }
    }

    /**
     * Fresh paths for one launch's plan (beside the preload, in the run's private directory)
     * and record: no launch ever follows another's plan or reads another's record.
     */
    private launchFiles(ctx: DryRunContext): LaunchFiles {
        return {
            planFile:   this.preloadScriptPath === undefined ? undefined : newLaunchFile(path.dirname(this.preloadScriptPath), 'dry-run-plan'),
            recordFile: newRecordFile(ctx.runDir),
        };
    }

    /** Remove a launch's plan and record, and the record's temporary file (see writePrivateFileAtomically in preload-logic.ts), however the launch ended. */
    private async removeLaunchFiles(files: LaunchFiles): Promise<void> {
        const plan = files.planFile === undefined ? [] : [files.planFile];
        await Promise.all([...plan, files.recordFile, `${files.recordFile}.tmp`].map(async file => removeQuietly(file)));
    }

    /**
     * Write `plan` to `planFile`, for the next child of the dry run; without a preload
     * (init() never ran, so no plan path) there is nothing to give it to. A plan that cannot
     * be written is an Error.
     */
    private async writePlan(planFile: string | undefined, plan: DryRunPlan): Promise<{ readonly planFile: string | undefined } | { readonly result: DryRunResult }> {
        if(planFile === undefined) {
            return { planFile };
        }
        try {
            await writeDryRunPlan(planFile, plan);
            return { planFile };
        } catch (error) {
            const errorMessage = `stryker-bun-runner: cannot write the dry-run plan ${planFile} (${errorText(error)})`;
            this.logger.error('%s', errorMessage);
            return { result: { status: DryRunStatus.Error, errorMessage } };
        }
    }

    /** Read a launch's record and remove its file. */
    private async readRecord<T>(file: string, parse: (text: string) => RecordRead<T>): Promise<RecordRead<T>> {
        const read = await readRecordFile(file);
        await removeQuietly(file);
        return 'problem' in read ? read : parse(read.text);
    }

    /** What the rules need to know about a published launch. */
    private launchFacts(ctx: DryRunContext, launch: PublishedLaunch): PublishedRunFacts {
        return { list: launch.list, watched: launch.list.length < ctx.eager.length, record: launch.record, green: isGreen(launch.result) };
    }

    /** M-eager: warn about each import of the eager loop that threw (the first ten; the rest at debug). */
    private warnEagerFailures(ctx: DryRunContext, record: RecordRead<ObservationRecord> | undefined): void {
        const failures = eagerFailuresOf(record);
        for(const failure of failures.slice(0, LISTED_ENTRIES)) {
            this.logger.warn('%s', eagerFailureMessage(shownPath(failure.file, ctx.cwd), failure.error));
        }
        const rest = failures.slice(LISTED_ENTRIES);
        if(rest.length > 0) {
            this.logger.warn('%d more imports before the tests failed (listed at debug)', rest.length);
            this.logger.debug('The other imports before the tests that failed: %s', rest.map(failure => `${shownPath(failure.file, ctx.cwd)}: ${displayError(failure.error)}`).join('; '));
        }
    }

    /**
     * `full` (step 3, after `full` only 3c and 3d apply): one run with E imported first. A
     * run that is not green goes to discovery when the test files name files in a literal
     * `import()` or `require()` (one of those may be an entry point that breaks the run), and
     * is otherwise returned as earlier versions returned it.
     */
    private async runFullShape(ctx: DryRunContext, decision: ListDecision): Promise<DryRunResult> {
        const launch = await this.runPublished(ctx, decision.list);
        if(isGreen(launch.result) || decision.sources.named.length === 0) {
            this.warnEagerFailures(ctx, launch.record);
            return this.publishDryRun(ctx, launch);
        }
        ctx.extraMs += launch.elapsedMs;
        return this.runTwoRuns(ctx, { kind: 'failed', attempt: launch, named: decision.sources.named });
    }

    /**
     * `static` (step 3): one run with the scan's list imported first and the rest watched, judged by {@link oneRunOutcome}.
     *
     * @param roots - The scan's roots: a test file that ran and is not among them was never read by the scan
     */
    private async runStaticShape(ctx: DryRunContext, decision: ListDecision, roots: readonly string[]): Promise<DryRunResult> {
        const launch = await this.runPublished(ctx, decision.list);
        const testFiles = launch.result.status === DryRunStatus.Complete ? launch.result.tests.map(test => test.fileName) : [];
        const outcome = oneRunOutcome(this.launchFacts(ctx, launch), unscannedTestFiles(testFiles, roots, ctx.cwd), decision.sources.named);
        if(outcome.kind === 'refuse') {
            return this.refuseDryRun(outcome.problems);
        }
        if(outcome.kind === 'miss') {
            const files = this.projectPathsOf(ctx, outcome.files.map(observation => observation.file));
            const unscanned = outcome.testFiles.map(file => displayName(file));
            this.logListed('warn', missMessage(files, unscanned, this.incremental), [['the files loaded outside the list', files], ['the test files the runner did not scan', unscanned]]);
            ctx.extraMs += launch.elapsedMs;
            return this.runTwoRuns(ctx, { kind: 'miss' });
        }
        if(outcome.kind === 'failed' && outcome.discover) {
            ctx.extraMs += launch.elapsedMs;
            return this.runTwoRuns(ctx, { kind: 'failed', attempt: launch, named: decision.sources.named });
        }
        this.warnEagerFailures(ctx, launch.record);
        if(outcome.kind === 'publish') {
            const notImported = ctx.eager.filter(file => !decision.list.includes(file));
            const left = this.projectPathsOf(ctx, notImported);
            // A launch to publish is green, and a green launch has its publication.
            const handed = this.handedSummary(ctx, this.handedCreditsOf(ctx, launch.publication!.tests), notImported);
            this.logListed('info', importListOneRunMessage(
                { matched: ctx.eager.length, left, handed, handOffsUnread: this.handOffsUnread(ctx), incremental: this.incremental },
                { statically: decision.sources.statically.length, named: decision.sources.named.length, always: decision.sources.always.length }
            ), [['the files the runner does not import', left]]);
        }
        return this.publishDryRun(ctx, launch);
    }

    /**
     * The two-run path (step 4): a plain run of the tests is observed, and the run that
     * publishes imports what it was seen to load (with K); then the rules of section 3.
     * After a failed first run with named files (step 3c), a plain run that is not accepted
     * hands back that first run's own result instead of an Error.
     */
    private async runTwoRuns(ctx: DryRunContext, cause: TwoRunCause): Promise<DryRunResult> {
        this.beforeLaunch(ctx);
        const discoveryOrdinal = RUN_ORDINALS[ctx.launches - 1];
        // From the plan's write to the removal of its files: all of it is the discovery run's extra time (rule 3.6).
        const started = performance.now();
        const files = this.launchFiles(ctx);
        const nonce = newGeneration();
        let discovery: DiscoveryLaunch;
        try {
            const written = await this.writePlan(files.planFile, discoveryPlan(ctx.eager, files.recordFile, nonce));
            if('result' in written) {
                return written.result;
            }
            discovery = await this.runDiscovery(ctx, written.planFile, files.recordFile, nonce);
        } finally {
            await this.removeLaunchFiles(files);
            ctx.extraMs += performance.now() - started;
        }
        if(discovery.verdict.kind === 'refused') {
            return this.refuseDryRun(discovery.verdict.problems);
        }
        if(discovery.verdict.kind === 'rejected') {
            if(cause.kind === 'failed') {
                this.logger.warn('%s', discoveryAfterFailedRunMessage(discovery.verdict.reasons));
                this.warnEagerFailures(ctx, cause.attempt.record);
                return this.publishDryRun(ctx, cause.attempt);
            }
            return this.discoveryError(ctx, discovery, discoveryOrdinal, discovery.verdict.reasons);
        }
        return this.runAfterDiscovery(ctx, cause, discovery.verdict.record, discoveryOrdinal);
    }

    /** The published run of the two-run path, judged by {@link twoRunOutcome} (rule 3.5). */
    private async runAfterDiscovery(ctx: DryRunContext, cause: TwoRunCause, discovered: DiscoveryRecord, discoveryOrdinal: RunOrdinal): Promise<DryRunResult> {
        const observed = new Set(discovered.observed.map(observation => observation.file));
        const list = selectList(ctx.eager, [observed, new Set(ctx.always)]);
        const launch = await this.runPublished(ctx, list);
        const publishedOrdinal = RUN_ORDINALS[ctx.launches - 1];
        const facts = this.launchFacts(ctx, launch);
        const rawCoverage = launch.publication?.rawCoverage;
        // Rule 3.3 compares a run that imported less than all of E; one without coverage is refused below.
        const lost = facts.watched && rawCoverage !== undefined ? lostIds(discovered.reached, rawCoverage) : [];
        const outcome = twoRunOutcome(facts, lost);
        if(outcome.kind === 'refuse') {
            return this.refuseDryRun(outcome.problems);
        }
        if(outcome.kind === 'late') {
            return this.lateLoadError(ctx, launch, outcome.files, publishedOrdinal, discoveryOrdinal);
        }
        if(outcome.kind === 'failed') {
            const failures = eagerFailuresOf(launch.record).map(failure => `${shownPath(failure.file, ctx.cwd)}: ${displayError(failure.error)}`);
            const imported = this.projectPathsOf(ctx, list);
            const fromObservation = list.filter(file => observed.has(file)).length;
            this.logListed('error', publishedFailedMessage(publishedOrdinal, discoveryOrdinal, imported, fromObservation, failures), [['the files imported first', imported], ['the imports that threw', failures]]);
            this.warnEagerFailures(ctx, launch.record);
            return this.publishDryRun(ctx, launch);
        }
        if(outcome.kind === 'lost') {
            return this.lostError(ctx, outcome.ids, list, list.filter(file => !observed.has(file)).length, publishedOrdinal);
        }
        if(facts.watched && rawCoverage === undefined) {
            // Rule 3.3 cannot be checked. 'perTest' without coverage is already an Error
            // (checkCoverageData), and 'all' must not publish a shortened list unchecked either
            // ('off' never gets here: see runWithoutCoverage).
            return this.refuseDryRun([MISSING_COVERAGE_FOR_RULE_3_3]);
        }
        const early = outcome.early.map(observation => observation.file);
        // A launch to publish is green, and a green launch has its publication.
        const credits = this.handedCreditsOf(ctx, launch.publication!.tests);
        this.reportTwoRunPublication(ctx, { cause, list, observed, early, watched: facts.watched, credits }, publishedOrdinal, discoveryOrdinal);
        this.warnEagerFailures(ctx, launch.record);
        return this.publishDryRun(ctx, launch, early);
    }

    /** The messages of a two-run publication: M-G3a, M1 (when something is left out) and, after step 3c, M-named. */
    private reportTwoRunPublication(
        ctx: DryRunContext,
        run: {
            readonly cause:    TwoRunCause
            readonly list:     readonly string[]
            readonly observed: ReadonlySet<string>
            readonly early:    readonly string[]
            readonly watched:  boolean
            /** How publication credits the files of H (M1 names those left out). */
            readonly credits:  readonly HandedCredit[]
        },
        publishedOrdinal: RunOrdinal,
        discoveryOrdinal: RunOrdinal
    ): void {
        if(run.early.length > 0) {
            const files = this.projectPathsOf(ctx, run.early);
            this.logListed('warn', loadedByListMessage(files), [['the files loaded before the tests', files]]);
        }
        const kept = new Set(run.list);
        if(run.watched) {
            const notImported = ctx.eager.filter(file => !kept.has(file));
            const left = this.projectPathsOf(ctx, notImported);
            const handed = this.handedSummary(ctx, run.credits, notImported);
            const fromObservation = run.list.filter(file => run.observed.has(file)).length;
            this.logListed('info', importListTwoRunMessage(
                { matched: ctx.eager.length, left, handed, handOffsUnread: this.handOffsUnread(ctx), incremental: this.incremental },
                { observed: fromObservation, always: run.list.length - fromObservation },
                publishedOrdinal,
                discoveryOrdinal
            ), [['the files the runner does not import', left]]);
        }
        if(run.cause.kind === 'failed') {
            // Not loaded is what the plain run did not load; bun.alwaysImport may still keep some.
            const unloaded = run.cause.named.filter(file => !run.observed.has(file));
            const notLoaded = this.projectPathsOf(ctx, unloaded);
            const keptAnyway = this.projectPathsOf(ctx, unloaded.filter(file => kept.has(file)));
            this.logListed('warn', namedMessage(run.cause.named.length, notLoaded, keptAnyway, this.incremental), [
                ['the named files the plain run did not load', notLoaded],
                ['the named files bun.alwaysImport keeps', keptAnyway],
            ]);
        }
    }

    /**
     * Launch the discovery run (the design's section 2.2): the published run's `bun test`
     * command line, bunfig and preloads, without the inspector and the sync server, nothing
     * imported first, the sensors watching E, bounded by bun.timeout; and judge it with
     * {@link acceptDiscovery}.
     */
    private async runDiscovery(ctx: DryRunContext, planFile: string | undefined, recordFile: string, nonce: string): Promise<DiscoveryLaunch> {
        const { bunfigPath, testFiles } = await this.dryRunFiles(ctx.cwd);
        const abortController = new AbortController();
        this.currentAbortController = abortController;
        const spawned: { command?: readonly string[] } = {};
        let result: BunProcessResult;
        try {
            result = await runBunTests({
                bunPath:               this.bunPath,
                timeout:               this.timeout,
                env:                   this.env,
                bunArgs:               this.bunArgs,
                bunfigPath,
                preloadScript:         this.preloadScriptPath,
                dryRunPlan:            planFile,
                sequentialMode:        true,
                testFiles,
                signal:                abortController.signal,
                smol:                  this.smol,
                maxChildRss:           this.maxChildRss,
                rssCheckIntervalMs:    this.rssCheckIntervalMs,
                maxSpawnDepth:         this.maxSpawnDepth,
                onMemoryLimitExceeded: (rssBytes: number) => {
                    this.logger.warn('bun test child exceeded maxChildRss (%d bytes observed) during the dry run\'s plain run of the tests — killing it', rssBytes);
                },
                onSpawn: (command) => {
                    spawned.command = command;
                },
            });
        } finally {
            // Tracked only so that dispose() can kill the child while it runs; it has exited by now.
            // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: clears the in-flight tracking, as the published run does
            if(this.currentAbortController === abortController) {
                this.currentAbortController = undefined;
            }
        }
        const parsed = parseBunTestOutput(result.stdout, result.stderr);
        const record = await this.readRecord(recordFile, text => readDiscoveryRecord(text, ctx.eager));
        const verdict = acceptDiscovery({
            exitCode:            result.exitCode,
            signal:              result.signal ?? null,
            timedOut:            result.timedOut,
            memoryLimitExceeded: result.memoryLimitExceeded === true,
            spawnError:          result.spawnError,
            summaryPrinted:      parsed.summaryPrinted,
            summaryPassed:       parsed.summaryPassed,
            summaryFailed:       parsed.summaryFailed,
            summaryErrors:       parsed.summaryErrors,
            record,
            nonce,
        });
        this.logger.debug('Dry run: the plain run of the tests ended with exit code %s (%d pass, %d fail): %s', String(result.exitCode), parsed.summaryPassed, parsed.summaryFailed, verdict.kind);
        return { result, verdict, command: spawned.command };
    }

    /** M-refuse: the load sensors cannot be trusted. Nothing is persisted. */
    private refuseDryRun(problems: readonly string[]): DryRunResult {
        const errorMessage = refuseMessage(problems, this.incremental);
        this.logger.error('%s', errorMessage);
        return { status: DryRunStatus.Error, errorMessage };
    }

    /**
     * M-P1: the plain run of the tests was not accepted. The message carries bun's own
     * output through the diagnostics the completeness error uses: the "Unhandled error
     * between tests" blocks, else the tail of the output, and the line about
     * bun.dryRunOutputFile.
     */
    private async discoveryError(ctx: DryRunContext, discovery: DiscoveryLaunch, ordinal: RunOrdinal, reasons: readonly string[]): Promise<DryRunResult> {
        const { result } = discovery;
        const unhandled = describeUnhandledErrors(result.stderr, [], []);
        const tail = cleanDiagnosticText([result.stdout, result.stderr].join('\n')).trim().slice(-500) || '(empty)';
        const output = unhandled ?? `Last 500 chars of its output:\n${tail}`;
        const outputLine = await this.saveFailedDryRunOutput(result, { command: discovery.command, cwd: ctx.cwd, syncToken: '' });
        const errorMessage = `${discoveryFailedMessage(ordinal, reasons)}\n${output}\n${outputLine}`;
        this.logger.error('%s', errorMessage);
        return { status: DryRunStatus.Error, errorMessage };
    }

    /** M-G3b: candidates the plain run did not load were loaded after the published run's imports. */
    private lateLoadError(ctx: DryRunContext, launch: PublishedLaunch, late: readonly CandidateObservation[], published: RunOrdinal, discovery: RunOrdinal): DryRunResult {
        const names = launch.publication?.testNames;
        const loads = late.map(observation => ({
            file:   shownPath(observation.file, ctx.cwd),
            test:   observation.testKey === null ? null : (names?.get(observation.testKey) ?? observation.testKey),
            sensor: observation.sensor,
        }));
        const errorMessage = lateLoadMessage(loads, published, discovery, this.incremental);
        this.logListed('error', errorMessage, [['the files loaded late', lateLoadEntries(loads)]]);
        return { status: DryRunStatus.Error, errorMessage };
    }

    /**
     * M-lost: mutant ids the plain run reached and the published run did not; their files are read from the instrumented sources.
     *
     * @param always - How many files of `list` only bun.alwaysImport kept
     */
    private async lostError(ctx: DryRunContext, ids: readonly string[], list: readonly string[], always: number, published: RunOrdinal): Promise<DryRunResult> {
        const lost = new Set(ids);
        const holding = await Promise.all(ctx.eager.map(async (file) => {
            const read = fsPromises.readFile(file, 'utf8');
            // Stryker disable next-line StringLiteral: equivalent — the stand-in text of an unreadable file holds no mutant id, whatever it says
            const content = await read.catch(() => '');
            return [...mutantIdsInInstrumentedSource(content)].some(id => lost.has(id));
        }));
        const kept = new Set(list);
        const report = {
            ids,
            files:       this.projectPathsOf(ctx, ctx.eager.filter((_file, index) => holding[index])),
            imported:    list.length,
            always,
            leftOut:     this.projectPathsOf(ctx, ctx.eager.filter(file => !kept.has(file))),
            published,
            incremental: this.incremental,
        };
        const errorMessage = lostMessage(report);
        this.logListed('error', errorMessage, [['the lost mutant ids', ids], ['the files of the lost mutants', report.files], ['the files left out', report.leftOut]]);
        return { status: DryRunStatus.Error, errorMessage };
    }

    /**
     * Hand Stryker a published run's result: persist the registry (for a green run with the
     * timeout correction and the campaign: a new generation, the watch list W of the files E
     * outside L and `seen`, none with coverageAnalysis 'off') and give the warnings of a completed run, then return it. Only
     * a Complete result has anything to persist; any other is returned as it is. A run whose
     * watch list cannot be published with its registry is an Error instead.
     *
     * The mutants of the files of H, whether or not the run also loaded them in the test
     * process, are credited to the tests of the test files that start them, or to every test
     * ({@link handedCredits}, {@link creditHandedCoverage}), in the result handed to Stryker
     * only, after every check; the files of H that hold an id are stored with the campaign,
     * before the registry is written, for their mutants' runs, which have neither the witness
     * nor a hit limit (see mutantRunGuards). Nothing after the registry is written depends on
     * how many ids there are.
     *
     * @param seen - Files of E outside L the run's sensors saw (and so loaded): not watched; none by default
     */
    // Stryker disable next-line ArrayDeclaration: equivalent — watchList only drops the files of E found in seen, and E holds absolute paths, never "Stryker was here"
    private async publishDryRun(ctx: LaunchContext, launch: PublishedLaunch, seen: readonly string[] = []): Promise<DryRunResult> {
        const { publication } = launch;
        if(publication === undefined) {
            return launch.result;
        }
        const { tests, testNameIndex, printedNames, testFileCoverage, processResult, parsed, totalElapsedMs } = publication;
        const correction = timeoutCorrection(ctx.extraMs, performance.now() - ctx.startedAt, tests.map(test => test.timeSpentMs));
        ctx.profile?.at('coverageChecked');
        // A result with failing tests starts no campaign (Stryker stops on it): its registry is the one
        // earlier versions wrote, with no correction, no generation and no watch list. With
        // coverageAnalysis 'off' the campaign watches nothing (see runWithoutCoverage).
        const watched = ctx.coverageAnalysis === 'off' ? [] : watchList(ctx.eager, launch.list, seen);
        // Each test gets the every-test credits only where Stryker reads them: with ignoreStatic (never with 'all').
        const handed = creditHandedCoverage(launch.result, this.handedCreditsOf(ctx, tests), file => shownPath(file, ctx.cwd), this.ignoreStatic && ctx.coverageAnalysis !== 'all');
        const campaign = isGreen(launch.result) ? { timeoutCorrectionMs: correction, watched, matched: ctx.matched, handed: handed.files } : undefined;
        const unpublished = await this.buildAndPersistTestRegistry(tests, testNameIndex, printedNames, testFileCoverage, campaign);
        ctx.profile?.at('registryWritten');
        if(unpublished !== undefined) {
            this.logger.error('%s', unpublished);
            return { status: DryRunStatus.Error, errorMessage: unpublished };
        }
        this.warnOnUnidentifiedDryRunFailure(processResult, parsed, tests);
        this.warnOnTightDryRunTimeout(totalElapsedMs);
        if(isGreen(launch.result)) {
            this.warnUnreadHandOffs(ctx, handed.warning !== undefined);
        }
        for(const line of handed.debug) {
            this.logger.debug('%s', line);
        }
        if(handed.warning !== undefined) {
            this.logger.warn('%s', handed.warning);
        }
        return handed.result;
    }

    /**
     * When the coverage exists but covers no mutant at all, every mutant will be NoCoverage
     * (Stryker's executeNoCoverage): warn, since that is a legitimate outcome only when the
     * tests really never touch the mutated files ('off' records no hit, so it is not judged).
     */
    private warnIfNoMutantCovered(result: { readonly mutantCoverage?: MutantCoverage }, coverageAnalysis: CoverageAnalysis | undefined): void {
        if(result.mutantCoverage !== undefined && coverageAnalysis !== 'off' && !coversAnyMutant(result.mutantCoverage)) {
            this.logger.warn(
                'The dry run\'s coverage data shows no mutant covered by any test, per test or statically, so Stryker will report every mutant as NoCoverage. '
                + 'Check that the mutate globs (%s) match the source files your tests import, and that the tests import those files rather than a built copy (e.g. dist/).',
                this.mutateGlobs.join(', ') || '(none)'
            );
        }
    }

    /**
     * Earlier versions' inspected dry run, once: the sync server, the `bun test` child with
     * the inspector, the completeness gate and the mapper. It writes nothing that outlives
     * it: the result comes back with what persisting it needs (see {@link publishDryRun}).
     */
    private async runInspectedPass(ctx: LaunchContext, list: readonly string[], planFile: string | undefined): Promise<PublishedPass> {
        // Create an AbortController so we can kill the child process if the inspector
        // connection fails before the test run completes.  Without this, a failed
        // inspector.connect() would leave the child process running until its own
        // process-level timeout fires — unnecessarily delaying the error result.
        // Also tracked on `this` so dispose() can kill an orphaned child if this
        // runner is disposed while the run is still in flight.
        const abortController = new AbortController();
        this.currentAbortController = abortController;
        // The profile describes the inspected launch whose result is returned, not a discarded one.
        ctx.profile?.restartLaunch();
        // A coverage file of this launch's own, removed when it is done, whatever the outcome: the
        // preload appends to the file and the collector sums every line in it, so a file shared with
        // an earlier launch of the same dry run (a discarded attempt, killed or failed before its
        // coverage was read) would add that launch's hits to this one's.
        const coverageFile = this.coverageFilePath === undefined ? undefined : newLaunchFile(path.dirname(this.coverageFilePath), 'coverage');
        // The child, once started (runInspectedChild sets it).
        const launched: { child?: Promise<unknown> } = {};
        try {
            return await this.runInspectedChild(ctx, list, planFile, coverageFile, abortController, launched);
        } catch (error) {
            // A step threw while the child may still run: runInspectedChild aborted it. Let it exit
            // (bounded) before the files it writes (its coverage here, its record in runPublished) are
            // removed, then go on throwing.
            await awaitChildExit(launched.child, CHILD_EXIT_WAIT_MS);
            throw error;
        } finally {
            if(coverageFile !== undefined) {
                await cleanupCoverageFile(coverageFile);
            }
        }
    }

    /**
     * {@link runInspectedPass} with its coverage file: everything from the sync server to the result.
     *
     * @param launched - Where it puts the child's promise once the child is started
     */
    private async runInspectedChild(
        ctx: LaunchContext,
        list: readonly string[],
        planFile: string | undefined,
        coverageFile: string | undefined,
        abortController: AbortController,
        launched: { child?: Promise<unknown> }
    ): Promise<PublishedPass> {
        const { coverageAnalysis, profile } = ctx;

        // 1-2. Start the sync server. Neither it nor bun's inspector (see inspect
        // below) is given a port chosen in advance: each binds port 0 and reports
        // the port the OS gave it. A port probed free and released again can be
        // bound by another process before the server or bun gets to it.
        const syncServer = new SyncServer();
        let syncPort: number;
        try {
            await syncServer.start();
            syncPort = syncServer.port;
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Sync server started on port %d', syncPort);
        } catch (error) {
            const errorMsg = error instanceof Error ? error.message : String(error);
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.error('Failed to start sync server: %s', errorMsg);
            return {
                result: {
                    status:       DryRunStatus.Error,
                    errorMessage: `Failed to start sync server: ${errorMsg}`,
                },
            };
        }

        const startTime = Date.now();
        const inspectorUrlWaiter = createInspectorUrlWaiter();

        // Wrap everything after server start in try/finally so syncServer.close()
        // is always called even if any intermediate step throws (bunfig regen, test
        // file re-discovery, inspector.close(), etc.).
        // SyncServer.close() is idempotent (wss/httpServer guarded by null checks),
        // so the explicit early-return closes below are harmless double-closes.
        try {
            // 3. Resolve bunfig and test file list, then start bun test process.

            // Use cached bunfig path synchronously when available (pre-warmed by init()).
            // Fall back to async generation only when cwd has changed (Stryker sandbox rotation).
            const cwd = process.cwd();
            // Stryker disable next-line ConditionalExpression,LogicalOperator,EqualityOperator: inline cache hit — same pattern as ensureSanitizedBunfig, covered by 'reuses cached bunfig in dryRun when cwd unchanged'
            const bunfigPath = (this.sanitizedBunfigPath && this.sanitizedBunfigCwd === cwd)
                ? this.sanitizedBunfigPath
                : await this.ensureSanitizedBunfig();

            // Resolve the test file list — synchronously on cache hit, async on cache miss.
            // Using a two-step check avoids the microtask yield that `await` of a non-Promise
            // would otherwise introduce on the hot path (which matters for fake-timer tests).
            // Stryker disable next-line ConditionalExpression,BlockStatement: cache-miss path covered by 'rediscovers test files when cwd changes between init() and dryRun()'
            const testFilesCached = this.testFilesCacheHit(cwd);
            const listed = testFilesCached === null ? await this.getOrDiscoverTestFiles() : testFilesCached;
            this.logTestFilesSource(listed, cwd);
            const testFiles = this.fitTestFiles(listed, this.explicitTestFilesSource(cwd));

            // The command the child is spawned with, for the saved output of a failed dry run.
            const spawned: { command?: readonly string[] } = {};
            // Start test process with callback to get inspector URL
            const testProcess = runBunTests({
                bunPath:               this.bunPath,
                // The dry-run child's lifetime legitimately includes the post-test drain
                // handshake; without this headroom the whole-process kill timer
                // (process-runner.ts, default bun.timeout=10000) would SIGTERM the child
                // before the drain ceiling could ever matter. This is a single watchdog
                // covering the child's ENTIRE lifetime, test execution included — it is
                // NOT phase-specific, so a dry run whose tests themselves hang (never
                // reaching the drain phase at all) is also, as a side effect, only
                // detected/killed after this.timeout + the ceiling rather than
                // this.timeout alone. Accepted: this only affects the single dry-run
                // child (mutant runs are bounded by Stryker's per-mutant timeout, see
                // mutantRun), and a genuinely hung dry run is already a rare,
                // one-time cost.
                timeout:               this.timeout + DRAIN_ACK_ABSOLUTE_CEILING_MS,
                env:                   this.env,
                bunArgs:               this.bunArgs,
                bunfigPath,
                preloadScript:         this.preloadScriptPath,
                dryRunPlan:            planFile, // What the preload imports before the tests, and what it watches
                coverageFile,
                // 'off': the coverage file gets the test keys only, no hit (see runWithoutCoverage).
                coverageKeysOnly:      coverageAnalysis === 'off',
                inspect:               true,
                sequentialMode:        true,  // Critical for correlation
                syncPort, // Pass sync port to preload script via env var
                syncToken:             syncServer.token,
                testFiles,
                signal:                abortController.signal,
                smol:                  this.smol,
                maxChildRss:           this.maxChildRss,
                rssCheckIntervalMs:    this.rssCheckIntervalMs,
                maxSpawnDepth:         this.maxSpawnDepth,
                onMemoryLimitExceeded: (rssBytes: number) => {
                    this.logger.warn(
                        'bun test child exceeded maxChildRss (%d bytes observed) during dryRun — killing and reporting as a timeout for this run',
                        rssBytes
                    );
                },
                onInspectorReady: inspectorUrlWaiter.onReady,
                onSpawn:          (command) => {
                    spawned.command = command;
                },
                profile,
            });
            launched.child = testProcess;

            // 4. Wait for inspector URL with timeout (or until the child is gone)
            const inspectorUrl = await inspectorUrlWaiter.wait(testProcess, this.inspectorTimeout);

            if(!inspectorUrl) {
                // Await the child to drain its stdout/stderr so we can surface what Bun
                // actually emitted before we abandoned it.  Some setups (e.g. preload
                // scripts that fail to resolve) can make Bun exit before the inspector
                // banner is printed; without this diagnostic the user only sees a
                // useless "Timeout waiting for inspector URL".
                // Close the sync server first: the preload waits for 'ready' with no
                // deadline, so a child still running would otherwise sit there until the
                // run timeout kills it. Seeing its sync socket fail or close, it exits at
                // once and says why on stderr, which the diagnostics below include.
                await syncServer.close();
                const diagnosticResult = await testProcess;
                // Each preview is cleaned whole, then cut, as formatStderrTail does: a cut
                // through the inspector's address or the sync token cannot leave part of it.
                const secrets = [syncServer.token];
                const stdoutPreview = cleanDiagnosticText(diagnosticResult.stdout, secrets).slice(0, 1000);
                const stderrPreview = cleanDiagnosticText(diagnosticResult.stderr, secrets).slice(0, 1000);
                // Stryker disable StringLiteral: logging message format strings — not behaviorally tested
                this.logger.error(
                    'Failed to get inspector URL within timeout (%dms).\nexit=%s timedOut=%s\n'
                    + '--- STDOUT (first 1000 chars) ---\n%s\n'
                    + '--- STDERR (first 1000 chars) ---\n%s',
                    this.inspectorTimeout,
                    String(diagnosticResult.exitCode),
                    String(diagnosticResult.timedOut),
                    // Stryker restore StringLiteral
                    stdoutPreview || '(empty)',
                    stderrPreview || '(empty)'
                );
                return {
                    result: {
                        status:       DryRunStatus.Error,
                        errorMessage: formatInspectorTimeoutMessage(this.inspectorTimeout, diagnosticResult, secrets),
                    },
                };
            }

            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Inspector URL: %s', redactInspectorUrl(inspectorUrl));

            // 5. Create inspector client
            const inspector = new InspectorClient({
                url:               inspectorUrl,
                connectionTimeout: this.inspectorTimeout,
                requestTimeout:    this.inspectorTimeout,
                // No per-test relay needed - coverage uses file-prefixed counter keys.
                // onError IS wired up — previously
                // `handlers: {}` silently discarded every inspector error (malformed
                // messages, "Test start/end event for unknown test ID", circular hierarchy
                // references, WS error events); a live-suite baseline check (16 files, 925
                // tests, 2 runs) found zero such events on a healthy run, so nothing here
                // warrants a quieter log level.
                handlers:          {
                    onError: (error: Error) => {
                        // Stryker disable next-line StringLiteral: logging message only
                        this.logger.warn('Inspector error: %s', error.message);
                    },
                    // debug, not warn: on the healthy path the child closes its own
                    // inspector socket right after receiving 'drained', which routinely
                    // wins the race against our own expectClose() call (only reached
                    // after `await testProcess` resolves, i.e. after OS-level process
                    // exit) — see the integration test covering this exact scenario. So
                    // this fires on a nontrivial fraction of clean runs and is NOT itself
                    // evidence of anything wrong; it is diagnostic context only, folded
                    // into the completeness gate's error message (never a standalone
                    // trigger — see findCompletenessProblems' doc comment).
                    onUnexpectedClose: (context) => {
                        this.logger.debug(
                            'Inspector WebSocket closed while the run was still thought to be in progress (wsClosed=%s closeExpected=%s isClosing=%s closeCode=%s closeReason=%s closeWasClean=%s msFromLastFrameToClose=%s) — often benign; see findCompletenessProblems',
                            context.wsClosed, context.closeExpected, context.isClosing,
                            String(context.closeCode), String(context.closeReason), String(context.closeWasClean), String(context.msFromLastFrameToClose)
                        );
                    },
                    // Diagnostic-only, distinct from raceAgainstSilence's total-silence give-up:
                    // proves the connection is still receiving SOMETHING while one specific
                    // request (e.g. TestReporter.enable) goes unanswered — see
                    // InspectorEventHandlers.onRequestStall's doc comment.
                    onRequestStall: (info) => {
                        this.logger.warn(
                            'Inspector request unanswered after %dms even though other frames are still arriving (last frame %dms ago): %s (id=%d) — possible protocol-level stall distinct from total silence',
                            info.msUnanswered, info.msSinceLastFrame, info.method, info.id
                        );
                    },
                    ...profileInspectorHandlers(profile),
                },
            });

            // 6. Connect inspector client and enable test reporting
            try {
                await inspector.connect();
                await inspector.send('TestReporter.enable', {});
                profile?.mark('inspector');
                // Stryker disable next-line StringLiteral: logging message only
                this.logger.debug('Inspector connected and TestReporter enabled');
            } catch (error) {
                // An error raised while opening the socket can name its address.
                const errorMsg = cleanDiagnosticText(error instanceof Error ? error.message : String(error), [syncServer.token]);
                // Stryker disable next-line StringLiteral: logging message only
                this.logger.error('Failed to connect inspector: %s', errorMsg);
                // Kill the orphaned child process — without aborting it, the bun test
                // process would keep running until its own timeout fires.
                abortController.abort();
                await inspector.close();
                // The child may well be the one that went away (see
                // formatInspectorConnectMessage): wait for it, already exiting or
                // just aborted, so its stderr can say why.
                const child = await testProcess;
                return {
                    result: {
                        status:       DryRunStatus.Error,
                        errorMessage: formatInspectorConnectMessage(errorMsg, child, [syncServer.token]),
                    },
                };
            }

            // 6.5 Register a drain handler: the preload's final afterAll blocks on a
            // 'drained' acknowledgment from the runner before closing its sync socket
            // and exiting, and the handler answers only once it has proof that every
            // inspector event the child sent before asking has been received and
            // processed: a TestReporter.enable round trip for the launch's first request,
            // the test events themselves for each later one (one per test file under
            // --isolate, where bun answers no command after the first file). It gives up
            // after 4 s of inspector silence or at a 30 s ceiling, and still resolves then,
            // so the child is released at once. A request the sync server drops unserved
            // leaves the launch unproven. See src/drain-handshake.ts.
            const drain = new DrainHandshake(inspector, this.logger, profile, this.drainSilenceMs);
            syncServer.setDrainHandler(async request => drain.handle(request), (request) => {
                drain.requestDropped(request);
            });

            // 7. Signal the preload script to start the tests. Only now: the inspector is
            // connected, TestReporter is enabled and the drain handler is registered, so
            // every test event is observed. The preload waits for this with no deadline of
            // its own, however long steps 5–6.5 take (they are bounded by inspectorTimeout).
            syncServer.signalReady();
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Signaled preload script to proceed');

            // 8. Wait for test process to complete
            const result = await testProcess;
            const totalElapsedMs = Date.now() - startTime;
            const markStep = dryRunStepMarker(profile, result.stderr);
            if(result.outputIncomplete) {
                this.logger.warn('%s; the dry run may report fewer tests than ran', formatOutputIncomplete());
            }

            // 9. Drain the inspector socket, then get inspector data before closing.
            // expectClose() is called the instant we know the run is over — same tick,
            // before any await — so it always wins the race against the WebSocket's own
            // OS-driven 'close' event (a same-tick synchronous set beats a queued
            // event-listener callback). waitForClose() then gives an already-idle socket
            // a bounded window to actually finish closing before we snapshot, closing the
            // race that let a truncated inspector stream go undetected in production.
            inspector.expectClose();
            await inspector.waitForClose(INSPECTOR_DRAIN_TIMEOUT_MS);
            markStep('inspectorClosed');
            const testHierarchy = inspector.getTests();
            const executionOrder = inspector.getExecutionOrder();
            const wasClosedUnexpectedly = inspector.wasClosedUnexpectedly;

            await inspector.close();

            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Inspector collected %d tests in hierarchy, %d in execution order',
                testHierarchy.length, executionOrder.length);

            const finalGaps = inspector.getFoundIdGaps();
            this.logger.debug(
                'Post-drain inspector snapshot: %d found-id gap(s) remaining%s; drain handshake %s',
                finalGaps.length, formatGapIdList(finalGaps),
                drain.describe()
            );

            // Closes the two evidence gaps identified in INSPECTOR-PRODUCER-LOSS.md: (1) the
            // WebSocket close code/reason/wasClean — confirms or kills the suspected Bun
            // idleTimeout:0 ping-cycle bug (ERR_WEBSOCKET_TIMEOUT) on the next incident; (2) raw
            // vs. unique found-id counts — the gap count above is density-only and cannot detect
            // the confirmed Bun TestReporter id-collision bug (two interleaved id sequences),
            // which keeps ids dense while silently merging distinct tests under one shared id.
            const closeInfo = inspector.getCloseInfo();
            const collisionStats = inspector.getFoundIdCollisionStats();
            this.logger.debug(
                'Post-drain inspector close/collision diagnostics: WS close code=%s reason=%s wasClean=%s msFromLastFrameToClose=%s; '
                + 'found events %d raw / %d unique id(s) / %d duplicate id event(s) (nonzero duplicates = direct evidence of the Bun '
                + 'TestReporter id-collision bug; the found-id-gap count above is density-only — it does NOT prove losslessness under collisions)',
                String(closeInfo.code), String(closeInfo.reason), String(closeInfo.wasClean), String(closeInfo.msFromLastFrameToClose),
                collisionStats.rawFoundCount, collisionStats.uniqueFoundIdCount, collisionStats.duplicateFoundIdCount
            );

            // The ONE warn for this whole drain/post-drain block, and only when the data is
            // actually abnormal; the four diagnostics above stay at debug so a healthy run is quiet.
            this.warnOnAbnormalDrainData({
                drainProven:           drain.proven,
                drainSummary:          drain.describe(),
                drainRejection:        drain.rejection,
                finalGaps,
                duplicateFoundIdCount: collisionStats.duplicateFoundIdCount,
            });

            // 10–12. Handle timeout and process errors; parse output
            const parsed = parseBunTestOutput(result.stdout, result.stderr);
            markStep('outputParsed');
            const earlyResult = this.checkDryRunProcessResult(result, parsed, testHierarchy, [syncServer.token]);
            if(earlyResult) {
                return { result: earlyResult };
            }

            // 13–16. Collect/remap coverage, build tests and run the completeness gate —
            // extracted to keep this method's own complexity under the lint threshold; see
            // buildGatedDryRunResult's doc comment. The registry is persisted by publishDryRun.
            return await this.buildGatedDryRunResult(
                result, parsed, testHierarchy, executionOrder, totalElapsedMs,
                { wasClosedUnexpectedly, closeInfo, duplicateFoundIdCount: collisionStats.duplicateFoundIdCount },
                { coverageAnalysis, imported: list, coverageFile, handedIdsHeld: holdsAnyId(ctx.handed) },
                { command: spawned.command, cwd, syncToken: syncServer.token },
                profile
            );
        } finally {
            // Abort the child process if it is still running.  This is idempotent —
            // if the process already exited normally, the signal fires to a dead process
            // and the close-event has already resolved the promise.
            abortController.abort();
            // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: clears the in-flight tracking so dispose() doesn't abort a stale/already-finished controller; covered by 'clears currentAbortController after dryRun completes'
            if(this.currentAbortController === abortController) {
                this.currentAbortController = undefined;
            }
            // 10 (always). Close sync server — idempotent, safe even after early-return paths
            await syncServer.close();
        }
    }

    /**
   * The dry run's coverageAnalysis: Stryker's DryRunOptions value, else the
   * Stryker options' value. Extracted to keep dryRun()'s complexity under the
   * lint threshold.
   */
    private resolveCoverageAnalysis(options: DryRunOptions | undefined): CoverageAnalysis | undefined {
        return options?.coverageAnalysis ?? this.coverageAnalysis;
    }

    /**
   * Emit the single post-drain `warn` iff {@link collectAbnormalDrainProblems}
   * finds anything; a healthy dry run logs nothing at warn. Extracted from
   * dryRun() to keep its complexity under the lint threshold.
   */
    private warnOnAbnormalDrainData(data: Parameters<typeof collectAbnormalDrainProblems>[0]): void {
        const problems = collectAbnormalDrainProblems(data);
        if(problems.length > 0) {
            this.logger.warn(
                'Inspector data looks abnormal after the dry run: %s — test results may be incomplete; enable debug logging for the full drain/close/collision diagnostics',
                problems.join('; ')
            );
        }
    }

    /**
   * Post-child-exit dry-run pipeline: collect/remap coverage, build tests
   * from inspector data, sort them for incremental-mode determinism, and run
   * the completeness gate. Returns the gate's Error result when it fires,
   * otherwise the Complete result with what persisting it needs: the registry
   * is written only once the dry run's rules pass (see publishDryRun).
   *
   * Extracted from runInspectedPass() purely to keep its own cyclomatic
   * complexity under the lint threshold.
   */
    private async buildGatedDryRunResult(
        result:                { exitCode: number | null, signal?: NodeJS.Signals | null, stdout: string, stderr: string, outputIncomplete?: true },
        parsed:                ParsedTestResults,
        testHierarchy:         TestInfo[],
        executionOrder:        number[],
        totalElapsedMs:        number,
        inspectorState:        { wasClosedUnexpectedly: boolean, closeInfo: InspectorCloseInfo, duplicateFoundIdCount: number },
        run:                   { coverageAnalysis: CoverageAnalysis | undefined, imported: readonly string[], coverageFile: string | undefined, handedIdsHeld: boolean },
        spawnInfo:             SpawnInfo,
        profile?:              RunProfile
    ): Promise<PublishedPass> {
        // 13. Collect and remap coverage data
        const { coverage: mutantCoverage, inspectorIdToProjectFile, coverageKeys, testFileCoverage, rawCoverage, counterKeyToTestName } = await this.collectAndRemapCoverage(run.coverageFile, testHierarchy, executionOrder, run.coverageAnalysis, profile);
        profile?.at('coverageMapped');

        // 14. Build test results from inspector data: one result per test. A retried
        // test is started once per attempt, so its id repeats in executionOrder; its
        // coverage keys are already merged into one entry under its one name.
        const { tests, testNameIndex, printedNames } = this.buildTestsFromInspector(testHierarchy, [...new Set(executionOrder)], parsed, totalElapsedMs, inspectorIdToProjectFile);

        // Sort tests by name to ensure consistent order across runs
        // This is critical for Stryker's incremental mode - test IDs are assigned
        // based on order, so inconsistent order breaks coveredBy correlation
        tests.sort((a, b) => a.name.localeCompare(b.name));
        profile?.at('testsBuilt');

        // Completeness gate — run AFTER tests are built (so it can see whether the run
        // otherwise looks GREEN, and compare them with the coverage) but BEFORE persisting
        // the registry below: a gated run must never let other Stryker workers load a
        // corrupted/partial registry via loadRegistryFile().
        const facts: DryRunCompletenessFacts = {
            executionOrder,
            testHierarchy,
            summary:               { passed: parsed.summaryPassed, skipped: parsed.summarySkipped, todo: parsed.summaryTodo, printed: parsed.summaryPrinted },
            coverageKeys,
            coveredTestIds:        Object.keys(mutantCoverage?.perTest ?? {}),
            resultTestIds:         tests.map(t => t.id),
            duplicateFoundIdCount: inspectorState.duplicateFoundIdCount,
        };
        const gateReasons = this.findCompletenessProblems(facts, { failed: parsed.summaryFailed, errors: parsed.summaryErrors }, tests, result.stderr, run.imported, [spawnInfo.syncToken]);
        profile?.at('gateChecked');
        if(gateReasons.length > 0) {
            // Only a run that fails here has anything to save; the message is bounded, the file is not.
            const outputLine = await this.saveFailedDryRunOutput(result, spawnInfo);
            return { result: this.completenessError(gateReasons, inspectorState.wasClosedUnexpectedly, inspectorState.closeInfo, outputLine) };
        }

        // Like the gate, before the registry is persisted: a dry run failed for missing
        // coverage must not leave a registry behind for other workers.
        const coverageResult = this.checkCoverageData(mutantCoverage, tests, run, result.stderr);
        if(coverageResult) {
            return { result: coverageResult };
        }

        // 'off' had the preload record the test keys only: they named each test's file, and are not coverage.
        const off = run.coverageAnalysis === 'off';
        // No coverage is no mutantCoverage at all: Stryker reads its absence as "run every test".
        const complete: CompleteDryRunResult = { status: DryRunStatus.Complete, tests };
        if(mutantCoverage !== undefined && !off) {
            // 'all' asks only whether each mutant was reached; Stryker then runs every test for each one reached.
            complete.mutantCoverage = run.coverageAnalysis === 'all' ? reachedOnly(mutantCoverage) : mutantCoverage;
        }
        return {
            result:      complete,
            publication: {
                tests,
                testNameIndex,
                printedNames,
                testFileCoverage: off ? undefined : testFileCoverage,
                rawCoverage,
                testNames:        counterKeyToTestName,
                processResult:    result,
                parsed,
                totalElapsedMs,
            },
        };
    }

    /**
   * Judge the dry run's mutant coverage before it is handed to Stryker.
   *
   * Stryker treats `mutantCoverage: undefined` as "no coverage analysis": every
   * mutant then runs the FULL suite (mutant-test-planner's no-coverage branch),
   * with no message saying why. The coverage preload writes the coverage file in
   * its final afterAll on every dry run — even one that covered nothing writes a
   * line with empty perTest/static — so a dry run that completed without one
   * means the preload never ran, could not write (it logs a `[Stryker Coverage]`
   * line on the child's stderr), or the child exited before that afterAll.
   *
   * - coverageAnalysis 'perTest' or 'all': the user asked for coverage, and
   *   silently running the full suite per mutant can turn a run of minutes into
   *   hours (with 'all', Stryker would plan as for 'off') — fail the dry run
   *   (Error), naming the file and likely causes. 'off' remains available to run
   *   without it. A present but empty coverage is not missing.
   * - unknown: warn with the same explanation; the run is correct, only slower.
   * - 'off': the file holds only the test keys that say which test file ran each
   *   test (see runWithoutCoverage); without it a test a shared helper defines is
   *   credited to the helper's file, so warn, and go on.
   * A dry run with failed tests is left alone: Stryker stops on those anyway,
   * and its failed-test report is the more useful message.
   *
   * When coverage exists but covers no mutant at all, every mutant will be
   * NoCoverage (Stryker's executeNoCoverage) — warn ({@link warnIfNoMutantCovered}).
   * When a file of H holds a mutant id (`handedIdsHeld`), there is no warning:
   * a coverage that covers nothing measures no id as static, so publication
   * credits that id, and some mutant is covered.
   *
   * `[Stryker Coverage]` diagnostics from the preload are otherwise dropped on a
   * green run (the child's stderr is only shown on failure), so they are
   * surfaced at warn here, or folded into the missing-coverage message.
   */
    private checkCoverageData(
        coverage:         MutantCoverage | undefined,
        tests:            readonly RunnerTestResult[],
        run:              { readonly coverageAnalysis: CoverageAnalysis | undefined, readonly coverageFile: string | undefined, readonly handedIdsHeld: boolean },
        stderr:           string
    ): DryRunResult | null {
        const preloadLines = extractPreloadCoverageDiagnostics(stderr);
        if(coverage !== undefined || tests.some(t => t.status === TestStatus.Failed)) {
            if(preloadLines.length > 0) {
                this.logger.warn('The coverage preload reported problems on the dry-run child\'s stderr:\n%s', preloadLines.join('\n'));
            }
            if(!run.handedIdsHeld) {
                this.warnIfNoMutantCovered({ mutantCoverage: coverage }, run.coverageAnalysis);
            }
            return null;
        }
        const { coverageAnalysis, coverageFile } = run;
        return this.missingCoverageResult(coverageAnalysis, preloadLines, coverageFile);
    }

    /** {@link checkCoverageData} for a green dry run whose coverage file was missing, unreadable or empty. */
    private missingCoverageResult(coverageAnalysis: CoverageAnalysis | undefined, preloadLines: readonly string[], coverageFile: string | undefined): DryRunResult | null {
        const file = coverageFile ?? '(none configured)';
        const coverageDir = coverageFile === undefined ? tmpdir() : path.dirname(coverageFile);
        const causes = 'Likely causes: the coverage preload never ran (check for a [test].preload in bunfig.toml or bun.bunArgs that replaces or bypasses it), '
          + `${coverageDir} is not writable, or the bun test child exited before its final afterAll hook wrote the file (e.g. a test calls process.exit).`;
        const diagnostics = preloadLines.length > 0 ? [`Coverage preload diagnostics from the child's stderr:\n${preloadLines.join('\n')}`] : [];
        if(coverageAnalysis === 'off') {
            const what = `stryker-bun-runner: the dry run's record of which test file ran each test, ${file}, was missing, unreadable or empty, `
              + 'so each test is named after the file bun reports for it: a test that a shared helper file defines is credited to that file, not to the test file that ran it.';
            this.logger.warn('%s', [what, causes, ...diagnostics].join(' '));
            return null;
        }
        const fails = coverageAnalysis === 'perTest' || coverageAnalysis === 'all';
        const what = `stryker-bun-runner: the dry run produced no mutant coverage data — the coverage file ${file} was missing, unreadable or empty. `
          + 'Without it Stryker runs the full test suite for every mutant, which is far slower than running each mutant\'s covering tests.';
        const message = [
            what,
            causes,
            ...fails ? [`Failing the dry run because coverageAnalysis is '${coverageAnalysis}'; set coverageAnalysis to 'off' to run without coverage instead.`] : [],
            ...diagnostics,
        ].join(' ');

        if(fails) {
            this.logger.error('%s', message);
            return { status: DryRunStatus.Error, errorMessage: message };
        }
        this.logger.warn('%s', message);
        return null;
    }

    /**
   * Warn when a completed dry run used more than {@link DRY_RUN_TIMEOUT_WARN_RATIO}
   * of bun.timeout. bun.timeout now governs only the dry run (mutant runs follow
   * Stryker's per-mutant timeout), so this is the one place a too-small value
   * bites: the next, slightly slower dry run is killed. Called once, from the
   * Complete path of the single dry run.
   */
    private warnOnTightDryRunTimeout(elapsedMs: number): void {
        if(elapsedMs > this.timeout * DRY_RUN_TIMEOUT_WARN_RATIO) {
            this.logger.warn(
                'The dry run took %dms, more than 80%% of bun.timeout (%dms). bun.timeout bounds the dry run (mutant runs use Stryker\'s per-mutant timeout instead); a dry run that outgrows bun.timeout plus the drain-handshake allowance is killed — raise bun.timeout',
                elapsedMs,
                this.timeout
            );
        }
    }

    /**
   * Build the in-memory test name cache and printed-name index, then atomically
   * persist them — together with the exact-name testNameIndex from
   * buildTestsFromInspector — to a well-known file so other worker processes
   * can lazy-load them when handling static-coverage mutants (testFilter is
   * empty for those) and build exact --test-name-pattern alternatives.
   *
   * Writing to a .tmp path then renaming is atomic on POSIX: readers always see
   * either the previous complete file or the new one — never a partial write.
   *
   * With `campaignInput` (a green run) the registry also starts the campaign (see
   * src/coverage/dry-run-files.ts): a new generation, which makes every abort marker of
   * an earlier one stale (the stale marker is removed once the registry is in place),
   * and, when the list was shortened, the watch list W the mutant runs' witness reads,
   * written under the generation's own name before the registry that names it is
   * renamed into place, last. And it carries the timeout correction every worker's
   * mutant runs apply. Without it (a run with failing tests) the registry is the one
   * earlier versions wrote.
   *
   * A registry that cannot be written is only warned about, as in earlier versions,
   * unless the campaign has a watch list (its mutant runs would then not watch what the
   * dry run left out) or an earlier run's registry stays in place (other workers would
   * load it for this campaign): the failure is then returned, as the dry run's Error message.
   *
   * @returns Undefined, or the Error message when a campaign could not be published (see registryWriteFailed)
   */
    private async buildAndPersistTestRegistry(
        tests: RunnerTestResult[],
        testNameIndex: Map<string, string>,
        printedNames: Map<string, string>,
        testFileCoverage: TestFileCoverage | undefined,
        campaignInput: CampaignInput | undefined
    ): Promise<string | undefined> {
        this.cachedTestNames = new Set(tests.map(t => t.name));
        // Stryker disable all: defensive check — buildTestsFromInspector always deduplicates names, so tests.length === cachedTestNames.size in normal operation; this entire block is unreachable defensive code
        if(tests.length !== this.cachedTestNames.size) {
            const nameCount = new Map<string, number>();
            for(const test of tests) {
                nameCount.set(test.name, (nameCount.get(test.name) ?? 0) + 1);
            }
            const duplicates = [...nameCount.entries()]
                .filter(([_, count]) => count > 1)
                .map(([name, count]) => `"${name}" (${count}x)`);
            this.logger.warn(
                'Found %d duplicate test names (total: %d, unique: %d): %s',
                tests.length - this.cachedTestNames.size,
                tests.length,
                this.cachedTestNames.size,
                duplicates.join(', ')
            );
        }
        // Stryker restore all

        this.printedTests = buildPrintedTestIndex(this.cachedTestNames, printedNames);
        // Stryker disable next-line StringLiteral: diagnostic logging message
        this.logger.debug('Cached %d test names from dry run for killedBy resolution', this.cachedTestNames.size);

        // Keep the exact-name index on the instance BEFORE attempting the write
        // (mirrors cachedTestNames) so this worker's own mutantRuns can use it
        // even when the registry file write below fails.
        this.testNameIndex = testNameIndex;
        this.testFileDurations = sumDurationsByFile(tests);
        this.logger.debug('Recorded dry-run durations for %d test file(s) to order mutant runs cheapest-first', this.testFileDurations.size);
        this.testIdsByFile = indexTestIdsByFile(tests);
        this.setTestFileCoverage(testFileCoverage);
        this.timeoutCorrectionMs = campaignInput?.timeoutCorrectionMs;
        if(campaignInput !== undefined) {
            this.logger.debug('Mutant runs take %d ms off Stryker\'s per-mutant timeout for the dry run\'s extra work', campaignInput.timeoutCorrectionMs);
        }
        // No witness, on this worker either, until the files it needs are written.
        this.campaign = undefined;
        try {
            const indexes = { cachedTestNames: this.cachedTestNames, printedNames, testNameIndex, testFileDurations: this.testFileDurations, testIdsByFile: this.testIdsByFile };
            await this.writeRegistry(indexes, testFileCoverage, campaignInput);
            return undefined;
        } catch (error) {
            return this.registryWriteFailed(error, campaignInput);
        }
    }

    /**
     * A registry write failed: the dry run's Error message (M-publish) when the campaign has a
     * watch list, naming the file that could not be written. For any other green run (a
     * campaign) it is an Error too when an earlier run's registry is still in place: other
     * workers would load its test names, test-file selection and the rest for this campaign.
     * Otherwise a warning, as in earlier versions (the worker that ran the dry run still has
     * its in-memory copy; other workers fall back to raw names and log a warning), and undefined.
     */
    private async registryWriteFailed(failure: unknown, campaignInput: { readonly watched: readonly string[] } | undefined): Promise<string | undefined> {
        const watched = campaignInput?.watched.length ?? 0;
        if(watched > 0) {
            return failure instanceof WriteFailure
                ? unpublishedCampaignMessage(failure.file, failure.message, watched)
                : unpublishedCampaignMessage('the run\'s temporary directory', errorText(failure), watched);
        }
        if(campaignInput !== undefined && failure instanceof WriteFailure) {
            // Every file the registry write makes is in the run directory, beside the registry.
            const registryPath = path.join(path.dirname(failure.file), REGISTRY_FILE);
            // ast-grep-ignore: no-silent-catch-undefined -- a probe: no earlier registry is an answer
            const earlier = await fsPromises.lstat(registryPath).catch(() => undefined);
            if(earlier !== undefined) {
                return staleRegistryMessage(failure.file, failure.message, registryPath);
            }
        }
        this.warnRegistryWriteFailed(errorText(failure));
        return undefined;
    }

    /**
     * {@link buildAndPersistTestRegistry}'s writes: the campaign's watch list (when it has one),
     * then the registry, renamed into place last, then the stale marker's removal. A write that
     * fails is a {@link WriteFailure} naming its file; a watch list no registry names is removed.
     */
    private async writeRegistry(
        indexes: {
            readonly cachedTestNames:   ReadonlySet<string>
            readonly printedNames:      ReadonlyMap<string, string>
            readonly testNameIndex:     ReadonlyMap<string, string>
            readonly testFileDurations: ReadonlyMap<string, number>
            readonly testIdsByFile:     ReadonlyMap<string, string[]>
        },
        testFileCoverage: TestFileCoverage | undefined,
        campaignInput: CampaignInput | undefined
    ): Promise<void> {
        // registryPath lives in the run's private temp directory, resolved (created/verified)
        // now rather than reused from init (cwd may differ from init's). Safe to call
        // concurrently: an existing directory is re-verified, not an error.
        const registryPath = await this.resolveRegistryPath();
        const runDir = path.dirname(registryPath);
        const campaign = campaignInput === undefined ? undefined : await this.writeCampaignFiles(runDir, campaignInput);
        const tmpPath = `${registryPath}.tmp`;
        const registryData = JSON.stringify({
            version:             2,
            writtenAt:           Date.now(),
            // Stryker disable next-line ArrayDeclaration: equivalent mutant — prepending "Stryker was here" leaves all real test names in place; killedBy resolution is unaffected
            cachedTestNames:     [...indexes.cachedTestNames],
            printedNames:        [...indexes.printedNames.entries()],
            testNameIndex:       [...indexes.testNameIndex.entries()],
            // Omitted (JSON drops undefined) when Stryker selected no files.
            testFiles:           this.selectedTestFilesFor(process.cwd()),
            testFileDurations:   [...indexes.testFileDurations.entries()],
            testIdsByFile:       [...indexes.testIdsByFile.entries()],
            // Omitted when the dry run collected no per-test coverage.
            mutantTestFiles:     testFileCoverage?.toJSON(),
            // Both omitted for a run with failing tests.
            timeoutCorrectionMs: campaignInput?.timeoutCorrectionMs,
            campaign,
        } satisfies RegistryFileV2);
        try {
            // The tmp file is created owner-only and exclusively, replacing anything at its path.
            await writingTo(tmpPath, async () => writePrivateFile(tmpPath, registryData));
            this.lastRegistryTmpPath = tmpPath;
            await writingTo(registryPath, async () => fsPromises.rename(tmpPath, registryPath));
        } catch (error) {
            if(campaign?.watchListFile) {
                await removeQuietly(path.join(runDir, campaign.watchListFile));
            }
            throw error;
        }
        // Clear lastRegistryTmpPath now that the rename succeeded — the .tmp file
        // no longer exists on disk.  dispose() will skip the unlink attempt so it
        // doesn't try to delete a file that was already renamed away.
        this.lastRegistryTmpPath = undefined;
        if(campaign !== undefined) {
            // The registry now names a new generation: an earlier campaign's marker is stale.
            await removeQuietly(path.join(runDir, ABORT_MARKER_FILE));
            this.campaign = campaignOf(campaign, runDir);
        }
        // Stryker disable next-line StringLiteral: diagnostic logging message
        this.logger.debug('Wrote dryRun registry to %s (%d entries)', registryPath, indexes.cachedTestNames.size);
    }

    /**
     * A new campaign's state for the registry: a new generation, W, the files of H whose
     * mutants publication credited for being handed to a worker or a child process, and
     * (inPlace only) the fingerprint of every file matched by mutate (test files included,
     * as init() computes it in rejectIfCampaignStopped); W is written first, under the
     * generation's own name. The state goes into the registry, which is renamed into place.
     */
    private async writeCampaignFiles(runDir: string, campaignInput: CampaignInput): Promise<CampaignState> {
        const { watched } = campaignInput;
        const generation = newGeneration();
        const watchListFile = watched.length === 0 ? null : watchListFileFor(generation);
        const campaign: CampaignState = {
            generation,
            watchList:   [...watched],
            watchListFile,
            handed:      [...campaignInput.handed],
            // Only inPlace campaigns share a run directory (see rejectIfCampaignStopped).
            fingerprint: watchListFile === null || !this.inPlace ? null : await campaignFingerprint(campaignInput.matched),
        };
        if(watchListFile !== null) {
            const file = path.join(runDir, watchListFile);
            await writingTo(file, async () => writeWatchList(file, watched));
        }
        return campaign;
    }

    /**
     * Warn that the dry-run registry could not be written. The registry also carries
     * Stryker's testFiles selection, so when one is active the warning adds that other
     * workers will not see it and fall back to bun.testFiles or auto-discovery.
     */
    private warnRegistryWriteFailed(message: string): void {
        if(this.selectedTestFilesFor(process.cwd()) === undefined) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.warn('Failed to write dryRun registry file: %s', message);
            return;
        }
        this.logger.warn(
            'Failed to write dryRun registry file: %s. Stryker\'s testFiles option is active, so other workers will not see the selection '
            + 'and will fall back to bun.testFiles or auto-discovery for full-suite runs.',
            message
        );
    }

    /**
   * Lossy-visibility warns for a mutant run's --test-name-pattern.
   *
   * Bun exits 0 on a PARTIAL pattern miss (verified live, bun 1.3.14),
   * silently dropping the missed tests — so these warns are the only signal
   * that some covering-test alternatives were built via the lossy
   * ' > '-collapsing reconstruction instead of exact bun names. Must be called
   * AFTER the registry lazy-load so this.testNameIndex reflects reality.
   */
    private warnLossyPatternAlternatives(filterIds: readonly string[], mutantId: string): void {
        // Empty filter → no pattern is built at all, nothing lossy to warn about.
        if(filterIds.length === 0) {
            return;
        }
        const exactNameIndex = this.testNameIndex;
        if(exactNameIndex === undefined) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.mutantWarnings.warn(MUTANT_WARN_KIND.noRegistry, mutantId, 'Mutant %s: no exact-name registry available — all %d covering-test pattern alternatives use lossy reconstruction; tests with " > " in their titles may be silently dropped', mutantId, filterIds.length);
            return;
        }
        const missed = filterIds.filter(id => !exactNameIndex.has(id));
        if(missed.length > 0) {
            this.mutantWarnings.warn(
                MUTANT_WARN_KIND.registryMiss,
                mutantId,
                'Mutant %s: %d of %d testFilter ids missing from exact-name registry (lossy fallback; " > " titles among them may be silently dropped): %s%s',
                mutantId,
                missed.length,
                filterIds.length,
                missed.slice(0, 5).join(', '),
                missed.length > 5 ? ', …' : ''
            );
        }
    }

    /**
   * Run tests with an active mutant
   */
    public async mutantRun(options: MutantRunOptions): Promise<MutantRunResult> {
        // The time budget starts now, not at spawn: Stryker's own timer is already
        // running, and the registry load / bunfig / discovery below spend from it.
        const startedAt = Date.now();
        const profile = this.profiler?.startRun('mutant', options.activeMutant.id);
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Running mutant run for mutant %s', options.activeMutant.id);
        this.keepRunTempDirFresh(startedAt);

        // Stryker disable next-line ArrayDeclaration: equivalent mutant — options.testFilter is always a non-null array in all tests; ?? fallback never fires, so ['Stryker was here'] = [] in practice
        const requestedFilter = options.testFilter ?? [];

        // Lazy-load the shared dryRun registry when this worker's instance registry is
        // not yet populated (i.e. this worker never ran dryRun).  We load it
        // regardless of whether testFilter is empty, because Bun's --test-name-pattern
        // is a hierarchy regex that can leak: tests NOT in testFilter may still run and
        // kill the mutant first.  Their names won't be in localRegistry, so we need the
        // instance registry as a fallback to avoid storing raw console names in killedBy.
        // IMPORTANT: this must run BEFORE buildTestNamePattern below — the load also
        // populates this.testNameIndex, whose exact bun names the pattern builder
        // needs for titles that legitimately contain ' > '.
        if(!this.cachedTestNames) {
            await this.loadRegistryFile(options.activeMutant.id);
        }

        // Stryker's own `testFiles` option fills testFilter with test FILE paths, not
        // ids. Such a run is scoped by file (no --test-name-pattern) and its filter
        // carries no ids, so everything below that works from ids sees an empty filter.
        const testFileScope = await this.resolveTestFileFilter(requestedFilter);
        if(testFileScope !== undefined) {
            this.logger.debug('Mutant %s: testFilter holds %d test file path(s) (Stryker\'s testFiles option); running those files without a --test-name-pattern', options.activeMutant.id, testFileScope.length);
        }
        const filterIds = testFileScope === undefined ? requestedFilter : [];

        // Lossy-visibility warns — see warnLossyPatternAlternatives.
        this.warnLossyPatternAlternatives(filterIds, options.activeMutant.id);

        // Translate testFilter into --test-name-pattern to run only the covering tests.
        // Each test ID is the full "file.test.ts > Suite > test name" string from dryRun.
        // When the exact-name registry has an entry for an id, Bun's exact matching
        // name is used verbatim; otherwise we strip the file-path prefix (Bun's
        // pattern matches the hierarchy without it) and collapse duplicate-name tests
        // (those with a " [N]" dedup suffix) to a single alternative — Bun cannot
        // distinguish them at runtime, but running both is correct.
        // --bail is applied unless Stryker's disableBail option is set — without bail
        // every covering test runs to completion, so killedBy can list all killing tests.
        // When the covering set is too large to encode safely in a single argv entry
        // (kernel argv limits are in UTF-8 bytes), buildTestNamePattern returns undefined
        // and the full suite runs instead (see MAX_TEST_NAME_PATTERN_LENGTH).
        // Sequential mode (--max-concurrency=1) is required to match dryRun's serialized
        // execution semantics — parallel timing can cause mutants to escape detection.
        // IMPORTANT: Preload script IS needed to set globalThis.__stryker__.activeMutant
        // The preload script skips coverage collection when __STRYKER_ACTIVE_MUTANT__ is set
        const testNamePattern = buildTestNamePattern(filterIds, this.testNameIndex);

        // The covering tests, preferred when a failing test's line names several tests.
        const localRegistry = new Set(filterIds);

        // Use cached bunfig path synchronously when available (pre-warmed by init()).
        const mutantCwd = process.cwd();
        // Stryker disable next-line ConditionalExpression,LogicalOperator,EqualityOperator: inline cache hit — same pattern as ensureSanitizedBunfig, covered by 'reuses cached bunfig in mutantRun when cwd unchanged'
        const sanitizedBunfig = (this.sanitizedBunfigPath && this.sanitizedBunfigCwd === mutantCwd)
            ? this.sanitizedBunfigPath
            : await this.ensureSanitizedBunfig();
        // Mutant runs use the sanitized bunfig's mutant-run copy: it hides passing tests, and never randomizes the order.
        const bunfigPath = mutantRunBunfigPath(sanitizedBunfig);
        this.logRandomizeOffOnce();

        // Reuse the sorted test-file list cached during dryRun.
        // If this worker never ran dryRun (cachedTestFiles is undefined), discover
        // the files now and cache them for subsequent mutantRun calls on this worker.
        // The files Stryker's testFiles option selected (kept from this worker's dryRun, or
        // loaded from the shared registry above) and then bun.testFiles are used directly
        // without globbing; either way this is the list every "run all tests" fallback uses.
        this.effectiveTestFiles = await this.getOrDiscoverTestFiles();

        // Kill limit: Stryker's per-mutant timeout less a margin, so the runner reports
        // the Timeout itself before Stryker's TimeoutDecorator fires and restarts the
        // worker. Stryker sizes options.timeout from the dry-run time of exactly the
        // tests it planned (the covering tests, or the full suite for a static mutant),
        // so it is the principled limit; bun.timeout only governs the dry run, and is
        // the fallback when Stryker supplies no timeout.
        const strykerTimeoutMs = isUsableTimeout(options.timeout) ? options.timeout : undefined;
        const limitMs = strykerTimeoutMs === undefined ? this.timeout : limitFromStrykerTimeout(this.correctedStrykerTimeout(strykerTimeoutMs));

        // A run with no covering ids runs every file (or every file Stryker selected): rank
        // the ones that exercise the mutated source file first (see orderForMutantRun).
        const sourceCoverage = this.ordersLikelyKillersFirst(options, filterIds.length)
            ? await this.sourceCoverageFor(options.sandboxFileName)
            : undefined;

        const result = await this.executeMutantRun({
            options,
            bunfigPath,
            localRegistry,
            coveringTestCount: filterIds.length,
            deadline:          startedAt + limitMs,
            strykerTimeoutMs,
            testFileScope,
            sourceCoverage,
            profile,
        }, testNamePattern, this.resolveCoveringTestFiles(filterIds));
        this.mutantRunsByStatus[result.status]++;
        profile?.finish(result.status);
        return result;
    }

    /**
   * Stryker's per-mutant timeout less the dry run's correction (rule 3.6), once, before the
   * runner's own margin: Stryker sizes the timeout from the dry run's overhead, which the
   * import scan, a discarded run and a discovery run would otherwise lengthen. A missing or
   * unusable correction leaves Stryker's value as it is, and says so once at debug.
   */
    private correctedStrykerTimeout(strykerTimeoutMs: number): number {
        const corrected = correctStrykerTimeout(strykerTimeoutMs, this.timeoutCorrectionMs);
        if(!corrected.applied && !this.loggedUnusableCorrection) {
            this.loggedUnusableCorrection = true;
            this.logger.debug('No usable dry-run timeout correction (%s); mutant runs use Stryker\'s per-mutant timeout unchanged', String(this.timeoutCorrectionMs));
        }
        return corrected.timeoutMs;
    }

    /**
     * The file of the active mutant (Stryker's `sandboxFileName`, the file as E names it) when
     * the campaign credited its mutants for being handed to a worker or a child process, to the
     * tests that start it or to every test; undefined otherwise.
     */
    private handedFileOf(options: MutantRunOptions): string | undefined {
        // Stryker's type says a mutant run always has one; a caller that gives none exempts nothing.
        if(typeof options.sandboxFileName !== 'string') {
            return undefined;
        }
        const file = path.resolve(options.sandboxFileName);
        return this.campaign?.handedFiles.has(file) === true ? file : undefined;
    }

    /**
     * The hit limit and the watch list of a mutant run's child. A mutant of a file handed to a
     * worker or a child process, however publication credited it, may run there first: what the
     * tests load and execute in the test process afterwards (a fallback that imports a support
     * file and the handed file, and runs its code many times) follows from the mutant. So its run
     * has no witness, which looks only at the mutant's first execution in the test process, and
     * no hit limit, which Stryker derived from hits that measured nothing of the worker or the
     * child (see creditHandedCoverage); the run's timeout still applies. Every other run gets both.
     */
    private mutantRunGuards(options: MutantRunOptions): { readonly hitLimit: number | undefined, readonly watchList: string | undefined } {
        if(this.handedFileOf(options) !== undefined) {
            return { hitLimit: undefined, watchList: undefined };
        }
        return { hitLimit: options.hitLimit, watchList: this.watchListForMutantRuns() };
    }

    /** The watch list every mutant run's child gets: the campaign's, when it watches anything. */
    private watchListForMutantRuns(): string | undefined {
        const { campaign } = this;
        return campaign?.watchListFile ? path.join(campaign.dir, campaign.watchListFile) : undefined;
    }

    /**
     * The witness's verdict on a mutant run's child, which comes before the child's own
     * (Killed, Survived, Timeout): a valid line, signed with this spawn's token and naming
     * only files of W, means a watched file was in bun's module cache when the mutant first
     * executed. The worker then writes the abort marker for its campaign and rejects the
     * mutant run with M-witness; Stryker's recovery init() then rejects too (see
     * rejectIfCampaignStopped), which ends the campaign. An unusable watch list the child
     * reported is warned about once, and the run's own verdict stands.
     */
    private async enforceWitness(stderr: string, hitLimitToken: string, ctx: MutantRunContext, testNamePattern: string | undefined): Promise<void> {
        const { campaign } = this;
        // A campaign that watches nothing passes no list, so its children report nothing either.
        if(campaign === undefined) {
            return;
        }
        const problem = readWatchListProblem(stderr, hitLimitToken);
        if(problem !== undefined && !this.warnedWatchListProblem) {
            this.warnedWatchListProblem = true;
            this.logger.warn('A mutant run could not use its watch list (%s), so it could not check for files the dry run missed; its result stands. This warning is shown once.', displayError(problem));
        }
        const loaded = readWitnessReport(stderr, hitLimitToken, campaign.watched);
        if(loaded === undefined) {
            return;
        }
        const cwd = process.cwd();
        const files = loaded.map(file => shownPath(file, cwd));
        const scope = this.witnessScope(ctx, testNamePattern);
        const message = witnessMessage({
            files,
            mutantId:    ctx.options.activeMutant.id,
            scope:       scope.text,
            incremental: this.incremental,
        });
        const lists: (readonly [string, readonly string[]])[] = [['the watched files found loaded', files]];
        if(scope.tests !== undefined) {
            lists.push(['the covering tests', scope.tests]);
        }
        this.logListed('error', message, lists);
        try {
            await writeAbortMarker(campaign.dir, { generation: campaign.generation, message });
        } catch (error) {
            this.logger.error('Could not write the abort marker in %s (%s): a worker Stryker starts in this one\'s place will not know the campaign was stopped', campaign.dir, errorText(error));
        }
        throw new Error(message);
    }

    /** The tests a mutant run selected, in M-witness's words, and the covering tests it lists when it ran those (the rest of a long list goes to debug). */
    private witnessScope(ctx: MutantRunContext, testNamePattern: string | undefined): { readonly text: string, readonly tests?: readonly string[] } {
        if(ctx.testFileScope !== undefined) {
            return { text: `the tests of ${ctx.testFileScope.length} file(s) Stryker's testFiles option selected` };
        }
        if(testNamePattern === undefined) {
            return { text: ctx.coveringTestCount === 0 ? 'the whole suite' : `the whole suite, in place of its ${ctx.coveringTestCount} covering test(s)` };
        }
        // Stryker disable next-line ArrayDeclaration: equivalent — never reached: mutantRun builds a pattern only from a non-empty testFilter
        const ids = ctx.options.testFilter ?? [];
        const tests = ids.map(id => displayName(id));
        return { text: `${tests.length} covering test(s): ${listText(tests)}`, tests };
    }

    /**
   * Recognise a testFilter that is a list of test FILES rather than test ids.
   *
   * Stryker core's own `testFiles` option (9.6+, also 10) makes the mutant
   * planner give static and no-coverage mutants `testFilter =
   * project.testFiles.map(sandbox.sandboxFileFor)` — absolute paths of test files
   * inside the sandbox (mutant-test-planner.js, verified on 10.0.0) — instead of
   * undefined. Treated as ids they build a --test-name-pattern that matches
   * nothing, forcing a full-suite retry whose deadline kill is then (wrongly)
   * scored as an inconclusive Error. They are the opposite of covering tests:
   * Stryker sized the timeout for exactly these files, so they run as given.
   *
   * Every entry must pass all of: not a known test id (the dry-run registry
   * wins), ends in a test-file suffix, and names an existing regular file
   * (resolved against the cwd when relative). One failing entry — or an empty
   * filter — means this is an ordinary id filter and the answer is undefined.
   * The checks are ordered so a normal id filter costs no I/O.
   *
   * @returns The distinct files, sorted, as Stryker gave them; undefined when
   *          the filter is not a file list
   */
    private async resolveTestFileFilter(filter: readonly string[]): Promise<string[] | undefined> {
        if(filter.length === 0) {
            return undefined;
        }
        const entries = [...new Set(filter)];
        const looksLikeFile = (entry: string): boolean => !this.cachedTestNames?.has(entry) && TEST_FILE_SUFFIX_RE.test(entry);
        if(!entries.every(entry => looksLikeFile(entry))) {
            return undefined;
        }
        const cwd = process.cwd();
        const exist = await Promise.all(entries.map(async (entry) => {
            try {
                const stat = await fsPromises.stat(path.resolve(cwd, entry));
                return stat.isFile();
            } catch{
                return false;
            }
        }));
        return exist.every(Boolean) ? entries.toSorted((a, b) => a.localeCompare(b)) : undefined;
    }

    /**
   * Spawn bun for a mutant run and interpret the result. Extracted from
   * mutantRun so that a --test-name-pattern which matched 0 tests can retry
   * once with the full suite (testNamePattern undefined) while reusing the
   * SAME localRegistry built from the original testFilter for
   * killedBy resolution — avoiding both a false Killed and redundant setup.
   * The retry always recurses with testNamePattern undefined, so the retry
   * gate's first conjunct is false on that call: recursion is bounded to
   * depth 1 by construction, never a retry-of-a-retry. The retry spends what is
   * left of the same deadline, because Stryker's timer covers both spawns.
   */
    private async executeMutantRun(
        ctx:                MutantRunContext,
        testNamePattern:    string | undefined,
        coveringTestFiles?: string[]
    ): Promise<MutantRunResult> {
        const { options, localRegistry } = ctx;
        this.countFullSuiteFallback(testNamePattern, ctx.coveringTestCount);
        // Per spawn, so neither a retry nor a later run can accept another child's report.
        const hitLimitToken = newHitLimitToken();
        const guards = this.mutantRunGuards(options);
        // Narrowed to the covering tests' own files when the run is targeted; the full
        // list whenever it is not, or whenever the narrowing cannot be proven safe (see
        // resolveCoveringTestFiles). A file-scoped run (Stryker's testFiles option) runs
        // exactly its files, whatever was discovered. Either way cheapest first, with a
        // static run's likeliest killers moved ahead (see orderForMutantRun).
        // Then kept within the argv budget: see fitTestFiles.
        const ordered = this.orderForMutantRun(ctx.testFileScope ?? (testNamePattern === undefined ? this.effectiveTestFiles : (coveringTestFiles ?? this.effectiveTestFiles)), ctx);
        const testFiles = this.fitTestFiles(ordered, ctx.testFileScope === undefined ? this.explicitTestFilesSource(process.cwd()) : 'Stryker\'s testFiles option');
        ctx.profile?.setScope(mutantRunScope(ctx.testFileScope !== undefined, testNamePattern, ctx.coveringTestCount));
        const result = await this.spawnMutantChild(ctx, {
            activeMutant:          options.activeMutant.id,
            // The 1 ms floor only matters once the deadline has passed (a retry after a slow first spawn).
            timeout:               Math.max(1, ctx.deadline - Date.now()),
            testNamePattern, // undefined → no filter → full suite (current behaviour)
            testFiles,
            hitLimit:              guards.hitLimit, // Arms the instrumenter's infinite-loop protection in the preload
            hitLimitToken, // The preload signs its hit-limit report with it; see readReportedHitCount
            watchList:             guards.watchList, // The witness's files, signed with the same token; see enforceWitness
            profile:               ctx.profile,
            onMemoryLimitExceeded: (rssBytes: number) => {
                this.mutantWarnings.warn(
                    MUTANT_WARN_KIND.memoryLimit,
                    options.activeMutant.id,
                    'bun test child exceeded maxChildRss (%d bytes observed) during mutant run %s — killing and reporting as a timeout for this mutant',
                    rssBytes,
                    options.activeMutant.id
                );
            },
        });
        // A file that failed to load in a run where other tests may have run is run alone with the same pattern, and
        // only the tests that pattern certainly selects can be credited (see creditFilesThatFailedToLoad).
        // The pattern is compiled only for a run that gets that far, once.
        let selector: ((id: string) => boolean) | undefined;
        const loadFailures: LoadFailureSpawn = {
            runAlone: candidate => this.runFileAlone(candidate, ctx, testNamePattern),
            selects:  testNamePattern === undefined
                ? undefined
                : (id) => {
                    selector ??= testNamePatternSelector(testNamePattern, this.testNameIndex);
                    return selector(id);
                },
        };

        // Before any verdict of the child's own: a watched file loaded before the mutant ran stops the campaign.
        await this.enforceWitness(result.stderr, hitLimitToken, ctx, testNamePattern);

        const runawayResult = this.classifyRunawayMutantRun(result, ctx, testNamePattern, hitLimitToken);
        if(runawayResult) {
            return runawayResult;
        }

        // The child failed to spawn (ENOENT, EACCES, …): bun test never ran, so exitCode is
        // null and means nothing. Policy: Killed only when a failing test is seen — never
        // score a run that executed no tests as a kill.
        if(result.spawnError !== undefined) {
            const errorMessage = formatSpawnErrorMessage(result.spawnError);
            this.mutantWarnings.warn(MUTANT_WARN_KIND.spawnError, options.activeMutant.id, 'Mutant %s: %s — scoring as Error rather than Killed', options.activeMutant.id, errorMessage);
            return { status: MutantRunStatus.Error, errorMessage };
        }

        // With the run's files, so a header-shaped line in a failure message cannot rename the failing test.
        const parsed = parseBunTestOutput(result.stdout, result.stderr, testFiles);

        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Mutant run completed: %o', {
            totalTests: parsed.totalTests,
            passed:     parsed.passed,
            failed:     parsed.failed,
            exitCode:   result.exitCode,
        });

        // Non-zero exit code means tests failed, mutant is killed.
        if(result.exitCode !== 0) {
            // A pattern that matched zero tests across the WHOLE run (bun's zero-match
            // error is total, never partial — verified live, bun 1.3.14) is a runner
            // pattern gap or a mutant that changed an interpolated test title, not a
            // genuine kill: retry once with the full suite before giving up.
            // eslint-disable-next-line @typescript-eslint/prefer-includes -- kept as a RegExp (not includes()) to match the module-level ZERO_MATCH_TEST_PATTERN_RE declaration shared with checkRuntimeError; behaviorally identical for this literal pattern
            if(testNamePattern !== undefined && parsed.tests.length === 0 && ZERO_MATCH_TEST_PATTERN_RE.test(result.stderr)) {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.mutantWarnings.warn(
                    MUTANT_WARN_KIND.zeroMatchRetry,
                    options.activeMutant.id,
                    'Mutant %s: --test-name-pattern matched 0 tests — usually a runner pattern gap or a mutant that changed an interpolated test title (it.each); retrying once with the full suite',
                    options.activeMutant.id
                );
                return this.executeMutantRun(ctx, undefined);
            }
            return this.buildMutantKilledResult(result, parsed, localRegistry, testFiles, options.activeMutant.id, loadFailures);
        }

        // Exit code 0 means every selected test passed, provided bun got as far as its summary.
        if(!parsed.summaryPrinted) {
            return this.classifyEarlyCleanExit(result, parsed, localRegistry, testFiles, options.activeMutant.id, loadFailures);
        }
        if(this.missedSelectedTests(testNamePattern, parsed, ctx, testFiles, coveringTestFiles)) {
            return this.executeMutantRun(ctx, undefined);
        }
        return {
            status:    MutantRunStatus.Survived,
            nrOfTests: parsed.totalTests,
        };
    }

    /**
     * Spawn one `bun test` child of a mutant run, and wait for it. Every spawn of a mutant run comes
     * through here, so each gets the same environment (its preload variables aside: see
     * buildChildEnv), bun arguments, mutant-run bunfig, preload, sequential mode, bail setting and
     * memory limit, and is killed at its `spawn.timeout` (runBunTests: SIGTERM, then SIGKILL). The
     * child's abort controller is tracked on `this` while it runs, so dispose() kills a child still
     * in flight, as for dryRun().
     */
    private async spawnMutantChild(ctx: MutantRunContext, spawn: MutantSpawn): Promise<BunProcessResult> {
        const { options } = ctx;
        const abortController = new AbortController();
        this.currentAbortController = abortController;
        try {
            return await runBunTests({
                bunPath:               this.bunPath,
                timeout:               spawn.timeout,
                env:                   this.env,
                bunArgs:               this.mutantBunArgs, // No --randomize/--seed: see stripRandomizeArgs
                bunfigPath:            ctx.bunfigPath,
                activeMutant:          spawn.activeMutant,
                hitLimit:              spawn.hitLimit,
                hitLimitToken:         spawn.hitLimitToken,
                watchList:             spawn.watchList,
                bail:                  !options.disableBail, // Bail on first failure unless Stryker's disableBail is set
                sequentialMode:        true,            // Match dryRun's serialized execution for deterministic results
                preloadScript:         this.preloadScriptPath, // Needed to set globalThis.__stryker__.activeMutant
                testNamePattern:       spawn.testNamePattern,
                testFiles:             spawn.testFiles,
                signal:                abortController.signal,
                smol:                  this.smol,
                maxChildRss:           this.maxChildRss,
                rssCheckIntervalMs:    this.rssCheckIntervalMs,
                maxSpawnDepth:         this.maxSpawnDepth,
                onMemoryLimitExceeded: spawn.onMemoryLimitExceeded,
                profile:               spawn.profile,
            });
        } finally {
            // Stryker disable next-line ConditionalExpression,EqualityOperator,BlockStatement: clears the in-flight tracking so dispose() doesn't abort a stale/already-finished controller; covered by 'clears currentAbortController after mutantRun completes'
            if(this.currentAbortController === abortController) {
                this.currentAbortController = undefined;
            }
        }
    }

    /**
     * Run one file of a mutant run alone, with the same mutant and the same test-name pattern as the
     * spawn that printed its error block, and judge whether it failed to load (see judgeSoloRun);
     * when it did, run it alone once more with no mutant (the control run: see runControl) and
     * confirm it only when that run shows the file loading (see withControl). A control verdict
     * already known for the file and pattern is used instead of a control run, and one that says
     * the file fails to load alone without the mutant spares the run alone too.
     *
     * The spawn is the mutant run's own (spawnMutantChild), with the same hit limit, killed by
     * dispose(); it has no witness, which the run itself already passed, so it can add attribution
     * but never change the run's verdict. Its time limit leaves room for its whole termination
     * before the mutant run's deadline (see confirmationTimeout), from one read of the clock, and
     * nothing is spawned when that room is not there. The caller (confirmAlone) starts none once
     * dispose() has begun. It reports to no profile.
     */
    private async runFileAlone(candidate: LoadFailureCandidate, ctx: MutantRunContext, testNamePattern: string | undefined): Promise<SoloVerdict> {
        const mutantId = ctx.options.activeMutant.id;
        const key = this.controlRunKey(candidate, ctx, testNamePattern);
        const known = this.controlVerdicts.get(key);
        if(known?.outcome === 'fails') {
            const why = `its control run alone without the mutant, made for an earlier mutant, ${known.shown}, so a load failure alone would not be this mutant's`;
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Mutant %s: not re-run alone, %s: %s', mutantId, candidate.file, why);
            return soloNotRun(why);
        }
        const solo = await this.spawnAlone(candidate, ctx, testNamePattern, mutantId);
        const control = solo.confirmed ? known ?? await this.runControl(candidate, ctx, testNamePattern, key) : undefined;
        const verdict = control === undefined ? solo : withControl(solo, control);
        // Stryker disable next-line StringLiteral: diagnostic logging message
        this.logger.debug('Mutant %s: re-run alone, %s %s', mutantId, candidate.file, verdict.confirmed ? 'failed to load and no test ran, and it loads alone without the mutant' : verdict.shown);
        return verdict;
    }

    /** The run of `candidate`'s file alone with the mutant, judged (see runFileAlone). */
    private async spawnAlone(candidate: LoadFailureCandidate, ctx: MutantRunContext, testNamePattern: string | undefined, mutantId: string): Promise<SoloVerdict> {
        const budget = confirmationTimeout(ctx.deadline, Date.now());
        if(budget.notRun !== undefined) {
            return soloNotRun(budget.notRun);
        }
        const hitLimitToken = newHitLimitToken();
        const result = await this.spawnMutantChild(ctx, {
            activeMutant:          mutantId,
            timeout:               budget.timeout,
            testNamePattern,
            testFiles:             [candidate.path],
            hitLimit:              this.mutantRunGuards(ctx.options).hitLimit,
            hitLimitToken,
            watchList:             undefined,
            profile:               undefined,
            onMemoryLimitExceeded: (rssBytes: number) => {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.logger.debug('Mutant %s: the run of %s alone exceeded maxChildRss (%d bytes observed); killing it', mutantId, candidate.file, rssBytes);
            },
        });
        const parsed = parseBunTestOutput(result.stdout, result.stderr, [candidate.path]);
        return judgeSoloRun(candidate, {
            ...result,
            hitLimitReached: readReportedHitCount(result.stderr, hitLimitToken) !== undefined,
            failedTests:     parsed.tests.filter(test => test.status === 'failed').length,
        }, process.cwd());
    }

    /**
     * The control run of `candidate`'s file: alone, with NO mutant active, and otherwise spawned
     * as its run alone was (same pattern, bail setting, bunfig, preload, memory limit; no hit limit,
     * which counts the mutant's hits, and no witness), within the same deadline rule, and never
     * once dispose() has begun. Its verdict (see judgeControlRun) is kept under `key` when it does
     * not depend on this mutant run (isCacheableControl), and dispose() has not begun meanwhile.
     */
    private async runControl(candidate: LoadFailureCandidate, ctx: MutantRunContext, testNamePattern: string | undefined, key: string): Promise<ControlVerdict> {
        if(this.disposing) {
            return controlNotRun('the runner is being disposed');
        }
        const budget = confirmationTimeout(ctx.deadline, Date.now());
        if(budget.notRun !== undefined) {
            return controlNotRun(budget.notRun);
        }
        const result = await this.spawnMutantChild(ctx, {
            activeMutant:          undefined,
            timeout:               budget.timeout,
            testNamePattern,
            testFiles:             [candidate.path],
            hitLimit:              undefined,
            hitLimitToken:         newHitLimitToken(),
            watchList:             undefined,
            profile:               undefined,
            onMemoryLimitExceeded: (rssBytes: number) => {
                // Stryker disable next-line StringLiteral: diagnostic logging message
                this.logger.debug('The control run of %s alone without a mutant exceeded maxChildRss (%d bytes observed); killing it', candidate.file, rssBytes);
            },
        });
        const verdict = judgeControlRun(candidate, result, process.cwd());
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- dispose() can begin while the control run is in flight; TypeScript keeps the narrowing from the check above across the await
        if(isCacheableControl(verdict) && !this.disposing) {
            this.controlVerdicts.set(key, verdict);
        }
        return verdict;
    }

    /**
     * What a control run's outcome depends on besides the runner's fixed settings: the child's
     * working directory, the file, the test-name pattern, and the bail setting.
     */
    private controlRunKey(candidate: LoadFailureCandidate, ctx: MutantRunContext, testNamePattern: string | undefined): string {
        return JSON.stringify([process.cwd(), candidate.path, testNamePattern ?? null, ctx.options.disableBail]);
    }

    /**
     * Count a spawn that had covering tests but no pattern: it runs the whole suite instead of
     * just those tests, because the pattern was too long for argv or because this is the retry
     * of a zero-match pattern. A mutant gets at most one such spawn (the retry never retries),
     * so this counts mutants.
     */
    private countFullSuiteFallback(testNamePattern: string | undefined, coveringTestCount: number): void {
        if(testNamePattern === undefined && coveringTestCount > 0) {
            this.fullSuiteFallbacks++;
        }
    }

    /**
   * The verdict for a mutant run that ran away — it exceeded Stryker's hit limit,
   * or the runner had to kill it — or undefined for a run that ended on its own.
   */
    private classifyRunawayMutantRun(
        result:          BunProcessResult,
        ctx:             MutantRunContext,
        testNamePattern: string | undefined,
        hitLimitToken:   string
    ): MutantRunResult | undefined {
        // Stryker's infinite-loop protection: past its hitLimit the instrumenter throws
        // out of the mutant's loop, and the preload reports the count on stderr. That
        // is conclusive whatever happened next — the error failed a test (which would
        // read as Killed), a test swallowed it (Survived), or the run was killed anyway
        // — so, as in Stryker's own runners, it is scored Timeout with Stryker's reason.
        const hitLimitTimeout = determineHitLimitReached(readReportedHitCount(result.stderr, hitLimitToken), ctx.options.hitLimit);
        if(hitLimitTimeout) {
            return toMutantRunResult(hitLimitTimeout);
        }

        if(!result.timedOut) {
            return undefined;
        }

        // A full-suite FALLBACK run (the covering tests' pattern was too long, or
        // matched nothing and this is the retry) killed at a Stryker-derived limit
        // proves nothing: Stryker sized that budget for the covering tests only, so
        // a merely slow full suite and a hanging mutant look identical. Scoring it
        // Timeout would count it as detected. The runner cannot buy the full suite
        // more time — Stryker's TimeoutDecorator fires at options.timeout no matter
        // what the runner does — so it reports Error (excluded from the score). A
        // maxChildRss kill is evidence of a runaway either way and stays Timeout, as
        // does a kill at bun.timeout, which is documented as a full-suite limit.
        const isFullSuiteFallback = testNamePattern === undefined && ctx.coveringTestCount > 0;
        if(isFullSuiteFallback && ctx.strykerTimeoutMs !== undefined && result.memoryLimitExceeded !== true) {
            return this.buildInconclusiveFallbackTimeout(ctx.options.activeMutant.id, ctx.coveringTestCount, ctx.strykerTimeoutMs);
        }
        this.logger.debug('Mutant run timed out');
        return {
            status: MutantRunStatus.Timeout,
        };
    }

    /**
   * Error result for a full-suite fallback run killed at the limit derived from
   * Stryker's per-mutant timeout — see classifyRunawayMutantRun.
   */
    private buildInconclusiveFallbackTimeout(mutantId: string, coveringTestCount: number, strykerTimeoutMs: number): MutantRunResult {
        const errorMessage = `the full-suite fallback run (used because this mutant's ${coveringTestCount} covering test(s) could not be run by --test-name-pattern) was stopped at the limit derived from Stryker's ${strykerTimeoutMs} ms per-mutant timeout, which Stryker sized for those ${coveringTestCount} covering test(s), not the full suite; a slow full suite and a hanging mutant look the same here, so this is not scored as a Timeout`;
        this.mutantWarnings.warn(MUTANT_WARN_KIND.inconclusiveTimeout, mutantId, 'Mutant %s: inconclusive timeout, scoring as Error rather than Timeout: %s', mutantId, errorMessage);
        return { status: MutantRunStatus.Error, errorMessage };
    }

    /**
   * Build the MutantRunResult for a killed mutant (non-zero exit code).
   * Handles runtime error detection and killedBy resolution.
   */
    private async buildMutantKilledResult(
        result:         { exitCode: number | null, signal?: NodeJS.Signals | null, stdout: string, stderr: string },
        parsed:         Pick<ParsedTestResults, 'tests' | 'failedLines' | 'totalTests' | 'failed' | 'summaryErrors'>,
        localRegistry:  Set<string>,
        /** The test files the run handed bun (undefined: none, bun found them itself); see creditFilesThatFailedToLoad. */
        testFiles:      readonly string[] | undefined,
        mutantId:       string,
        /** Runs one of those files alone with the same mutant, and what the spawn's pattern selects; see creditFilesThatFailedToLoad. */
        loadFailures:   LoadFailureSpawn,
        /** Set for a run that exited 0 before bun's summary: see classifyEarlyCleanExit. */
        earlyExit = false
    ): Promise<MutantRunResult> {
        const rawFailedNames = parsed.tests
            .filter(test => test.status === 'failed')
            .map(test => normalizeTestName(test.name));

        // A child that died from a signal (SIGSEGV, SIGABRT, an external SIGKILL…) proves
        // nothing about the mutant unless the output ALSO shows a failing test that we can
        // attribute: a crash is Killed only with that evidence, otherwise it is an Error
        // naming the signal. This path is only reached for runs the runner did not kill
        // itself — executeMutantRun returns Timeout for result.timedOut first, which also
        // covers the maxChildRss kill — so any signal seen here is the child's own.
        if(result.signal && rawFailedNames.length === 0) {
            return this.buildSignalErrorResult(result, mutantId, `bun test terminated by ${result.signal} before any test reported a failure`);
        }

        // No individual test failed: decide whether bun still reported a failure (Killed)
        // or nothing at all (Error) — see classifyRunWithoutFailedTest.
        if(rawFailedNames.length === 0) {
            const noEvidenceResult = this.classifyRunWithoutFailedTest(result, parsed, mutantId);
            if(noEvidenceResult) {
                return noEvidenceResult;
            }
        }

        const { killedBy, refusal } = await this.killersOf(rawFailedNames, parsed.failedLines, result, testFiles, localRegistry, mutantId, loadFailures);

        // Signal death with failing tests reported, but none attributable: still no evidence the
        // mutant (rather than the crash) caused it. Error, not an unattributable Killed.
        if(result.signal && killedBy.length === 0) {
            return this.buildSignalErrorResult(
                result,
                mutantId,
                `bun test terminated by ${result.signal}; the ${rawFailedNames.length} failing test(s) reported could not be attributed to a known test`
            );
        }

        // The same for an early exit 0: a failing-test line that names no known test (a test can log
        // one itself) is no evidence of a kill, and the run is Error rather than an unattributable Killed.
        if(earlyExit && killedBy.length === 0) {
            return this.buildEarlyExitErrorResult(result, mutantId, `the ${rawFailedNames.length} failing test(s) it reported could not be attributed to a known test`);
        }

        // Genuinely unattributable kill (unparseable Bun output, every failed name
        // dropped as unresolvable by resolveKilledBy, or an error outside any test that
        // creditFilesThatFailedToLoad cannot pin on a file): emit an EMPTY killedBy.
        // Never 'unknown' or a raw name — any value outside the dry-run id space
        // is written verbatim into the incremental report, orphans against the
        // test registry, and permanently prevents reuse of this mutant's verdict.
        // killedBy: [] is type-legal and safe: core remaps [] → [], and the differ
        // simply re-runs this one mutant on incremental passes — same cost as the
        // old fallback, but WARN-visible and without poisoning the report.
        if(killedBy.length === 0) {
            // Stryker disable StringLiteral: diagnostic logging message format strings — not behaviorally tested
            this.mutantWarnings.warn(
                MUTANT_WARN_KIND.noKillerIdentified,
                mutantId,
                'Mutant %s: no killing test identifiable — emitting empty killedBy (%s); '
                + 'this mutant will re-run on every incremental run\n'
                + 'exit=%s\n--- STDOUT (first 600 chars, then bun\'s summary) ---\n%s\n'
                + '--- STDERR (first 600 chars, then bun\'s summary) ---\n%s',
                mutantId,
                refusal,
                String(result.exitCode),
                // Stryker restore StringLiteral
                // Stryker disable next-line MethodExpression,ConditionalExpression,LogicalOperator,StringLiteral: equivalent mutant — the head and '(empty)' are diagnostic only
                headWithSummary(result.stdout, 600) || '(empty)',
                // Stryker disable next-line MethodExpression,ConditionalExpression,LogicalOperator,StringLiteral: equivalent mutant — the head and '(empty)' are diagnostic only
                headWithSummary(result.stderr, 600) || '(empty)'
            );
        }

        return {
            status:         MutantRunStatus.Killed,
            killedBy,
            // Only failed tests carry a failureMessage (the parser collects error lines for nothing else).
            failureMessage: parsed.tests
                .map(test => test.failureMessage)
                .filter((msg): msg is string => !!msg)
                .join('\n\n') || killedFallbackMessage(result, rawFailedNames, killedBy),
            nrOfTests: parsed.totalTests || 1,
        };
    }

    /**
   * Error result for a mutant run whose `bun test` child died from a signal
   * without attributable failing-test evidence — see buildMutantKilledResult.
   * Logged at warn (with the output head, like the unattributable-kill path) so
   * a crashing suite is visible rather than silently scored.
   */
    private buildSignalErrorResult(
        result:       { stdout: string, stderr: string },
        mutantId:     string,
        errorMessage: string
    ): MutantRunResult {
        this.mutantWarnings.warn(
            MUTANT_WARN_KIND.signalError,
            mutantId,
            'Mutant %s: %s — scoring as Error rather than Killed\n'
            + '--- STDOUT (first 600 chars) ---\n%s\n'
            + '--- STDERR (first 600 chars) ---\n%s',
            mutantId,
            errorMessage,
            result.stdout.slice(0, 600) || '(empty)',
            result.stderr.slice(0, 600) || '(empty)'
        );
        return { status: MutantRunStatus.Error, errorMessage };
    }

    /**
   * Classify a non-zero, non-signal, non-timeout mutant run in which no
   * individual test reported a failure. Returns an Error result when there is
   * no evidence the mutant was detected, or null to let the caller score it
   * Killed (no single test failed, so killedBy holds the selected tests of the
   * test files that failed to load when they can be told for certain, and is
   * otherwise empty: see creditFilesThatFailedToLoad).
   *
   * Killed needs evidence that the suite failed, and bun's summary is that
   * evidence: a non-zero ' N fail' (or 'Bailed out after N failures') or
   * ' N error' count. That is exactly what bun prints when a test file cannot
   * load — its import graph throws (TypeError, ReferenceError, …), a source or
   * test file no longer parses, a describe body throws — as an "# Unhandled
   * error between tests" block with no `(fail)` line. Verified on bun 1.4.2: a
   * source module that throws at import gives ' 1 fail' + ' 1 error'; a
   * describe body that throws gives ' 0 fail' + ' 1 error'; under --bail both
   * the throwing import and a source syntax error give 'Bailed out after 1
   * failure'. Stryker's jest and vitest runners score a test file that fails to
   * load as Killed too, and a whole class of mutants (module-level constants,
   * config objects) can only ever be detected this way.
   *
   * Why that is not a false Killed: a load failure in a test FILE and one in a
   * SOURCE file print the same shape, but under mutation only source files are
   * changed, and the dry run — which must pass, and which fails outright on any
   * unattributable fail/error count (see checkDryRunProcessResult and the
   * completeness gate's Signal C) — loaded every one of these files without
   * error. So a load failure seen here was caused by the active mutant. The
   * residual risk is a load failure that depends on which files run together:
   * a targeted run hands bun only the covering tests' files, so a test file
   * that only loads after some other file has run would fail here and not in
   * the dry run. That is a test-isolation defect the same way it is under jest.
   *
   * Error remains for the cases that are no evidence at all: bun's zero-match
   * --test-name-pattern error (a runner pattern gap, not a kill), and a run
   * whose output carries no failure count whatsoever (a missing preload, an
   * unparseable bunfig, a crash that printed no summary). An exit code alone is
   * not evidence that a test caught the mutant.
   */
    private classifyRunWithoutFailedTest(
        result:   { exitCode: number | null, stdout: string, stderr: string },
        parsed:   Pick<ParsedTestResults, 'failed' | 'summaryErrors'>,
        mutantId: string
    ): MutantRunResult | null {
        const stderr = result.stderr;

        // A zero-match --test-name-pattern that reaches here either exhausted
        // mutantRun's one-shot full-suite retry, or never had a Stryker-built
        // pattern to retry (an empty or mismatched covering-test list; -t in
        // bunArgs is rejected at init, so it cannot be the source).
        // Classify distinctly from the generic runtime-error messages below so
        // operators can tell a runner pattern gap apart from a real crash.
        // eslint-disable-next-line @typescript-eslint/prefer-includes -- kept as a RegExp (not includes()) to match the module-level ZERO_MATCH_TEST_PATTERN_RE declaration shared with executeMutantRun's retry gate; behaviorally identical for this literal pattern
        if(ZERO_MATCH_TEST_PATTERN_RE.test(stderr)) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.mutantWarnings.warn(
                MUTANT_WARN_KIND.zeroMatchNoRetry,
                mutantId,
                'Mutant %s: --test-name-pattern matched 0 tests with no covering tests left to retry — not a kill: %s',
                mutantId,
                stderr.slice(0, 200)
            );
            return {
                status:       MutantRunStatus.Error,
                // Stryker disable next-line StringLiteral: diagnostic error message text — behaviorally tested via .toContain, not exact-matched
                errorMessage: `stryker-bun-runner: bun's --test-name-pattern matched 0 tests for this mutant (runner pattern gap or mutant-changed interpolated title — not a kill): ${stderr.slice(0, 500)}`,
            };
        }

        if(parsed.failed > 0 || parsed.summaryErrors > 0) {
            this.logger.debug(
                'Mutant %s: bun reported %d failure(s) and %d error(s) outside any single test (e.g. a test file that failed to load) — scoring Killed',
                mutantId,
                parsed.failed,
                parsed.summaryErrors
            );
            return null;
        }

        const output = (stripAnsi(stderr).trim() || stripAnsi(result.stdout).trim()).slice(0, 500) || '(no output)';
        this.mutantWarnings.warn(
            MUTANT_WARN_KIND.noEvidence,
            mutantId,
            'Mutant %s: bun test exited with code %s but reported no failing test and no fail/error count — scoring as Error rather than Killed: %s',
            mutantId,
            String(result.exitCode),
            output
        );
        return {
            status:       MutantRunStatus.Error,
            errorMessage: `bun test exited with code ${result.exitCode} but reported no failing test and no fail/error count, so there is no evidence a test detected this mutant: ${output}`,
        };
    }

    /**
   * Classify a mutant run that exited 0 without bun's summary.
   *
   * Bun prints its summary (` N pass` … `Ran N tests across M files`) only once
   * every file has run, on every run that gets that far: with every reporter,
   * `onlyFailures`, `--dots`, junit, the AI-agent reporter, and a `-t` pattern
   * (verified on bun 1.4.2). So an exit with code 0 and no summary means the
   * process left early: a test, a hook or a module at load called
   * `process.exit(0)` (bun 1.4.2 then prints nothing more, not even the
   * summary of the tests that already passed), and every selected test after
   * that point never ran. The mutant changed what the suite does, so the run
   * is never Survived. It is scored as the other early terminations are
   * (a non-zero exit with no failing test, a signal death): Killed when a
   * failing test that matches a known test was reported before the exit
   * (without bail, bun still exits 0 after one), and otherwise Error, since
   * no test is known to have failed.
   *
   * The signal is the summary's absence, not its count: a count lower than the
   * selected tests can also come from a mutant that changed a test's title or
   * made a test skip itself, which gets a retry (see missedSelectedTests).
   */
    private async classifyEarlyCleanExit(
        result:         { exitCode: number | null, signal?: NodeJS.Signals | null, stdout: string, stderr: string, outputIncomplete?: true },
        parsed:         Pick<ParsedTestResults, 'tests' | 'failedLines' | 'totalTests' | 'failed' | 'summaryErrors'>,
        localRegistry:  Set<string>,
        testFiles:      readonly string[] | undefined,
        mutantId:       string,
        loadFailures:   LoadFailureSpawn
    ): Promise<MutantRunResult> {
        if(parsed.tests.some(test => test.status === 'failed')) {
            return this.buildMutantKilledResult(result, parsed, localRegistry, testFiles, mutantId, loadFailures, true);
        }
        return this.buildEarlyExitErrorResult(result, mutantId, 'no test reported a failure');
    }

    /**
   * Error result for a run that exited 0 before bun's summary with no
   * attributable failing test — see classifyEarlyCleanExit. It quotes the END
   * of the output (stdout, then stderr), which shows where the exit happened;
   * with passing tests hidden, the start is usually just a file header.
   */
    private buildEarlyExitErrorResult(
        result:   { stdout: string, stderr: string, outputIncomplete?: true },
        mutantId: string,
        evidence: string
    ): MutantRunResult {
        const output = stripAnsi(`${result.stdout}\n${result.stderr}`).trim().slice(-500) || '(no output)';
        const incomplete = result.outputIncomplete
            ? ' (its output was still held open by a process it started, so the summary may also have been cut off)'
            : '';
        const errorMessage = `bun exited 0 before running every selected test: it printed no test summary${incomplete}, so a test, hook or module most likely called process.exit(0) and the tests after it never ran; the mutant changed what the suite does, but ${evidence}: ${output}`;
        this.mutantWarnings.warn(MUTANT_WARN_KIND.earlyExit, mutantId, 'Mutant %s: %s — scoring as Error rather than Survived', mutantId, errorMessage);
        return { status: MutantRunStatus.Error, errorMessage };
    }

    /**
   * Check for dry run process failures (timeout or non-zero exit).
   * Returns a DryRunResult to short-circuit if the process failed, or null to proceed.
   * The child's stderr goes into the message as the diagnostics show it ({@link cleanDiagnosticText}):
   * it can carry an inspector address, the run's secrets, or an import error that holds either.
   */
    private checkDryRunProcessResult(
        result:        { timedOut: boolean, memoryLimitExceeded?: boolean, exitCode: number | null, signal?: NodeJS.Signals | null, stderr: string, spawnError?: string },
        parsed:        { failed: number, summaryErrors: number },
        testHierarchy: TestInfo[],
        secrets:       readonly string[]
    ): DryRunResult | null {
        if(result.timedOut) {
            // A maxChildRss kill also sets timedOut; onMemoryLimitExceeded already warned about it.
            if(result.memoryLimitExceeded !== true) {
                // Stryker disable next-line StringLiteral: logging message only
                this.logger.warn(
                    'Dry run timed out: bun.timeout is %dms, and the dry-run child was killed at its %dms limit (bun.timeout plus the drain-handshake allowance) — raise bun.timeout above your full suite\'s run time',
                    this.timeout,
                    this.timeout + DRAIN_ACK_ABSOLUTE_CEILING_MS
                );
            }
            return { status: DryRunStatus.Timeout };
        }
        // A child 'error' event (exitCode and signal both null): name the spawn error rather
        // than "exit code null". Status semantics unchanged — still an Error.
        if(result.spawnError !== undefined) {
            return {
                status:       DryRunStatus.Error,
                errorMessage: `${formatSpawnErrorMessage(result.spawnError)}\n${cleanDiagnosticText(result.stderr, secrets)}`,
            };
        }
        // Non-zero exit with 0 parsed failures means the process itself failed
        // (e.g. misconfiguration, missing module) rather than a test failure —
        // surface as a process-level Error so Stryker can report it clearly.
        // Non-zero exit WITH parsed failures means real tests failed; fall through
        // so the caller can build a Complete result with the failed test details.
        if(result.exitCode !== 0 && parsed.failed === 0) {
            // Structured data first: it's built from inspector data that survives even
            // when bun's own stdout/stderr recap is truncated or missing (the incident
            // this addresses), so it goes ahead of the raw stderr that may be useless.
            const failureDetails = this.formatInspectorFailureDetails(testHierarchy);
            // bun counts some errors raised outside any test as errors and not as failures: a describe
            // body that throws and, since bun 1.5, a promise rejected while a file loads. The process
            // itself ran to its summary, so the completeness gate reports them, with their blocks.
            if(parsed.summaryErrors > 0 && !result.signal && failureDetails === '') {
                return null;
            }
            // A signal death has exitCode null; name the signal rather than "exit code null".
            // Status semantics are unchanged: still an Error (a dry run with no parsed
            // failures has no kill to score, so there is no Killed/Error policy question here).
            const messageParts = [result.signal
                ? `Bun test process terminated by signal ${result.signal}`
                : `Bun test process failed with exit code ${result.exitCode}`];
            if(failureDetails) {
                messageParts.push(failureDetails);
            }
            messageParts.push(cleanDiagnosticText(result.stderr, secrets));
            return {
                status:       DryRunStatus.Error,
                errorMessage: messageParts.join('\n'),
            };
        }
        return null;
    }

    /**
   * Build a structured summary of failed tests observed via the inspector, for
   * inclusion in checkDryRunProcessResult's error message. Bun's own stdout/stderr
   * recap can be truncated or entirely empty on process failure, so this pulls
   * failure detail straight from the inspector's TestReporter data instead —
   * the same data buildTestsFromInspector would otherwise turn into per-test
   * results, had the process not short-circuited into the error branch first.
   *
   * Returns '' when there are no failed tests in the hierarchy so callers can
   * keep the plain exit-code+stderr message unchanged in that case. Only
   * type === 'test' entries are considered — describe blocks can also carry
   * status 'fail' (propagated from a failing child) and must not masquerade
   * as failed tests here.
   */
    private formatInspectorFailureDetails(testHierarchy: TestInfo[]): string {
        const failedTests = testHierarchy.filter(t => t.type === 'test' && t.status === 'fail');
        if(failedTests.length === 0) {
            return '';
        }

        const listed = failedTests.slice(0, MAX_DRY_RUN_FAILURE_TESTS_LISTED);
        const lines = listed.map((t) => {
            // Stryker disable next-line ConditionalExpression,LogicalOperator,StringLiteral: fallback message text has no behavioral impact
            const message = t.error?.message ?? 'no error message captured';
            let line = `  - ${t.fullName}: ${message}`;
            if(t.error?.stack) {
                const indentedStack = t.error.stack.split('\n').map(stackLine => `    ${stackLine}`).join('\n');
                line += `\n${indentedStack}`;
            }
            return line;
        });

        const remaining = failedTests.length - listed.length;
        if(remaining > 0) {
            lines.push(`  ...and ${remaining} more`);
        }

        // Stryker disable next-line StringLiteral: diagnostic header text has no behavioral impact
        return `${failedTests.length} test(s) reported failed via Bun's inspector (stdout/stderr recap may be truncated or missing):\n${lines.join('\n')}`;
    }

    /**
   * Diagnostic-only check for the Complete dry-run path: bun's console recap
   * reported a failed count (a non-zero exit always comes with one by this point) but nothing in the
   * built test results identifies which test failed. This is the observed
   * incident fingerprint — bun prints e.g. "1 tests failed:" with an empty
   * recap, the inspector shows no TestStatus.Failed entry, and nothing points
   * at a culprit. An unhandled error firing between tests (e.g. a rejected
   * fire-and-forget promise) rather than inside any single test body is a
   * likely cause. Logs a warning only; this check itself never alters test
   * statuses, ids, coverage, or the returned DryRunResult — contrast with
   * buildFailureMessage above, which (elsewhere in this same dry-run path)
   * DOES intentionally change a failed test's failureMessage content.
   */
    private warnOnUnidentifiedDryRunFailure(
        result: { exitCode: number | null, stderr: string },
        parsed: { failed: number },
        tests:  readonly RunnerTestResult[]
    ): void {
        // Only `parsed.failed` is tested, not the exit code: this runs only after
        // checkDryRunProcessResult, which already returned an Error for any non-zero exit with
        // zero parsed failures, so a non-zero exit reaching here implies parsed.failed > 0.
        if(parsed.failed > 0 && !tests.some(t => t.status === TestStatus.Failed)) {
            // Stryker disable next-line StringLiteral: diagnostic logging message only
            this.logger.warn(
                'Bun exited with code %s and its console output reported %d failed test(s), '
                + 'but no failing test could be identified from inspector or console data. '
                + 'An unhandled error firing between tests (e.g. a rejected fire-and-forget '
                + 'promise) is a likely cause. Last 500 chars of stderr:\n%s',
                String(result.exitCode),
                parsed.failed,
                result.stderr.slice(-500)
            );
        }
    }

    /**
   * The last line of a completeness error, about bun's complete output: without a bun.dryRunOutputFile
   * option, which option to set; with one, the file it was written to (absolute, control characters
   * escaped) or in one line why it could not be written (see src/utils/dry-run-output-log.ts). The file
   * is resolved against the directory Stryker was started in (src/utils/project-dir.ts), and the child's
   * working directory is the one captured at spawn: the sandbox may be gone by now.
   *
   * Never throws or rejects, whatever fails inside it: it is optional, and must not hide or replace the
   * completeness error it accompanies.
   */
    private async saveFailedDryRunOutput(
        result:    { exitCode: number | null, signal?: NodeJS.Signals | null, stdout: string, stderr: string, outputIncomplete?: true },
        spawnInfo: SpawnInfo
    ): Promise<string> {
        const secrets = [spawnInfo.syncToken];
        const couldNotSave = (reason: string): string => `Full output of the bun test process could not be saved: ${escapeControlCharacters(redactSecrets(reason, secrets))}.`;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            if(this.dryRunOutputFile === undefined) {
                return OUTPUT_FILE_HINT;
            }
            // The save is optional, and must not be able to push the dry run past Stryker's timeout, which would turn
            // this error into a Timeout: it gets SAVE_TIME_LIMIT_MS, then the error goes out without it. The abandoned
            // save is told to stop (it removes its temporary file instead of replacing the target), and its promise
            // is subscribed to by the race, so a rejection of it later is handled.
            const abandon = new AbortController();
            const expired = new Promise<'expired'>((resolve) => {
                timer = setTimeout(() => {
                    abandon.abort();
                    resolve('expired');
                }, SAVE_TIME_LIMIT_MS);
            });
            const saved = await Promise.race([
                saveDryRunOutput(resolveAgainstProject(this.dryRunOutputFile), {
                    stdout:           result.stdout,
                    stderr:           result.stderr,
                    command:          spawnInfo.command,
                    cwd:              spawnInfo.cwd,
                    bunVersion:       this.bunVersion,
                    exitCode:         result.exitCode,
                    signal:           result.signal,
                    outputIncomplete: result.outputIncomplete === true,
                    secrets,
                }, { signal: abandon.signal }),
                expired,
            ]);
            if(saved === 'expired') {
                return couldNotSave(`saving took longer than ${SAVE_TIME_LIMIT_MS / 1000} seconds`);
            }
            return 'path' in saved
                ? `Full output of the bun test process was saved to ${escapeControlCharacters(redactSecrets(saved.path, secrets))}.`
                : couldNotSave(saved.error);
        } catch (error) {
            return couldNotSave(errorText(error).replaceAll(/\s+/g, ' ').trim());
        } finally {
            clearTimeout(timer);
        }
    }

    /**
   * Dry-run data-completeness gate.
   *
   * A dry run may only be reported Complete when every test bun ran, and every
   * per-test coverage key the preload recorded, is accounted for: bun's console
   * summary, the inspector's TestReporter events and the coverage keys must
   * agree EXACTLY (see src/dry-run-completeness.ts for each comparison and the
   * bun behaviour it accounts for). Any unexplained difference fails the dry
   * run (DryRunStatus.Error) with a message naming what was lost, the counts
   * and the likely cause: a Complete run built on lost or merged data would
   * hand Stryker coverage that is silently missing or credited to the wrong
   * tests, and loud failure is preferred to that.
   *
   * ONLY evaluated when the run otherwise looks GREEN (zero Failed entries in
   * the already-built `tests`): an already-failing dry run is handled by
   * {@link checkDryRunProcessResult} / {@link warnOnUnidentifiedDryRunFailure},
   * and Stryker stops on its failed tests anyway. That also keeps out hook
   * failures, which bun counts as failures with no inspector events.
   *
   * Besides the data-loss checks, it fails when bun's summary counts failing
   * tests but none of them could be attributed to a test, or counts only errors
   * raised outside any test (Signal C, below).
   *
   * `wasClosedUnexpectedly` is NEVER a trigger: bun closes the inspector socket
   * a few ms after the drain acknowledgment on healthy runs. It is added to the
   * message only as context once the gate has already fired.
   *
   * Computed once, here: the reasons the gate fails the run (empty when it does not), so that
   * the caller saves bun's output and builds the message ({@link completenessError}) only
   * for a run that fails, and a healthy one pays nothing for either.
   *
   * @returns The reasons the dry run fails, one sentence each; none when it does not.
   */
    private findCompletenessProblems(
        facts:                  DryRunCompletenessFacts,
        summary:                { readonly failed: number, readonly errors: number },
        tests:                  readonly Pick<RunnerTestResult, 'status'>[],
        stderr:                 string,
        eagerModules:           readonly string[],
        secrets:                readonly string[] = []
    ): string[] {
        // Stryker disable next-line MethodExpression,EqualityOperator: equivalent — .some() vs .find()!==undefined would produce the same boolean; the guard itself (skip the gate when any built test already Failed) is covered by 'gate does not evaluate when built tests contain failures'
        if(tests.some(t => t.status === TestStatus.Failed)) {
            return [];
        }

        const reasons = findDryRunDataLoss(facts);

        // Signal C (unattributable failures): bun's own summary reported failing
        // test(s), yet not one of them survives into `tests` as Failed. The gate's
        // precondition above already returned when any failure WAS identified, so
        // reaching here with a failure count means the count and the per-test data
        // flatly disagree. An error count alone is the same: bun fails the run for it.
        // Proceeding would report a dry run as Complete while silently dropping every
        // failure it contains — a suite with an unloadable spec file then scores 100%.
        if(summary.failed > 0 || summary.errors > 0) {
            // Stderr is included here rather than left to warnOnUnidentifiedDryRunFailure:
            // that warn is deliberately skipped once the gate fires (see its 'does not
            // double-message' test), and for this signal stderr is the one datum that
            // names the cause. Bun prints errors raised outside any test as "Unhandled
            // error between tests" blocks at the TOP of stderr, far from the tail, so the
            // blocks come first; the tail is only the fallback when there are none (e.g.
            // an unresolvable import in a spec file).
            const unattributed = summary.failed > 0
                ? `bun's console summary reported ${summary.failed} failing test(s), but none of them could be attributed to an individual test`
                : `bun's console summary reported ${summary.errors} error(s) raised outside any test`;
            const unhandled = describeUnhandledErrors(stderr, eagerModules, secrets);
            if(unhandled === undefined) {
                reasons.push(
                    `${unattributed} — a whole spec file that fails to load (e.g. an unresolvable import) can produce this shape, `
                    + 'but no "Unhandled error between tests" block was found in bun\'s stderr to say what happened. '
                    + `Last 500 chars of stderr:\n${cleanDiagnosticText(stderr, secrets).slice(-500)}`
                );
            } else {
                reasons.push(`${unattributed}. ${unhandled}`);
            }
        }

        return reasons;
    }

    /**
   * The Error result for a failed completeness gate: `reasons` (from {@link findCompletenessProblems}), the
   * inspector's unexpected close as context, the advice, and last, on a line of its own, `outputLine`
   * (where bun's complete output was saved, or why it was not, or which option saves it). Logged
   * through logger.error as well.
   */
    private completenessError(
        problems:              readonly string[],
        wasClosedUnexpectedly: boolean,
        closeInfo:             InspectorCloseInfo,
        outputLine:            string
    ): DryRunResult {
        const reasons = [...problems];
        if(wasClosedUnexpectedly) {
            // closeInfo.code is undefined whenever the close event itself never carried a code
            // (e.g. the mock/test path, or a WebSocket implementation that omits it) — distinct
            // from a genuinely captured code (including 0), so this checks presence, not truthiness.
            const closeDetail = closeInfo.code === undefined
                ? 'close code/reason not captured'
                : `close code=${closeInfo.code} reason=${JSON.stringify(closeInfo.reason ?? '')} wasClean=${String(closeInfo.wasClean)}, ${String(closeInfo.msFromLastFrameToClose)}ms after the last received frame`;
            reasons.push(`the inspector WebSocket also closed unexpectedly (${closeDetail}), which is routine on its own and listed only as context`);
        }

        // A reason may end with its own full stop (a sentence of advice): never let one meet the "; " after it or the ". " below.
        const joined = reasons.map((reason, position) => (position < reasons.length - 1 && reason.endsWith('.') ? reason.slice(0, -1) : reason)).join('; ');
        const errorMessage
            = 'stryker-bun-runner: dry run data-completeness check failed — '
              + `${joined}${joined.endsWith('.') ? '' : '.'} Completing this dry run would hand Stryker test results or coverage that are silently `
              + 'missing or credited to the wrong tests, so it is reported as an error instead, and the test registry has NOT '
              + 'been persisted. If a cause named above is in your test suite, fix it there; otherwise re-run the dry run, and '
              + 'if this recurs, please report it at https://github.com/hughescr/stryker-bun-runner/issues with this message, '
              + `your bun version and a debug log (logLevel: 'debug').\n${outputLine}`;

        // Stryker disable next-line StringLiteral: logging message only
        this.logger.error('%s', errorMessage);

        return {
            status: DryRunStatus.Error,
            errorMessage,
        };
    }

    /**
   * Collect coverage from the coverage file and remap counter-based IDs to
   * full test names using the inspector's execution order.
   *
   * Also collects any cross-test async coverage-bleed observations recorded
   * by the preload (see {@link emitCoverageBleedWarnings}) and warns about
   * them, except with coverageAnalysis 'all' and 'off', which hand Stryker no per-test
   * attribution for a bleed to get wrong ('off' records no hit at all). This method's sole call site is dryRun,
   * so bleed detection is dry-run-only by construction — mutant runs never reach this code.
   */
    private async collectAndRemapCoverage(
        coverageFile:     string | undefined,
        testHierarchy:    TestInfo[],
        executionOrder:   number[],
        coverageAnalysis: CoverageAnalysis | undefined,
        profile?:         RunProfile
    ): Promise<{
        coverage:                 MutantCoverage | undefined
        inspectorIdToProjectFile: Map<number, string>
        coverageKeys:             CoverageKeyCounts | undefined
        /** Which test files' tests executed which mutants (see TestFileCoverage); undefined without per-test coverage. */
        testFileCoverage?:        TestFileCoverage
        /** The coverage as the preload recorded it, keyed by coverage key; undefined without coverage. */
        rawCoverage?:             MutantCoverage
        /** Coverage key → test name (see mapCoverageToInspectorIds); empty without coverage. */
        counterKeyToTestName:     Map<string, string>
    }> {
        const testMap = new Map(testHierarchy.map(t => [t.id, t]));

        // A wholly-absent coverage file (no path configured, or the child crashed before
        // its afterAll write) has no keys for the completeness gate to count, so
        // coverageKeys is undefined. It is judged separately, by checkCoverageData: Stryker
        // would otherwise silently run the full suite for every mutant.
        if(!coverageFile) {
            return { coverage: undefined, inspectorIdToProjectFile: new Map(), coverageKeys: undefined, counterKeyToTestName: new Map() };
        }
        // Read coverage and lateHits together, before cleanup deletes the file. Called
        // together, the two share one read and parse of the file (see collectLateHits).
        const [rawCoverage, lateHits] = await Promise.all([
            collectCoverage(coverageFile, this.logger),
            collectLateHits(coverageFile, this.logger),
        ]);
        profile?.at('coverageRead');
        await cleanupCoverageFile(coverageFile);
        if(!rawCoverage) {
            return { coverage: undefined, inspectorIdToProjectFile: new Map(), coverageKeys: undefined, counterKeyToTestName: new Map() };
        }

        // From the raw keys, before mapping: they name each test's file, and still hold the
        // per-test hits of static mutants that the mapped coverage strips.
        const testFileCoverage = TestFileCoverage.fromPerTest(rawCoverage.perTest);

        // Map coverage counter keys to full test names and extract the inspector-ID → project-file
        // mapping in a single pass. The new file-prefixed format ("relativeFile@@test-N") produces
        // a populated inspectorIdToProjectFile; legacy keys ("test-N") and unknown formats return
        // an empty map so the runner falls back to testInfo.url-based naming.
        const { coverage, inspectorIdToProjectFile, counterKeyToTestName, rawKeyCount, orphanedKeyCount } = mapCoverageToInspectorIds(rawCoverage, executionOrder, testMap, this.logger);

        // No length guard: with no lateHits, emitCoverageBleedWarnings logs nothing.
        if(coverageAnalysis !== 'all' && coverageAnalysis !== 'off') {
            this.emitCoverageBleedWarnings(lateHits, counterKeyToTestName);
        }

        return {
            coverage,
            inspectorIdToProjectFile,
            coverageKeys: { keyCount: rawKeyCount, unmatchedKeyCount: orphanedKeyCount },
            testFileCoverage,
            rawCoverage,
            counterKeyToTestName,
        };
    }

    /**
   * Warn about cross-test async coverage bleed: mutant coverage that was
   * recorded in the gap between one test's afterEach and the next test's
   * beforeEach, most likely because a fire-and-forget promise chain from the
   * ended test kept running past the test boundary.
   *
   * Diagnostic only: never alters dryRun/mutantRun results or coverage
   * attribution (stabilizeCoverage's "static wins" rule already governs
   * attribution independently of this warning).
   *
   * A known benign trigger this deliberately does NOT try to suppress: a
   * same-file describe-level beforeAll running in the gap looks identical to
   * genuine bleed from this vantage point (both execute while
   * currentTestId is undefined, between two tests). Filtering it out would
   * require tracking beforeAll boundaries explicitly, which is out of scope
   * here — the warning text calls the false-positive out instead.
   *
   * Capped at {@link MAX_COVERAGE_BLEED_WARNINGS} individual warnings, plus a
   * final summary line for the rest, so a suite with many leaking tests
   * doesn't flood the log.
   */
    private emitCoverageBleedWarnings(lateHits: LateHitEntry[], counterKeyToTestName: Map<string, string>): void {
        const listed = lateHits.slice(0, MAX_COVERAGE_BLEED_WARNINGS);
        for(const { testId, mutantIds } of listed) {
            const testName = counterKeyToTestName.get(testId) ?? testId;
            // Stryker disable next-line StringLiteral: diagnostic warning text has no behavioral impact
            this.logger.warn(
                'mutant coverage was recorded between tests, after \'%s\' completed — likely fire-and-forget async work '
                + 'leaking past the test boundary (or beforeAll/fixture code running between tests); attribution for %d '
                + 'mutant(s) may be wrong (mutant IDs: %s)',
                testName,
                mutantIds.length,
                mutantIds.join(', ')
            );
        }

        const remaining = lateHits.length - listed.length;
        if(remaining > 0) {
            // Stryker disable next-line StringLiteral: diagnostic warning text has no behavioral impact
            this.logger.warn('...and %d more coverage-bleed warning(s) suppressed', remaining);
        }
    }

    /**
     * Whether fewer tests ran than a targeted run selects: then a selected test's name is not the one
     * it had in the dry run (the mutant changed its title), so it did not run, and the run says nothing
     * about it. The tests selected are the covering tests and those of the run's files with the same name.
     * Only passed tests are counted: bun counts a skipped test that has a selected test's name too, but the
     * dry run knows none that is skipped. So a mutant that skips a covering test gets the full suite as well.
     * A count cannot show a missing test when the mutant also makes another test of a selected name run
     * (one that the dry run skipped, say).
     * Warns when it is so: the caller retries.
     */
    private missedSelectedTests(testNamePattern: string | undefined, parsed: ParsedTestResults, ctx: MutantRunContext, testFiles: readonly string[] | undefined, coveringTestFiles: readonly string[] | undefined): boolean {
        if(testNamePattern === undefined) {
            return false;
        }
        const covering = ctx.localRegistry;
        const nameIndex = this.testNameIndex ?? new Map<string, string>();
        const names = new Set([...covering].map(id => nameIndex.get(id)));
        // Without a file list (it can be too long to pass on) bun runs the tests of every file it finds.
        const files = testFiles && coveringTestFiles && new Set(coveringTestFiles.map(file => normalizeTestFilePath(file)));
        let selected = covering.size;
        for(const [id, name] of nameIndex) {
            if(names.has(name) && !covering.has(id) && (files?.has(id.split(TEST_ID_FILE_SEPARATOR, 1)[0]) ?? true)) {
                selected++;
            }
        }
        if(parsed.summaryPassed >= selected) {
            return false;
        }
        const mutantId = ctx.options.activeMutant.id;
        // Stryker disable next-line StringLiteral: diagnostic logging message
        this.mutantWarnings.warn(MUTANT_WARN_KIND.partialMatchRetry, mutantId, 'Mutant %s: fewer tests ran than --test-name-pattern selects — usually a mutant that changed a test title; retrying once with the full suite', mutantId);
        return true;
    }

    /**
   * The dry-run tests that a run's failing tests' lines name (see testsPrintedAs): of several tests
   * with the very same name the covering ones, or all of them when none is covering.
   *
   * A line that names no test for certain is DROPPED with a single WARN — never
   * emitted raw. Every entry in a Killed result's killedBy must be exactly a
   * dry-run TestResult.id: Stryker core's remapTestId (`id => testIdMap.get(id)
   * ?? id`) writes anything else verbatim into the incremental report, where it
   * orphans against the test registry and the differ silently re-runs the mutant
   * on every incremental pass, forever (and the next accumulation pass launders
   * the orphan into an empty killedBy). Dropping instead degrades that one
   * mutant to correct-but-non-reusable — same re-run cost, but loudly visible
   * and never poisonous. No guessed recovery is attempted: bare console names
   * can collide across files, and --test-name-pattern leakage (see mutantRun)
   * means the killer may not even be a testFilter member, so any inference
   * risks crediting the wrong test and enabling stale cache reuse.
   */
    private resolveKilledBy(failedLines: readonly string[], localRegistry: ReadonlySet<string>, mutantId: string): string[] {
        // Without a registry the covering tests are the only ones known.
        const printedTests = this.printedTests ?? buildPrintedTestIndex(localRegistry, new Map());
        const killedBy = new Set<string>();
        const unresolved = new Set<string>();
        for(const line of failedLines) {
            const ids = testsPrintedAs(line, printedTests);
            const covering = ids.filter(id => localRegistry.has(id));
            for(const id of covering.length > 0 ? covering : ids) {
                killedBy.add(id);
            }
            if(ids.length === 0) {
                unresolved.add(normalizeTestName(line.replace(RESULT_TIMING_RE, '')));
            }
        }
        this.warnUnresolvedKilledBy(unresolved, mutantId);
        return [...killedBy];
    }

    /**
   * A Killed run's killedBy: its failing tests (see resolveKilledBy), or, when no
   * test failed (a non-zero exit with a fail or error count: see
   * classifyRunWithoutFailedTest), the tests of the test files bun reported
   * failing to load, when they can be told (see creditFilesThatFailedToLoad).
   * When killedBy is empty, `refusal` says why.
   */
    private async killersOf(
        rawFailedNames: string[],
        failedLines:    readonly string[],
        result:         { stdout: string, stderr: string },
        testFiles:      readonly string[] | undefined,
        localRegistry:  Set<string>,
        mutantId:       string,
        loadFailures:   LoadFailureSpawn
    ): Promise<Killers> {
        if(rawFailedNames.length === 0) {
            return this.creditFilesThatFailedToLoad(result, testFiles, localRegistry, mutantId, loadFailures);
        }
        return {
            killedBy: this.resolveKilledBy(failedLines, localRegistry, mutantId),
            refusal:  `none of the ${rawFailedNames.length} failing test name(s) matched a dry-run test id for certain`,
        };
    }

    /**
   * killedBy for a run in which no test failed but bun reported a failure (see
   * classifyRunWithoutFailedTest): the selected tests of each test file that bun
   * printed an "Unhandled error between tests" block right below the header of,
   * when bun's summary shows that no test ran at all (see creditLoadFailures for
   * every condition). The file is the header's, not a stack frame's: a load
   * failure's frames name the module that threw. The header must name exactly one
   * of the files this spawn handed bun (`testFiles`), so a file outside the run (a
   * file Stryker's testFiles option left out, say) is never credited, and a spawn
   * that handed bun no list credits nothing.
   *
   * When the summary is all that refused that credit (other tests may have run
   * beside the blocks: another file's passing tests, or the whole suite without
   * bail), each such file with selected tests, up to MAX_SOLO_CONFIRMATIONS, is
   * run alone with the same mutant (runAlone, one child at a time, within the
   * mutant run's deadline), and a file is credited only when its run alone shows
   * the same evidence (its own block, and no test that ran: see judgeSoloRun) and
   * its control run alone with no mutant shows it loading (see judgeControlRun).
   * A run with no blocks, no file list or no index, or whose blocks' files have no
   * selected test, spawns nothing more, nor does a credit given directly.
   *
   * Selected means the mutant's covering tests when it has any (localRegistry),
   * also on a full-suite fallback: that run loaded more files than Stryker planned
   * for, and crediting only the planned tests keeps killedBy within the covering
   * set. Without covering tests (a static mutant, coverageAnalysis 'off' or 'all',
   * a run of Stryker's testFiles) every test of the file that ran in the dry run is
   * selected. Either way, when the spawn had a --test-name-pattern, only the tests
   * that pattern certainly selects (loadFailures.selects): a covering test it left
   * out did not run, so it caught nothing. This holds for the direct credit and for
   * the credit after a run alone (which has the same pattern) alike.
   *
   * Every id comes from testIdsByFile, so each is a dry-run TestResult.id (see
   * resolveKilledBy for why nothing else may be). When nothing is credited the
   * caller warns as for any other unattributable kill, with the refusal.
   */
    private async creditFilesThatFailedToLoad(
        result:        { stdout: string, stderr: string },
        testFiles:     readonly string[] | undefined,
        localRegistry: ReadonlySet<string>,
        mutantId:      string,
        loadFailures:  LoadFailureSpawn
    ): Promise<Killers> {
        const direct = creditLoadFailures({
            stdout:   result.stdout,
            stderr:   result.stderr,
            testFiles,
            cwd:      process.cwd(),
            byFile:   this.testIdsByFile,
            covering: localRegistry,
            selects:  loadFailures.selects,
        });
        if(direct.refusal === undefined) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Mutant %s: no test ran, and %d test file(s) failed to load (%s); killedBy holds their %d selected test(s)', mutantId, direct.files.length, direct.files.join(', '), direct.killedBy.length);
            return direct;
        }
        return direct.confirm === undefined ? direct : this.confirmAlone(direct.refusal, direct.confirm, loadFailures.runAlone, mutantId);
    }

    /**
     * Run each candidate of `confirmation` alone, one child at a time, and credit the ones whose
     * run alone confirms that they failed to load (see creditFromSoloRuns). A run alone that throws
     * or rejects (its spawn, say) confirms nothing, and the mutant run's own result stands. Once
     * dispose() has begun, no further candidate is run and nothing is credited from this path
     * (see creditAfterDisposal).
     */
    private async confirmAlone(refusal: string, confirmation: SoloConfirmation, runAlone: RunFileAlone, mutantId: string): Promise<LoadFailureCredit> {
        const results: SoloResult[] = [];
        for(const candidate of confirmation.candidates) {
            if(this.disposing) {
                break;
            }
            let verdict: SoloVerdict;
            try {
                // One child at a time, as every spawn of a mutant run: they share its deadline and the machine's memory.
                // eslint-disable-next-line no-await-in-loop -- one at a time (see above)
                verdict = await runAlone(candidate);
            } catch (error) {
                verdict = soloNotRun(`starting it or waiting for it failed (${errorText(error)})`);
            }
            results.push({ candidate, verdict });
        }
        if(this.disposing) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Mutant %s: the runner is being disposed, so no file re-run alone is credited', mutantId);
            return creditAfterDisposal(refusal);
        }
        const credit = creditFromSoloRuns(refusal, confirmation, results);
        if(credit.refusal === undefined) {
            // Stryker disable next-line StringLiteral: diagnostic logging message
            this.logger.debug('Mutant %s: other tests may have run, and %d test file(s) failed to load with no test run when re-run alone (%s); killedBy holds their %d selected test(s)%s', mutantId, credit.files.length, credit.files.join(', '), credit.killedBy.length, beyondCapText(confirmation));
        }
        return credit;
    }

    /**
   * WARN about failed test names that could not be resolved to dry-run test
   * ids (and are therefore dropped from killedBy by resolveKilledBy). WARN,
   * not debug — the old debug-level log is why the resulting cache poisoning
   * was invisible in CI. No-op when everything resolved.
   */
    private warnUnresolvedKilledBy(unresolved: ReadonlySet<string>, mutantId: string): void {
        if(unresolved.size === 0) {
            return;
        }
        const sample = [...unresolved];
        this.mutantWarnings.warn(
            MUTANT_WARN_KIND.unresolvedKilledBy,
            mutantId,
            'Mutant %s: %d failed test name(s) could not be resolved to dry-run test ids and will not be recorded in killedBy — this mutant\'s Killed verdict will not be reusable from the incremental cache: %s%s',
            mutantId,
            unresolved.size,
            sample.slice(0, 5).join(', '),
            sample.length > 5 ? ', …' : ''
        );
    }

    /**
     * Log the one-line end summary (at info): this worker's mutant runs by outcome and how many
     * of them ran the full suite as a fallback. Nothing is logged for a worker that ran no
     * mutant, and the tallies restart afterwards so a second dispose() does not repeat the line.
     */
    private logMutantRunSummary(): void {
        const counts = this.mutantRunsByStatus;
        const total = counts.killed + counts.survived + counts.timeout + counts.error;
        if(total === 0) {
            return;
        }
        this.logger.info(
            'Mutant runs on this worker: %d (killed %d, survived %d, timeout %d, error %d); full-suite fallbacks: %d',
            total,
            counts.killed,
            counts.survived,
            counts.timeout,
            counts.error,
            this.fullSuiteFallbacks
        );
        this.mutantRunsByStatus = emptyMutantRunCounts();
        this.fullSuiteFallbacks = 0;
    }

    /**
     * Append the worker's profile summary, if profiling. Profiling is diagnostic
     * only: a summary that throws is warned about, never allowed to stop
     * dispose() from stopping the child and cleaning up.
     */
    private writeProfileSummary(): void {
        try {
            this.profiler?.writeSummary();
        } catch (error) {
            this.logger.warn('Could not write the run profile\'s summary: %s', error instanceof Error ? error.message : String(error));
        }
    }

    /**
     * Cleanup resources
     *
     * Removes only this worker's own files. The registry, and so the run's private
     * temp directory holding it, is deliberately left in place: Stryker gives a
     * worker no signal that it is the last one, and maxTestRunnerReuse, timeouts
     * and crash recovery dispose (and kill) a worker before forking the fresh
     * process that replaces it, which must still find the registry (with
     * concurrency 1 no worker is alive in between, so a "last one out" check would
     * delete it from under its successor). The run's Stryker main process removes
     * the directory when it exits (removeRunTempDirsOnExit, src/index.ts).
     */
    public async dispose(): Promise<void> {
        // Stryker disable next-line StringLiteral: logging message only
        this.logger.debug('Disposing BunTestRunner');
        // Before anything else: a mutant run still confirming a load failure starts no further run alone.
        this.disposing = true;

        // Summaries first: a cleanup failure below must not swallow them.
        this.logMutantRunSummary();
        this.mutantWarnings.flush();
        this.writeProfileSummary();

        // If a dryRun/mutantRun child is still in flight when Stryker disposes
        // this runner (e.g. a hung worker being torn down), kill it rather than
        // leaving it orphaned. runBunTests' SIGTERM→SIGKILL escalation applies
        // the same as any other abort path.
        if(this.currentAbortController) {
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Aborting in-flight bun test child during dispose');
            this.currentAbortController.abort();
            this.currentAbortController = undefined;
        }

        // Clean up preload script
        if(this.preloadScriptPath) {
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Cleaning up preload script: %s', this.preloadScriptPath);
            await cleanupPreloadScript(this.preloadScriptPath);
        }

        // Clean up coverage file if it still exists
        if(this.coverageFilePath) {
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Cleaning up coverage file: %s', this.coverageFilePath);
            await cleanupCoverageFile(this.coverageFilePath);
        }

        // Clean up sanitized bunfig
        if(this.sanitizedBunfigPath) {
            // Stryker disable next-line StringLiteral: logging message only
            this.logger.debug('Cleaning up sanitized bunfig: %s', this.sanitizedBunfigPath);
            await cleanupSanitizedBunfig(this.sanitizedBunfigPath);
        }

        // Registry tmp file from atomic-write path; normal runs rename it away,
        // but crashes between writeFile and rename can leave it behind.
        if(this.lastRegistryTmpPath) {
            try {
                await fsPromises.unlink(this.lastRegistryTmpPath);
            } catch (err) {
                if((err as NodeJS.ErrnoException).code !== 'ENOENT') {
                    this.logger.debug('Failed to clean registry tmp file: %s', err instanceof Error ? err.message : String(err));
                }
            }
        }
    }
}
