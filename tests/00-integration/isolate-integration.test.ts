/**
 * The dry run under bun's `--isolate`, with real `bun test` children: bun then
 * evaluates the coverage preload, and runs its final hook, once for each test
 * file, in one process. Each launch's record must still cover the whole launch
 * (review A, finding 5): the plain run's record counts every file's test
 * starts, so it is accepted, and a load the published run's sensors saw while
 * the first file ran is still in the record when the last file's evaluation
 * writes it.
 */

import path from 'node:path';
import { DryRunStatus } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { coveredIds, dryRunOnce, idsIn, runsOf, useDryRunProjects } from '../helpers/dry-run-project.js';

const { enter } = useDryRunProjects('isolate-integration-', { beforeAll, afterEach, afterAll });

const TEST_HEAD = 'import { expect, test } from \'bun:test\';\n';

/** Three sources, each with a mutant: the first test file imports a.js, the second b.js; nothing loads never.js. */
const SOURCES = {
    'src/a.js':     'export function inc(x) {\n  return x + 1;\n}\n',
    'src/b.js':     'export function dec(x) {\n  return x - 1;\n}\n',
    'src/never.js': 'export const never = 1 + 1;\n',
};
const B_TEST = `${TEST_HEAD}import { dec } from '../src/b.js';\ntest('dec', () => {\n    expect(dec(1)).toBe(0);\n});\n`;

