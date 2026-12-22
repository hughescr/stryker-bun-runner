/**
 * The fixture matrix of the issue #3 design (its section 7 and the round 8
 * measurements), each fixture through BunTestRunner.dryRun with real `bun test`
 * children, the real import scan helper and Stryker's real instrumentation. For
 * each one: the scan's answer, how many runs of the tests the dry run made, and
 * what it published (or the message it ended with), against a dry run of the
 * same project with bun.alwaysImport 'all' (earlier versions' run) where the
 * design says the two are equal.
 *
 * The fixtures themselves are in tests/fixtures/import-plan-fixtures.ts. The
 * scan-only fixtures of the amendments (B and G) are in
 * import-scan-integration.test.ts.
 */

import path from 'node:path';
import { DryRunStatus, type DryRunResult } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { readRegistryCampaign } from '../../src/coverage/dry-run-files.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import * as F from '../fixtures/import-plan-fixtures.js';
import {
    coveredIds, dryRunDiagnosis, dryRunOnce, idsIn, ownersOf, publishedOf, runsOf, scanAnswerOf, useDryRunProjects,
    type Fixture, type Logged, type RunnerSetup
} from '../helpers/dry-run-project.js';
import type { Instrumented } from '../helpers/instrumenter.js';

const projects = useDryRunProjects('import-plan-matrix-', { beforeAll, afterEach, afterAll });

/**
 * A dry run of `fixture` with `setup`, then one with bun.alwaysImport 'all' in the same project.
 * `watched` is what the mutant runs of the first would watch (the second replaces it). Each run
 * saves its child's output in the project when its data-completeness check fails. `diagnosis`
 * describes the first run for an assertion's message (see {@link dryRunDiagnosis}),
 * `allDiagnosis` the second, and `bothDiagnosis` both, for an assertion that compares them.
 */
async function againstAll(name: string, fixture: Fixture, setup: RunnerSetup = {}): Promise<{
    dir:           string
    instrumented:  Instrumented
    result:        DryRunResult
    logged:        Logged
    watched:       string[]
    all:           DryRunResult
    diagnosis:     string
    allDiagnosis:  string
    bothDiagnosis: string
}> {
    const { dir, instrumented } = await projects.enter(name, fixture);
    const outputFile = path.join(dir, 'dry-run-output.log');
    const { result, logged } = await dryRunOnce({ ...setup, bun: { ...setup.bun, dryRunOutputFile: outputFile } });
    const watched = await watchedFiles(dir);
    const allOutputFile = path.join(dir, 'dry-run-output-all.log');
    const { result: all, logged: allLogged } = await dryRunOnce({ ...setup, bun: { ...setup.bun, alwaysImport: 'all', dryRunOutputFile: allOutputFile } });
    const diagnosis = await dryRunDiagnosis(result, logged, outputFile);
    const allDiagnosis = `the bun.alwaysImport 'all' run: ${JSON.stringify(publishedOf(all))}\n${await dryRunDiagnosis(all, allLogged, allOutputFile)}`;
    return { dir, instrumented, result, logged, watched, all, diagnosis, allDiagnosis, bothDiagnosis: `${diagnosis}\n\n${allDiagnosis}` };
}

/** The error message of an Error result. */
function errorOf(result: DryRunResult): string {
    return result.status === DryRunStatus.Error ? result.errorMessage : `(not an error: ${result.status})`;
}

/** Each test's id and status, of a Complete result. */
function testsOf(result: DryRunResult): [string, number][] {
    return result.status === DryRunStatus.Complete ? result.tests.map(test => [test.id, test.status]) : [];
}

/** The files the mutant runs of the project in the working directory watch, project-relative. */
async function watchedFiles(dir: string): Promise<string[]> {
    const campaign = await readRegistryCampaign(path.join(await resolveRunTempDir(), 'registry.json'));
    return (campaign?.watchList ?? []).map(file => path.relative(dir, file));
}

/** Put NODE_ENV back as it was before a test unset it. */
function restoreNodeEnv(saved: string | undefined): void {
    if(saved !== undefined) {
        process.env.NODE_ENV = saved;
    }
}

