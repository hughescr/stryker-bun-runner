/**
 * The publication step for the mutated files the tests hand to a worker or a child
 * process (coverage/handed-coverage): which tests belong to which test file, how each
 * file of H is credited (to the tests of the test files that start it, or to every test),
 * how its mutants (the ids the import scan helper read from their tokens) are then added
 * beside the measured coverage without lowering it, and what it does with a result that is
 * not Complete, has no coverage, or a file that holds no id.
 */

import type { MutantCoverage } from '@stryker-mutator/api/core';
import { DryRunStatus, TestStatus, type DryRunResult, type TestResult } from '@stryker-mutator/api/test-runner';
import { describe, expect, it } from 'bun:test';
import type { HandedFile } from '../../src/coverage/dry-run-plan.js';
import { creditHandedCoverage, EVERY_TEST_ENTRY_LIMIT, handedCredits, holdsAnyId, testsByFile, unreadHandedFiles, type HandedCredit, type TestsByFile } from '../../src/coverage/handed-coverage.js';

/** A test of the results: its id, the file bun ran it in (project-relative, as fileName holds it; none when undefined), and its status. */
const test = (id: string, fileName: string | undefined, status = TestStatus.Success): TestResult => ({ id, name: id, status, timeSpentMs: 1, ...fileName === undefined ? {} : { fileName } } as unknown as TestResult);

/** A Complete result with `mutantCoverage` (none when undefined), whose tests are `tests` (by default one, t1, that passed). */
const complete = (mutantCoverage: MutantCoverage | undefined, tests: readonly TestResult[] = [test('t1', 'a.test.js')]): DryRunResult => ({
    status: DryRunStatus.Complete,
    tests:  [...tests],
    ...mutantCoverage === undefined ? {} : { mutantCoverage },
});

const display = (file: string): string => file.replace('/p/', '');

const h = (file: string, ...ids: string[]): HandedFile => ({ file, ids });

/** A file of H credited to every test. */
const every = (file: string, ...ids: string[]): HandedCredit => ({ file, ids });
/** A file of H credited to `tests`, of the test files `testFiles`. */
const started = (testFiles: string[], tests: string[], file: string, ...ids: string[]): HandedCredit => ({ file, ids, startedBy: { testFiles, tests } });
/** A file of H credited both to `tests`, of the test files `testFiles`, and to every test. */
const both = (testFiles: string[], tests: string[], file: string, ...ids: string[]): HandedCredit => ({ file, ids, startedBy: { testFiles, tests }, every: true });

/** The coverage a credited result hands Stryker. */
const coverageOf = (result: DryRunResult): MutantCoverage | undefined => (result.status === DryRunStatus.Complete ? result.mutantCoverage : undefined);

/** More entries than a call can take as arguments in bun's engine (between 500,000 and 700,000 on bun 1.4.5) and in Node's (about 120,000). */
const MANY = 750_000;

describe('holdsAnyId', () => {
    it('is whether some file holds an id', () => {
        expect(holdsAnyId([])).toBe(false);
        expect(holdsAnyId([h('/p/a'), h('/p/b')])).toBe(false);
        expect(holdsAnyId([h('/p/a'), h('/p/b', '3')])).toBe(true);
    });
});

describe('unreadHandedFiles', () => {
    it('takes each instrumented file with its mutant ids, credited to every test whatever tests are known, and leaves out a file without any', () => {
        const code = 'function stryCov_9fa48() {}\nfunction stryMutAct_9fa48(id) {}\nx = stryMutAct_9fa48("17") ? 0 : (stryCov_9fa48("17", "18"), 1);';
        const files = unreadHandedFiles([{ file: '/p/w.js', code }, { file: '/p/plain.js', code: 'export const a = 1;' }]);

        expect(files).toEqual([{ file: '/p/w.js', ids: ['17', '18'], unread: true }]);
        expect(handedCredits(files, { byFile: new Map([['/p/a.test.js', ['t1']]]), complete: true })).toEqual([{ file: '/p/w.js', ids: ['17', '18'], unread: true }]);
    });
});