describe('the dry run under --isolate (real bun children)', () => {
    it('accepts the plain run of two isolated test files, and publishes both files\' coverage', async () => {
        const { dir, instrumented } = await enter('isolate-two-runs', {
            sources: SOURCES,
            files:   {
                'tests/a.test.js': `${TEST_HEAD}import { inc } from '../src/a.js';\ntest('inc', () => {\n    expect(inc(1)).toBe(2);\n});\n`,
                'tests/b.test.js': B_TEST,
            },
        });

        const { result, logged } = await dryRunOnce({ bun: { bunArgs: ['--isolate'], importDiscovery: 'run' } });

        expect({ status: result.status, error: logged.error }).toEqual({ status: DryRunStatus.Complete, error: [] });
        expect(logged.debug).toContain('Dry run: the plain run of the tests ended with exit code 0 (2 pass, 0 fail): accepted');
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
        expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([['tests/a.test.js > inc', 0], ['tests/b.test.js > dec', 0]]);
        const covered = coveredIds(result);
        expect(idsIn(instrumented, dir, 'src/a.js').some(id => covered.has(id))).toBe(true);
        expect(idsIn(instrumented, dir, 'src/b.js').some(id => covered.has(id))).toBe(true);
        expect(idsIn(instrumented, dir, 'src/never.js').filter(id => covered.has(id))).toEqual([]);
        expect(logged.info.some(line => line.includes('It does not import the other 1 itself: src/never.js.'))).toBe(true);
    }, 90_000);

    it('keeps in the one run\'s record a load seen while the first of two isolated files ran: the run is discarded (M-miss)', async () => {
        // The first test file loads late.js through a package, which the scan does not follow: `static`, with late.js watched.
        await enter('isolate-miss', {
            sources: { ...SOURCES, 'src/late.js': 'export const late = 1 + 1;\n' },
            files:   {
                'node_modules/loader/package.json': '{ "name": "loader", "version": "1.0.0", "main": "index.js" }\n',
                'node_modules/loader/index.js':     'module.exports.load = (file) => require(file);\n',
                'tests/a.test.js':                  [
                    TEST_HEAD,
                    'import path from \'node:path\';\n',
                    'import { load } from \'loader\';\n',
                    'import { inc } from \'../src/a.js\';\n',
                    'test(\'inc\', () => {\n',
                    '    expect(inc(load(path.join(import.meta.dir, \'..\', \'src\', \'late.js\')).late)).toBe(3);\n',
                    '});\n',
                ].join(''),
                'tests/b.test.js': B_TEST,
            },
        });

        const { result, logged } = await dryRunOnce({ bun: { bunArgs: ['--isolate'] } });

        expect({ status: result.status, error: logged.error }).toEqual({ status: DryRunStatus.Complete, error: [] });
        expect(logged.warn).toContain(
            'src/late.js was loaded during the dry run, but the scan of the test files\' imports found no route to it. '
            + 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results. '
            + 'To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to \'run\'.'
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 2 });
    }, 90_000);

    it('keeps in the published run\'s record a load seen while the first of two isolated files ran (M-G3b)', async () => {
        // The first test file loads late.js in the published run only (the plain run leaves the marker file).
        await enter('isolate-late-load', {
            sources: { ...SOURCES, 'src/late.js': 'export const late = 1 + 1;\n' },
            files:   {
                'tests/a.test.js': [
                    TEST_HEAD,
                    'import { existsSync, writeFileSync } from \'node:fs\';\n',
                    'import path from \'node:path\';\n',
                    'import { inc } from \'../src/a.js\';\n',
                    'const marker = path.join(import.meta.dir, \'..\', \'second-run\');\n',
                    'test(\'inc\', async () => {\n',
                    '    if(existsSync(marker)) { await import(path.join(import.meta.dir, \'..\', \'src\', \'late.js\')); } else { writeFileSync(marker, \'\'); }\n',
                    '    expect(inc(1)).toBe(2);\n',
                    '});\n',
                ].join(''),
                'tests/b.test.js': B_TEST,
            },
        });

        const { result, logged } = await dryRunOnce({ bun: { bunArgs: ['--isolate'], importDiscovery: 'run' } });

        expect(await Bun.file(path.join(process.cwd(), 'second-run')).exists()).toBe(true);
        expect(result.status).toBe(DryRunStatus.Error);
        expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
            'stryker-bun-runner: src/late.js was loaded during the second run of the dry run (inside test "tests/a.test.js > inc") but not during the first, '
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
    }, 90_000);

    it('keeps a load inside the first file\'s test late although the second file\'s import loop loads the file before its tests (M-G3b)', async () => {
        // In the published run only: a.test.js loads flag.js inside its test and leaves a marker; in the evaluation for
        // b.test.js, gate.js (imported first, since b.test.js imports it) then loads flag.js during the import loop.
        await enter('isolate-late-then-early', {
            sources: {
                ...SOURCES,
                'src/flag.js': 'export const flag = 1 + 1;\n',
                'src/gate.js': [
                    'import { existsSync } from \'node:fs\';\n',
                    'import path from \'node:path\';\n',
                    'const flagFile = path.join(import.meta.dir, \'flag.js\');\n',
                    'if(existsSync(path.join(import.meta.dir, \'..\', \'a-loaded-flag\'))) {\n',
                    '  await import(flagFile);\n',
                    '}\n',
                    'export const gate = 1 + 1;\n',
                ].join(''),
            },
            files: {
                'tests/a.test.js': [
                    TEST_HEAD,
                    'import { existsSync, writeFileSync } from \'node:fs\';\n',
                    'import path from \'node:path\';\n',
                    'import { inc } from \'../src/a.js\';\n',
                    'const root = path.join(import.meta.dir, \'..\');\n',
                    'test(\'inc\', async () => {\n',
                    '    if(existsSync(path.join(root, \'second-run\'))) {\n',
                    '        await import(path.join(root, \'src\', \'flag.js\'));\n',
                    '        writeFileSync(path.join(root, \'a-loaded-flag\'), \'\');\n',
                    '    } else {\n',
                    '        writeFileSync(path.join(root, \'second-run\'), \'\');\n',
                    '    }\n',
                    '    expect(inc(1)).toBe(2);\n',
                    '});\n',
                ].join(''),
                'tests/b.test.js': `${TEST_HEAD}import { gate } from '../src/gate.js';\ntest('gate', () => {\n    expect(gate).toBe(2);\n});\n`,
            },
        });

        const { result, logged } = await dryRunOnce({ bun: { bunArgs: ['--isolate'], importDiscovery: 'run' } });

        expect(await Bun.file(path.join(process.cwd(), 'a-loaded-flag')).exists()).toBe(true);
        expect(result.status).toBe(DryRunStatus.Error);
        expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
            'stryker-bun-runner: src/flag.js was loaded during the second run of the dry run (inside test "tests/a.test.js > inc") but not during the first, '
        );
        expect(runsOf(logged)).toEqual({ plain: 1, inspected: 1 });
    }, 90_000);
});