/** The M1 line of a one-run publication of two files that imports one, for the reason `why`, and leaves out `left`. */
const oneRunList = (why: string, left: string): string => `Dry run: of the 2 files matched by mutate, the runner imports 1 before the tests: 1 ${why}. `
  + `It does not import the other 1 itself: ${left}. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.`;

describe('fixtures the scan answers `full`: one run with every file imported first, the same as bun.alwaysImport \'all\'', () => {
    it.each([
        ['pick', F.PICK],
        ['mbr', F.MBR],
        ['micro', F.MICRO],
        ['noise', F.NOISE],
        ['entry-late', F.ENTRY_LATE],
    ] as const)('%s', async (name, fixture) => {
        const { result, logged, all, bothDiagnosis } = await againstAll(name, fixture);

        expect(scanAnswerOf(logged)).toBe('full');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
        expect([...logged.warn, ...logged.error]).toEqual([]);
    }, 60_000);
});

describe('the seed fixtures: a file no test loads sets what another reads at load', () => {
    it.each([
        ['seed1', F.SEED1, ['static']],
        ['seed1b', F.SEED1B, ['static']],
        ['seed1fn', F.SEED1FN, ['a.test.js > A']],
    ] as const)('%s: `static`, one run, with pick not reached (the waived difference D1); bun.alwaysImport \'all\' reaches it', async (name, fixture, pickOwners) => {
        const { dir, instrumented, result, logged, watched, all, allDiagnosis } = await againstAll(name, fixture);
        const [pickBody] = idsIn(instrumented, dir, 'src/10-lazy.js');

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.info).toEqual([oneRunList('that they reach only through a literal import() or require()', 'src/00-seed.js')]);
        expect(ownersOf(result, pickBody)).toEqual([]);
        expect(ownersOf(all, pickBody), allDiagnosis).toEqual([...pickOwners]);
        for(const seed of idsIn(instrumented, dir, 'src/00-seed.js')) {
            expect(ownersOf(result, seed)).toEqual([]);
            expect(ownersOf(all, seed), allDiagnosis).toEqual(['static']);
        }
        expect(watched).toEqual(['src/00-seed.js']);
    }, 60_000);

    it.each([
        ['seed1', F.SEED1],
        ['seed1b', F.SEED1B],
        ['seed1fn', F.SEED1FN],
    ] as const)('%s with bun.importDiscovery \'run\': two runs, refused with the lost-reachability error', async (name, fixture) => {
        const { dir, instrumented } = await projects.enter(name, fixture);
        const [pickBody] = idsIn(instrumented, dir, 'src/10-lazy.js');

        const { result, logged } = await dryRunOnce({ bun: { importDiscovery: 'run' } });

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(errorOf(result)).toMatch(/^stryker-bun-runner: \d+ mutants in src\/10-lazy\.js \(ids [^)]+\) were reached when the tests ran on their own, and not reached when the 1 file the tests load was imported first, in the second run\. /);
        expect(errorOf(result)).toContain(`(ids ${pickBody}, `);
        expect(errorOf(result)).toContain('1 file matched by mutate was left out of that import because the run of the tests on their own did not load it: src/00-seed.js.');
    }, 60_000);

    it('seed2: `static`, one run; pick is reached in both, owned by test A instead of statically (D1, waived)', async () => {
        const { dir, instrumented, result, logged, all, allDiagnosis } = await againstAll('seed2', F.SEED2);
        const [pickBody] = idsIn(instrumented, dir, 'src/10-lazy.js');
        const [seed] = idsIn(instrumented, dir, 'src/00-seed.js');

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(ownersOf(result, pickBody)).toEqual(['a.test.js > A']);
        expect(ownersOf(all, pickBody), allDiagnosis).toEqual(['static']);
        expect(ownersOf(result, seed)).toEqual([]);
        expect(ownersOf(all, seed), allDiagnosis).toEqual(['static']);
    }, 60_000);
});

describe('entry-eager: a file the tests load imports another when the runner imports it first', () => {
    it('is `dynamic`, two runs, warns (M-G3a) and publishes the same as bun.alwaysImport \'all\'', async () => {
        const { result, logged, all, bothDiagnosis } = await againstAll('entry-eager', F.ENTRY_EAGER);

        expect(scanAnswerOf(logged)).toBe('dynamic');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(logged.warn).toEqual([
            'src/entry.js was not loaded in the plain run of the tests, but in the run that publishes it was loaded before the tests, while the runner imported its list first '
            + '(a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this). It ran before the tests, as in earlier versions.',
        ]);
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
    }, 60_000);
});

