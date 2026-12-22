/**
 * Test names that bun prints or matches differently from their ids (real bun children, bun 1.5.0).
 *
 * Each case is a project of one test file, run through a real BunTestRunner: a dry run, then the
 * same mutant with every test as its covering tests (a `--test-name-pattern` run), and with none
 * (a full-suite run). Both runs must see the kill, and credit the failing test or nobody.
 */

import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, MutantRunStatus, type MutantRunOptions } from '@stryker-mutator/api/test-runner';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import { killAllLiveChildren, removeSignalCleanup } from '../../src/process-runner.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import { rememberEnv } from '../helpers/env.js';
import { allowRealTimersFromSource } from '../real-clock-guard.js';
import { resetAllMocks } from '../test-preload.js';

// Real bun children: the runner's own timers have to run on real time here.
allowRealTimersFromSource();

const ESC = '\u001B';

const silentLogger = {
    debug:          () => {},
    info:           () => {},
    warn:           () => {},
    error:          () => {},
    trace:          () => {},
    fatal:          () => {},
    isDebugEnabled: () => false,
    isInfoEnabled:  () => false,
    isWarnEnabled:  () => false,
    isErrorEnabled: () => false,
    isTraceEnabled: () => false,
    isFatalEnabled: () => false,
} as unknown as Logger;

/** Tests with these titles, of which the mutant makes the first fail. */
const titled = (...titles: string[]): string => titles
    .map((title, index) => `test(${JSON.stringify(title)}, () => { expect(M && ${index} === 0).toBe(false); });`)
    .join('\n');

interface Case {
    name:     string
    /** The test file's body; `M` is whether the mutant is active. */
    body:     string
    /** The dry run's ids, without the file. */
    ids:      string[]
    /** The ids credited, without the file. */
    killedBy: string[]
}

const CASES: Case[] = [
    // The covering test does not run under its old name.
    { name: 'the mutant changes a title', body: "test('foo ' + (M ? 'new' : 'old'), () => { expect(M).toBe(false); }); test('bar', () => {});", ids: ['bar', 'foo old'], killedBy: [] },
    { name: 'the mutant changes a title, beside a skipped test named like another', body: "test('foo ' + (M ? 'new' : 'old'), () => { expect(M).toBe(false); }); test('bar', () => {}); test.skip('bar', () => {});", ids: ['bar', 'foo old'], killedBy: [] },
    // Numbered ids that are other tests' titles.
    { name: 'a title that is another one with a number', body: titled('x', 'x [0]', 'x'), ids: ['x [0]', 'x [1]', 'x [2]'], killedBy: ['x [1]', 'x [2]'] },
    { name: 'a title that is a numbered normalized one', body: titled('a\tb', 'a_b', 'a_b [0]'), ids: ['a_b [0]', 'a_b [1]', 'a_b [2]'], killedBy: ['a_b [1]'] },
    // Names no pattern can select.
    { name: 'an empty title', body: titled('', 'x'), ids: ['(unnamed)', 'x'], killedBy: ['(unnamed)'] },
    { name: 'a NUL in a title', body: titled('x\0y', 'x'), ids: ['x', 'x_y'], killedBy: ['x_y'] },
    // Describe blocks without a title.
    { name: 'a describe block with an empty title', body: "describe('', () => { test('u', () => { expect(M).toBe(false); }); }); test('v', () => {});", ids: [' > u', 'v'], killedBy: [' > u'] },
    { name: 'a describe block with no title', body: "describe(() => { test('u', () => { expect(M).toBe(false); }); }); test('v', () => {});", ids: ['(unnamed) > u', 'v'], killedBy: ['(unnamed) > u'] },
    { name: 'a test with no title', body: "test(() => { expect(M).toBe(false); }); test('v', () => {});", ids: ['(unnamed)', 'v'], killedBy: ['(unnamed)'] },
    { name: 'a describe block really titled (unnamed), beside a test the mutant enables', body: "describe('(unnamed)', () => { test('u', () => { expect(M).toBe(false); }); }); test.skipIf(!M)('u', () => {});", ids: ['(unnamed) > u'], killedBy: ['(unnamed) > u'] },
    // Titles that differ in what an id leaves out.
    { name: 'a leading space', body: titled(' x', 'x'), ids: [' x', 'x'], killedBy: [' x'] },
    { name: 'a trailing tab', body: titled('x\t', 'x'), ids: ['x', 'x_'], killedBy: ['x_'] },
    { name: 'a carriage return', body: titled('x\ry', 'x'), ids: ['x', 'x_y'], killedBy: ['x_y'] },
    { name: 'a colour code, beside the same text without', body: titled(`${ESC}[31mred${ESC}[0m`, 'red'), ids: ['_[31mred_[0m', 'red'], killedBy: [] },
    { name: 'a title over two lines, beside its first line', body: titled('x\ny', 'x'), ids: ['x', 'x_y'], killedBy: [] },
    // What bun adds to a name, and lines that only look like a result.
    { name: 'a retried test', body: "test('x', () => { expect(M).toBe(false); }, { retry: 1 }); test('y', () => {});", ids: ['x', 'y'], killedBy: ['x'] },
    { name: 'a retried test, beside one titled like its second attempt', body: "test('x', () => { expect(M).toBe(false); }, { retry: 1 }); test('x (attempt 2)', () => {});", ids: ['x', 'x (attempt 2)'], killedBy: [] },
    { name: 'an error whose text looks like a failed test', body: String.raw`test('p', () => {}); test('q', () => { if(M) { throw new Error('oops\n(fail) p [0.09ms]'); } });`, ids: ['p', 'q'], killedBy: ['q'] },
    { name: 'a load error whose text looks like a failed test', body: String.raw`test('p', () => {}); if(M) { throw new Error('oops\n(fail) p [0.09ms]'); } test('q', () => {});`, ids: ['p', 'q'], killedBy: ['p', 'q'] },
    // Nothing in the output tells these apart.
    { name: 'two tests with one name', body: titled('same', 'same'), ids: ['same [0]', 'same [1]'], killedBy: ['same [0]', 'same [1]'] },
];

