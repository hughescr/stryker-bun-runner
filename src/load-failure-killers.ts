/**
 * killedBy for a mutant run in which no test failed, but bun reported an error outside any test and
 * a fail or error count (see BunTestRunner.classifyRunWithoutFailedTest): which dry-run tests, if
 * any, can be named as having caught the mutant.
 *
 * Every id in killedBy must be a dry-run TestResult.id, and a wrong one is worse than none: on an
 * incremental run Stryker reuses a Killed result while at least one of its killing tests is
 * unchanged. So a test file is credited only when all of these hold, and otherwise nothing is:
 *
 * - The block was printed right below the header of exactly one file this run handed bun
 *   ({@link runFileResolver}, {@link blockHeaderFiles}), and nothing since the block before it
 *   makes that uncertain.
 * - That file is the only file of the run the dry run names by that key, and the dry run indexed
 *   its tests (see {@link indexTestIdsByFile}), of which at least one is selected: covering, and
 *   certainly selected by the run's --test-name-pattern when it had one.
 * - No test ran ({@link noTestRan}): in the whole run, or else in a run of that file alone with
 *   the same mutant ({@link judgeSoloRun}), which the runner makes only when the whole run's
 *   summary is all that refused the credit, and then only when a control run of the file alone
 *   with no mutant shows that it loads ({@link judgeControlRun}). Mutant runs hide passing tests
 *   (onlyFailures), so nothing in the output says which file a passing test belonged to; bun's
 *   summary counts are the only evidence, and they are for the whole run. An
 *   `# Unhandled error between tests` block is not by itself evidence that a file failed to load:
 *   a describe body that throws beside a test that passes, or a rejection left behind by an
 *   afterAll hook, prints the same block, and an asynchronous error that an earlier file started
 *   can be raised while the next file loads, which prints it under the next file's header. Run
 *   alone, the file can show neither another file's passing tests nor another file's errors, so
 *   its block and a summary that counts no test that ran are its own. A file can still fail to
 *   load alone for a reason of its own (it depends on setup an earlier file of the suite does);
 *   when it loads alone without the mutant, the mutant is what stopped it.
 *
 * One case these do not catch, and that is accepted: in a run in which no test ran at all, an
 * asynchronous error started by one file that failed to load, raised while the next file is
 * loading, is printed under the next file's header, and bun then registers none of that file's
 * tests. Its tests did not run, so it is credited.
 *
 * {@link creditLoadFailures} says which condition refused the credit when nothing is credited.
 */

import path from 'node:path';
import { TestStatus, type FailedTestResult, type SkippedTestResult, type SuccessTestResult } from '@stryker-mutator/api/test-runner';
import { bunSummaryLines, readBunSummary } from './parsers/console-parser.js';
import { blockHeaderFiles, type RunFileOfHeader } from './parsers/unhandled-errors.js';
import { KILL_GRACE_PERIOD_MS, TERMINATION_WORST_CASE_MS } from './process-runner.js';
import { normalizeTestFilePath } from './utils/test-name.js';

/**
 * Separator between the project-file prefix and the test's own name inside a
 * test id — see buildProjectFileTestName, which is the only thing that builds
 * one. Kept here so resolveCoveringTestFiles splits on exactly what was joined.
 */
export const TEST_ID_FILE_SEPARATOR = ' > ';

/** The `::group::` prefix bun puts before each file header when GITHUB_ACTIONS is set. */
const GROUP_PREFIX = '::group::';

/**
 * The ids of each test file's tests that ran in the dry run (skipped ones left out), by the
 * file as the ids name it (`fileName`, which is the id's prefix: see buildProjectFileTestName),
 * in the results' order. A file is left out when any of its tests has an id that does not start
 * with the file and {@link TEST_ID_FILE_SEPARATOR}: which ids are its tests is then not certain.
 * Tests with no fileName (console-fallback ids, placeholders for unknown inspector ids) belong to
 * no file.
 */
export function indexTestIdsByFile(tests: readonly (SuccessTestResult | FailedTestResult | SkippedTestResult)[]): Map<string, string[]> {
    const byFile = new Map<string, string[]>();
    const uncertain = new Set<string>();
    for(const test of tests) {
        const file = test.fileName;
        if(file === undefined) {
            continue;
        }
        if(!test.id.startsWith(`${file}${TEST_ID_FILE_SEPARATOR}`)) {
            uncertain.add(file);
        } else if(test.status !== TestStatus.Skipped) {
            const ids = byFile.get(file) ?? [];
            ids.push(test.id);
            byFile.set(file, ids);
        }
    }
    for(const file of uncertain) {
        byFile.delete(file);
    }
    return byFile;
}

