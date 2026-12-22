/**
 * The parts of a load-failure killedBy, one by one (bun-test-runner.load-failure-killers.test.ts
 * tests them through BunTestRunner): the dry run's index of ids by file and the registry reader's
 * checks on it, which header a block was printed right below, which file of the spawn a header
 * names, whether bun's summary shows that no test ran, which condition refused a credit, which
 * files a run where other tests may have run asks to re-run alone, what such a run alone and its
 * control run without the mutant must show for its file to be credited, which control verdicts
 * are kept, and the time limit a run alone gets. The outputs are shaped as bun 1.4.5 prints them with
 * onlyFailures (the mutant runs' setting).
 */

import path from 'node:path';
import { TestStatus, type FailedTestResult, type SkippedTestResult, type SuccessTestResult } from '@stryker-mutator/api/test-runner';
import { describe, expect, it } from 'bun:test';
import {
    beyondCapText,
    CONFIRMATION_TERMINATION_MS,
    confirmationTimeout,
    controlNotRun,
    creditAfterDisposal,
    creditFromSoloRuns,
    creditLoadFailures,
    indexTestIdsByFile,
    isCacheableControl,
    judgeControlRun,
    judgeSoloRun,
    MAX_SOLO_CONFIRMATIONS,
    MIN_CONFIRMATION_RUN_MS,
    noTestRan,
    parseTestIdsByFile,
    runFileResolver,
    soloNotRun,
    withControl,
    type LoadFailureCandidate,
    type LoadFailureRefused,
    type LoadFailureRun,
    type SoloRun,
    type SoloVerdict
} from '../../src/load-failure-killers.js';
import { blockHeaderFiles, parseUnhandledErrorBlocks } from '../../src/parsers/unhandled-errors.js';
import { KILL_GRACE_PERIOD_MS, STDIO_CLOSE_GRACE_MS, TERMINATION_WORST_CASE_MS } from '../../src/process-runner.js';

const CWD = '/work/project';
const ALPHA = 'tests/alpha.test.ts';
const BETA = 'tests/beta.test.ts';
const RULE = '-'.repeat(31);
const id = (file: string, name: string): string => `${file} > ${name}`;

/** A block as bun prints it right below the header of `file` (no header for undefined). */
function block(file: string | undefined, error = 'TypeError: boom at load'): string[] {
    return [...file === undefined ? [] : ['', `${file}:`], '', '# Unhandled error between tests', RULE, error, '      at /work/project/src/boom.ts:1:7', RULE, ''];
}

type Result = SuccessTestResult | FailedTestResult | SkippedTestResult;

function result(testId: string, fileName: string | undefined, status: TestStatus = TestStatus.Success): Result {
    return { id: testId, name: testId, fileName, status, timeSpentMs: 1 } as Result;
}

describe('indexTestIdsByFile', () => {
    it('indexes each file\'s ids in order, without skipped tests or tests with no file', () => {
        const index = indexTestIdsByFile([
            result(id(ALPHA, 'a1'), ALPHA),
            result(id(BETA, 'b1'), BETA, TestStatus.Failed),
            result(id(ALPHA, 'a2'), ALPHA, TestStatus.Skipped),
            result(id(ALPHA, 'a3'), ALPHA),
            result('bare test', undefined),
        ]);

        expect([...index]).toEqual([[ALPHA, [id(ALPHA, 'a1'), id(ALPHA, 'a3')]], [BETA, [id(BETA, 'b1')]]]);
    });

    it('leaves out the whole file, the ids that do start with it included, when one of its ids does not', () => {
        const index = indexTestIdsByFile([
            result(id(ALPHA, 'a1'), ALPHA),
            result(id('tests/al_pha.test.ts', 'a2'), ALPHA),
            result(id(ALPHA, 'a3'), ALPHA),
            result(id(BETA, 'b1'), BETA),
        ]);

        expect([...index]).toEqual([[BETA, [id(BETA, 'b1')]]]);
    });

    it('treats an id that only starts with the file\'s name as not the file\'s', () => {
        expect([...indexTestIdsByFile([result(id(ALPHA, 'a1'), 'tests/alpha')])]).toEqual([]);
    });
});

