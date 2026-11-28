/**
 * The dry run's import plan end to end: BunTestRunner.dryRun with real `bun
 * test` children, the real import scan helper and Stryker's real
 * instrumentation, on small fixture projects, one for each path of the
 * procedure (the legacy shortcut, `full`, `static`, `static` with a file loaded
 * outside the list, `dynamic`) and each refusal (M-G3b, M-lost), mutated
 * `.jsx`, `.mts` and `.cts` files, and the mutant-run witness stopping a campaign: a rejected mutant run, a rejecting
 * init(), and the next campaign starting.
 *
 * Each fixture is a project of its own, and the dry run runs in it as in a
 * Stryker sandbox (the process's working directory is the project). A test
 * that must behave differently in a later run of the tests leaves a file in
 * the project after its first run.
 */

import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { DryRunStatus, type DryRunResult } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { BunTestRunner } from '../../src/bun-test-runner.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import { coveredIds, DRY_RUN_OPTIONS, dryRunDiagnosis, dryRunOnce, idsIn, newRunner, recordingLogger, runsOf, scanAnswerOf, useDryRunProjects, type Fixture } from '../helpers/dry-run-project.js';
import { mutantIds, type Instrumented } from '../helpers/instrumenter.js';

const { enter } = useDryRunProjects('import-plan-integration-', { beforeAll, afterEach, afterAll });

const TEST_HEAD = 'import { expect, test } from \'bun:test\';\n';

/** A test file: bun:test's imports, then `body`, one entry per line. */
const lines = (...body: string[]): string => `${TEST_HEAD}${body.join('\n')}\n`;

/** A package that loads whatever file it is given: package code the scan does not follow. */
const LOADER_PACKAGE = {
    'node_modules/loader/package.json': '{ "name": "loader", "version": "1.0.0", "main": "index.js" }\n',
    'node_modules/loader/index.js':     'module.exports.load = (file) => require(file);\n',
};

/** Two sources: a.js, which the test imports, and entry.js, an entry point no test loads that breaks the tests when imported. */
const ISSUE_SHAPE: Fixture = {
    sources: {
        'src/a.js':     'export function inc(x) {\n  return x + 1;\n}\n',
        'src/entry.js': 'globalThis.__entryRan = true;\nexport const e = 2;\n',
    },
    files: {
        'tests/a.test.js': `${TEST_HEAD}import { inc } from '../src/a.js';\ntest('inc', () => {\n    expect(globalThis.__entryRan).toBeUndefined();\n    expect(inc(1)).toBe(2);\n});\n`,
    },
};