describe('eagerfail: a file the tests name cannot be imported before the tests', () => {
    // The design's cost table: three runs through "the first run failed with named files". Measured so for both since
    // the scan reads require() itself (amendment B.2); round 8 measured eagerfail-cjs `dynamic` in two before that.
    it.each([
        ['eagerfail-esm', F.EAGERFAIL_ESM, 'src/e.js', ['src/**/*.js']],
        ['eagerfail-cjs', F.EAGERFAIL_CJS, 'src/e.cjs', ['src/**/*.cjs']],
    ] as const)('%s: `full`, three runs; the published run fails the same test as bun.alwaysImport \'all\', with M-P2', async (name, fixture, file, mutate) => {
        const { result, logged, all, diagnosis, bothDiagnosis } = await againstAll(name, fixture, { mutate });

        expect(scanAnswerOf(logged), diagnosis).toBe('full');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 1, inspected: 2 });
        expect(logged.debug, diagnosis).toContain('Dry run: the plain run of the tests ended with exit code 0 (1 pass, 0 fail): accepted');
        expect(testsOf(result), diagnosis).toEqual([['a.test.js > A', 1]]);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
        expect(logged.warn, diagnosis).toEqual([
            `Importing ${file} before the tests failed: Error: no dom. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.`,
        ]);
        expect(logged.error, diagnosis).toEqual([
            'The third run of the dry run failed although the second, a plain run of the same tests, passed. The third run imports the 1 mutated file the plain run loaded before the tests, '
            + `so that their module-level code is not credited to whichever test loads them first; one of those imports probably broke the tests: ${file}. `
            + `Imports that threw: ${file}: Error: no dom. Make that file importable before the tests, or remove it from mutate.`,
        ]);
    }, 60_000);
});

describe('the sensors: every way of loading a file that a plain run must see', () => {
    it('ident: `dynamic` (a computed import), two runs; every spelling is seen, so all of them are imported first, as with bun.alwaysImport \'all\'', async () => {
        const { result, logged, watched, all, bothDiagnosis } = await againstAll('ident', F.IDENT, { mutate: F.IDENT_MUTATE });

        expect(scanAnswerOf(logged)).toBe('dynamic');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        // No M1: nothing was left out. That includes the headerless 0-other.js loaded through a link of another name,
        // which the design expected to be residue once the cache-key enumeration went (round 8 measured it seen).
        expect(logged.info).toEqual([]);
        expect(watched).toEqual([]);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
    }, 60_000);

    it('sensors: `dynamic` (createRequire), two runs; the plain run sees every file of the matrix but the documented residue', async () => {
        // No comparison with bun.alwaysImport 'all' here: importing 0-pending.js before the tests never settles.
        const { dir, instrumented } = await projects.enter('sensors', F.SENSORS);

        const { result, logged } = await dryRunOnce({ mutate: F.SENSORS_MUTATE });

        expect(scanAnswerOf(logged)).toBe('dynamic');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(testsOf(result).every(([, status]) => status === 0)).toBe(true);
        // Seen, so imported first: h-plain, h-throw, h-evict, h-query, h-linked (by header); 0-plain, 0-slow,
        // 0-preload-kept, 0-create-require (in the module cache). Not seen: the residue, h-dep-parent (its body
        // never ran), h-never (never loaded), and h-worker and h-child, which run in a worker and a child process.
        expect(await watchedFiles(dir)).toEqual([
            'src/0-dep-throws.js', 'src/0-evict-esm.js', 'src/0-evict-hook.js', 'src/0-evict.cjs', 'src/0-pending.js', 'src/0-preload-transient.cjs',
            'src/0-throw.cjs', 'src/0-throw.mjs', 'src/h-child.js', 'src/h-dep-parent.js', 'src/h-never.js', 'src/h-worker.js',
        ]);
        expect(logged.debug.find(line => line.startsWith('Import scan: '))).toContain(', 2 handed to a worker or a child process [src/h-child.js, src/h-worker.js], ');
        expect(logged.info).toHaveLength(1);
        expect(logged.info[0]).toStartWith('Dry run: of the 21 files matched by mutate, the runner imports 9 before the tests of the second run: the 9 that a first run of the tests was seen to load. ');
        expect(logged.info[0]).toContain(' The tests hand 2 of them to a worker or a child process (src/h-child.js, src/h-worker.js), so their mutants are reported as covered by every test. If the tests do load one of the others ');
        // The preload's createRequire can load anything, so their mutants are reported as static, and Stryker runs every
        // test against each of them. The test files that can start them are credited too: a.test.js, which starts them,
        // and b.test.js, whose require.cache the scan cannot follow.
        const handedIds = [...idsIn(instrumented, dir, 'src/h-child.js'), ...idsIn(instrumented, dir, 'src/h-worker.js')];
        const starters = testsOf(result).map(([id]) => id).filter(id => id.startsWith('a.test.js > ') || id.startsWith('b.test.js > ')).toSorted((a, b) => a.localeCompare(b));
        expect(handedIds.length).toBeGreaterThan(1);
        expect(starters).toContain('b.test.js > 0-evict-hook');
        expect(handedIds.map(id => ownersOf(result, id))).toEqual(handedIds.map(() => ['static', ...starters]));
        expect(logged.warn).toEqual([
            'Importing src/h-throw.js before the tests failed: Error: h-throw. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.',
        ]);
    }, 60_000);
});