const FILE = 'a.test.ts';
const byText = (a: string, b: string): number => a.localeCompare(b);

let tempDir: string;
let restoreEnv: () => void;
let originalCwd: string;
let runner: BunTestRunner;

beforeEach(async () => {
    restoreEnv = rememberEnv();
    // Both change what a bun child prints, and FORCE_COLOR also breaks the inspector-URL scrape.
    Reflect.deleteProperty(process.env, 'CLAUDECODE');
    Reflect.deleteProperty(process.env, 'FORCE_COLOR');
    originalCwd = process.cwd();
    tempDir = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(tmpdir(), 'test-names-integration-')));
    process.chdir(tempDir);
});

afterEach(async () => {
    await runner.dispose();
    await fsPromises.rm(await resolveRunTempDir(), { recursive: true, force: true });
    process.chdir(originalCwd);
    restoreEnv();
    await fsPromises.rm(tempDir, { recursive: true, force: true });
    killAllLiveChildren();
    removeSignalCleanup();
    resetAllMocks();
});

/** The dry run's ids of a project with this test file, and a run of its mutant with the given covering tests. */
async function project(body: string): Promise<{ ids: string[], mutantRun: (testFilter?: string[]) => ReturnType<BunTestRunner['mutantRun']> }> {
    const file = path.join(tempDir, FILE);
    await fsPromises.writeFile(file, `import { describe, expect, test } from 'bun:test';\nconst M = globalThis.__stryker__?.activeMutant === '1';\n${body}\n`);
    runner = new BunTestRunner(silentLogger, {
        bun:              { bunPath: 'bun', timeout: 60_000, inspectorTimeout: 30_000, maxSpawnDepth: 2, testFiles: [file] },
        coverageAnalysis: 'perTest',
        testRunner:       { name: 'bun' },
    } as unknown as StrykerOptions);
    await runner.init();
    const dryRun = await runner.dryRun();
    if(dryRun.status !== DryRunStatus.Complete) {
        throw new Error(`the dry run ended ${dryRun.status}`);
    }
    return {
        ids:       dryRun.tests.map(({ id }) => id),
        mutantRun: async testFilter => runner.mutantRun({ activeMutant: { id: '1' }, testFilter, sandboxFileName: path.join(tempDir, 'source.js'), timeout: 30_000 } as unknown as MutantRunOptions),
    };
}

describe('a mutant that makes a test fail is Killed, and only that test is credited', () => {
    test.each(CASES)('$name', async ({ body, ids, killedBy }) => {
        const { ids: dryRunIds, mutantRun } = await project(body);

        expect(dryRunIds.toSorted(byText)).toEqual(ids.map(id => `${FILE} > ${id}`).toSorted(byText));
        const killed = { status: MutantRunStatus.Killed, killedBy: killedBy.map(id => `${FILE} > ${id}`) };
        expect(await mutantRun(dryRunIds)).toMatchObject(killed);
        expect(await mutantRun()).toMatchObject(killed);
    }, 60_000);
});

test('a test of an untitled describe block with a covering test\'s name does not hide that the covering one did not run', async () => {
    const { mutantRun } = await project("describe(() => { test('x', () => {}); }); test(M ? 'new' : 'x', () => { expect(M).toBe(false); });");

    expect(await mutantRun([`${FILE} > x`])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
}, 60_000);

test('a mutant no test notices survives its covering tests, with no full-suite run after them', async () => {
    const { ids, mutantRun } = await project("test('a', () => {}); test('a', () => {}); test.skip('b', () => {}); test.todo('c'); test('r', () => {}, { repeats: 2 }); test('other', () => {});");

    const result = await mutantRun(ids.filter(id => !id.endsWith('other')));

    // The full suite would count the fourth test that passes, and the skipped ones.
    expect(result).toEqual({ status: MutantRunStatus.Survived, nrOfTests: 3 });
}, 60_000);