describe('testsByFile', () => {
    const SCANNED = new Set(['/p/a.test.js', '/p/b.test.js', '/p/c.test.js']);
    const all = (entries: [string, string[]][]): TestsByFile => ({ byFile: new Map(entries), complete: true });
    const partly = (entries: [string, string[]][]): TestsByFile => ({ byFile: new Map(entries), complete: false });

    it('gives the tests that ran by the absolute path of their file, in the results\' order, nested describes and .each names included', () => {
        const tests = [
            test('a.test.js > outer > inner > one', 'a.test.js'),
            test('b.test.js > each 1', 'b.test.js'),
            test('a.test.js > two', 'a.test.js'),
            test('b.test.js > each 2', 'b.test.js', TestStatus.Failed),
        ];

        expect(testsByFile(tests, '/p', SCANNED)).toEqual(all([
            ['/p/a.test.js', ['a.test.js > outer > inner > one', 'a.test.js > two']],
            ['/p/b.test.js', ['b.test.js > each 1', 'b.test.js > each 2']],
        ]));
    });

    it('leaves out a skipped test, whatever file it names, and a file with no test that ran', () => {
        const tests = [test('a.test.js > one', 'a.test.js'), test('helper > skipped', 'node_modules/x/helper.js', TestStatus.Skipped), test('c.test.js > skipped', 'c.test.js', TestStatus.Skipped)];

        expect(testsByFile(tests, '/p', SCANNED)).toEqual(all([['/p/a.test.js', ['a.test.js > one']]]));
        expect(testsByFile([], '/p', SCANNED)).toEqual(all([]));
    });

    it('is not complete when a test that ran names no file (results from the console, an unknown inspector id), or a file the scan did not read, and leaves that test out', () => {
        expect(testsByFile([test('a.test.js > one', 'a.test.js'), test('one', undefined)], '/p', SCANNED)).toEqual(partly([['/p/a.test.js', ['a.test.js > one']]]));
        expect(testsByFile([test('unknown-7', undefined, TestStatus.Failed)], '/p', SCANNED)).toEqual(partly([]));
        expect(testsByFile([test('a.test.js > one', 'a.test.js'), test('d.test.js > one', 'd.test.js')], '/p', SCANNED)).toEqual(partly([['/p/a.test.js', ['a.test.js > one']]]));
        // Resolved against the project directory it is given.
        expect(testsByFile([test('a.test.js > one', 'a.test.js')], '/q', SCANNED)).toEqual(partly([]));
        expect(testsByFile([test('a > one', '/p/a.test.js')], '/q', SCANNED)).toEqual(all([['/p/a.test.js', ['a > one']]]));
    });
});