describe('the reviewer\'s gate / flag / probe-adapter counterexample and its variants', () => {
    it('base: `static`, one run, flag.js not imported, so its mutant is not reached (the waived difference D5)', async () => {
        const { dir, instrumented, result, logged, watched, all, allDiagnosis } = await againstAll('gate-base', F.GATE_BASE);
        const [flagValue] = idsIn(instrumented, dir, 'src/flag.js');

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(logged.info).toEqual([oneRunList('that the test files or preloads import statically', 'src/flag.js')]);
        expect(coveredIds(result).has(flagValue)).toBe(false);
        expect(ownersOf(all, flagValue), allDiagnosis).toEqual(['static']);
        expect(watched).toEqual(['src/flag.js']);
    }, 60_000);

    it('base with bun.importDiscovery \'run\': the plain run loads both files, so the published run equals bun.alwaysImport \'all\'', async () => {
        const { result, logged, all, bothDiagnosis } = await againstAll('gate-base-run', F.GATE_BASE, { bun: { importDiscovery: 'run' } });

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
    }, 60_000);

    it.each([
        ['ws-symlink', F.GATE_WS_SYMLINK],
        ['alias-loader', F.GATE_ALIAS_LOADER],
        ['cond-exports', F.GATE_COND_EXPORTS],
        ['ts-alias', F.GATE_TS_ALIAS],
    ] as const)('%s: `dynamic`, two runs, the same as bun.alwaysImport \'all\'', async (name, fixture) => {
        const { result, logged, all, bothDiagnosis } = await againstAll(`gate-${name}`, fixture);

        expect(scanAnswerOf(logged)).toBe('dynamic');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(result.status).toBe(DryRunStatus.Complete);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
    }, 60_000);

    it.each([
        ['node-env', F.GATE_NODE_ENV],
        ['not-browser', F.GATE_NOT_BROWSER],
    ] as const)('%s: a guard bun\'s transpiler folds otherwise than the tests see it stays in the scan: `dynamic`, two runs, flag.js covered as with bun.alwaysImport \'all\'', async (name, fixture) => {
        // Unset, as in a runner started from a shell: the scan's transpiler would fold it to "development", and the tests see "test".
        const saved = process.env.NODE_ENV;
        delete process.env.NODE_ENV;
        try {
            const { dir, instrumented, result, logged, all, bothDiagnosis } = await againstAll(`gate-${name}`, fixture);
            const [flagValue] = idsIn(instrumented, dir, 'src/flag.js');

            expect(scanAnswerOf(logged)).toBe('dynamic');
            expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
            expect(result.status).toBe(DryRunStatus.Complete);
            expect(coveredIds(result).has(flagValue), bothDiagnosis).toBe(true);
            expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
        } finally {
            restoreNodeEnv(saved);
        }
    }, 60_000);

    it.each([
        ['cli-preload', F.GATE_CLI_PRELOAD],
        ['preload-mock', F.GATE_PRELOAD_MOCK],
    ] as const)('%s: `full` (the preload names flag.js), one run, the same as bun.alwaysImport \'all\'', async (name, fixture) => {
        const { result, logged, all, diagnosis, bothDiagnosis } = await againstAll(`gate-${name}`, fixture, { bun: { bunArgs: F.GATE_PRELOAD_ARGS } });

        expect(scanAnswerOf(logged), diagnosis).toBe('full');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        expect(result.status, diagnosis).toBe(DryRunStatus.Complete);
        expect(publishedOf(result), bothDiagnosis).toEqual(publishedOf(all));
    }, 60_000);
});

