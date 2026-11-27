/**
 * Stryker's coverageAnalysis through BunTestRunner with real `bun test`
 * children and Stryker's real instrumentation, on one fixture project: a file
 * the tests call, a file whose module-level code the tests load, and a file no
 * test loads.
 *
 * - 'perTest' hands Stryker per-test coverage (the reference for the others);
 * - 'all' hands Stryker only which mutants were reached: the same mutants and
 *   hit totals as 'perTest', all of them in `static`, and `perTest` empty;
 * - 'off' hands Stryker no coverage at all, in one inspected run of the tests
 *   with nothing imported first, names tests as 'perTest' does (a test a shared
 *   helper defines included), and a mutant run of the whole suite (no test
 *   filter, as Stryker sends with 'off') still scores the mutant.
 */

import path from 'node:path';
import type { MutantCoverage } from '@stryker-mutator/api/core';
import { DryRunStatus, MutantRunStatus, type DryRunResult } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { coveredIds, dryRunDiagnosis, dryRunOnce, idsIn, newRunner, recordingLogger, runsOf, scanAnswerOf, useDryRunProjects, type Fixture } from '../helpers/dry-run-project.js';
import { mutantIds } from '../helpers/instrumenter.js';

const { enter } = useDryRunProjects('coverage-analysis-integration-', { beforeAll, afterEach, afterAll });

const FIXTURE: Fixture = {
    sources: {
        'src/util.js':  'export function inc(x) {\n  return x + 1;\n}\n',
        'src/limit.js': 'export const LIMIT = 2 + 1;\n',
        'src/never.js': 'export function never(x) {\n  return x * 2;\n}\n',
    },
    files: {
        'tests/a.test.js': [
            'import { expect, test } from \'bun:test\';',
            'import { inc } from \'../src/util.js\';',
            'import { LIMIT } from \'../src/limit.js\';',
            'test(\'inc\', () => {',
            '    expect(inc(1)).toBe(2);',
            '});',
            'test(\'limit\', () => {',
            '    expect(LIMIT).toBe(3);',
            '});',
            '',
        ].join('\n'),
    },
};

/** The coverage of a Complete result. */
const coverageOf = (result: DryRunResult): MutantCoverage | undefined => (result.status === DryRunStatus.Complete ? result.mutantCoverage : undefined);

/** Each covered mutant's hits, static and per test, summed. */
function totalsOf(coverage: MutantCoverage | undefined): Record<string, number> {
    const totals: Record<string, number> = {};
    for(const counts of [coverage?.static ?? {}, ...Object.values(coverage?.perTest ?? {})]) {
        for(const [id, count] of Object.entries(counts)) {
            totals[id] = (totals[id] ?? 0) + count;
        }
    }
    return totals;
}