describe('handedCredits', () => {
    const byFile = new Map([['/p/a.test.js', ['a1', 'a2']], ['/p/b.test.js', ['b1']]]);
    const tests = { byFile, complete: true };

    it('credits a file to the tests of its launchers, in the launchers\' order', () => {
        expect(handedCredits([{ file: '/p/w.js', ids: ['1'], launchers: ['/p/b.test.js', '/p/a.test.js'] }], tests)).toEqual([
            started(['/p/b.test.js', '/p/a.test.js'], ['b1', 'a1', 'a2'], '/p/w.js', '1'),
        ]);
    });

    it('credits to every test alone a file that only every test is known to start, one no launcher of which has a test that ran, and every file without the tests (coverageAnalysis \'all\')', () => {
        const handed: HandedFile[] = [
            { file: '/p/w.js', ids: ['1'] },
            { file: '/p/c.js', ids: ['2'], launchers: ['/p/c.test.js'] },
            { file: '/p/d.js', ids: [], launchers: ['/p/a.test.js'] },
            { file: '/p/e.js', ids: ['5'], launchers: ['/p/a.test.js'], every: true },
        ];

        expect(handedCredits(handed, tests)).toEqual([
            every('/p/w.js', '1'),
            every('/p/c.js', '2'),
            started(['/p/a.test.js'], ['a1', 'a2'], '/p/d.js'),
            both(['/p/a.test.js'], ['a1', 'a2'], '/p/e.js', '5'),
        ]);
        expect(handedCredits(handed, undefined)).toEqual([every('/p/w.js', '1'), every('/p/c.js', '2'), every('/p/d.js'), every('/p/e.js', '5')]);
        expect(handedCredits([], tests)).toEqual([]);
    });

    it('credits both the known launchers\' tests and every test when a preload can start the file too, a launcher has no test that ran, or the tests are not all told apart', () => {
        const launchers = ['/p/a.test.js', '/p/c.test.js'];

        // A preload can start it too: the scan says every.
        expect(handedCredits([{ file: '/p/w.js', ids: ['1'], launchers: ['/p/b.test.js'], every: true }], tests)).toEqual([both(['/p/b.test.js'], ['b1'], '/p/w.js', '1')]);
        // c.test.js ran no test.
        expect(handedCredits([{ file: '/p/w.js', ids: ['1'], launchers }], tests)).toEqual([both(launchers, ['a1', 'a2'], '/p/w.js', '1')]);
        // A test that ran names no file the scan read.
        expect(handedCredits([{ file: '/p/w.js', ids: ['1'], launchers: ['/p/b.test.js'] }], { byFile, complete: false })).toEqual([both(['/p/b.test.js'], ['b1'], '/p/w.js', '1')]);
    });

    it('takes more tests than a call can have arguments, one by one', () => {
        const many = Array.from({ length: MANY }, (_, index) => `t${index}`);

        const [credit] = handedCredits([{ file: '/p/w.js', ids: ['1'], launchers: ['/p/big.test.js', '/p/b.test.js'] }], { byFile: new Map([['/p/big.test.js', many], ['/p/b.test.js', ['b1']]]), complete: true });

        expect(credit.startedBy?.tests).toHaveLength(MANY + 1);
        expect(credit.startedBy?.tests.at(-1)).toBe('b1');
    }, 60_000);
});

