/**
 * The mutant-run witness through real `bun test` children and Stryker's real
 * instrumentation: the first execution of the active mutant (the
 * instrumenter's own `++hitCount`) looks the watched files up in the module
 * cache, and a watched file found there is reported on one signed stderr line,
 * which the runner-side parser reads back.
 */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { readWatchListProblem, readWitnessReport } from '../../src/coverage/dry-run-plan.js';
import { generatePreloadScript, writeWatchList } from '../../src/coverage/preload-generator.js';
import { HIT_LIMIT_TOKEN_ENV, WATCH_LIST_ENV, WATCH_LIST_PROBLEM_SENTINEL, WITNESS_SENTINEL } from '../../src/coverage/preload-logic.js';
import { runBunTestChild, type BunChildResult } from '../helpers/bun-child.js';
import { instrument, mutantIds } from '../helpers/instrumenter.js';
import { resetFsMocks } from '../test-preload.js';

/** Babel, inside the instrumenter, warns on stderr about the age of its browser data unless told not to. */
const BROWSERSLIST_QUIET = 'BROWSERSLIST_IGNORE_OLD_DATA';
const browserslistQuiet = process.env[BROWSERSLIST_QUIET];

const TOKEN = '00112233445566778899aabbccddeeff';

/** The mutated sources, before instrumentation (paths relative to the project). */
const SOURCES: Record<string, string> = {
    // Watched: the dry run neither imported nor saw these.
    'src/flag.js':   'export const flag = true;\n',
    'src/flag2.js':  'export const v = 10;\n',
    'src/util.js':   'export function util(x) {\n  return x + 1;\n}\n',
    // Its mutant runs before the file it loads: the load is the mutant's doing.
    'src/induce.js': 'export function induce(n) {\n  const r = n + 1;\n  return require(\'./flag2.js\').v + r;\n}\n',
};

const TESTS: Record<string, string> = {
    // Loads a watched file, then reaches the mutant.
    'tests/fires.test.ts': [
        'import { expect, test } from \'bun:test\';',
        'import { flag } from \'../src/flag.js\';',
        'import { util } from \'../src/util.js\';',
        'test(\'uses util\', () => {',
        '    expect(flag).toBe(true);',
        '    // The preload removed the watch list\'s variable: a run of the runner inside the tests never sees it.',
        `    expect(process.env.${WATCH_LIST_ENV}).toBeUndefined();`,
        '    util(1);',
        '});',
        '',
    ].join('\n'),
    // Reaches the mutant, which then loads the watched file: it is not cached before, and is after.
    'tests/induced.test.ts': [
        'import { createRequire } from \'node:module\';',
        'import { expect, test } from \'bun:test\';',
        'import { induce } from \'../src/induce.js\';',
        'test(\'induces\', () => {',
        '    const cache = createRequire(import.meta.url).cache;',
        '    expect(process.env.WATCHED! in cache).toBe(false);',
        '    induce(1);',
        '    expect(process.env.WATCHED! in cache).toBe(true);',
        '});',
        '',
    ].join('\n'),
    // The same, after a project preload already ran the mutant: the watched file is cached before the test reaches the mutant.
    'tests/induced-again.test.ts': [
        'import { createRequire } from \'node:module\';',
        'import { expect, test } from \'bun:test\';',
        'import { induce } from \'../src/induce.js\';',
        'test(\'induces again\', () => {',
        '    expect(process.env.WATCHED! in createRequire(import.meta.url).cache).toBe(true);',
        '    induce(1);',
        '});',
        '',
    ].join('\n'),
    // The reviewer's non-interference fixture: no synchronous file read may happen during the mutated call.
    'tests/spy.test.ts': [
        'import fs from \'node:fs\';',
        'import { expect, spyOn, test } from \'bun:test\';',
        'import { flag } from \'../src/flag.js\';',
        'import { util } from \'../src/util.js\';',
        'test(\'the mutated call reads no file\', () => {',
        '    expect(flag).toBe(true);',
        '    const read = spyOn(fs, \'readFileSync\');',
        '    const resolve = spyOn(fs, \'realpathSync\');',
        '    try {',
        '        util(1);',
        '        expect(read).not.toHaveBeenCalled();',
        '        expect(resolve).not.toHaveBeenCalled();',
        '    } finally {',
        '        read.mockRestore();',
        '        resolve.mockRestore();',
        '    }',
        '});',
        '',
    ].join('\n'),
    // A project preload that runs the mutated code before the runner's preload.
    'tests/project-preload.ts': 'import { induce } from \'../src/induce.js\';\ninduce(1);\n',
};

let root: string;
let project: string;
let preload: string;
let utilMutant: string;
let induceMutant: string;
let listCount = 0;
const at = (relative: string): string => path.join(project, relative);