describe('parseTestIdsByFile', () => {
    const known = new Set([id(ALPHA, 'a1'), id(ALPHA, 'a2'), id(BETA, 'b1')]);

    it('reads what indexTestIdsByFile writes', () => {
        const entries: [string, string[]][] = [[ALPHA, [id(ALPHA, 'a1'), id(ALPHA, 'a2')]], [BETA, [id(BETA, 'b1')]]];

        expect(parseTestIdsByFile(entries, known)).toEqual(new Map(entries));
        expect(parseTestIdsByFile([], known)).toEqual(new Map());
    });

    it.each([
        ['not an array', { [ALPHA]: [id(ALPHA, 'a1')] }],
        ['an id under a file it does not start with', [[ALPHA, [id(ALPHA, 'a1'), id(BETA, 'b1')]]]],
        ['a file listed twice', [[ALPHA, [id(ALPHA, 'a1')]], [ALPHA, [id(ALPHA, 'a2')]]]],
        ['an id the registry does not know', [[ALPHA, [id(ALPHA, 'gone')]]]],
        ['an entry whose file is not a string', [[42, []]]],
    ])('rejects the whole field for %s', (_label, value) => {
        expect(parseTestIdsByFile(value, known)).toBeUndefined();
    });

    it.each([
        ['an id that is not a string beside ids that are', [[ALPHA, [id(ALPHA, 'a1'), 7]]]],
        ['only an id that is not a string', [[ALPHA, [7]]]],
    ])('rejects the whole field for %s, even when a corrupt registry lists that id among its test names', (_label, value) => {
        const corrupt = new Set<unknown>([...known, 7]) as ReadonlySet<string>;

        expect(parseTestIdsByFile(value, corrupt)).toBeUndefined();
    });
});

describe('runFileResolver', () => {
    it('names the spawned file a header resolves to, relative to the child\'s cwd, absolute or ./-relative in the list', () => {
        const fileOf = runFileResolver([path.join(CWD, ALPHA), `./${BETA}`, '../outside/o.test.ts'], CWD);

        expect(fileOf(`${ALPHA}:`)).toBe(path.join(CWD, ALPHA));
        expect(fileOf(`${BETA}:`)).toBe(path.join(CWD, BETA));
        expect(fileOf('../outside/o.test.ts:')).toBe('/work/outside/o.test.ts');
        expect(fileOf(`::group::${ALPHA}:`)).toBe(path.join(CWD, ALPHA));
    });

    it('names nothing for a line that is no header of a spawned file', () => {
        const fileOf = runFileResolver([ALPHA], CWD);

        expect(fileOf(ALPHA)).toBeUndefined();
        expect(fileOf(`${BETA}:`)).toBeUndefined();
        expect(fileOf(':')).toBeUndefined();
        expect(fileOf('Expected:')).toBeUndefined();
    });

    it('names nothing for a spawned file\'s name followed by a character other than the colon', () => {
        expect(runFileResolver([ALPHA], CWD)(`${ALPHA};`)).toBeUndefined();
    });

    it('names nothing for a header with an empty name, which would resolve to the working directory a directory entry stands for', () => {
        const fileOf = runFileResolver(['.'], CWD);

        expect(fileOf(':')).toBeUndefined();
        expect(fileOf('::group:::')).toBeUndefined();
    });

    it('names no file below a directory entry: only listed files are known to be the run\'s', () => {
        expect(runFileResolver(['tests'], CWD)(`${ALPHA}:`)).toBeUndefined();
    });

    it('names more than one for a ::group:: header that is both a spawned file\'s literal name and another\'s prefixed one', () => {
        expect(runFileResolver([ALPHA, `::group::${ALPHA}`], CWD)(`::group::${ALPHA}:`)).toBeNull();
        expect(runFileResolver([`::group::${ALPHA}`], CWD)(`::group::${ALPHA}:`)).toBe(path.join(CWD, `::group::${ALPHA}`));
    });

    it('names more than one for a spawned file that shares its dry-run key with another (a nested Stryker sandbox)', () => {
        const fileOf = runFileResolver([ALPHA, `foreign/.stryker-tmp/sandbox-other/${ALPHA}`], CWD);

        expect(fileOf(`${ALPHA}:`)).toBeNull();
        expect(fileOf(`foreign/.stryker-tmp/sandbox-other/${ALPHA}:`)).toBeNull();
    });

    it('names more than one for a nested sandbox copy run without the project\'s own file: its key names that file', () => {
        expect(runFileResolver([`foreign/.stryker-tmp/sandbox-other/${ALPHA}`], CWD)(`foreign/.stryker-tmp/sandbox-other/${ALPHA}:`)).toBeNull();
    });

    it('names the file inside a sandbox working directory, whose key is relative to the sandbox', () => {
        const sandbox = '/work/project/.stryker-tmp/sandbox-1';

        expect(runFileResolver([path.join(sandbox, ALPHA)], sandbox)(`${ALPHA}:`)).toBe(path.join(sandbox, ALPHA));
    });
});