describe('creditHandedCoverage', () => {
    it('credits a file started by test files to their tests, beside the measured coverage, and never lowers a measured count (the mixed file)', () => {
        // The mixed file: a weak unit test measured `7` in the test process; the test that runs the file in a child measured nothing of it.
        const measured: MutantCoverage = { 'static': {}, perTest: { unit: { '7': 5 }, cli: { '1': 1 } } };
        const result = complete(measured);

        const published = creditHandedCoverage(result, [started(['/p/cli.test.js'], ['cli', 'unit'], '/p/lib.js', '7', '8')], display, true);

        expect(published).toEqual({
            result: complete({ 'static': {}, perTest: { unit: { '7': 5, '8': 1 }, cli: { '1': 1, '7': 1, '8': 1 } } }),
            files:  ['/p/lib.js'],
            debug:  ['Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 2 credited to the tests of the test files that start them and 0 reported as static (run against every test), and 0 credited to each of the 1 tests that ran'],
        });
        // The given result keeps its own coverage.
        expect(coverageOf(result)).toEqual({ 'static': {}, perTest: { unit: { '7': 5 }, cli: { '1': 1 } } });
    });

    it('gives a test with no entry of its own one, and keeps an entry\'s measured hits', () => {
        const published = creditHandedCoverage(complete({ 'static': { '3': 1 }, perTest: { other: { '9': 2 } } }), [started(['/p/a.test.js'], ['new'], '/p/w.js', '7')], display, true);

        expect(coverageOf(published.result)).toEqual({ 'static': { '3': 1 }, perTest: { other: { '9': 2 }, 'new': { '7': 1 } } });
    });

    it('reports every mutant of a file credited to every test as static with one hit, and with ignoreStatic credits it to each test that ran too, never lowering a measured count, so that ignoreStatic runs every test for it', () => {
        const tests = [test('t1', 'a.test.js'), test('t2', 'b.test.js', TestStatus.Failed), test('t3', 'b.test.js', TestStatus.Skipped)];
        const result = complete({ 'static': {}, perTest: { t1: { '1': 2, '8': 3 } } }, tests);

        const published = creditHandedCoverage(result, [every('/p/w.js', '7', '8'), every('/p/c.js', '9')], display, true);

        // A skipped test is not credited.
        expect(published).toEqual({
            result: complete({ 'static': { '7': 1, '8': 1, '9': 1 }, perTest: { t1: { '1': 2, '7': 1, '8': 3, '9': 1 }, t2: { '7': 1, '8': 1, '9': 1 } } }, tests),
            files:  ['/p/w.js', '/p/c.js'],
            debug:  ['Dry run: of the mutants of 2 files the tests hand to a worker or a child process, 0 credited to the tests of the test files that start them and 3 reported as static (run against every test), and 3 credited to each of the 2 tests that ran'],
        });
    });

    it('without ignoreStatic (or with coverageAnalysis \'all\'), reports the mutants of a file credited to every test as static alone, and still credits the known launchers\' tests', () => {
        const tests = [test('t1', 'a.test.js'), test('t2', 'b.test.js')];
        const result = complete({ 'static': {}, perTest: { t1: { '1': 2 } } }, tests);

        const published = creditHandedCoverage(result, [every('/p/w.js', '7', '8'), both(['/p/a.test.js'], ['t1'], '/p/c.js', '9')], display, false);

        // t2 gets no entry: Stryker runs every test for a static mutant anyway.
        expect(published).toEqual({
            result: complete({ 'static': { '7': 1, '8': 1, '9': 1 }, perTest: { t1: { '1': 2, '9': 1 } } }, tests),
            files:  ['/p/w.js', '/p/c.js'],
            debug:  ['Dry run: of the mutants of 2 files the tests hand to a worker or a child process, 1 credited to the tests of the test files that start them and 3 reported as static (run against every test)'],
        });
    });

    it('with ignoreStatic, credits each test that ran with the every-test mutants up to the entry limit, and past it reports them as static only, with one warning that names them and the remedy', () => {
        const tests = [test('t1', 'a.test.js'), test('t2', 'b.test.js'), test('t3', 'b.test.js', TestStatus.Skipped)];
        const result = complete({ 'static': {}, perTest: { t1: { '1': 2 } } }, tests);
        const credits = [every('/p/w.js', '7', '8'), both(['/p/a.test.js'], ['t1'], '/p/c.js', '9')];

        // 3 ids × 2 tests that ran: 6 entries, at the limit, are added.
        const at = creditHandedCoverage(result, credits, display, true, 6);
        expect(coverageOf(at.result)).toEqual({ 'static': { '7': 1, '8': 1, '9': 1 }, perTest: { t1: { '1': 2, '7': 1, '8': 1, '9': 1 }, t2: { '7': 1, '8': 1, '9': 1 } } });
        expect(at.warning).toBeUndefined();

        // One past it: none is, and the launcher's test keeps its own credit.
        const over = creditHandedCoverage(result, credits, display, true, 5);
        expect(over.result).toEqual(complete({ 'static': { '7': 1, '8': 1, '9': 1 }, perTest: { t1: { '1': 2, '9': 1 } } }, tests));
        expect(over.files).toEqual(['/p/w.js', '/p/c.js']);
        expect(over.debug).toEqual([
            'Dry run: of the mutants of 2 files the tests hand to a worker or a child process, 1 credited to the tests of the test files that start them and 3 reported as static, '
            + 'and none credited to each of the 2 tests that ran (3 would take more than 5 per-test entries)',
        ]);
        expect(over.warning).toBe(
            'Dry run: 3 mutants of files the tests hand to a worker or a child process are covered by every test, but crediting each of the 2 tests that ran with them would take 6 per-test entries, '
            + 'more than the runner adds (5), so they are reported as static only. With ignoreStatic, Stryker ignores them, or runs only the tests known to start their file or seen to reach them. '
            + 'To test them, run without ignoreStatic, or write the path of the worker\'s or the child\'s file literally in the test file that starts it, so that the runner can tell which tests start it.'
        );
        // Within the limit, or without ignoreStatic, there is no warning at all.
        expect(Object.keys(at)).toEqual(['result', 'files', 'debug']);
        expect(Object.keys(creditHandedCoverage(result, credits, display, false, 0))).toEqual(['result', 'files', 'debug']);
    });

    it('bounds the every-test entries at 5,000,000 by default', () => {
        expect(EVERY_TEST_ENTRY_LIMIT).toBe(5_000_000);
        const tests = Array.from({ length: 1000 }, (_, index) => test(`t${index}`, 'a.test.js'));
        const ids = Array.from({ length: 5001 }, (_, index) => String(index));

        const published = creditHandedCoverage(complete({ 'static': {}, perTest: {} }, tests), [{ file: '/p/w.js', ids }], display, true);

        expect(coverageOf(published.result)?.perTest).toEqual({});
        expect(Object.keys(coverageOf(published.result)?.static ?? {})).toHaveLength(5001);
        expect(published.warning).toStartWith('Dry run: 5,001 mutants of files the tests hand to a worker or a child process are covered by every test, but crediting each of the 1,000 tests that ran with them would take 5,001,000 per-test entries, more than the runner adds (5,000,000), ');
    });

    it('credits a file started by test files and by every test to both: the tests\' entries, static, and each test that ran', () => {
        const tests = [test('other', 'c.test.js'), test('strong', 'a.test.js'), test('weak', 'a.test.js')];
        const published = creditHandedCoverage(complete({ 'static': { '9': 2 }, perTest: { other: { '1': 1 } } }, tests), [both(['/p/a.test.js'], ['strong'], '/p/lib.js', '7', '9')], display, true);

        expect(published).toEqual({
            result: complete({ 'static': { '7': 1, '9': 2 }, perTest: { other: { '1': 1, '7': 1, '9': 1 }, strong: { '7': 1, '9': 1 }, weak: { '7': 1, '9': 1 } } }, tests),
            files:  ['/p/lib.js'],
            debug:  ['Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 2 credited to the tests of the test files that start them and 1 reported as static (run against every test), and 2 credited to each of the 3 tests that ran'],
        });
    });

    it('keeps a mutant measured as static at its measured count, and credits it to its launchers\' tests and to each test all the same (ignoreStatic runs those), and still names its file (the reviewer\'s static-hybrid)', () => {
        const published = creditHandedCoverage(
            complete({ 'static': { '7': 4, '9': 0 }, perTest: { t1: { '8': 1 } } }, [test('t1', 'a.test.js'), test('t2', 'a.test.js')]),
            [every('/p/w.js', '7', '9'), started(['/p/a.test.js'], ['t1'], '/p/c.js', '7', '8')],
            display,
            true
        );

        // An id with a zero static count is not measured as static; one measured as static keeps its count of 4.
        expect(coverageOf(published.result)).toEqual({ 'static': { '7': 4, '9': 1 }, perTest: { t1: { '7': 1, '8': 1, '9': 1 }, t2: { '7': 1, '9': 1 } } });
        expect(published.files).toEqual(['/p/w.js', '/p/c.js']);
    });

    it('credits both ways in one result, and adds nothing, not even an empty entry, for a file with no mutant id, which it says at debug', () => {
        const published = creditHandedCoverage(
            complete({ 'static': {}, perTest: {} }),
            [every('/p/plain.js'), every('/p/w.js', '3'), started(['/p/a.test.js'], ['t1'], '/p/c.js', '4'), started(['/p/a.test.js'], ['t1'], '/p/none.js')],
            display,
            true
        );

        expect(coverageOf(published.result)).toEqual({ 'static': { '3': 1 }, perTest: { t1: { '3': 1, '4': 1 } } });
        expect(published.files).toEqual(['/p/w.js', '/p/c.js']);
        expect(published.debug).toEqual([
            'Dry run: plain.js, which the tests hand to a worker or a child process, holds no mutant id; none of its mutants is credited',
            'Dry run: none.js, which the tests hand to a worker or a child process, holds no mutant id; none of its mutants is credited',
            'Dry run: of the mutants of 4 files the tests hand to a worker or a child process, 1 credited to the tests of the test files that start them and 1 reported as static (run against every test), and 1 credited to each of the 1 tests that ran',
        ]);
        const idless = creditHandedCoverage(complete({ 'static': {}, perTest: {} }), [every('/p/plain.js'), started(['/p/a.test.js'], ['t9'], '/p/none.js')], display, true);
        expect(coverageOf(idless.result)).toEqual({ 'static': {}, perTest: {} });
    });

    it('names the files of a dry run whose hand-offs could not be read as what they are, and gives no advice on how to write a launch', () => {
        const credits: HandedCredit[] = [{ file: '/p/w.js', ids: ['1', '2'], unread: true }];
        const published = creditHandedCoverage(complete({ 'static': {}, perTest: {} }), credits, display, true);
        const over = creditHandedCoverage(complete({ 'static': {}, perTest: {} }), credits, display, true, 1);

        expect(coverageOf(published.result)).toEqual({ 'static': { '1': 1, '2': 1 }, perTest: { t1: { '1': 1, '2': 1 } } });
        expect(published.files).toEqual(['/p/w.js']);
        expect(published.debug).toEqual([
            'Dry run: of the mutants of 1 files that a worker or a child process may run, 0 credited to the tests of the test files that start them and 2 reported as static (run against every test), and 2 credited to each of the 1 tests that ran',
        ]);
        expect(over.warning).toStartWith('Dry run: 2 mutants of files that a worker or a child process may run are covered by every test, but ');
        expect(over.warning).toEndWith(' To test them, run without ignoreStatic.');
        // Beside a file the scan did find, too.
        expect(creditHandedCoverage(complete({ 'static': {}, perTest: {} }), [every('/p/c.js', '3'), ...credits], display, false).debug[0]).toContain('of 2 files that a worker or a child process may run, ');
    });

    it('publishes the ids of a file with more of them than a call can have arguments, both ways', () => {
        const ids = Array.from({ length: MANY }, (_, index) => String(index));
        // Where `push(...ids)` throws.
        expect(() => [].push(...(ids as never[]))).toThrow(RangeError);

        const toEvery = creditHandedCoverage(complete({ 'static': { '0': 2 }, perTest: {} }), [{ file: '/p/huge.js', ids }], display, true);
        const toTests = creditHandedCoverage(complete({ 'static': {}, perTest: {} }, []), [started(['/p/a.test.js'], ['t1'], '/p/huge.js', ...ids.slice(0, 1)), { file: '/p/big.js', ids, startedBy: { testFiles: ['/p/a.test.js'], tests: ['t1'] } }], display, true);

        expect(coverageOf(toEvery.result)?.static[String(MANY - 1)]).toBe(1);
        expect(coverageOf(toEvery.result)?.static['0']).toBe(2);
        expect(Object.keys(coverageOf(toEvery.result)?.perTest.t1 ?? {})).toHaveLength(MANY);
        expect(Object.keys(coverageOf(toTests.result)?.perTest.t1 ?? {})).toHaveLength(MANY);
    }, 60_000);

    it('returns as it is a result with no handed file, one without coverage (coverageAnalysis \'off\'), and one that is not Complete', () => {
        const withCoverage = complete({ 'static': {}, perTest: {} });
        const withoutCoverage = complete(undefined);
        const error: DryRunResult = { status: DryRunStatus.Error, errorMessage: 'e' };
        const timeout: DryRunResult = { status: DryRunStatus.Timeout };
        const unchanged = (result: DryRunResult): unknown => ({ result, files: [], debug: [] });

        for(const [result, credits] of [[withCoverage, []], [withoutCoverage, [every('/p/w.js', '1')]], [error, [every('/p/w.js', '1')]], [timeout, [started(['/p/a.test.js'], ['t1'], '/p/w.js', '1')]]] as const) {
            const published = creditHandedCoverage(result, credits, display, true);
            expect(published).toEqual(unchanged(result) as typeof published);
            expect(published.result).toBe(result);
        }
    });
});