describe('the dry run\'s import plan (real bun children)', () => {
    it('legacy: bun.alwaysImport \'all\' imports every file first, with no scan, in one run (and here the entry point breaks the test, as earlier versions did)', async () => {
        const { dir, instrumented } = await enter('legacy', ISSUE_SHAPE);

        const { result, logged } = await dryRunOnce({ bun: { alwaysImport: 'all' } });

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([['tests/a.test.js > inc', 1]]);
        expect(logged.debug).toContain('Dry run: bun.alwaysImport keeps every file mutate matches, so the runner imports all of them before the tests, with no import scan');
        expect(logged.debug.some(line => line.startsWith('Import scan'))).toBe(false);
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        // entry.js ran before the tests: its module-level mutant is covered statically.
        expect(idsIn(instrumented, dir, 'src/entry.js').some(id => result.status === DryRunStatus.Complete && result.mutantCoverage?.static[id] === 1)).toBe(true);
    }, 60_000);

    it('full: the test files import every mutated file, so one run with all of them imported first', async () => {
        await enter('full', {
            sources: ISSUE_SHAPE.sources,
            files:   { 'tests/a.test.js': `${TEST_HEAD}import { inc } from '../src/a.js';\nimport { e } from '../src/entry.js';\ntest('inc', () => {\n    expect(inc(e)).toBe(3);\n});\n` },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.debug.find(line => line.startsWith('Import scan: full'))).toEndWith('One run of the tests, with every file matched by mutate imported first.');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(logged.info.filter(line => line.startsWith('Dry run:'))).toEqual([]);
    }, 60_000);

    it('static (the issue #3 shape): one run with only the file the test imports; the entry point is neither imported nor run', async () => {
        const { dir, instrumented } = await enter('static', ISSUE_SHAPE);

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([['tests/a.test.js > inc', 0]]);
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(logged.info).toContain(
            'Dry run: of the 2 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. '
            + 'It does not import the other 1 itself: src/entry.js. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.'
        );
        const covered = coveredIds(result);
        expect(idsIn(instrumented, dir, 'src/entry.js').filter(id => covered.has(id))).toEqual([]);
        expect(idsIn(instrumented, dir, 'src/a.js').some(id => covered.has(id))).toBe(true);
    }, 60_000);

    it('static with a file a package loads: the run is discarded (M-miss), a plain run is observed, and the third run publishes', async () => {
        await enter('static-miss', {
            sources: {
                'src/a.js':     'export const a = 1;\n',
                'src/late.js':  'export const late = 3;\n',
                'src/other.js': 'export const other = 4;\n',
            },
            files: {
                ...LOADER_PACKAGE,
                'tests/a.test.js': lines(
                    'import path from \'node:path\';',
                    'import { load } from \'loader\';',
                    'import { a } from \'../src/a.js\';',
                    'test(\'late\', () => {',
                    '    expect(a + load(path.join(import.meta.dir, \'..\', \'src\', \'late.js\')).late).toBe(4);',
                    '});'
                ),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.warn).toContain(
            'src/late.js was loaded during the dry run, but the scan of the test files\' imports found no route to it. '
            + 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results. '
            + 'To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to \'run\'.'
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 2 });
        expect(logged.info).toContain(
            'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests of the third run: the 2 that a second run of the tests was seen to load. '
            + 'It does not import the other 1 itself: src/other.js. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.'
        );
    }, 90_000);

    it('dynamic: a computed import() makes the runner observe a plain run first, then publish with what it loaded', async () => {
        await enter('dynamic', {
            sources: {
                'src/a.js': 'export const a = 1;\n',
                'src/b.js': 'export const b = 2;\n',
                'src/c.js': 'export const c = 3;\n',
            },
            files: {
                'tests/d.test.js': lines(
                    'import { a } from \'../src/a.js\';',
                    'const name = [\'b\'].join(\'\');',
                    'test(\'computed\', async () => {',
                    '    const { b } = await import(\'../src/\' + name + \'.js\');',
                    '    expect(a + b).toBe(3);',
                    '});'
                ),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.debug.find(line => line.startsWith('Import scan: dynamic'))).toContain('A plain run of the tests is observed first, then the run that publishes results.');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(logged.info).toContain(
            'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests of the second run: the 2 that a first run of the tests was seen to load. '
            + 'It does not import the other 1 itself: src/c.js. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.'
        );
    }, 90_000);

    it('M-G3b: a file the plain run did not load, loaded inside a test of the published run, is an Error', async () => {
        await enter('g3b', {
            sources: {
                'src/a.js': 'export const a = 1;\n',
                // A mutant, so the file has the instrumentation header: its sensor sees the test it loads in.
                'src/x.js': 'export const x = 1 + 1;\n',
            },
            files: {
                'tests/g.test.js': lines(
                    'import { existsSync, writeFileSync } from \'node:fs\';',
                    'import path from \'node:path\';',
                    'import { a } from \'../src/a.js\';',
                    'const marker = path.join(import.meta.dir, \'..\', \'second-run\');',
                    'test(\'loads x on the second run only\', async () => {',
                    '    if(existsSync(marker)) { await import(path.join(import.meta.dir, \'..\', \'src\', \'x.js\')); } else { writeFileSync(marker, \'\'); }',
                    '    expect(a).toBe(1);',
                    '});'
                ),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Error);
        expect(result.status === DryRunStatus.Error && result.errorMessage).toBe(
            'stryker-bun-runner: src/x.js was loaded during the second run of the dry run (inside test "tests/g.test.js > loads x on the second run only") but not during the first, '
            + 'so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.'
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
    }, 90_000);

    it('M-lost: a mutant the plain run reached and the published run did not is an Error (bun.importDiscovery \'run\')', async () => {
        const { dir, instrumented } = await enter('lost', {
            sources: {
                'src/a.js':     'export const a = 1;\nexport function f(x) {\n  return x + 1;\n}\n',
                'src/other.js': 'export const other = 4;\n',
            },
            files: {
                'tests/l.test.js': lines(
                    'import { existsSync, writeFileSync } from \'node:fs\';',
                    'import path from \'node:path\';',
                    'import { a, f } from \'../src/a.js\';',
                    'const marker = path.join(import.meta.dir, \'..\', \'second-run\');',
                    'test(\'calls f on the first run only\', () => {',
                    '    if(!existsSync(marker)) { writeFileSync(marker, \'\'); expect(f(2)).toBe(3); }',
                    '    expect(a).toBe(1);',
                    '});'
                ),
            },
        });
        const [arithmetic] = mutantIds(instrumented, path.join(dir, 'src/a.js'), 'ArithmeticOperator', 'x - 1');

        const { result, logged } = await dryRunOnce({ bun: { importDiscovery: 'run' } });

        expect(result.status).toBe(DryRunStatus.Error);
        const message = result.status === DryRunStatus.Error ? result.errorMessage : '';
        expect(message).toMatch(/^stryker-bun-runner: \d+ mutants? in src\/a\.js \(ids [^)]+\) were? reached when the tests ran on their own, and not reached when the 1 file the tests load was imported first, in the second run\. /);
        expect(message).toContain(arithmetic);
        expect(message).toContain('1 file matched by mutate was left out of that import because the run of the tests on their own did not load it: src/other.js.');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
    }, 90_000);

    it('a bunfig [loader] the scan does not model: the scan is not started, and a plain run is observed first', async () => {
        // bun runs run.fixture as JavaScript, and it imports flag.js; the scan would take it for an asset.
        const { dir, instrumented } = await enter('bunfig-loader', {
            sources: { 'src/a.js': 'export const a = 1;\n', 'src/flag.js': 'export const flag = 1 + 1;\n' },
            files:   {
                'bunfig.toml':     '[loader]\n".fixture" = "js"\n',
                'run.fixture':     'import \'./src/flag.js\';\n',
                'tests/a.test.js': lines('import { a } from \'../src/a.js\';', 'import \'../run.fixture\';', 'test(\'a\', () => {', '    expect(a).toBe(1);', '});'),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.debug).toContain(
            'The import scan was not started: the bunfig\'s [loader] maps file extensions to loaders, which the import scan does not model. '
            + 'A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.'
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        // flag.js was seen loading, so the published run imported it first: its module-level mutant is static.
        expect(idsIn(instrumented, dir, 'src/flag.js').some(id => result.status === DryRunStatus.Complete && (result.mutantCoverage?.static[id] ?? 0) > 0)).toBe(true);
    }, 90_000);

    it('a bunfig [test].pathIgnorePatterns: the scan is not started, since bun skips the test files it matches', async () => {
        await enter('bunfig-path-ignore', {
            sources: { 'src/a.js': 'export const a = 1;\n', 'src/b.js': 'export const b = 2;\n' },
            files:   {
                'bunfig.toml':     '[test]\npathIgnorePatterns = ["tests/ignored/**"]\n',
                'tests/a.test.js': lines('import { a } from \'../src/a.js\';', 'test(\'a\', () => {', '    expect(a).toBe(1);', '});'),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.debug).toContain(
            'The import scan was not started: the bunfig\'s [test].pathIgnorePatterns makes bun skip matching test files even when the runner names them, '
            + 'and the runner does not reproduce bun\'s matching. A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.'
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
    }, 90_000);

    it('a discarded run\'s coverage never reaches the published result: each inspected launch has a coverage file of its own', async () => {
        // The test names entry.js in a literal import() it never executes, so the scan answers `full` and
        // the first run imports entry.js first: its module-level mutant is hit before the tests, and it
        // sets an exit code that makes that run an Error once bun has printed a green summary.
        const { dir, instrumented } = await enter('discarded-coverage', {
            sources: {
                'src/a.js':     'export function inc(x) {\n  return x + 1;\n}\n',
                'src/entry.js': 'export const e = 1 + 1;\nprocess.exitCode = 17;\n',
            },
            files: {
                'tests/a.test.js': lines(
                    'import { inc } from \'../src/a.js\';',
                    'test(\'inc\', async () => {',
                    '    if(inc(1) === 0) { await import(\'../src/entry.js\'); }',
                    '    expect(inc(1)).toBe(2);',
                    '});'
                ),
            },
        });

        const { result, logged } = await dryRunOnce();

        expect(result.status).toBe(DryRunStatus.Complete);
        expect(logged.debug.find(line => line.startsWith('Import scan: full'))).toBeDefined();
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 2 });
        const covered = coveredIds(result);
        expect(idsIn(instrumented, dir, 'src/entry.js').length).toBeGreaterThan(0);
        expect(idsIn(instrumented, dir, 'src/entry.js').filter(id => covered.has(id))).toEqual([]);
        expect(idsIn(instrumented, dir, 'src/a.js').some(id => covered.has(id))).toBe(true);
        // Nothing of any launch is left in the run directory but the registry and the worker's own files.
        const left = await fsPromises.readdir(await resolveRunTempDir());
        expect(left.filter(name => /^(?:coverage|dry-run-record|dry-run-plan)-/.test(name))).toEqual([]);
    }, 90_000);
});

describe('.jsx, .mts and .cts mutated files (real bun children)', () => {
    /** Stryker's default mutate, less its test-file exclusions (the runner leaves test files out itself). */
    const STRYKER_DEFAULT_MUTATE = ['src/**/*.+(cjs|mjs|js|ts|mts|cts|jsx|tsx|html|vue|svelte)'];
    /** A source's first line: count its initialisations in globalThis.inits, under `name` (bun does not type-check, so no cast). */
    const counted = (name: string): string => `globalThis.inits = { ...globalThis.inits, '${name}': (globalThis.inits?.['${name}'] ?? 0) + 1 };\n`;
    /**
     * Each source has a mutant that runs when the file loads, and counts its initialisations;
     * unused.mts is loaded by no test.
     */
    const EXTENSIONS: Fixture = {
        sources: {
            'src/view.jsx':   `${counted('view.jsx')}export const label = 'v' + 'w';\nexport const View = () => <b>{label}</b>;\n`,
            'src/fmt.mts':    `${counted('fmt.mts')}export const prefix: string = 'p' + 'q';\nexport const fmt = (x: number): string => prefix + x;\n`,
            'src/calc.cts':   `${counted('calc.cts')}const base: number = 1 + 1;\nmodule.exports = { base };\n`,
            'src/unused.mts': 'export const unused: number = 3 + 4;\n',
        },
        files: {
            // A react stand-in, for the JSX runtime import bun adds to view.jsx.
            'node_modules/react/package.json':       '{ "name": "react", "exports": { "./jsx-runtime": "./jsx-runtime.js", "./jsx-dev-runtime": "./jsx-dev-runtime.js" } }\n',
            'node_modules/react/jsx-runtime.js':     'exports.jsx = (type, props) => ({ type, props });\n',
            'node_modules/react/jsx-dev-runtime.js': 'exports.jsxDEV = (type, props) => ({ type, props });\n',
            // .mts is imported (an ES module), .cts required (CommonJS), both inside the test, so that
            // only the preload can have run them before it: each was initialised once already, and the
            // test's own loads take the same module rather than running it again.
            'tests/x.test.ts':                       lines(
                'import { View } from \'../src/view.jsx\';',
                'const loaded = () => [\'view.jsx\', \'fmt.mts\', \'calc.cts\'].map(name => globalThis.inits?.[name] ?? 0);',
                'test(\'all three\', async () => {',
                '    expect(loaded()).toEqual([1, 1, 1]);',
                '    const { fmt } = await import(\'../src/fmt.mts\');',
                '    const { base } = require(\'../src/calc.cts\');',
                '    expect(loaded()).toEqual([1, 1, 1]);',
                '    expect(View().props.children).toBe(\'vw\');',
                '    expect(fmt(base)).toBe(\'pq2\');',
                '});'
            ),
        },
    };
    const LOADED = ['src/calc.cts', 'src/fmt.mts', 'src/view.jsx'];

    /** Whether each file has a mutant that the dry run covered statically (before any test). */
    const staticByFile = (result: DryRunResult, instrumented: Instrumented, dir: string, files: readonly string[]): Record<string, boolean> => Object.fromEntries(files.map(file => [
        file,
        idsIn(instrumented, dir, file).some(id => result.status === DryRunStatus.Complete && (result.mutantCoverage?.static[id] ?? 0) > 0),
    ]));

    it('imports the .jsx, .mts and .cts files the tests load before the tests, statically covered, and names the .mts file no test loads', async () => {
        const { dir, instrumented } = await enter('extensions', EXTENSIONS);

        const { result, logged } = await dryRunOnce({ mutate: STRYKER_DEFAULT_MUTATE });

        expect(result.status, await dryRunDiagnosis(result, logged)).toBe(DryRunStatus.Complete);
        expect(logged.debug).toContain('Resolved 4 eager modules from mutate globs');
        expect(scanAnswerOf(logged)).toBe('static');
        expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
        expect(logged.info).toContain(
            'Dry run: of the 4 files matched by mutate, the runner imports 3 before the tests: 1 that the test files or preloads import statically and 2 that they reach only through a literal import() or require(). '
            + 'It does not import the other 1 itself: src/unused.mts. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.'
        );
        expect(logged.warn).toEqual([]);
        expect(staticByFile(result, instrumented, dir, [...LOADED, 'src/unused.mts'])).toEqual({ 'src/calc.cts': true, 'src/fmt.mts': true, 'src/view.jsx': true, 'src/unused.mts': false });
        expect(idsIn(instrumented, dir, 'src/unused.mts').filter(id => coveredIds(result).has(id))).toEqual([]);
    }, 60_000);

    it('bun.alwaysImport names a .mts file: it matches, with no warning, and the file is imported before the tests', async () => {
        const { dir, instrumented } = await enter('extensions-always', EXTENSIONS);

        const { result, logged } = await dryRunOnce({ mutate: STRYKER_DEFAULT_MUTATE, bun: { alwaysImport: ['src/unused.mts'] } });

        expect(result.status, await dryRunDiagnosis(result, logged)).toBe(DryRunStatus.Complete);
        expect(logged.warn.filter(line => line.includes('matches none'))).toEqual([]);
        expect(scanAnswerOf(logged)).toBe('full');
        expect(logged.info.filter(line => line.startsWith('Dry run:'))).toEqual([]);
        expect(staticByFile(result, instrumented, dir, [...LOADED, 'src/unused.mts'])).toEqual({ 'src/calc.cts': true, 'src/fmt.mts': true, 'src/view.jsx': true, 'src/unused.mts': true });
    }, 60_000);
});

describe('a file selected as a test without a test suffix (real bun children)', () => {
    /** A test file named like a source, in the mutate scope, that imports a source the dry run must import first. */
    const selectedTest = (ext: 'mts' | 'ts'): Fixture => ({
        sources: {
            [`src/checks.${ext}`]: lines(`import { lib } from './lib.${ext}';`, 'test(\'explicit\', () => expect(lib + 1).toBe(3));'),
            [`src/lib.${ext}`]:    'export const lib: number = 1 + 1;\n',
        },
        files: {},
    });

    for(const ext of ['mts', 'ts'] as const) {
        it(`bun.testFiles names src/checks.${ext}: it is run as a test and never imported before the tests, and the file it imports is`, async () => {
            const { dir, instrumented } = await enter(`selected-test-${ext}`, selectedTest(ext));

            const { result, logged } = await dryRunOnce({ mutate: [`src/**/*.${ext}`], bun: { testFiles: [`src/checks.${ext}`] } });

            expect(result.status, await dryRunDiagnosis(result, logged)).toBe(DryRunStatus.Complete);
            expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([[`src/checks.${ext} > explicit`, 0]]);
            expect(logged.debug).toContain(`Dry run: 1 file(s) matched by mutate are test files the dry run runs, so they are never imported before the tests: src/checks.${ext}`);
            // E is lib alone, and the test imports it: one run with it imported first.
            expect(scanAnswerOf(logged)).toBe('full');
            expect(runsOf(logged)).toEqual({ plain: 0, inspected: 1 });
            expect(logged.warn).toEqual([]);
            expect(idsIn(instrumented, dir, `src/lib.${ext}`).some(id => result.status === DryRunStatus.Complete && (result.mutantCoverage?.static[id] ?? 0) > 0)).toBe(true);
        }, 60_000);
    }
});

describe('the mutant-run witness stopping a campaign (real bun children)', () => {
    const WITNESS_FIXTURE: Fixture = {
        sources: {
            'src/util.js': 'export function util(x) {\n  return x + 1;\n}\n',
            'src/flag.js': 'export const flag = true;\n',
        },
        files: {
            ...LOADER_PACKAGE,
            // The dry run leaves a file behind; every later run then loads flag.js through the package before reaching util.
            'tests/w.test.js': lines(
                'import { existsSync, writeFileSync } from \'node:fs\';',
                'import path from \'node:path\';',
                'import { load } from \'loader\';',
                'import { util } from \'../src/util.js\';',
                'const marker = path.join(import.meta.dir, \'..\', \'dry-run-done\');',
                'test(\'uses util\', () => {',
                '    if(existsSync(marker)) { expect(load(path.join(import.meta.dir, \'..\', \'src\', \'flag.js\')).flag).toBe(true); } else { writeFileSync(marker, \'\'); }',
                '    expect(util(1)).toBe(2);',
                '});'
            ),
        },
    };

    it('rejects the mutant run, then every init() of the campaign; in place, a new dry run, or a new campaign\'s files, lets init() through again', async () => {
        const { dir, instrumented } = await enter('witness', WITNESS_FIXTURE);
        const [utilMutant] = mutantIds(instrumented, path.join(dir, 'src/util.js'), 'ArithmeticOperator', 'x - 1');
        const { logger, logged } = recordingLogger();
        // Each dry run saves its child's output in the project when its data-completeness check fails, for the diagnosis of a one-off failure.
        const outputFile = path.join(dir, 'dry-run-output.log');
        const inPlace = { inPlace: true, bun: { dryRunOutputFile: outputFile } };
        const runner = newRunner(logger, inPlace);
        const others: BunTestRunner[] = [];
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged, outputFile)).toBe(DryRunStatus.Complete);
            expect(logged.info.some(line => line.includes('It does not import the other 1 itself: src/flag.js.'))).toBe(true);

            const expected = [
                `stryker-bun-runner: src/flag.js was present in bun's module cache in this mutant run (mutant ${utilMutant}, tests: the whole suite) when the mutant first executed, `,
                'and the dry run neither imported it before the tests nor saw it load. ',
            ].join('');
            const mutantOptions = { activeMutant: { id: utilMutant, fileName: path.join(dir, 'src/util.js') }, testFilter: [], timeout: 30_000, sandboxFileName: path.join(dir, 'src/util.js') };
            await expect(runner.mutantRun(mutantOptions as never)).rejects.toThrow(expected);

            // Stryker's recovery: a new worker's init() rejects with the same message, and so does any other of this campaign.
            const recovered = newRunner(recordingLogger().logger, inPlace);
            others.push(recovered);
            await expect(recovered.init()).rejects.toThrow(expected);

            // A new in-place campaign in the same directory: Stryker writes the instrumented files again before starting its workers.
            const util = path.join(dir, 'src/util.js');
            const { mtime } = await fsPromises.stat(util);
            await fsPromises.writeFile(util, await fsPromises.readFile(util, 'utf8'));
            await fsPromises.utimes(util, mtime, new Date(mtime.getTime() + 5000));
            const next = recordingLogger();
            const nextCampaign = newRunner(next.logger, inPlace);
            others.push(nextCampaign);
            await nextCampaign.init();

            // And its dry run starts a new generation and removes the marker: any worker starts again.
            await fsPromises.rm(path.join(dir, 'dry-run-done'));
            const second = await nextCampaign.dryRun(DRY_RUN_OPTIONS);
            expect(second.status, await dryRunDiagnosis(second, next.logged, outputFile)).toBe(DryRunStatus.Complete);
            await expect(fsPromises.stat(path.join(await resolveRunTempDir(), 'abort-marker.json'))).rejects.toThrow('ENOENT');
            const worker = newRunner(recordingLogger().logger, inPlace);
            others.push(worker);
            await worker.init();
        } finally {
            await Promise.all([runner, ...others].map(async created => created.dispose()));
        }
    }, 120_000);

    it('a new dry run of the same campaign\'s runner clears the marker too', async () => {
        const { dir, instrumented } = await enter('witness-again', WITNESS_FIXTURE);
        const [utilMutant] = mutantIds(instrumented, path.join(dir, 'src/util.js'), 'ArithmeticOperator', 'x - 1');
        const runner = newRunner(recordingLogger().logger);
        const others: BunTestRunner[] = [];
        try {
            await runner.init();
            await runner.dryRun(DRY_RUN_OPTIONS);
            const mutantOptions = { activeMutant: { id: utilMutant, fileName: path.join(dir, 'src/util.js') }, testFilter: [], timeout: 30_000, sandboxFileName: path.join(dir, 'src/util.js') };
            await expect(runner.mutantRun(mutantOptions as never)).rejects.toThrow('was present in bun\'s module cache in this mutant run');
            const blocked = newRunner(recordingLogger().logger);
            others.push(blocked);
            await expect(blocked.init()).rejects.toThrow('was present in bun\'s module cache in this mutant run');

            await fsPromises.rm(path.join(dir, 'dry-run-done'));
            const again = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(again.status).toBe(DryRunStatus.Complete);
            const worker = newRunner(recordingLogger().logger);
            others.push(worker);
            await worker.init();
        } finally {
            await Promise.all([runner, ...others].map(async created => created.dispose()));
        }
    }, 120_000);
});