/** True for a `[file, ids]` registry entry. */
function isTestIdsEntry(entry: unknown): entry is [string, string[]] {
    return Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && Array.isArray(entry[1]) && entry[1].every((id: unknown) => typeof id === 'string');
}

/**
 * The registry's testIdsByFile as a map, or undefined when any of it breaks what
 * {@link indexTestIdsByFile} writes: it is absent or not a list of `[file, ids]` entries, a file has
 * more than one entry, or an id is not one of `known` (the registry's cachedTestNames) or does not
 * start with its file and {@link TEST_ID_FILE_SEPARATOR}. killedBy must only ever hold dry-run ids of
 * the file credited, so a list that cannot be trusted is not used at all.
 */
export function parseTestIdsByFile(value: unknown, known: ReadonlySet<string>): Map<string, string[]> | undefined {
    if(!Array.isArray(value)) {
        return undefined;
    }
    const byFile = new Map<string, string[]>();
    for(const entry of value) {
        if(!isTestIdsEntry(entry) || byFile.has(entry[0])) {
            return undefined;
        }
        const [file, ids] = entry;
        if(!ids.every(id => known.has(id) && id.startsWith(`${file}${TEST_ID_FILE_SEPARATOR}`))) {
            return undefined;
        }
        byFile.set(file, ids);
    }
    return byFile;
}

/**
 * Which file of the run a header line names, for {@link blockHeaderFiles}: `testFiles` are the
 * entries the run handed bun, which bun prints a header for relative to `cwd`, the child's working
 * directory. A line is a header when it ends in `:`; what comes before (and, after a `::group::`
 * prefix, also what comes after the prefix, since a file's path may itself start with it) is
 * resolved against `cwd` and compared with the entries, also resolved. The file is that resolved
 * path. A line that matches no entry names none (undefined). It names more than one (`null`) when it
 * matches two entries (the prefixed and the stripped path), or when the entry's dry-run key (see
 * normalizeTestFilePath, which strips a Stryker sandbox prefix) is shared with another entry or
 * names another file (resolved against `cwd`, the key is not the entry: a nested
 * `.stryker-tmp/sandbox-*` copy whose key is that of the project's own file). A directory entry
 * (bun.testFiles allows one) is an entry like any other, so a header of a file below it matches
 * nothing.
 */
