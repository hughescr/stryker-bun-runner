/**
 * A mutant that makes a test file fail to load, through BunTestRunner with real `bun test`
 * children and Stryker's real instrumentation. The mutant turns a regular expression's `'u'`
 * flag into `''`, so `new RegExp('[\u{1F600}-\u{1F64F}]', '')` throws at module level: every
 * test file that imports the module fails before any of its tests registers, bun prints an
 * `# Unhandled error between tests` block under that file's header, and no test fails.
 *
 * By default the run is Killed. When bun's summary shows that no test ran, killedBy holds the
 * dry-run ids of the selected tests in each file that failed to load. Stryker's incremental
 * mode can reuse the verdict:
 *
 * - a run of one file's covering tests credits exactly that file's dry-run tests;
 * - a file that reaches the module through a barrel is credited for its own load failure;
 * - a run narrowed to some of a file's tests credits only those;
 * - a run without bail of two files' covering tests, both failing to load, credits both;
 * - a worker that never ran the dry run credits the same tests, from the shared registry.
 *
 * When a test passed anywhere in the run (the whole suite, or a describe body that throws beside a
 * passing test of the same file), killedBy stays empty and the runner warns.
 */

import path from 'node:path';
import { DryRunStatus, MutantRunStatus, type DryRunResult, type MutantRunOptions, type MutantRunResult } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { BunTestRunner } from '../../src/bun-test-runner.js';
import { DRY_RUN_OPTIONS, dryRunDiagnosis, newRunner, recordingLogger, useDryRunProjects, type Fixture, type Logged } from '../helpers/dry-run-project.js';
import { mutantIds } from '../helpers/instrumenter.js';

const { enter } = useDryRunProjects('load-failure-killers-integration-', { beforeAll, afterEach, afterAll });

const EMOJI_TEST = 'tests/emoji.test.js';
const BARREL_TEST = 'tests/barrel.test.js';
const OTHER_TEST = 'tests/other.test.js';
const SIBLING_TEST = 'tests/sibling.test.js';

const FIXTURE: Fixture = {
    sources: {
        // The only string literal is the flag: the pattern comes from a file that is not mutated.
        'src/emoji.js': [
            'import { EMOJI_RANGE } from \'../lib/pattern.js\';',
            'export const EMOJI = new RegExp(EMOJI_RANGE, \'u\');',
            'export function hasEmoji(s) {',
            '  return EMOJI.test(s);',
            '}',
            '',
        ].join('\n'),
        'src/index.js': 'export * from \'./emoji.js\';\nexport const answer = 42;\n',
    },
    files: {
        'lib/pattern.js': `${String.raw`export const EMOJI_RANGE = '[\\u{1F600}-\\u{1F64F}]';`}\n`,
        [EMOJI_TEST]:     [
            'import { describe, expect, test } from \'bun:test\';',
            'import { hasEmoji } from \'../src/emoji.js\';',
            'describe(\'emoji\', () => {',
            '    test(\'finds\', () => {',
            String.raw`        expect(hasEmoji('a\u{1F600}')).toBe(true);`,
            '    });',
            '    test(\'misses\', () => {',
            '        expect(hasEmoji(\'a\')).toBe(false);',
            '    });',
            '});',
            '',
        ].join('\n'),
        // Reaches src/emoji.js only through the barrel.
        [BARREL_TEST]: [
            'import { expect, test } from \'bun:test\';',
            'import { answer } from \'../src/index.js\';',
            'test(\'answer\', () => {',
            '    expect(answer).toBe(42);',
            '});',
            'test(\'answer plus one\', () => {',
            '    expect(answer + 1).toBe(43);',
            '});',
            '',
        ].join('\n'),
        [OTHER_TEST]: [
            'import { expect, test } from \'bun:test\';',
            'test(\'unrelated\', () => {',
            '    expect(1 + 1).toBe(2);',
            '});',
            '',
        ].join('\n'),
        // Loads the module in a describe body, so the mutant makes that body throw beside a test that still passes.
        [SIBLING_TEST]: [
            'import { describe, expect, test } from \'bun:test\';',
            'test(\'sibling passes\', () => {',
            '    expect(1).toBe(1);',
            '});',
            'describe(\'lazy\', () => {',
            '    const { hasEmoji } = require(\'../src/emoji.js\');',
            '    test(\'finds lazily\', () => {',
            String.raw`        expect(hasEmoji('a\u{1F600}')).toBe(true);`,
            '    });',
            '});',
            '',
        ].join('\n'),
    },
};

/** The dry-run ids of `file`'s tests. */
function idsOf(dry: DryRunResult, file: string): string[] {
    return dry.status === DryRunStatus.Complete ? dry.tests.filter(test => test.fileName === file).map(test => test.id) : [];
}

/** killedBy's order follows the order bun ran the files in, so lists are compared sorted. */
const byName = (a: string, b: string): number => a.localeCompare(b);

/** The warnings that say a kill went unattributed (the first one at warn, later ones of the kind at debug). */
const unattributed = (logged: Logged): string[] => [...logged.warn, ...logged.debug].filter(line => line.includes('no killing test identifiable'));

