/**
 * The coverage preload's dry-run plan through real `bun test` children and
 * Stryker's real instrumentation: a published run with a shortened list and
 * load sensors, a discovery run, and a plan that cannot be read.
 *
 * The children are started the way the runner will start them for these
 * plans, minus the inspector: the published run's sensors and records do not
 * depend on it, and a discovery run is started without it.
 */

import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { DiscoveryRecord, DryRunPlan, ObservationRecord } from '../../src/coverage/dry-run-plan.js';
import { generatePreloadScript, writeDryRunPlan } from '../../src/coverage/preload-generator.js';
import { DRY_RUN_PLAN_ENV, SYNC_TOKEN_ENV } from '../../src/coverage/preload-logic.js';
import { runBunTestChild, type BunChildResult } from '../helpers/bun-child.js';
import { instrument, type Instrumented } from '../helpers/instrumenter.js';
import { resetFsMocks } from '../test-preload.js';

/** Babel, inside the instrumenter, warns on stderr about the age of its browser data unless told not to. */
const BROWSERSLIST_QUIET = 'BROWSERSLIST_IGNORE_OLD_DATA';
const browserslistQuiet = process.env[BROWSERSLIST_QUIET];

/** The project's mutated sources, before instrumentation (paths relative to the project). */
const SOURCES: Record<string, string> = {
    'src/eager-dep.js': 'export function dep() {\n  return 1;\n}\n',
    'src/lazy.js':      'export function lazy() {\n  return 3;\n}\n',
    'src/never.js':     'export function never() {\n  return 4;\n}\n',
    'src/retained.js':  'import { dep } from \'./eager-dep.js\';\nexport function retained() {\n  return dep() + 1;\n}\n',
    'src/broken.js':    'export const before = 1;\nthrow new Error(\'broken at load\');\n',
};

/** The test file: a static import, a load inside a test, a test that passes on its retry, and a skipped test. */
const SUITE = [
    'import { expect, test } from \'bun:test\';',
    'import { retained } from \'../src/retained.js\';',
    '',
    'test(\'retained\', () => {',
    '    expect(retained()).toBe(2);',
    '    // The preload removed the plan\'s variable: a run of the runner inside the tests never sees it.',
    `    expect(process.env.${DRY_RUN_PLAN_ENV}).toBeUndefined();`,
    '});',
    'test(\'loads lazy\', async () => {',
    '    const { lazy } = await import(\'../src/lazy.js\');',
    '    expect(lazy()).toBe(3);',
    '});',
    'let attempts = 0;',
    'test(\'passes on its second attempt\', () => {',
    '    attempts++;',
    '    expect(attempts).toBe(2);',
    '}, { retry: 1 });',
    'test.skip(\'skipped\', () => {',
    '    throw new Error(\'never runs\');',
    '});',
    '',
].join('\n');

let root: string;
let project: string;
let preload: string;
let instrumented: Instrumented;
let planCount = 0;
/** The absolute path of a project file. */
const at = (relative: string): string => path.join(project, relative);
/** E: every mutated source but the broken one, sorted, as the runner resolves them. */
const eagerList = (): string[] => ['src/eager-dep.js', 'src/lazy.js', 'src/never.js', 'src/retained.js'].map(file => at(file));