export function runFileResolver(testFiles: readonly string[], cwd: string): RunFileOfHeader {
    const files = new Set(testFiles.map(file => path.resolve(cwd, file)));
    const keyCounts = new Map<string, number>();
    for(const file of files) {
        const key = dryRunKey(file, cwd);
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
    return (line) => {
        if(!line.endsWith(':')) {
            return undefined;
        }
        const printed = line.slice(0, -1);
        const candidates = printed.startsWith(GROUP_PREFIX) ? [printed, printed.slice(GROUP_PREFIX.length)] : [printed];
        const matches = new Set(candidates.filter(candidate => candidate !== '').map(candidate => path.resolve(cwd, candidate)).filter(file => files.has(file)));
        if(matches.size === 0) {
            return undefined;
        }
        const [file] = matches;
        const key = dryRunKey(file, cwd);
        return matches.size === 1 && keyCounts.get(key) === 1 && path.resolve(cwd, key) === file ? file : null;
    };
}

/** The key the dry run's ids name an absolute test file by (see normalizeTestFilePath), which is never undefined for a non-empty path. */
function dryRunKey(file: string, cwd: string): string {
    return normalizeTestFilePath(file, cwd) ?? file;
}

/**
 * Whether bun's summary shows that no test ran in the run: none passed, and every test it counts
 * failed outside any test, skipped, or is pending. With bail bun prints no counts, only
 * `Ran N tests across M files.` and `Bailed out after K failures`; N counts each failure, each
 * test that passed and each skipped or pending test, so N = K means all N were the failures that
 * stopped the run. Without bail, ` 0 pass` and an N equal to the skip, pending and fail counts
 * together, and no more fails than blocks (each file that fails to load counts one fail), since a
 * test that failed would have printed a `(fail)` line. Measured on bun 1.4.5, with onlyFailures
 * and with and without a --test-name-pattern (N leaves out tests the pattern filtered out). A
 * summary with no Ran line has no N to equal either count, so no test is shown to have not run.
 */
export function noTestRan(output: string, blockCount: number): boolean {
    const summary = readBunSummary(output);
    if(summary.bailed !== undefined) {
        return summary.ran === summary.bailed;
    }
    return summary.pass === 0 && summary.ran === summary.skip + summary.todo + summary.fail && summary.fail <= blockCount;
}

/**
 * How many files of one mutant run may be re-run alone to confirm that they failed to load (see
 * {@link judgeSoloRun}). With bail, which is the default, bun stops at the first failure, so a run
 * names one file; without bail, a mutant in a module many test files import can make all of them
 * fail, and a broken shared preload makes every file fail. Each re-run is a whole `bun test` start
 * and spends the mutant's own time budget, and one confirmed file already makes the kill reusable
 * on an incremental run, so three is enough to keep killedBy useful without letting one mutant
 * spawn a child per test file. Files past the cap get no credit from a re-run.
 */
export const MAX_SOLO_CONFIRMATIONS = 3;

/** A file a block was printed under, in a run where bun's summary does not show that no other test ran. */
export interface LoadFailureCandidate {
    /** The file's absolute path (the run's file list entry resolved against the child's cwd): what a run of the file alone hands bun. */
    path:     string
    /** The file as the dry run names it. */
    file:     string
    /** The file's selected dry-run ids (see {@link creditLoadFailures}). */
    selected: readonly string[]
}

/** The files to re-run alone when the direct credit was refused only for the tests that may have run beside the blocks. */
export interface SoloConfirmation {
    /** The files, in the order the blocks name them, at most {@link MAX_SOLO_CONFIRMATIONS}. */
    readonly candidates: readonly LoadFailureCandidate[]
    /** The files past {@link MAX_SOLO_CONFIRMATIONS}, which are not re-run, as the dry run names them. */
    readonly beyondCap:  readonly string[]
}

/** A credit given: the files' selected tests. */
export interface LoadFailureCredited {
    /** The credited dry-run ids, each once (never none), in the order the blocks name their files. */
    killedBy: string[]
    /** The credited files, as the dry run names them. */
    files:    string[]
    refusal?: undefined
    confirm?: undefined
}

/** A credit refused, and why. */
export interface LoadFailureRefused {
    killedBy: []
    files:    []
    /** Which condition refused the credit. */
    refusal:  string
    /**
     * Set when the only thing that refused the credit is that bun's summary does not show that no
     * other test ran (see {@link judgeSoloRun}). Absent when the run was one file alone, which a
     * re-run would repeat.
     */
    confirm?: SoloConfirmation
}

/** What a run in which no test failed can be credited with, and to which files it is owed. */
export type LoadFailureCredit = LoadFailureCredited | LoadFailureRefused;

/** A candidate and what its run alone showed. */
export interface SoloResult {
    readonly candidate: LoadFailureCandidate
    readonly verdict:   SoloVerdict
}

/** What {@link creditLoadFailures} needs to know about the run. */
export interface LoadFailureRun {
    stdout:    string
    stderr:    string
    /** The test files the run handed bun; undefined when it handed none, and bun found the files itself. */
    testFiles: readonly string[] | undefined
    /** The child's working directory. */
    cwd:       string
    /** The dry run's ids by test file (see indexTestIdsByFile); undefined when there is no usable index. */
    byFile:    ReadonlyMap<string, readonly string[]> | undefined
    /** The mutant's covering tests; empty when it has none, and every test of a file is then selected. */
    covering:  ReadonlySet<string>
    /**
     * Whether the --test-name-pattern the run was spawned with certainly selects a test id (see
     * testNamePatternSelector); undefined when the run had no pattern. A covering test the pattern
     * did not select did not run, whatever the run printed, so it is not selected either.
     */
    selects?:  (id: string) => boolean
}

/** No credit, for `refusal`. */
function refused(refusal: string): LoadFailureRefused {
    return { killedBy: [], files: [], refusal };
}

/** The candidates' ids, each once, and their files, in the candidates' order. */
function creditOf(candidates: readonly LoadFailureCandidate[]): LoadFailureCredited {
    const killedBy = new Set(candidates.flatMap(candidate => candidate.selected));
    return { killedBy: [...killedBy], files: candidates.map(candidate => candidate.file) };
}

/** Bun's summary lines in `output`, joined for a reason, or `none` when it printed none. */
function summaryShown(output: string): string {
    return bunSummaryLines(output).join(' / ') || 'none';
}

/**
 * The tests a run in which no test failed is credited with: the selected dry-run tests of each
 * file a block was printed under, when the run shows that no test ran (see the module comment).
 * Selected means the covering tests when the mutant has any, so a full-suite fallback still
 * credits only those, and otherwise every test of the file that ran in the dry run; and, when the
 * run was narrowed by a --test-name-pattern, only those the pattern as spawned certainly selects
 * (`run.selects`). A run that handed bun no file list credits nothing, since which files it ran
 * is not known.
 *
 * When nothing is credited, `refusal` says which condition refused it. When that condition is
 * only that bun's summary does not show that no other test ran, `confirm` lists the files a block
 * was printed under that have selected tests, for the runner to re-run alone (see
 * {@link judgeSoloRun} and {@link creditFromSoloRuns}); a run of one file alone gets none, since
 * the re-run would be the same run. The work is proportional to the run's output and its file list.
 */
export function creditLoadFailures(run: LoadFailureRun): LoadFailureCredit {
    const { byFile, testFiles, cwd, covering, selects } = run;
    if(testFiles === undefined) {
        return refused('the run handed bun no file list, so which files it ran is not known');
    }
    if(byFile === undefined) {
        return refused('there is no usable dry-run index of test ids by file');
    }
    const headers = blockHeaderFiles(run.stderr, runFileResolver(testFiles, cwd));
    const candidates = new Map<string, LoadFailureCandidate>();
    const named = new Set<string>();
    for(const header of headers) {
        if(header === undefined) {
            continue;
        }
        const file = dryRunKey(header, cwd);
        named.add(file);
        const selected = (byFile.get(file) ?? []).filter(id => (covering.size === 0 || covering.has(id)) && (selects === undefined || selects(id)));
        if(selected.length > 0) {
            // A key names one file of the run (runFileResolver), so a second block of the same file sets the same candidate.
            candidates.set(file, { path: header, file, selected });
        }
    }
    if(named.size === 0) {
        return refused('no error block was printed right below the header of exactly one file of the run');
    }
    if(candidates.size === 0) {
        return refused(`no selected test belongs to the file(s) the error blocks name (${[...named].join(', ')})`);
    }
    const output = `${run.stdout}\n${run.stderr}`;
    if(noTestRan(output, headers.length)) {
        return creditOf([...candidates.values()]);
    }
    const otherTests = `bun's summary does not show that no other test ran (summary: ${summaryShown(output)})`;
    if(new Set(testFiles.map(entry => path.resolve(cwd, entry))).size === 1) {
        return refused(`${otherTests}, and the run was that one file alone, so re-running it alone would repeat the run`);
    }
    const all = [...candidates.values()];
    return {
        ...refused(otherTests),
        confirm: { candidates: all.slice(0, MAX_SOLO_CONFIRMATIONS), beyondCap: all.slice(MAX_SOLO_CONFIRMATIONS).map(candidate => candidate.file) },
    };
}

/** What a run of one candidate file alone (see {@link judgeSoloRun}) printed and how it ended. */
export interface SoloRun {
    stdout:               string
    stderr:               string
    exitCode:             number | null
    signal?:              NodeJS.Signals | null
    /** The runner stopped it (its time limit, a dispose, or bun.maxChildRss). */
    timedOut:             boolean
    /** It was stopped for exceeding bun.maxChildRss. */
    memoryLimitExceeded?: boolean
    /** The child could not be started; bun test never ran. */
    spawnError?:          string
    /** The active mutant reached Stryker's hit limit (the preload's signed report). */
    hitLimitReached:      boolean
    /** How many failing tests bun reported (`(fail)` lines). */
    failedTests:          number
}

/** Whether a run of a candidate file alone confirmed that the file failed to load, and if not, what it showed. */
export type SoloVerdict = { readonly confirmed: true } | { readonly confirmed: false, readonly shown: string };

/** A verdict for a solo run that was not run at all, saying why. */
export function soloNotRun(why: string): SoloVerdict {
    return { confirmed: false, shown: `was not run: ${why}` };
}

/**
 * Whether `solo`, a run of `candidate`'s file alone with the same mutant, the same preload and the
 * same test-name filter, shows the evidence the direct credit needs: a non-zero exit with no
 * failing test, an error block right below that file's header, and bun's summary showing that no
 * test ran ({@link noTestRan}). Run alone, no other file's tests or asynchronous errors can be
 * counted or printed beside it, so the block is the file's own. Any other outcome confirms
 * nothing, and `shown` says what the run showed instead.
 */
export function judgeSoloRun(candidate: LoadFailureCandidate, solo: SoloRun, cwd: string): SoloVerdict {
    const output = `${solo.stdout}\n${solo.stderr}`;
    const not = (shown: string): SoloVerdict => ({ confirmed: false, shown: `${shown} (summary: ${summaryShown(output)})` });
    if(solo.spawnError !== undefined) {
        return { confirmed: false, shown: `could not be started (${solo.spawnError})` };
    }
    if(solo.timedOut) {
        return not(solo.memoryLimitExceeded === true ? 'exceeded bun.maxChildRss and was stopped' : 'was stopped by the runner (the mutant run\'s time limit, or a dispose)');
    }
    if(solo.hitLimitReached) {
        return not('reached Stryker\'s hit limit');
    }
    if(solo.signal) {
        return not(`was terminated by ${solo.signal}`);
    }
    if(solo.exitCode === 0) {
        return not('exited 0');
    }
    if(solo.failedTests > 0) {
        return not(`reported ${solo.failedTests} failing test(s)`);
    }
    const headers = blockHeaderFiles(solo.stderr, runFileResolver([candidate.path], cwd));
    if(!headers.includes(candidate.path)) {
        return not(headers.length === 0 ? 'printed no error block' : 'printed no error block right below the file\'s header');
    }
    if(!noTestRan(output, headers.length)) {
        return not('counted tests that ran beside the error block');
    }
    return { confirmed: true };
}

/**
 * The credit of a run whose direct credit was refused with `refusal` for the tests that may have
 * run beside its blocks, once the candidates of `confirmation` were run alone (`results`): the
 * selected tests of each candidate its solo run confirmed. When none was confirmed, `refusal`
 * extended with each candidate and what its solo run showed, and the files past the cap.
 */
export function creditFromSoloRuns(refusal: string, confirmation: SoloConfirmation, results: readonly SoloResult[]): LoadFailureCredit {
    const confirmed: LoadFailureCandidate[] = [];
    const shown: string[] = [];
    for(const { candidate, verdict } of results) {
        if(verdict.confirmed) {
            confirmed.push(candidate);
        } else {
            shown.push(`${candidate.file} ${verdict.shown}`);
        }
    }
    if(confirmed.length > 0) {
        return creditOf(confirmed);
    }
    return refused(`${refusal}, and re-run alone with the mutant, no file reproduced the load failure: ${shown.join('; ')}${beyondCapText(confirmation)}`);
}

/** The files past the cap, for a reason or a log line: empty when there are none. */
export function beyondCapText(confirmation: SoloConfirmation): string {
    const { beyondCap } = confirmation;
    return beyondCap.length === 0 ? '' : `; ${beyondCap.length} more file(s) past the cap of ${MAX_SOLO_CONFIRMATIONS} were not re-run (${beyondCap.join(', ')})`;
}

/**
 * The credit of a run whose confirmation was cut short because the runner began to be disposed:
 * none, whatever runs alone had already finished, since the preload and bunfig every such run
 * uses are being removed (see BunTestRunner.dispose).
 */
export function creditAfterDisposal(refusal: string): LoadFailureRefused {
    return refused(`${refusal}, and the runner was disposed while files were being re-run alone, so nothing is credited from those runs`);
}

/**
 * The longest a run alone (or its control run) can go on past its own timeout before it has been
 * stopped and its result is in: runBunTests' whole termination path (SIGTERM, SIGKILL a grace
 * period later, then the wait for its output to close). A run alone is given only what is left of
 * the mutant run's deadline less this, so that even a child that ignores SIGTERM and leaves its
 * pipes held open is gone, and its result read, by the deadline that protects Stryker's own
 * per-mutant timeout.
 */
export const CONFIRMATION_TERMINATION_MS = TERMINATION_WORST_CASE_MS;

/**
 * The shortest time limit a run alone (or a control run) is worth spawning with: one SIGTERM grace
 * period, about what bun takes to start and load one file with the preload. A run stopped at its
 * limit confirms nothing, so a run given less would only spend the mutant's time.
 */
export const MIN_CONFIRMATION_RUN_MS = KILL_GRACE_PERIOD_MS;

/**
 * The time limit for a run alone (or a control run) started at `now` in a mutant run that must be
 * over by `deadline` (both Date.now() values, the clock read once by the caller): what is left
 * less {@link CONFIRMATION_TERMINATION_MS}, or, when that is under {@link MIN_CONFIRMATION_RUN_MS},
 * why the run is not made.
 */
export function confirmationTimeout(deadline: number, now: number): { readonly timeout: number, readonly notRun?: undefined } | { readonly timeout?: undefined, readonly notRun: string } {
    const left = deadline - now;
    const timeout = left - CONFIRMATION_TERMINATION_MS;
    if(timeout < MIN_CONFIRMATION_RUN_MS) {
        return { notRun: `${Math.max(0, left)} ms of the mutant run's time limit were left, less than the ${MIN_CONFIRMATION_RUN_MS} ms a run alone needs plus the ${CONFIRMATION_TERMINATION_MS} ms stopping it can take` };
    }
    return { timeout };
}

/**
 * What a control run showed: a run of a candidate file alone with no mutant active, otherwise
 * spawned as its run alone was (see {@link judgeControlRun}).
 */
export type ControlVerdict = { readonly outcome: 'loads' } | { readonly outcome: 'fails' | 'inconclusive', readonly shown: string };

/** A control verdict for a control run that was not made, saying why; never cached. */
export function controlNotRun(why: string): ControlVerdict {
    return { outcome: 'inconclusive', shown: `was not run: ${why}` };
}

/**
 * Whether `control`, a run of `candidate`'s file alone with NO mutant active, shows that the file
 * loads alone without the mutant. Its run alone with the mutant can show a load failure that has
 * nothing to do with the mutant: a file that depends on setup an earlier file of the suite does
 * fails to load alone with or without it. So a run alone credits its file only when its control
 * run shows it loading.
 *
 * Loading is all the evidence needed, not passing: a failing test is not a load failure (the
 * control run must not have to pass for a file whose tests fail without the mutant, flaky ones
 * too). The control run shows the file loading when it ran to bun's summary with at least one test
 * counted in its `Ran N tests` line (the file's selected tests registered), printed no error block
 * at all, and was neither stopped, signalled nor unable to start. A block right below the file's
 * header means it does not load alone without the mutant (`fails`); anything else is
 * `inconclusive`. Both give no credit; only `loads` and `fails` say something about the file that
 * does not depend on the mutant run (see {@link isCacheableControl}).
 */
export function judgeControlRun(candidate: LoadFailureCandidate, control: Omit<SoloRun, 'hitLimitReached' | 'failedTests'>, cwd: string): ControlVerdict {
    const output = `${control.stdout}\n${control.stderr}`;
    const inconclusive = (shown: string): ControlVerdict => ({ outcome: 'inconclusive', shown: `${shown} (summary: ${summaryShown(output)})` });
    if(control.spawnError !== undefined) {
        return { outcome: 'inconclusive', shown: `could not be started (${control.spawnError})` };
    }
    if(control.timedOut) {
        return inconclusive(control.memoryLimitExceeded === true ? 'exceeded bun.maxChildRss and was stopped' : 'was stopped by the runner (the mutant run\'s time limit, or a dispose)');
    }
    if(control.signal) {
        return inconclusive(`was terminated by ${control.signal}`);
    }
    const headers = blockHeaderFiles(control.stderr, runFileResolver([candidate.path], cwd));
    if(headers.includes(candidate.path)) {
        return { outcome: 'fails', shown: `printed an error block right below the file's header without the mutant too (summary: ${summaryShown(output)})` };
    }
    if(headers.length > 0) {
        return inconclusive('printed an error block that is not right below the file\'s header');
    }
    const { ran } = readBunSummary(output);
    if(ran === undefined || ran === 0) {
        return inconclusive('did not count a test that ran');
    }
    return { outcome: 'loads' };
}

/**
 * Whether a control verdict may be kept for later mutants of the same runner: `loads` and `fails`
 * depend only on the file, the test-name pattern and the runner's fixed spawn settings, never on
 * the mutant. An inconclusive one may come from the deadline, a dispose, the memory limit or a
 * transient start failure, so it is not kept.
 */
export function isCacheableControl(verdict: ControlVerdict): boolean {
    return verdict.outcome !== 'inconclusive';
}

/**
 * The verdict of a run alone (`solo`) once its control run (`control`) is known: confirmed only
 * when both are, so a file that fails to load alone without the mutant too, or whose control run
 * showed nothing certain, is not credited.
 */
export function withControl(solo: SoloVerdict, control: ControlVerdict): SoloVerdict {
    if(!solo.confirmed || control.outcome === 'loads') {
        return solo;
    }
    const why = control.outcome === 'fails'
        ? 'so the failure is not the mutant\'s'
        : 'so whether it loads without the mutant is not known';
    return { confirmed: false, shown: `failed to load alone with the mutant, but its control run alone without the mutant ${control.shown}, ${why}` };
}
