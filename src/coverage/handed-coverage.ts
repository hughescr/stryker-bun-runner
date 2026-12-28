/**
 * The mutants of the mutated files the tests hand to a worker or a child process (H, see
 * the import scan's HandOffReader). Their code runs where the runner records no coverage:
 * in the worker or the child, and, for a file the tests also load in the test process,
 * there as well, but then only the code that runs there is measured. Once every check of
 * the dry run has passed, publication credits each of their mutants to the tests that can
 * start the worker or the child: the tests of the test files that the scan named as its
 * launchers (the test files whose code, or code they load, holds a hand-off leading to the
 * file), added to the per-test coverage beside what was measured; to every test as well
 * when a preload can start it too or the results cannot tell all of those tests; or to
 * every test alone when no launcher's test is known. Every test is credited as static with
 * one hit; with Stryker's `ignoreStatic` (which runs only the per-test entries of a static
 * mutant), in each test's per-test entry too, so that it still runs every test, up to
 * {@link EVERY_TEST_ENTRY_LIMIT} entries. Either way the mutant is active in the worker or the child
 * through `__STRYKER_ACTIVE_MUTANT__`, which the instrumentation's header reads there.
 *
 * The ids come with H from the import scan helper, which reads them from the tokens of each
 * file's transpiled code (instrumentedMutantIds in import-scan.ts): only from a file with
 * Stryker's real instrumentation header, never from a comment or a string. Nothing here
 * reads a file.
 *
 * Nothing here changes what a dry run launches or checks: the ids are added to the result
 * handed to Stryker only, after the reached-ids comparison, the completeness check and the
 * timeout correction, which never see them. Stryker derives the hit limit of such a mutant
 * from hits that measured nothing of the worker or the child, so the runner does not apply
 * it in the mutant's runs, which have no witness either (see BunTestRunner's mutantRunGuards).
 */

import path from 'node:path';
import type { MutantCoverage } from '@stryker-mutator/api/core';
import { DryRunStatus, TestStatus, type DryRunResult, type TestResult } from '@stryker-mutator/api/test-runner';
import { mutantIdsInInstrumentedSource } from '../utils/likely-killer-order.js';
import type { HandedFile } from './dry-run-plan.js';

/** Whether any of `files` holds a mutant id, which publication could then credit. */
export function holdsAnyId(files: readonly HandedFile[]): boolean {
    return files.some(entry => entry.ids.length > 0);
}

/** The published run's tests by test file ({@link testsByFile}). */
export interface TestsByFile {
    /** The ids of the tests that ran, by the absolute path of a test file the scan read, each list in the results' order. */
    readonly byFile:   ReadonlyMap<string, readonly string[]>
    /** Whether every test that ran is in {@link byFile}: when one is not, which tests can start a worker or a child cannot be told in full. */
    readonly complete: boolean
}

/**
 * The ids of the published run's tests that ran (all but the skipped ones), by the absolute
 * path of their test file (`fileName`, which names the file bun ran the test in, against
 * `cwd`), each list in the results' order. Not `complete` when a test that ran names no
 * file (the results then come from bun's console output, or an inspector event named a
 * test it never described), or a file that is not among `scanned` (the scan's test files:
 * its launchers say nothing of the hand-offs of a file the scan did not read); such a test
 * is left out.
 */
export function testsByFile(tests: readonly TestResult[], cwd: string, scanned: ReadonlySet<string>): TestsByFile {
    const byFile = new Map<string, string[]>();
    let complete = true;
    for(const test of tests) {
        if(test.status !== TestStatus.Skipped) {
            const file = test.fileName === undefined ? undefined : path.resolve(cwd, test.fileName);
            if(file === undefined || !scanned.has(file)) {
                complete = false;
                continue;
            }
            const ids = byFile.get(file) ?? [];
            ids.push(test.id);
            byFile.set(file, ids);
        }
    }
    return { byFile, complete };
}

/** How publication credits the mutants of one file of H. */
export interface HandedCredit {
    /** An E string. */
    readonly file:       string
    readonly ids:        readonly string[]
    /** The test files that start the file, and the ids of their tests that ran; absent when only every test is credited (static). */
    readonly startedBy?: { readonly testFiles: readonly string[], readonly tests: readonly string[] }
    /** Beside {@link startedBy} only: every test is credited too (static), since some test may start the file that those cannot be told from. */
    readonly every?:     true
    /** The scan did not say that the tests hand the file on; it could not be read ({@link HandedFile.unread}). Never beside {@link startedBy}. */
    readonly unread?:    true
}

/**
 * The files of `sources` (a file, and its instrumented code) as files that a worker or a child may run for all the
 * runner knows ({@link HandedFile.unread}), each with the mutant ids its code holds; a file without any is left out.
 * The ids are read from the text, not from tokens as the scan reads them: an id too many only runs a mutant against
 * more tests than it needs.
 */