describe('coverageAnalysis (real bun children)', () => {
    it('all: the mutants perTest reaches, with the same hit totals, all in static; perTest empty; an unreached mutant absent', async () => {
        const { dir, instrumented } = await enter('all', FIXTURE);

        const perTest = await dryRunOnce();
        const all = await dryRunOnce({ coverageAnalysis: 'all' });

        expect(perTest.result.status, await dryRunDiagnosis(perTest.result, perTest.logged)).toBe(DryRunStatus.Complete);
        expect(all.result.status, await dryRunDiagnosis(all.result, all.logged)).toBe(DryRunStatus.Complete);
        // The reference: perTest credits inc's mutants to a test, and limit.js's to static.
        const perTestCoverage = coverageOf(perTest.result)!;
        expect(Object.keys(perTestCoverage.perTest).length).toBeGreaterThan(0);
        const allCoverage = coverageOf(all.result)!;
        expect(allCoverage.perTest).toEqual({});
        expect(allCoverage.static).toEqual(totalsOf(perTestCoverage));
        const reached = coveredIds(all.result);
        expect(idsIn(instrumented, dir, 'src/util.js').some(id => reached.has(id))).toBe(true);
        expect(idsIn(instrumented, dir, 'src/limit.js').some(id => reached.has(id))).toBe(true);
        expect(idsIn(instrumented, dir, 'src/never.js').filter(id => reached.has(id))).toEqual([]);
        // The same tests, and the same import plan as perTest.
        expect(all.result.status === DryRunStatus.Complete && all.result.tests.map(test => [test.id, test.status])).toEqual(
            perTest.result.status === DryRunStatus.Complete && perTest.result.tests.map(test => [test.id, test.status])
        );
        expect(scanAnswerOf(all.logged)).toBe(scanAnswerOf(perTest.logged));
    }, 60_000);

    it('off: no mutantCoverage, one inspected run with no scan, the drain handshake intact, and the same tests as perTest', async () => {
        await enter('off', FIXTURE);

        const perTest = await dryRunOnce();
        const off = await dryRunOnce({ coverageAnalysis: 'off' });

        expect(off.result.status, await dryRunDiagnosis(off.result, off.logged)).toBe(DryRunStatus.Complete);
        expect('mutantCoverage' in off.result).toBe(false);
        expect(off.result.status === DryRunStatus.Complete && off.result.tests.map(test => [test.id, test.status])).toEqual(
            perTest.result.status === DryRunStatus.Complete && perTest.result.tests.map(test => [test.id, test.status])
        );
        expect(runsOf(off.logged)).toEqual({ plain: 0, inspected: 1 });
        expect(scanAnswerOf(off.logged)).toBe('none');
        // The preload still holds the child for the drain handshake, which the runner acknowledges.
        expect(off.logged.debug.some(line => line.startsWith('Drain handler settled via ack'))).toBe(true);
        expect(off.logged.warn.filter(line => line.startsWith('Inspector data looks abnormal'))).toEqual([]);
    }, 60_000);

    it('off: a test a shared helper defines is credited to the spec file that ran it, with the same ids, files and per-file durations as perTest', async () => {
        await enter('off-helper', {
            sources: { 'src/util.js': 'export function inc(x) {\n  return x + 1;\n}\n' },
            files:   {
                'tests/helper.js': [
                    'import { expect, test } from \'bun:test\';',
                    'import { inc } from \'../src/util.js\';',
                    'export function define() {',
                    '    test(\'same helper name\', () => {',
                    '        expect(inc(1)).toBe(2);',
                    '    });',
                    '}',
                    '',
                ].join('\n'),
                'tests/a.test.js': 'import { define } from \'./helper.js\';\ndefine();\n',
                'tests/b.test.js': 'import { define } from \'./helper.js\';\ndefine();\n',
            },
        });

        const perTest = await dryRunOnce();
        const off = await dryRunOnce({ coverageAnalysis: 'off' });

        expect(perTest.result.status, await dryRunDiagnosis(perTest.result, perTest.logged)).toBe(DryRunStatus.Complete);
        expect(off.result.status, await dryRunDiagnosis(off.result, off.logged)).toBe(DryRunStatus.Complete);
        expect('mutantCoverage' in off.result).toBe(false);
        const named = (result: DryRunResult): unknown => result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.fileName]);
        expect(named(perTest.result)).toEqual([['tests/a.test.js > same helper name', 'tests/a.test.js'], ['tests/b.test.js > same helper name', 'tests/b.test.js']]);
        expect(named(off.result)).toEqual(named(perTest.result));
        // One duration per spec file, as the mutant runs order their files by.
        const durations = (logged: typeof off.logged): string[] => logged.debug.filter(line => line.startsWith('Recorded dry-run durations for '));
        expect(durations(off.logged)).toEqual(['Recorded dry-run durations for 2 test file(s) to order mutant runs cheapest-first']);
        expect(durations(perTest.logged)).toEqual(durations(off.logged));
    }, 60_000);

    it('off: a mutant run of the whole suite, with no test filter, kills a mutant the tests catch and lets one no test reaches survive', async () => {
        const { dir, instrumented } = await enter('off-mutants', FIXTURE);
        const [incMutant] = mutantIds(instrumented, path.join(dir, 'src/util.js'), 'ArithmeticOperator', 'x - 1');
        const [neverMutant] = mutantIds(instrumented, path.join(dir, 'src/never.js'), 'ArithmeticOperator', 'x / 2');
        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger, { coverageAnalysis: 'off' });
        try {
            await runner.init();
            const dry = await runner.dryRun({ coverageAnalysis: 'off', timeout: 300_000 } as Parameters<typeof runner.dryRun>[0]);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);

            // What Stryker's planner sends with no coverage: no testFilter, static activation, no hit limit.
            const run = async (id: string, file: string) => runner.mutantRun({
                activeMutant:      { id, fileName: path.join(dir, file) },
                mutantActivation:  'static',
                timeout:           30_000,
                sandboxFileName:   path.join(dir, file),
                disableBail:       false,
                reloadEnvironment: true,
            } as never);

            const killed = await run(incMutant, 'src/util.js');
            expect(killed.status).toBe(MutantRunStatus.Killed);
            expect(killed.status === MutantRunStatus.Killed && killed.killedBy).toEqual(['tests/a.test.js > inc']);
            const survived = await run(neverMutant, 'src/never.js');
            expect(survived.status).toBe(MutantRunStatus.Survived);
        } finally {
            await runner.dispose();
        }
    }, 60_000);
});