describe('discovery acceptance, end to end with bun.importDiscovery \'run\'', () => {
    const P1 = 'stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: ';

    it.each([
        ['disc-fail', F.DISC_FAIL, 'bun exited with code 1; 1 failing test(s). The second run was not made.'],
        ['disc-reg', F.DISC_REG, 'bun exited with code 1; 1 failing test(s); 1 error(s) outside tests. The second run was not made.'],
        ['disc-exit', F.DISC_EXIT, 'bun printed no summary; no completion record of this run (the record was not written). The second run was not made.'],
    ] as const)('%s: the plain run is rejected (M-P1) and no second run is made', async (name, fixture, reasons) => {
        await projects.enter(name, fixture);

        const { result, logged } = await dryRunOnce({ bun: { importDiscovery: 'run' } });

        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 0 });
        expect(errorOf(result)).toStartWith(`${P1}${reasons}\n`);
    }, 60_000);

    it.each([
        // Neither the skipped test nor the one declared but never written is among the published tests, as in earlier versions.
        ['disc-skip', F.DISC_SKIP, [['a.test.js > a', 0]]],
        ['disc-retry', F.DISC_RETRY, [['a.test.js > passes on the second attempt', 0]]],
    ] as const)('%s: the plain run is accepted and the second run publishes', async (name, fixture, tests) => {
        await projects.enter(name, fixture);

        const { result, logged } = await dryRunOnce({ bun: { importDiscovery: 'run' } });

        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(logged.debug.some(line => line.startsWith('Dry run: the plain run of the tests ended with exit code 0') && line.endsWith(': accepted'))).toBe(true);
        expect(testsOf(result).toSorted((a, b) => a[0].localeCompare(b[0]))).toEqual(tests.map(([id, status]) => [id, status]));
    }, 60_000);
});

describe('the issue #3 shape: a file matched by mutate that no test imports rejects a promise at load', () => {
    it('by default: `static`, one run that passes; the file is never evaluated', async () => {
        const { dir, instrumented } = await projects.enter('issue3', F.ISSUE3);

        const { result, logged } = await dryRunOnce();

        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(testsOf(result)).toEqual([['a.test.js > inc', 0]]);
        const covered = coveredIds(result);
        expect(idsIn(instrumented, dir, 'src/main.js').filter(id => covered.has(id))).toEqual([]);
        expect(logged.info).toEqual([oneRunList('that the test files or preloads import statically', 'src/main.js')]);
        expect([...logged.warn, ...logged.error]).toEqual([]);
    }, 60_000);

    it('with bun.alwaysImport \'all\': the failure of earlier versions, with the diagnostics naming the rejection', async () => {
        await projects.enter('issue3-all', F.ISSUE3);

        const { result, logged } = await dryRunOnce({ bun: { alwaysImport: 'all' } });

        expect(scanAnswerOf(logged)).toBe('none');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        // Bun 1.5 counts the rejection as an error, not a failing test, and still runs the file's tests.
        const failure = 'stryker-bun-runner: dry run data-completeness check failed — bun\'s console summary reported 1 error(s) raised outside any test. '
          + 'bun\'s stderr holds 1 "Unhandled error between tests" block(s)';
        expect(errorOf(result)).toStartWith(failure);
        expect(errorOf(result)).toContain('main.js needs a browser');
        expect(errorOf(result)).toContain(`Stack frames point at ${path.join(process.cwd(), 'src/main.js')} (block 1). `);
        expect(errorOf(result)).toContain('take it out of bun.alwaysImport');
    }, 60_000);
});