export function unreadHandedFiles(sources: readonly { readonly file: string, readonly code: string }[]): HandedFile[] {
    return sources
        .map(({ file, code }): HandedFile => ({ file, ids: [...mutantIdsInInstrumentedSource(code)], unread: true }))
        .filter(({ ids }) => ids.length > 0);
}

/**
 * Each file of `handed` with how publication credits its mutants: to the tests of its
 * launchers, when the scan named them and some of them have a test that ran in `tests`
 * ({@link testsByFile}); to every test too when the scan says a root that is not a test
 * file can start it (`every`), or the results cannot tell every launcher's tests (not
 * `complete`, or a launcher without a test that ran); to every test alone when no
 * launcher's test is known. Without `tests` (coverageAnalysis 'all', where Stryker runs
 * every test for any mutant reached) every file is credited to every test alone.
 */
export function handedCredits(handed: readonly HandedFile[], tests: TestsByFile | undefined): HandedCredit[] {
    return handed.map(({ file, ids, launchers, every, unread }) => {
        if(unread === true) {
            return { file, ids, unread };
        }
        const started = tests === undefined || launchers === undefined ? undefined : testsOf(launchers, tests.byFile);
        if(started === undefined || started.tests.length === 0) {
            return { file, ids };
        }
        const startedBy = { testFiles: launchers!, tests: started.tests };
        return every === true || !started.all || !tests!.complete ? { file, ids, startedBy, every: true } : { file, ids, startedBy };
    });
}

/**
 * The ids of the tests of `launchers`, in their order, and whether each launcher has a test that ran. Taken one by
 * one, so no number of them overflows a call's arguments.
 */
function testsOf(launchers: readonly string[], byFile: ReadonlyMap<string, readonly string[]>): { readonly tests: readonly string[], readonly all: boolean } {
    const tests: string[] = [];
    let all = true;
    for(const launcher of launchers) {
        const own = byFile.get(launcher);
        all &&= own !== undefined;
        for(const id of own ?? []) {
            tests.push(id);
        }
    }
    return { tests, all };
}

/** A copy of a measured coverage that credits ids beside it: the measured one is never modified, and no measured count is lowered. */
class CreditedCoverage {
    readonly coverage: MutantCoverage;

    constructor(measured: MutantCoverage) {
        this.coverage = { 'static': { ...measured.static }, perTest: { ...measured.perTest } };
    }

    /** One hit of each of `ids` in `static`. */
    addStatic(ids: readonly string[]): void {
        for(const id of ids) {
            this.coverage.static[id] = 1;
        }
    }

    /** A hit of each of `ids` for each of `tests`, unless the test measured more; each test's entry is replaced by a copy, so the measured one stays as it was. No ids: nothing, not even an empty entry. */
    addToTests(ids: readonly string[], tests: readonly string[]): void {
        if(ids.length === 0) {
            return;
        }
        for(const test of tests) {
            const entry = { ...this.coverage.perTest[test] };
            for(const id of ids) {
                entry[id] = Math.max(entry[id] ?? 0, 1);
            }
            this.coverage.perTest[test] = entry;
        }
    }
}

/**
 * The most per-test entries (tests that ran × ids) that publication adds to credit the
 * mutants credited to every test to each test as well (with `ignoreStatic`): beyond it, they
 * are reported as static alone, with a warning. 3,000 tests × 5,000 ids, 15,000,000
 * entries, took 508 ms and 132 MB of JSON to hand Stryker; a third of that is the bound.
 */
export const EVERY_TEST_ENTRY_LIMIT = 5_000_000;

/** What {@link creditHandedCoverage} hands back. */
export interface HandedPublication {
    /** The result to hand Stryker. */
    readonly result:   DryRunResult
    /** The files that hold a mutant id (in the credits' order): those whose mutants' runs have neither the witness nor a hit limit. */
    readonly files:    readonly string[]
    /** What to say at debug once the result is published. */
    readonly debug:    readonly string[]
    /** What to warn of once the result is published: that the mutants credited to every test were too many to credit to each test too. */
    readonly warning?: string
}

/** A count as the warning shows it: with thousands separators. */
const n = (value: number): string => value.toLocaleString('en-US');

/** The files that publication credits, as the messages name them: those of H, or, when H could not be read in full, those that may be in it ({@link HandedFile.unread}) too. */
const HANDED_FILES = 'files the tests hand to a worker or a child process';
const UNREAD_FILES = 'files that a worker or a child process may run';

/** The warning when `ids` mutants credited to every test, times `tests` tests that ran, exceed `limit` per-test entries. */
function overLimitWarning(ids: number, tests: number, limit: number, unread: boolean): string {
    // Which tests start a file is no remedy when the launches were not read at all.
    const literal = unread
        ? ''
        : ', or write the path of the worker\'s or the child\'s file literally in the test file that starts it, so that the runner can tell which tests start it';
    return `Dry run: ${n(ids)} mutants of ${unread ? UNREAD_FILES : HANDED_FILES} are covered by every test, `
      + `but crediting each of the ${n(tests)} tests that ran with them would take ${n(ids * tests)} per-test entries, more than the runner adds (${n(limit)}), `
      + 'so they are reported as static only. With ignoreStatic, Stryker ignores them, or runs only the tests known to start their file or seen to reach them. '
      + `To test them, run without ignoreStatic${literal}.`;
}

