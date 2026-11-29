/**
 * The parts of a load-failure killedBy, one by one (bun-test-runner.load-failure-killers.test.ts
 * tests them through BunTestRunner): the dry run's index of ids by file and the registry reader's
 * checks on it, which header a block was printed right below, which file of the spawn a header
 * names, and whether bun's summary shows that no test ran. The outputs are shaped as bun 1.4.5
 * prints them with onlyFailures (the mutant runs' setting).
 */

import path from 'node:path';
import { TestStatus, type FailedTestResult, type SkippedTestResult, type SuccessTestResult } from '@stryker-mutator/api/test-runner';
import { describe, expect, it } from 'bun:test';
import { creditLoadFailures, indexTestIdsByFile, noTestRan, parseTestIdsByFile, runFileResolver } from '../../src/load-failure-killers.js';
import { blockHeaderFiles, parseUnhandledErrorBlocks } from '../../src/parsers/unhandled-errors.js';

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

    it.each([
        ['no file list', { testFiles: undefined }],
        ['an empty file list', { testFiles: [] }],
        ['no index', { byFile: undefined }],
        ['a file list without the file', { testFiles: [BETA] }],
        ['no covering test of the file', { covering: new Set([id(BETA, 'b1')]) }],
        ['an index without the file', { byFile: new Map([[BETA, [id(BETA, 'b1')]]]) }],
    ])('credits nothing with %s', (_label, change) => {
        expect(creditLoadFailures({ ...run, ...change })).toEqual({ killedBy: [], files: [] });
    });
});