describe('blockHeaderFiles', () => {
    const fileOf = runFileResolver([ALPHA, BETA, 'tests/b:bad.test.ts'], CWD);
    const headersOf = (lines: string[]): (string | undefined)[] => blockHeaderFiles(lines.join('\n'), fileOf);

    it('names the file of the header right above each block, blank lines between', () => {
        expect(headersOf([...block(ALPHA), ...block(BETA)])).toEqual([path.join(CWD, ALPHA), path.join(CWD, BETA)]);
    });

    it('carries no header over to a later block, unlike parseUnhandledErrorBlocks', () => {
        const lines = [...block(ALPHA), ...block(undefined, 'error: Cannot call test() after the test run has completed')];

        expect(headersOf(lines)).toEqual([path.join(CWD, ALPHA), undefined]);
        expect(parseUnhandledErrorBlocks(lines.join('\n')).map(parsed => parsed.headerFile)).toEqual([ALPHA, ALPHA]);
    });

    it('names a spawned file whose header has no test-file shape', () => {
        expect(headersOf(block('tests/b:bad.test.ts'))).toEqual([path.join(CWD, 'tests/b:bad.test.ts')]);
    });

    it('names the file when output that is no header comes before its header', () => {
        expect(headersOf(['some earlier output', '', `${ALPHA}:`, '', '# Unhandled error between tests', RULE, 'error: x', RULE])).toEqual([path.join(CWD, ALPHA)]);
    });

    it.each([
        ['another spawned file\'s header and output before it (the header in effect for parseUnhandledErrorBlocks)', ['', `${ALPHA}:`, 'alpha logs', ...block('tests/b:bad.test.ts')]],
        ['output of the file between its header and the block', ['', `${ALPHA}:`, 'loading alpha', '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
        ['a header bun prints for no file of the run right above it', ['', `${ALPHA}:`, '', 'tests/unknown-spec.ts:', '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
        ['a header of another spawned file printed after bun\'s own', ['', `${BETA}:`, `${ALPHA}:`, '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
        ['a header of another spawned file printed before bun\'s own', ['', `${ALPHA}:`, `${BETA}:`, '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
        ['the header of a spawned file with no test-file shape printed before bun\'s own', ['', 'tests/b:bad.test.ts:', `${ALPHA}:`, '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
        ['a test-file-shaped header of a file outside the run printed before bun\'s own', ['', 'tests/other.test.ts:', `${BETA}:`, '', '# Unhandled error between tests', RULE, 'error: x', RULE]],
    ])('names nothing for %s', (_label, lines) => {
        expect(headersOf(lines)).toEqual([undefined]);
    });
});

describe('noTestRan', () => {
    const summary = (...lines: string[]): string => ['', ...lines].join('\n');

    it.each([
        ['one file that failed to load', summary(' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file. [10.00ms]'), 1],
        ['two', summary(' 0 pass', ' 2 fail', ' 2 errors', 'Ran 2 tests across 2 files. [13.00ms]'), 2],
        ['a describe body that throws before its tests register', summary(' 0 pass', ' 0 fail', ' 1 error', 'Ran 0 tests across 1 file. [15.00ms]'), 1],
        ['skipped and pending tests beside it', summary(' 0 pass', ' 1 skip', ' 1 todo', ' 1 fail', ' 1 error', 'Ran 3 tests across 2 files. [24.00ms]'), 1],
        ['tests a pattern filtered out', summary(' 0 pass', ' 1 filtered out', ' 1 fail', ' 1 error', 'Ran 1 test across 2 files. [23.00ms]'), 1],
        ['with bail, only the failure that stopped the run', summary('Ran 1 test across 2 files. [16.00ms]', 'Bailed out after 1 failure'), 1],
    ])('is true for %s', (_label, output, blocks) => {
        expect(noTestRan(output, blocks)).toBe(true);
    });

    it.each([
        ['a test that passed beside the block (a describe body or an afterAll hook)', summary(' 1 pass', ' 0 fail', ' 1 error', ' 1 expect() calls', 'Ran 1 test across 1 file. [17.00ms]'), 1],
        ['another file\'s tests that passed', summary(' 3 pass', ' 1 fail', ' 1 error', 'Ran 4 tests across 3 files. [14.00ms]'), 1],
        ['with bail, tests counted beside the failure', summary('Ran 3 tests across 2 files. [16.00ms]', 'Bailed out after 1 failure'), 1],
        ['with bail, a skipped test counted beside the failure', summary('Ran 2 tests across 2 files. [12.00ms]', 'Bailed out after 1 failure'), 1],
        ['more fails than blocks', summary(' 0 pass', ' 2 fail', ' 1 error', 'Ran 2 tests across 2 files.'), 1],
        ['a count that does not add up to the Ran line', summary(' 0 pass', ' 1 fail', ' 1 error', 'Ran 2 tests across 2 files.'), 1],
        ['no Ran line', summary(' 0 pass', ' 1 fail', ' 1 error'), 1],
        ['a pass count that the Ran line does not count', summary(' 1 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file.'), 1],
    ])('is false for %s', (_label, output, blocks) => {
        expect(noTestRan(output, blocks)).toBe(false);
    });
});

describe('creditLoadFailures', () => {
    const byFile = new Map([[ALPHA, [id(ALPHA, 'a1'), id(ALPHA, 'a2')]], [BETA, [id(BETA, 'b1')]]]);
    const stderr = [...block(ALPHA), ' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file.'].join('\n');
    const run = { stdout: '', stderr, testFiles: [ALPHA, BETA], cwd: CWD, byFile, covering: new Set<string>() };

    it('credits the file\'s selected tests: all without covering tests, else the covering ones', () => {
        expect(creditLoadFailures(run)).toEqual({ killedBy: [id(ALPHA, 'a1'), id(ALPHA, 'a2')], files: [ALPHA] });
        expect(creditLoadFailures({ ...run, covering: new Set([id(ALPHA, 'a2'), id(BETA, 'b1')]) })).toEqual({ killedBy: [id(ALPHA, 'a2')], files: [ALPHA] });
    });

    const NO_HEADER = 'no error block was printed right below the header of exactly one file of the run';
    const NOTHING_SELECTED = `no selected test belongs to the file(s) the error blocks name (${ALPHA})`;

    it.each([
        ['no file list', { testFiles: undefined }, 'the run handed bun no file list, so which files it ran is not known'],
        ['an empty file list', { testFiles: [] }, NO_HEADER],
        ['no index', { byFile: undefined }, 'there is no usable dry-run index of test ids by file'],
        ['a file list without the file', { testFiles: [BETA] }, NO_HEADER],
        ['no covering test of the file', { covering: new Set([id(BETA, 'b1')]) }, NOTHING_SELECTED],
        ['an index without the file', { byFile: new Map([[BETA, [id(BETA, 'b1')]]]) }, NOTHING_SELECTED],
    ])('credits nothing with %s, and says so', (_label, change, refusal) => {
        expect(creditLoadFailures({ ...run, ...change })).toEqual({ killedBy: [], files: [], refusal });
    });

    it('names every file the blocks were printed under when none has a selected test', () => {
        const both = [...block(ALPHA), ...block(BETA), ' 0 pass', ' 2 fail', ' 2 errors', 'Ran 2 tests across 2 files.'].join('\n');

        expect(creditLoadFailures({ ...run, stderr: both, covering: new Set(['tests/gamma.test.ts > g1']) })).toEqual({
            killedBy: [],
            files:    [],
            refusal:  `no selected test belongs to the file(s) the error blocks name (${ALPHA}, ${BETA})`,
        });
    });

    it('credits only the selected tests the run\'s pattern selects, and nothing when it selects none of them', () => {
        const covering = new Set([id(ALPHA, 'a1'), id(ALPHA, 'a2')]);

        expect(creditLoadFailures({ ...run, covering, selects: testId => testId !== id(ALPHA, 'a2') })).toEqual({ killedBy: [id(ALPHA, 'a1')], files: [ALPHA] });
        expect(creditLoadFailures({ ...run, selects: testId => testId === id(ALPHA, 'a2') })).toEqual({ killedBy: [id(ALPHA, 'a2')], files: [ALPHA] });
        expect(creditLoadFailures({ ...run, covering, selects: () => false })).toEqual({ killedBy: [], files: [], refusal: NOTHING_SELECTED });
    });

    describe('when bun\'s summary does not show that no other test ran', () => {
        const GAMMA = 'tests/gamma.test.ts';
        const DELTA = 'tests/delta.test.ts';
        const all = [ALPHA, BETA, GAMMA, DELTA];
        const index = new Map(all.map(file => [file, [id(file, 'one'), id(file, 'two')]]));
        /** A run without bail in which `passed` tests passed beside a block under each of `files`. */
        const otherTestsRan = (files: string[], passed = 1): LoadFailureRun => ({
            stdout:    '',
            stderr:    [...files.flatMap(file => block(file)), ` ${passed} pass`, ` ${files.length} fail`, ` ${files.length} errors`, `Ran ${passed + files.length} tests across ${all.length} files.`].join('\n'),
            testFiles: all,
            cwd:       CWD,
            byFile:    index,
            covering:  new Set<string>(),
        });
        const otherTests = (summary: string): string => `bun's summary does not show that no other test ran (summary: ${summary})`;
        const candidate = (file: string, selected = [id(file, 'one'), id(file, 'two')]): LoadFailureCandidate => ({ path: path.join(CWD, file), file, selected });

        it('credits nothing directly, and asks for each file a block names to be re-run alone, with its selected tests', () => {
            expect(creditLoadFailures(otherTestsRan([BETA]))).toEqual({
                killedBy: [],
                files:    [],
                refusal:  otherTests('1 pass / 1 fail / 1 errors / Ran 2 tests across 4 files.'),
                confirm:  { candidates: [candidate(BETA)], beyondCap: [] },
            });
        });

        it('asks only for the covering tests of a narrowed run, and not for a file with none', () => {
            const narrowed = { ...otherTestsRan([ALPHA, BETA]), covering: new Set([id(BETA, 'two'), id(GAMMA, 'one')]) };

            expect(creditLoadFailures(narrowed).confirm).toEqual({ candidates: [candidate(BETA, [id(BETA, 'two')])], beyondCap: [] });
        });

        it(`asks for at most ${MAX_SOLO_CONFIRMATIONS} files, in the blocks' order, and names the rest as past the cap`, () => {
            expect(MAX_SOLO_CONFIRMATIONS).toBe(3);
            expect(creditLoadFailures(otherTestsRan([DELTA, BETA, ALPHA, GAMMA])).confirm).toEqual({
                candidates: [candidate(DELTA), candidate(BETA), candidate(ALPHA)],
                beyondCap:  [GAMMA],
            });
        });

        it('asks for a file once when two of its blocks name it', () => {
            const once = otherTestsRan([BETA]);
            const twice = { ...once, stderr: [...block(BETA), ...block(BETA), ...once.stderr.split('\n').slice(block(BETA).length)].join('\n') };

            expect(creditLoadFailures(twice).confirm?.candidates).toEqual([candidate(BETA)]);
        });

        it('asks for nothing when the run was that one file alone, which a re-run would repeat', () => {
            const alone = { ...otherTestsRan([BETA]), testFiles: [BETA, `./${BETA}`] };

            expect(creditLoadFailures(alone)).toEqual({
                killedBy: [],
                files:    [],
                refusal:  `${otherTests('1 pass / 1 fail / 1 errors / Ran 2 tests across 4 files.')}, and the run was that one file alone, so re-running it alone would repeat the run`,
            });
        });

        it('says when bun printed no summary at all', () => {
            const cut = { ...otherTestsRan([BETA]), stderr: block(BETA).join('\n') };

            expect(creditLoadFailures(cut).refusal).toBe(otherTests('none'));
        });
    });

    /**
     * Issue #9, as bun 1.4.5 prints a static mutant's run with bail: the likely-killer order hands bun a namesake
     * `types.test.ts` that never reaches the mutated module first, its test passes (hidden by onlyFailures), and the next
     * file, which reaches the module only through another import, fails to load. Bail stops the run there.
     */
    describe('a static run with bail in which another file\'s tests passed before the file that failed to load (issue #9)', () => {
        const NAMESAKE = 'tests/unit/other/types.test.ts';
        const SAGA = 'tests/unit/services/allowlist-saga/types.test.ts';
        const BACKEND = 'tests/unit/storage/session-journal/backend.test.ts';
        const sagaIds = [id(SAGA, 's1'), id(SAGA, 's2')];
        const staticRun = {
            stdout:    'bun test v1.4.5 (a7733435c)\n',
            stderr:    [...block(SAGA), 'Ran 2 tests across 2 files. [6.00ms]', 'Bailed out after 1 failure', ''].join('\n'),
            testFiles: [NAMESAKE, SAGA, BACKEND],
            cwd:       CWD,
            byFile:    new Map([[NAMESAKE, [id(NAMESAKE, 'n1')]], [SAGA, sagaIds], [BACKEND, [id(BACKEND, 'b1')]]]),
            covering:  new Set<string>(),
        };

        it('resolves the block to the failed file\'s header, though two files of the run share its base name', () => {
            expect(blockHeaderFiles(staticRun.stderr, runFileResolver(staticRun.testFiles, CWD))).toEqual([path.join(CWD, SAGA)]);
        });

        it('is rejected by noTestRan, which counts the namesake\'s passing test in the whole run\'s Ran line', () => {
            expect(noTestRan(`${staticRun.stdout}\n${staticRun.stderr}`, 1)).toBe(false);
        });

        it('credits nothing directly, and asks for the failed file alone to be re-run, not the namesake or the file bail stopped', () => {
            const sagaCandidate = { path: path.join(CWD, SAGA), file: SAGA, selected: sagaIds };

            expect(creditLoadFailures(staticRun)).toEqual({
                killedBy: [],
                files:    [],
                refusal:  'bun\'s summary does not show that no other test ran (summary: Ran 2 tests across 2 files. [6.00ms] / Bailed out after 1 failure)',
                confirm:  { candidates: [sagaCandidate], beyondCap: [] },
            });
        });

        it('credits the failed file\'s tests once its run alone shows it failed to load with no test run', () => {
            const { refusal, confirm } = creditLoadFailures(staticRun) as LoadFailureRefused;
            const confirmation = confirm!;
            const [candidate] = confirmation.candidates;
            const verdict = judgeSoloRun(candidate, soloRun(block(SAGA), 'Ran 1 test across 1 file. [3.00ms]', 'Bailed out after 1 failure'), CWD);

            expect(verdict).toEqual({ confirmed: true });
            expect(creditFromSoloRuns(refusal, confirmation, [{ candidate, verdict }])).toEqual({ killedBy: sagaIds, files: [SAGA] });
        });
    });
});

/** A solo run's result: a non-zero exit with `lines` and then `summary` on stderr, and no failing test. */
function soloRun(lines: string[], ...summary: string[]): SoloRun {
    return { stdout: 'bun test v1.4.5 (a7733435c)\n', stderr: [...lines, ...summary, ''].join('\n'), exitCode: 1, signal: null, timedOut: false, hitLimitReached: false, failedTests: 0 };
}

describe('judgeSoloRun', () => {
    const candidate: LoadFailureCandidate = { path: path.join(CWD, ALPHA), file: ALPHA, selected: [id(ALPHA, 'a1')] };
    const failedToLoad = soloRun(block(ALPHA), ' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file. [5.00ms]');
    const summary = '(summary: 0 pass / 1 fail / 1 error / Ran 1 test across 1 file. [5.00ms])';

    it('confirms a run in which the file failed to load right below its own header and no test ran, with or without bail', () => {
        expect(judgeSoloRun(candidate, failedToLoad, CWD)).toEqual({ confirmed: true });
        expect(judgeSoloRun(candidate, soloRun(block(ALPHA), 'Ran 1 test across 1 file. [5.00ms]', 'Bailed out after 1 failure'), CWD)).toEqual({ confirmed: true });
    });

    it.each([
        ['a run that could not start', { spawnError: 'spawn bun ENOENT', exitCode: null }, 'could not be started (spawn bun ENOENT)'],
        ['a run stopped at the time limit', { timedOut: true, exitCode: null, signal: 'SIGTERM' as const }, `was stopped by the runner (the mutant run's time limit, or a dispose) ${summary}`],
        ['a run stopped for its memory', { timedOut: true, memoryLimitExceeded: true, exitCode: null }, `exceeded bun.maxChildRss and was stopped ${summary}`],
        ['a run that reached the hit limit', { hitLimitReached: true }, `reached Stryker's hit limit ${summary}`],
        ['a run that died from a signal', { exitCode: null, signal: 'SIGSEGV' as const }, `was terminated by SIGSEGV ${summary}`],
        ['a run that exited 0', { exitCode: 0 }, `exited 0 ${summary}`],
        ['a run with a real failing test', { failedTests: 2 }, `reported 2 failing test(s) ${summary}`],
    ])('confirms nothing for %s, and says what it showed', (_label, change, shown) => {
        expect(judgeSoloRun(candidate, { ...failedToLoad, ...change }, CWD)).toEqual({ confirmed: false, shown });
    });

    it('confirms nothing for a run that passed, and shows its summary', () => {
        const passed = { ...soloRun([], ' 2 pass', ' 0 fail', 'Ran 2 tests across 1 file. [5.00ms]'), exitCode: 0 };

        expect(judgeSoloRun(candidate, passed, CWD)).toEqual({ confirmed: false, shown: 'exited 0 (summary: 2 pass / 0 fail / Ran 2 tests across 1 file. [5.00ms])' });
    });

    it.each([
        ['no block', soloRun([], ' 0 pass', ' 1 fail', 'Ran 1 test across 1 file.'), 'printed no error block (summary: 0 pass / 1 fail / Ran 1 test across 1 file.)'],
        ['a block under no header', soloRun(block(undefined), ' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file.'), 'printed no error block right below the file\'s header (summary: 0 pass / 1 fail / 1 error / Ran 1 test across 1 file.)'],
        ['a block under another file\'s header', soloRun(block(BETA), ' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file.'), 'printed no error block right below the file\'s header (summary: 0 pass / 1 fail / 1 error / Ran 1 test across 1 file.)'],
        ['a block beside a test that passed', soloRun(block(ALPHA), ' 1 pass', ' 0 fail', ' 1 error', 'Ran 1 test across 1 file.'), 'counted tests that ran beside the error block (summary: 1 pass / 0 fail / 1 error / Ran 1 test across 1 file.)'],
        ['a block beside a test bail counted', soloRun(block(ALPHA), 'Ran 2 tests across 1 file.', 'Bailed out after 1 failure'), 'counted tests that ran beside the error block (summary: Ran 2 tests across 1 file. / Bailed out after 1 failure)'],
    ])('confirms nothing for a run with %s', (_label, solo, shown) => {
        expect(judgeSoloRun(candidate, solo, CWD)).toEqual({ confirmed: false, shown });
    });
});

describe('creditFromSoloRuns', () => {
    const candidateOf = (file: string): LoadFailureCandidate => ({ path: path.join(CWD, file), file, selected: [id(file, 't1'), id(file, 't2')] });
    const [alpha, beta] = [candidateOf(ALPHA), candidateOf(BETA)];
    const REFUSAL = 'bun\'s summary does not show that no other test ran (summary: 3 pass)';
    const confirmed: SoloVerdict = { confirmed: true };
    const passed: SoloVerdict = { confirmed: false, shown: 'exited 0 (summary: 2 pass)' };

    it('credits only the files whose run alone confirmed the load failure, in the candidates\' order', () => {
        const confirmation = { candidates: [alpha, beta], beyondCap: [] };

        expect(creditFromSoloRuns(REFUSAL, confirmation, [{ candidate: alpha, verdict: passed }, { candidate: beta, verdict: confirmed }])).toEqual({ killedBy: [...beta.selected], files: [BETA] });
        expect(creditFromSoloRuns(REFUSAL, confirmation, [{ candidate: alpha, verdict: confirmed }, { candidate: beta, verdict: confirmed }])).toEqual({ killedBy: [...alpha.selected, ...beta.selected], files: [ALPHA, BETA] });
    });

    it('credits nothing when no run confirmed, and names each file and what its run alone showed', () => {
        const credit = creditFromSoloRuns(REFUSAL, { candidates: [alpha, beta], beyondCap: [] }, [{ candidate: alpha, verdict: passed }, { candidate: beta, verdict: soloNotRun('the mutant run\'s time limit had passed') }]);

        expect(credit).toEqual({
            killedBy: [],
            files:    [],
            refusal:  `${REFUSAL}, and re-run alone with the mutant, no file reproduced the load failure: ${ALPHA} exited 0 (summary: 2 pass); ${BETA} was not run: the mutant run's time limit had passed`,
        });
    });

    it('names the files past the cap, which give no credit', () => {
        const credit = creditFromSoloRuns(REFUSAL, { candidates: [alpha], beyondCap: ['tests/c.test.ts', 'tests/d.test.ts'] }, [{ candidate: alpha, verdict: passed }]);

        expect(credit.refusal).toEndWith(`${ALPHA} exited 0 (summary: 2 pass); 2 more file(s) past the cap of 3 were not re-run (tests/c.test.ts, tests/d.test.ts)`);
    });

    it('names no file past the cap when there is none', () => {
        expect(beyondCapText({ candidates: [alpha], beyondCap: [] })).toBe('');
    });
});

describe('creditAfterDisposal', () => {
    it('credits nothing, and says the runner was disposed', () => {
        expect(creditAfterDisposal('REFUSAL')).toEqual({
            killedBy: [],
            files:    [],
            refusal:  'REFUSAL, and the runner was disposed while files were being re-run alone, so nothing is credited from those runs',
        });
    });
});

describe('judgeControlRun', () => {
    const candidate: LoadFailureCandidate = { path: path.join(CWD, ALPHA), file: ALPHA, selected: [id(ALPHA, 'a1')] };
    const loads = { ...soloRun([], ' 2 pass', ' 0 fail', 'Ran 2 tests across 1 file. [5.00ms]'), exitCode: 0 };

    it('shows the file loading for a run that reached its summary with tests counted and printed no block, whether they passed or failed', () => {
        expect(judgeControlRun(candidate, loads, CWD)).toEqual({ outcome: 'loads' });
        // A failing test is not a load failure: the file loaded.
        expect(judgeControlRun(candidate, { ...soloRun(['', `${ALPHA}:`, '(fail) a1 [1.00ms]'], ' 1 pass', ' 1 fail', 'Ran 2 tests across 1 file.'), exitCode: 1 }, CWD)).toEqual({ outcome: 'loads' });
        expect(judgeControlRun(candidate, soloRun(['', `${ALPHA}:`, '(fail) a1 [1.00ms]'], 'Ran 1 test across 1 file.', 'Bailed out after 1 failure'), CWD)).toEqual({ outcome: 'loads' });
    });

    it('shows the file failing to load without the mutant too for a block right below its header', () => {
        expect(judgeControlRun(candidate, soloRun(block(ALPHA, 'Error: missing setup from a'), ' 0 pass', ' 1 fail', ' 1 error', 'Ran 1 test across 1 file.'), CWD)).toEqual({
            outcome: 'fails',
            shown:   'printed an error block right below the file\'s header without the mutant too (summary: 0 pass / 1 fail / 1 error / Ran 1 test across 1 file.)',
        });
        // A block beside a test that passed (a describe body that throws, say) is the file's own error without the mutant all the same.
        expect(judgeControlRun(candidate, soloRun(block(ALPHA), ' 1 pass', ' 0 fail', ' 1 error', 'Ran 1 test across 1 file.'), CWD).outcome).toBe('fails');
    });

    const summary = '(summary: 2 pass / 0 fail / Ran 2 tests across 1 file. [5.00ms])';
    it.each([
        ['a run that could not start', { spawnError: 'spawn bun EAGAIN', exitCode: null }, 'could not be started (spawn bun EAGAIN)'],
        ['a run stopped at the time limit or by a dispose', { timedOut: true, exitCode: null }, `was stopped by the runner (the mutant run's time limit, or a dispose) ${summary}`],
        ['a run stopped for its memory', { timedOut: true, memoryLimitExceeded: true, exitCode: null }, `exceeded bun.maxChildRss and was stopped ${summary}`],
        ['a run killed by a signal', { exitCode: null, signal: 'SIGKILL' as const }, `was terminated by SIGKILL ${summary}`],
        ['a block under no header', { stderr: [...block(undefined), ' 2 pass', ' 0 fail', 'Ran 2 tests across 1 file. [5.00ms]'].join('\n') }, `printed an error block that is not right below the file's header ${summary}`],
        ['a block under another file\'s header', { stderr: [...block(BETA), ' 2 pass', ' 0 fail', 'Ran 2 tests across 1 file. [5.00ms]'].join('\n') }, `printed an error block that is not right below the file's header ${summary}`],
        ['no summary (a process.exit at load)', { stderr: `\n${ALPHA}:\n` }, 'did not count a test that ran (summary: none)'],
        ['a summary that counts no test', { stderr: ' 0 pass\n 0 fail\nRan 0 tests across 1 file.\n' }, 'did not count a test that ran (summary: 0 pass / 0 fail / Ran 0 tests across 1 file.)'],
    ])('is inconclusive for %s, and says what it showed', (_label, change, shown) => {
        expect(judgeControlRun(candidate, { ...loads, ...change }, CWD)).toEqual({ outcome: 'inconclusive', shown });
    });
});

describe('isCacheableControl', () => {
    it('keeps what depends only on the file and the pattern, and not an inconclusive outcome', () => {
        expect(isCacheableControl({ outcome: 'loads' })).toBe(true);
        expect(isCacheableControl({ outcome: 'fails', shown: 'x' })).toBe(true);
        expect(isCacheableControl({ outcome: 'inconclusive', shown: 'x' })).toBe(false);
        expect(isCacheableControl(controlNotRun('the runner is being disposed'))).toBe(false);
    });
});

describe('withControl', () => {
    const passed: SoloVerdict = { confirmed: false, shown: 'exited 0 (summary: 2 pass)' };

    it('confirms a confirmed run alone only when its control run shows the file loading', () => {
        expect(withControl({ confirmed: true }, { outcome: 'loads' })).toEqual({ confirmed: true });
        expect(withControl({ confirmed: true }, { outcome: 'fails', shown: 'printed a block' })).toEqual({
            confirmed: false,
            shown:     'failed to load alone with the mutant, but its control run alone without the mutant printed a block, so the failure is not the mutant\'s',
        });
        expect(withControl({ confirmed: true }, controlNotRun('the runner is being disposed'))).toEqual({
            confirmed: false,
            shown:     'failed to load alone with the mutant, but its control run alone without the mutant was not run: the runner is being disposed, so whether it loads without the mutant is not known',
        });
    });

    it('leaves a run alone that confirmed nothing as it is', () => {
        expect(withControl(passed, { outcome: 'loads' })).toBe(passed);
        expect(withControl(passed, { outcome: 'fails', shown: 'x' })).toBe(passed);
    });
});

describe('confirmationTimeout', () => {
    const NOW = 1_000_000;

    it('gives what is left of the deadline less the worst case of stopping the run', () => {
        expect(CONFIRMATION_TERMINATION_MS).toBe(TERMINATION_WORST_CASE_MS);
        expect(TERMINATION_WORST_CASE_MS).toBe(KILL_GRACE_PERIOD_MS + STDIO_CLOSE_GRACE_MS);
        expect(confirmationTimeout(NOW + 10_000, NOW)).toEqual({ timeout: 10_000 - CONFIRMATION_TERMINATION_MS });
        // Even a child that ignores SIGTERM and holds its pipes open is gone by the deadline.
        const { timeout } = confirmationTimeout(NOW + 10_000, NOW);
        expect(NOW + timeout! + TERMINATION_WORST_CASE_MS).toBeLessThanOrEqual(NOW + 10_000);
    });

    it('gives the shortest useful limit when exactly that much is left', () => {
        expect(MIN_CONFIRMATION_RUN_MS).toBe(KILL_GRACE_PERIOD_MS);
        expect(confirmationTimeout(NOW + MIN_CONFIRMATION_RUN_MS + CONFIRMATION_TERMINATION_MS, NOW)).toEqual({ timeout: MIN_CONFIRMATION_RUN_MS });
    });

    it.each([
        ['less than a useful run is left', MIN_CONFIRMATION_RUN_MS + CONFIRMATION_TERMINATION_MS - 1, `${MIN_CONFIRMATION_RUN_MS + CONFIRMATION_TERMINATION_MS - 1} ms`],
        ['the deadline is now', 0, '0 ms'],
        ['the deadline has passed', -5000, '0 ms'],
    ])('makes no run when %s, and says why', (_label, left, shown) => {
        expect(confirmationTimeout(NOW + left, NOW)).toEqual({ notRun: `${shown} of the mutant run's time limit were left, less than the 500 ms a run alone needs plus the 2500 ms stopping it can take` });
    });
});