describe('a mutant that makes a test file fail to load (real bun children)', () => {
    let dir = '';
    let flagMutant = '';

    /** One mutant run of the flag mutant, as Stryker's planner sends it for these covering tests. */
    async function runFlagMutant(runner: BunTestRunner, testFilter: string[] | undefined, disableBail = false): Promise<MutantRunResult> {
        return runner.mutantRun({
            activeMutant:      { id: flagMutant, fileName: path.join(dir, 'src/emoji.js') },
            mutantActivation:  'static',
            timeout:           30_000,
            sandboxFileName:   path.join(dir, 'src/emoji.js'),
            testFilter,
            disableBail,
            reloadEnvironment: true,
        } as unknown as MutantRunOptions);
    }

    it('credits the selected dry-run tests of each file that failed to load, on the dry-run worker and on one that loaded the registry', async () => {
        const entered = await enter('flag', FIXTURE);
        dir = entered.dir;
        [flagMutant] = mutantIds(entered.instrumented, path.join(dir, 'src/emoji.js'), 'StringLiteral', '""');
        expect(flagMutant).toBeDefined();

        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger);
        const fresh = recordingLogger();
        // Never runs the dry run: it loads the registry the first runner writes, as another Stryker worker does.
        const worker = newRunner(fresh.logger);
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);
            const emoji = idsOf(dry, EMOJI_TEST);
            const barrel = idsOf(dry, BARREL_TEST);
            expect(emoji).toEqual(['tests/emoji.test.js > emoji > finds', 'tests/emoji.test.js > emoji > misses']);
            expect(barrel).toEqual(['tests/barrel.test.js > answer', 'tests/barrel.test.js > answer plus one']);

            // The covering tests of one file: exactly that file's dry-run tests.
            expect(await runFlagMutant(runner, emoji)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: emoji });
            // A file that reaches the module through the barrel is credited for its own load failure.
            expect(await runFlagMutant(runner, barrel)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: barrel });
            // Narrowed to one of the file's tests: only that one.
            expect(await runFlagMutant(runner, [emoji[0]])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [emoji[0]] });
            // The covering tests of two files, without bail: both files failed to load, and no test ran.
            const both = await runFlagMutant(runner, [...emoji, ...barrel], true);
            expect(both.status).toBe(MutantRunStatus.Killed);
            expect(both.status === MutantRunStatus.Killed && both.killedBy.toSorted(byName)).toEqual([...barrel, ...emoji].toSorted(byName));
            expect(unattributed(logged)).toEqual([]);

            // Passing tests are hidden, so a test that passed anywhere in the run leaves no way to tell which
            // files' tests ran: killedBy stays empty, with the warning. The whole suite without bail: other.test.js passes.
            expect(await runFlagMutant(runner, undefined, true)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributed(logged)).toHaveLength(1);
            // A describe body that throws prints the same block beside a test of the file that passes.
            const sibling = idsOf(dry, SIBLING_TEST);
            expect(sibling.toSorted(byName)).toEqual(['tests/sibling.test.js > lazy > finds lazily', 'tests/sibling.test.js > sibling passes']);
            expect(await runFlagMutant(runner, sibling)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributed(logged)).toHaveLength(2);

            await worker.init();
            const loaded = await runFlagMutant(worker, [...emoji, barrel[1]], true);
            expect(loaded.status).toBe(MutantRunStatus.Killed);
            expect(loaded.status === MutantRunStatus.Killed && loaded.killedBy.toSorted(byName)).toEqual([barrel[1], ...emoji].toSorted(byName));
            expect(unattributed(fresh.logged)).toEqual([]);
        } finally {
            await worker.dispose();
            await runner.dispose();
        }
    }, 60_000);

    it('with requireFailingTestForKill, scores a load failure as Error unless an individual test fails too', async () => {
        const inside = 'tests/inside.test.js';
        const entered = await enter('require-failure', {
            sources: FIXTURE.sources,
            files:   {
                ...FIXTURE.files,
                [inside]: [
                    'import { test } from \'bun:test\';',
                    'test(\'loads inside a test\', () => { require(\'../src/emoji.js\'); });',
                    '',
                ].join('\n'),
            },
        });
        dir = entered.dir;
        [flagMutant] = mutantIds(entered.instrumented, path.join(dir, 'src/emoji.js'), 'StringLiteral', '""');
        expect(flagMutant).toBeDefined();

        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger, { bun: { requireFailingTestForKill: true } });
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);
            const emoji = idsOf(dry, EMOJI_TEST);
            const loadError: MutantRunResult = {
                status:       MutantRunStatus.Error,
                errorMessage: expect.stringContaining('# Unhandled error between tests'),
            };
            expect(await runFlagMutant(runner, emoji)).toEqual(loadError);
            expect(await runFlagMutant(runner, [...emoji, ...idsOf(dry, OTHER_TEST)], true)).toEqual(loadError);
            expect(await runFlagMutant(runner, idsOf(dry, SIBLING_TEST), true)).toEqual(loadError);
            expect(unattributed(logged)).toEqual([]);

            const mixed = await runFlagMutant(runner, [...emoji, ...idsOf(dry, inside)], true);
            expect(mixed).toMatchObject({ status: MutantRunStatus.Killed, killedBy: ['tests/inside.test.js > loads inside a test'] });
        } finally {
            await runner.dispose();
        }
    }, 60_000);
});