/**
 * A Complete dry-run result with coverage, with the mutants of `credits` credited as each
 * says ({@link handedCredits}): each test of `startedBy` gets a hit of each id beside what it
 * measured (a measured count is never lowered). For every test (no `startedBy`, or `every`),
 * an id gets one hit in `static`, and, when `perTestForEvery` (Stryker's `ignoreStatic`, but
 * not with coverageAnalysis 'all'), one hit for each test of the result that ran (not a
 * skipped one) too, a measured count again never lowered: with `ignoreStatic`, Stryker runs
 * only the per-test entries of a static mutant, so an every-test credit in `static` alone
 * would leave the mutant Ignored, or run by a weaker test that reached it in the test
 * process. Without `ignoreStatic`, Stryker runs every test for a static mutant anyway, so
 * those entries would change nothing. When the tests that ran times those ids exceed
 * `entryLimit`, none of those entries is added, and the publication's warning says so. An id
 * already measured as static keeps its measured count. Any other result, and a result
 * without coverage (coverageAnalysis 'off', where Stryker runs every test anyway), is
 * returned as it is. A new result; the given one is not modified. A file that holds no
 * mutant id adds nothing, which the debug lines say.
 *
 * @param display - A file as the debug lines show it
 * @param perTestForEvery - Whether an every-test credit goes to each test's entry as well as to `static` (Stryker's `ignoreStatic`, but not with coverageAnalysis 'all')
 * @param entryLimit - The most per-test entries that `perTestForEvery` adds; {@link EVERY_TEST_ENTRY_LIMIT} by default
 */
export function creditHandedCoverage(
    result: DryRunResult,
    credits: readonly HandedCredit[],
    display: (file: string) => string,
    perTestForEvery: boolean,
    entryLimit = EVERY_TEST_ENTRY_LIMIT
): HandedPublication {
    if(result.status !== DryRunStatus.Complete || result.mutantCoverage === undefined || credits.length === 0) {
        return { result, files: [], debug: [] };
    }
    const measured = result.mutantCoverage;
    const counts = new CreditedCoverage(measured);
    const debug: string[] = [];
    const files: string[] = [];
    const toEvery: string[] = [];
    let toTests = 0;
    let toStatic = 0;
    for(const { file, ids, startedBy, every } of credits) {
        if(ids.length === 0) {
            debug.push(`Dry run: ${display(file)}, which the tests hand to a worker or a child process, holds no mutant id; none of its mutants is credited`);
        } else {
            files.push(file);
        }
        if(startedBy !== undefined) {
            counts.addToTests(ids, startedBy.tests);
            toTests += ids.length;
        }
        if(startedBy === undefined || every === true) {
            // An id measured as static keeps its count.
            const notStatic = ids.filter(id => (measured.static[id] ?? 0) <= 0);
            counts.addStatic(notStatic);
            toStatic += notStatic.length;
            for(const id of ids) {
                toEvery.push(id);
            }
        }
    }
    const unread = credits.some(credit => credit.unread === true);
    const { text, warning } = perTestForEvery ? creditEachTest(counts, result.tests, toEvery, entryLimit, unread) : { text: '' };
    // Past the limit Stryker's ignoreStatic decides, as the warning says.
    const runs = warning === undefined ? ' (run against every test)' : '';
    debug.push(`Dry run: of the mutants of ${credits.length} ${unread ? UNREAD_FILES : HANDED_FILES}, ${toTests} credited to the tests of the test files that start them and ${toStatic} reported as static${runs}${text}`);
    return { result: { ...result, mutantCoverage: counts.coverage }, files, debug, ...warning === undefined ? {} : { warning } };
}

/**
 * A hit of each of `ids` (those credited to every test) for each of `tests` that ran, into `counts`, unless that takes
 * more than `entryLimit` per-test entries: then none, and a warning. What the debug line adds, and that warning.
 */
function creditEachTest(counts: CreditedCoverage, tests: readonly TestResult[], ids: readonly string[], entryLimit: number, unread: boolean): { readonly text: string, readonly warning?: string } {
    const ran = tests.filter(test => test.status !== TestStatus.Skipped).map(test => test.id);
    if(ids.length * ran.length > entryLimit) {
        return {
            text:    `, and none credited to each of the ${ran.length} tests that ran (${ids.length} would take more than ${entryLimit} per-test entries)`,
            warning: overLimitWarning(ids.length, ran.length, entryLimit, unread),
        };
    }
    counts.addToTests(ids, ran);
    return { text: `, and ${ids.length} credited to each of the ${ran.length} tests that ran` };
}
