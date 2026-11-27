/**
 * The dry run under bun's `--isolate`, with real `bun test` children: bun then
 * evaluates the coverage preload, and runs its final hook, once for each test
 * file, in one process. Each launch's record must still cover the whole launch
 * (review A, finding 5): the plain run's record counts every file's test
 * starts, so it is accepted, and a load the published run's sensors saw while
 * the first file ran is still in the record when the last file's evaluation
 * writes it. Each file's drain request is answered before bun starts the next
 * file, even when the wait falls back to the silence bound under a per-test
 * timeout shorter than that wait.
 */

import path from 'node:path';
import { DryRunStatus } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import { coveredIds, DRY_RUN_OPTIONS, dryRunOnce, idsIn, newRunner, recordingLogger, runsOf, useDryRunProjects } from '../helpers/dry-run-project.js';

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
    it('answers every test file\'s drain request without waiting out the silence bound: the first by its round trip, the rest from the test events', async () => {
        // bun answers no inspector command after the first isolated file, so a round trip per file
        // would wait out 4 s of silence for each file after the first.
        const inc = `${TEST_HEAD}import { inc } from '../src/a.js';\n`;
        await enter('isolate-drain', {
            sources: SOURCES,
            files:   {
                'tests/a.test.js': `${inc}test('a1', () => {\n    expect(inc(1)).toBe(2);\n});\ntest('a2', () => {\n    expect(inc(2)).toBe(3);\n});\n`,
                'tests/b.test.js': B_TEST,
                // A skipped and a pending test after the last one that runs: their end events come last.
                'tests/c.test.js': `${inc}test('c1', () => {\n    expect(inc(0)).toBe(1);\n});\ntest.skip('c2', () => {});\ntest.todo('c3');\n`,
                // No test runs at all.
                'tests/d.test.js': `${TEST_HEAD}test.skip('d1', () => {});\n`,
                'tests/e.test.js': `${inc}let attempt = 0;\ntest('e1', () => {\n    attempt++;\n    expect(attempt).toBe(2);\n}, { retry: 1 });\n`,
            },
        });

        const { result, logged } = await dryRunOnce({ bun: { bunArgs: ['--isolate'], alwaysImport: 'all' } });

        expect({ status: result.status, error: logged.error, warn: logged.warn }).toEqual({ status: DryRunStatus.Complete, error: [], warn: [] });
        // The skipped and pending tests are not tests Stryker can run, so the results leave them out.
        expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([
            ['tests/a.test.js > a1', 0], ['tests/a.test.js > a2', 0], ['tests/b.test.js > dec', 0], ['tests/c.test.js > c1', 0], ['tests/e.test.js > e1', 0],
        ]);
        const settledVia = logged.debug.flatMap(line => /^Drain handler settled via (\S+) /.exec(line)?.[1] ?? []);
        expect(settledVia).toEqual(['ack', 'events', 'events', 'events', 'events']);
        expect(logged.debug).toContainEqual(expect.stringMatching(/; drain handshake 5 requests: ack \(1\), events \(4\)$/));
    }, 90_000);

    describe('with a per-test timeout shorter than a drain wait that falls back to the silence bound', () => {
        /** Each test file appends `<file> <epoch ms>` to this log as bun loads it. */
        const LOAD_LOG = 'loads.log';
        const loaded = (name: string): string => [
            'import { appendFileSync } from \'node:fs\';\n',
            'import path from \'node:path\';\n',
            `appendFileSync(path.join(import.meta.dir, '..', '${LOAD_LOG}'), \`${name} \${Date.now()}\\n\`);\n`,
        ].join('');
        /** The runner with a 600 ms silence bound: a fallback wait outlasts a 200 ms hook timeout without taking 4 s. */
        class ShortSilenceRunner extends BunTestRunner {
            protected override readonly drainSilenceMs = 600;
        }

        // The runner forwards the bunfig's [test] timeout to the child's sanitized bunfig, but bun
        // 1.4.5 did not apply it to tests or hooks when measured; the case stays in case a release does.
        it.each([
            ['bun\'s --timeout', { bunArgs: ['--isolate', '--timeout=200'] }, undefined],
            ['the bunfig\'s [test] timeout', { bunArgs: ['--isolate'] }, '[test]\ntimeout = 200\n'],
        ] as const)('%s fails no hook, and bun starts no test file before the previous one\'s drain request is answered', async (_how, bun, bunfig) => {
            // The empty file (no test) can never be proven from the events, so its request, and the
            // next file's, wait for the silence bound, longer than the 200 ms timeout.
            await enter(bunfig === undefined ? 'isolate-hook-timeout-flag' : 'isolate-hook-timeout-bunfig', {
                sources: SOURCES,
                files:   {
                    ...bunfig === undefined ? {} : { 'bunfig.toml': bunfig },
                    'tests/a.test.js': `${TEST_HEAD}${loaded('a')}import { inc } from '../src/a.js';\ntest('inc', () => {\n    expect(inc(1)).toBe(2);\n});\n`,
                    'tests/b.test.js': `${TEST_HEAD}${loaded('b')}`,
                    'tests/c.test.js': `${TEST_HEAD}${loaded('c')}import { dec } from '../src/b.js';\ntest('dec', () => {\n    expect(dec(1)).toBe(0);\n});\n`,
                },
            });
            const { logger, logged } = recordingLogger();
            const settledAt: number[] = [];
            const debug = logger.debug.bind(logger);
            logger.debug = (template: string, ...args: unknown[]) => {
                if(template.startsWith('Drain handler settled via')) {
                    settledAt.push(Date.now());
                }
                debug(template, ...args);
            };
            const runner = newRunner(logger, { bun: { ...bun, alwaysImport: 'all' }, runnerClass: ShortSilenceRunner });
            let result: Awaited<ReturnType<BunTestRunner['dryRun']>>;
            try {
                await runner.init();
                result = await runner.dryRun(DRY_RUN_OPTIONS);
            } finally {
                await runner.dispose();
            }

            // No hook failure: a timed-out hook is a failure in bun's summary, which fails the dry run.
            expect({ status: result.status, error: logged.error }).toEqual({ status: DryRunStatus.Complete, error: [] });
            expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.status])).toEqual([['tests/a.test.js > inc', 0], ['tests/c.test.js > dec', 0]]);
            const settledVia = logged.debug.flatMap(line => /^Drain handler settled via (\S+) /.exec(line)?.[1] ?? []);
            expect(settledVia).toHaveLength(3);
            expect(settledVia).toContain('silence');
            expect(logged.warn).toEqual([expect.stringMatching(/^Inspector data looks abnormal after the dry run: drain handshake 3 requests: /)]);
            // Each file after the first was loaded only once the previous file's drain request was answered.
            const loadLog = await Bun.file(path.join(process.cwd(), LOAD_LOG)).text();
            const loads = loadLog.trim().split('\n').map(line => Number(line.split(' ')[1]));
            expect(loads).toHaveLength(3);
            expect(settledAt).toHaveLength(3);
            for(let file = 1; file < loads.length; file++) {
                expect(loads[file]).toBeGreaterThanOrEqual(settledAt[file - 1]);
            }
        }, 90_000);
    });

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