beforeAll(async () => {
    process.env[BROWSERSLIST_QUIET] = '1';
    // Resolved (macOS: /var -> /private/var): bun reports real paths, and the private directory check refuses a symlinked ancestor.
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-load-sensors-')));
    project = path.join(root, 'project');
    await mkdir(path.join(project, 'src'), { recursive: true });
    await mkdir(path.join(project, 'tests'));
    instrumented = await instrument(Object.fromEntries(Object.entries(SOURCES).map(([file, text]) => [at(file), text])));
    for(const [file, text] of Object.entries(instrumented.files)) {
        // eslint-disable-next-line no-await-in-loop -- five small files
        await writeFile(file, text);
    }
    await writeFile(at('tests/a.test.ts'), SUITE);
    await writeFile(at('tests/exit.test.ts'), 'import { test } from \'bun:test\';\nimport \'../src/retained.js\';\ntest(\'exits\', () => {\n    process.exit(0);\n});\n');
    await writeFile(at('tests/marker.test.ts'), 'import { test } from \'bun:test\';\nimport { writeFileSync } from \'node:fs\';\ntest(\'marks\', () => {\n    writeFileSync(process.env.MARKER_FILE!, \'ran\');\n});\n');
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

/** Write `plan` to a fresh file of the run directory; resolves to its path. */
async function planFile(plan: DryRunPlan): Promise<string> {
    planCount++;
    const file = path.join(root, 'run', `plan-${planCount}.json`);
    await writeDryRunPlan(file, plan);
    return file;
}

/** Run the suite under the runner's preload with `env`. */
async function runSuite(testFile: string, env: Record<string, string>): Promise<BunChildResult> {
    return runBunTestChild({ cwd: project, preloads: [preload], testFiles: [`./${testFile}`], env });
}

/** The record the child wrote, parsed. */
async function recordAt<T>(file: string): Promise<T> {
    return JSON.parse(await readFile(file, 'utf8')) as T;
}

/** The mutant ids the instrumenter placed in `relative`. */
const idsOf = (relative: string): string[] => instrumented.mutants.filter(mutant => mutant.fileName === at(relative)).map(mutant => mutant.id);

describe('a published run with a shortened list and load sensors (real bun child)', () => {
    it('records the candidate a retained import loaded during the loop, the one a test loaded later, and not the one nothing loaded; coverage is the same as without sensors', async () => {
        const recordFile = path.join(root, 'run', 'publish-record.json');
        const withSensors = path.join(root, 'run', 'coverage-sensors.json');
        const withoutSensors = path.join(root, 'run', 'coverage-plain.json');
        const sensed = await planFile({ mode: 'publish', eager: [at('src/retained.js')], candidates: [at('src/eager-dep.js'), at('src/lazy.js'), at('src/never.js')], recordFile, nonce: 'nonce-sensed' });
        const plain = await planFile({ mode: 'publish', eager: [at('src/retained.js')], candidates: null, recordFile: null, nonce: null });

        const first = await runSuite('tests/a.test.ts', { __STRYKER_COVERAGE_FILE__: withSensors, [DRY_RUN_PLAN_ENV]: sensed });
        const second = await runSuite('tests/a.test.ts', { __STRYKER_COVERAGE_FILE__: withoutSensors, [DRY_RUN_PLAN_ENV]: plain });

        expect({ exitCode: first.exitCode, stderr: first.stderr }).toMatchObject({ exitCode: 0 });
        expect({ exitCode: second.exitCode, stderr: second.stderr }).toMatchObject({ exitCode: 0 });
        const record = await recordAt<ObservationRecord>(recordFile);
        expect(record).toEqual({
            nonce:    'nonce-sensed',
            complete: true,
            observed: [
                { file: at('src/eager-dep.js'), time: 'by-eager-end', sensor: 'header', testKey: null },
                { file: at('src/lazy.js'), time: 'later', sensor: 'header', testKey: 'tests/a.test.ts@@test-2' },
            ],
            problems:      [],
            eagerFailures: [],
            sensorMs:      expect.any(Number),
        });
        // The sensors change nothing the coverage records.
        expect(JSON.parse(await readFile(withSensors, 'utf8'))).toEqual(JSON.parse(await readFile(withoutSensors, 'utf8')));
    }, 60_000);

    it('records an eager import that throws, warns about it as before, and goes on with the run', async () => {
        const recordFile = path.join(root, 'run', 'eager-failure-record.json');
        const plan = await planFile({ mode: 'publish', eager: [at('src/broken.js'), at('src/retained.js')], candidates: null, recordFile, nonce: 'nonce-broken' });

        const result = await runSuite('tests/a.test.ts', { __STRYKER_COVERAGE_FILE__: path.join(root, 'run', 'coverage-broken.json'), [DRY_RUN_PLAN_ENV]: plan });

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).toContain(`[Stryker] Eager import failed for ${at('src/broken.js')}:`);
        expect(await recordAt<ObservationRecord>(recordFile)).toEqual({
            nonce:         'nonce-broken',
            complete:      true,
            observed:      [],
            problems:      [],
            eagerFailures: [{ file: at('src/broken.js'), error: 'Error: broken at load' }],
            sensorMs:      0,
        });
    }, 60_000);
});

describe('a discovery run (real bun child, no inspector, no sync server)', () => {
    it('writes a complete record with the nonce, the test attempts, every file the tests loaded and the mutant ids they reached', async () => {
        const recordFile = path.join(root, 'run', 'discovery-record.json');
        const plan = await planFile({ mode: 'discover', eager: [], candidates: eagerList(), recordFile, nonce: 'nonce-of-this-launch' });

        // A sync port nobody serves: a discovery child must not wait for, or dial, any runner.
        const result = await runSuite('tests/a.test.ts', { [DRY_RUN_PLAN_ENV]: plan, __STRYKER_SYNC_PORT__: '1', [SYNC_TOKEN_ENV]: 'unused' });

        expect({ exitCode: result.exitCode, stderr: result.stderr }).toMatchObject({ exitCode: 0 });
        expect(result.stderr).toContain('\n 3 pass\n');
        expect(result.stderr).toContain('\n 1 skip\n');
        const record = await recordAt<DiscoveryRecord>(recordFile);
        expect(record).toMatchObject({
            complete:     true,
            nonce:        'nonce-of-this-launch',
            // retained, loads lazy, and two attempts of the retried test; the skipped test never starts.
            startedTests: 4,
            observed:     [
                { file: at('src/eager-dep.js'), time: 'later', sensor: 'header', testKey: null },
                { file: at('src/retained.js'), time: 'later', sensor: 'header', testKey: null },
                { file: at('src/lazy.js'), time: 'later', sensor: 'header', testKey: 'tests/a.test.ts@@test-2' },
            ],
            problems:      [],
            eagerFailures: [],
        });
        const reached = new Set(record.reached);
        for(const file of ['src/eager-dep.js', 'src/retained.js', 'src/lazy.js']) {
            expect(idsOf(file).some(id => reached.has(id))).toBe(true);
        }
        expect(idsOf('src/never.js').filter(id => reached.has(id))).toEqual([]);
        expect(record.reached.every(id => instrumented.mutants.some(mutant => mutant.id === id))).toBe(true);
    }, 60_000);

    it('writes no record when a test ends the process with process.exit(0)', async () => {
        const recordFile = path.join(root, 'run', 'exit-record.json');
        const plan = await planFile({ mode: 'discover', eager: [], candidates: eagerList(), recordFile, nonce: 'n' });

        const result = await runSuite('tests/exit.test.ts', { [DRY_RUN_PLAN_ENV]: plan });

        expect(result.exitCode).toBe(0);
        expect(await Bun.file(recordFile).exists()).toBe(false);
    }, 60_000);
});

describe('a plan that cannot be used (real bun child)', () => {
    it.each([
        ['a missing plan file', async (): Promise<string> => path.join(root, 'run', 'no-such-plan.json'), 'ENOENT'],
        ['a plan of the wrong shape', async (): Promise<string> => {
            const file = path.join(root, 'run', 'bad-plan.json');
            await writeFile(file, JSON.stringify({ mode: 'publish' }));
            return file;
        }, 'eager is not an array of paths'],
    ])('%s: the child prints the M-plan line, runs no test and exits non-zero', async (_label, makePlan, problem) => {
        const plan = await makePlan();
        const marker = path.join(root, 'run', `marker-${planCount++}`);

        const result = await runSuite('tests/marker.test.ts', { __STRYKER_COVERAGE_FILE__: path.join(root, 'run', 'coverage-bad.json'), [DRY_RUN_PLAN_ENV]: plan, MARKER_FILE: marker });

        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain(`[Stryker] Cannot read the dry-run plan ${plan} (`);
        expect(result.stderr).toContain(problem);
        expect(result.stderr).toContain('stopping instead of running the tests with nothing imported first.');
        expect(await Bun.file(marker).exists()).toBe(false);
    }, 60_000);
});