beforeAll(async () => {
    process.env[BROWSERSLIST_QUIET] = '1';
    // Resolved (macOS: /var -> /private/var): bun's module cache holds real paths, and the private directory check refuses a symlinked ancestor.
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-witness-')));
    project = path.join(root, 'project');
    await mkdir(path.join(project, 'src'), { recursive: true });
    await mkdir(path.join(project, 'tests'));
    const instrumented = await instrument(Object.fromEntries(Object.entries(SOURCES).map(([file, text]) => [at(file), text])));
    [utilMutant] = mutantIds(instrumented, at('src/util.js'), 'ArithmeticOperator', 'x - 1');
    [induceMutant] = mutantIds(instrumented, at('src/induce.js'), 'ArithmeticOperator', 'n - 1');
    for(const [file, text] of [...Object.entries(instrumented.files), ...Object.entries(TESTS).map(([relative, source]) => [at(relative), source])]) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files
        await writeFile(file, text);
    }
    preload = await generatePreloadScript({ tempDir: path.join(root, 'run'), coverageFile: path.join(root, 'unused.json') });
}, 60_000);

afterEach(() => {
    // The fixtures are written through node:fs/promises, whose shared mocks record every call.
    resetFsMocks();
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    if(browserslistQuiet === undefined) {
        delete process.env[BROWSERSLIST_QUIET];
    } else {
        process.env[BROWSERSLIST_QUIET] = browserslistQuiet;
    }
    resetFsMocks();
});

/** Write a watch list of these project files; resolves to its path. */
async function watchListOf(files: readonly string[]): Promise<string> {
    listCount++;
    const file = path.join(root, 'run', `watch-${listCount}.json`);
    await writeWatchList(file, files.map(relative => at(relative)));
    return file;
}

/** A mutant run of `testFile` with `mutant` active and the watch list `list`, as the runner starts one. */
async function mutantRun(testFile: string, mutant: string, list: string, extra: { preloads?: string[], env?: Record<string, string> } = {}): Promise<BunChildResult> {
    return runBunTestChild({
        cwd:       project,
        preloads:  [...extra.preloads ?? [], preload],
        testFiles: [`./${testFile}`],
        env:       { __STRYKER_ACTIVE_MUTANT__: mutant, [HIT_LIMIT_TOKEN_ENV]: TOKEN, [WATCH_LIST_ENV]: list, ...extra.env },
    });
}

describe('the mutant-run witness (real bun child, real instrumentation)', () => {
    it('found the mutants it needs', () => {
        expect(utilMutant).toBeString();
        expect(induceMutant).toBeString();
    });

    it.each([
        ['without a hit limit', {}],
        ['with a hit limit', { __STRYKER_HIT_LIMIT__: '1000' }],
    ])('reports a watched file loaded before the mutant first executes, %s', async (_label, env) => {
        const watched = [at('src/flag.js'), at('src/flag2.js')];
        const result = await mutantRun('tests/fires.test.ts', utilMutant, await watchListOf(['src/flag.js', 'src/flag2.js']), { env });

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(readWitnessReport(result.stderr, TOKEN, new Set(watched))).toEqual([at('src/flag.js')]);
        // One line, once: the check runs at the first execution only.
        expect(result.stderr.split(WITNESS_SENTINEL)).toHaveLength(2);
    }, 60_000);

    it('says nothing when the mutant\'s own execution causes the load', async () => {
        const result = await mutantRun('tests/induced.test.ts', induceMutant, await watchListOf(['src/flag2.js']), { env: { WATCHED: at('src/flag2.js') } });

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).not.toContain(WITNESS_SENTINEL);
    }, 60_000);

    it('is disarmed when a project preload ran the mutated code first', async () => {
        // Without the disarm this would be reported: the preload's run of the mutant loaded flag2.js (the test checks it
        // is cached), and the test then reaches the mutant again, the first execution the hit count sees.
        const result = await mutantRun('tests/induced-again.test.ts', induceMutant, await watchListOf(['src/flag2.js']), {
            preloads: [at('tests/project-preload.ts')],
            env:      { WATCHED: at('src/flag2.js') },
        });

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).not.toContain(WITNESS_SENTINEL);
    }, 60_000);

    it('reads no file during the mutated call: a test that spies on node:fs around it still passes, and the witness still reports', async () => {
        const result = await mutantRun('tests/spy.test.ts', utilMutant, await watchListOf(['src/flag.js']));

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).toContain('\n 1 pass\n');
        expect(readWitnessReport(result.stderr, TOKEN, new Set([at('src/flag.js')]))).toEqual([at('src/flag.js')]);
    }, 60_000);

    it.each([
        ['a missing watch list', async (): Promise<string> => path.join(root, 'run', 'no-such-list.json'), 'ENOENT'],
        ['a watch list that is not JSON', async (): Promise<string> => {
            const file = path.join(root, 'run', 'bad-list.json');
            await writeFile(file, '["/a.js"');
            return file;
        }, 'not valid JSON'],
    ])('%s is reported on its own signed line, the witness stays off, and the tests pass', async (_label, makeList, problem) => {
        const list = await makeList();
        const result = await mutantRun('tests/fires.test.ts', utilMutant, list);

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).toContain(WATCH_LIST_PROBLEM_SENTINEL);
        expect(readWatchListProblem(result.stderr, TOKEN)).toBe(`${list}: ${problem}`);
        expect(result.stderr).not.toContain(WITNESS_SENTINEL);
    }, 60_000);
});
