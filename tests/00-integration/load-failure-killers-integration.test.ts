/**
 * A mutant that makes a test file fail to load, through BunTestRunner with real `bun test`
 * children and Stryker's real instrumentation. The mutant turns a regular expression's `'u'`
 * flag into `''`, so `new RegExp('[\u{1F600}-\u{1F64F}]', '')` throws at module level: every
 * test file that imports the module fails before any of its tests registers, bun prints an
 * `# Unhandled error between tests` block under that file's header, and no test fails.
 *
 * The run is Killed. When bun's summary shows that no test ran, killedBy holds the dry-run ids of
 * the selected tests of each file that failed to load (the file's, not the mutated module's), so
 * Stryker's incremental mode can reuse the verdict:
 *
 * - a run of one file's covering tests credits exactly that file's dry-run tests;
 * - a file that reaches the module through a barrel is credited for its own load failure;
 * - a run narrowed to some of a file's tests credits only those;
 * - a run without bail of two files' covering tests, both failing to load, credits both;
 * - a worker that never ran the dry run credits the same tests, from the shared registry.
 *
 * When a test may have run beside the blocks, each file a block names is run alone with the same
 * mutant, and credited only when that run shows it failing to load with no test run and a control
 * run of it alone without the mutant shows it loading: the whole suite without bail credits the
 * files that failed to load and not the one whose describe body threw beside a passing test, and
 * issue #9's static run with bail credits the file that failed after another file's test passed.
 * A file that loads and passes alone (the error was an earlier file's) is not credited, nor is one
 * that fails to load alone without the mutant too (it needs an earlier file's setup), nor a
 * describe body that throws beside a passing test in a run of that one file, and the runner warns
 * why. Where an earlier file's error must be raised while the next file loads, the two files
 * share a handshake (see LATE_TIMER_LIB), so the order does not hang on timing.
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

const NAMESAKE_TEST = 'tests/alpha/types.test.js';
const SAGA_TEST = 'tests/saga/types.test.js';
const BACKEND_TEST = 'tests/journal/backend.test.js';

/**
 * Issue #9's shape: a static mutant (module-level code only, so no test executes any of the module's mutants inside a
 * test) of `src/journal/types.js`. Its likely-killer order puts every `types.test.js` first, cheapest first: the
 * namesake that never reaches the module runs and passes before the namesake that reaches it only through
 * `lib/saga.js` fails to load, and `--bail` then stops the run before the direct importer, `backend.test.js`, runs.
 */
const STATIC_FIXTURE: Fixture = {
    sources: {
        'src/journal/types.js': [
            'import { EMOJI_RANGE } from \'../../lib/pattern.js\';',
            'export const EMOJI = new RegExp(EMOJI_RANGE, \'u\');',
            '',
        ].join('\n'),
    },
    files: {
        'lib/pattern.js': `${String.raw`export const EMOJI_RANGE = '[\\u{1F600}-\\u{1F64F}]';`}\n`,
        'lib/saga.js':    'import { EMOJI } from \'../src/journal/types.js\';\nexport const saga = () => EMOJI.test(\'x\');\n',
        // The cheapest file, named after the source, and never reaches it.
        [NAMESAKE_TEST]:  [
            'import { expect, test } from \'bun:test\';',
            'test(\'unrelated types\', () => {',
            '    expect(1).toBe(1);',
            '});',
            '',
        ].join('\n'),
        // Named after the source, reaches it only through lib/saga.js; slower than the namesake, so it runs second.
        [SAGA_TEST]: [
            'import { expect, test } from \'bun:test\';',
            'import { saga } from \'../../lib/saga.js\';',
            'test(\'saga\', async () => {',
            '    await Bun.sleep(40);',
            '    expect(saga()).toBe(false);',
            '});',
            '',
        ].join('\n'),
        // Imports the source directly, but is not named after it: it would run last.
        [BACKEND_TEST]: [
            'import { expect, test } from \'bun:test\';',
            'import { EMOJI } from \'../../src/journal/types.js\';',
            'test(\'backend\', async () => {',
            '    await Bun.sleep(40);',
            '    expect(EMOJI.test(\'a\')).toBe(false);',
            '});',
            '',
        ].join('\n'),
    },
};

const LATE_SOURCE = 'src/late.js';
const LATE_TEST = 'tests/late.test.js';
const SLOW_TEST = 'tests/slow-load.test.js';

/**
 * lib/late-timer.js (not mutated, so the only mutants are the sources'): a timer the mutant leaves behind, which
 * throws only once the next file has said it is loading (a global the two share). It sets the global named by its
 * prefix and `Armed` when armed, and the one named by its prefix and `Raised` just before it throws.
 */
const LATE_TIMER_LIB = [
    'export function armLateTimer(prefix, message) {',
    '    globalThis[prefix + \'Armed\'] = true;',
    '    const poll = setInterval(() => {',
    '        if (!globalThis.__nextFileLoading) {',
    '            return;',
    '        }',
    '        clearInterval(poll);',
    '        globalThis[prefix + \'Raised\'] = true;',
    '        throw new Error(message);',
    '    }, 1);',
    '}',
    '',
].join('\n');

/** The source line, inside an `if` inside a function, that arms the late timer (see LATE_TIMER_LIB). */
const lateThrowingTimer = (prefix: string, message: string): string => `        armLateTimer('${prefix}', '${message}');`;

/**
 * The top level of a file that runs after the file that armed the late timer (see LATE_TIMER_LIB): when it is armed,
 * it says it is loading and does not finish loading until the timer has thrown, so the error is raised while this file
 * loads, whatever the timing. When nothing armed it (the file run alone), it loads at once.
 */
function waitForLateError(prefix: string): string[] {
    return [
        `if (globalThis.${prefix}Armed) {`,
        '    globalThis.__nextFileLoading = true;',
        `    for (let polls = 0; polls < 10_000 && !globalThis.${prefix}Raised; polls++) {`,
        '        await Bun.sleep(1);',
        '    }',
        '}',
    ];
}

/**
 * An error that a block pins on the wrong file: the mutant (`value > 100` to `true`) makes late.test.js's test, which
 * still passes, leave behind a timer that throws. The timer throws while the next file, slow-load.test.js, is loading
 * (a handshake: see lateThrowingTimer and waitForLateError), so bun prints the block right below slow-load.test.js's
 * header and registers none of its tests. Alone, slow-load.test.js never reaches the mutated module, loads, and passes.
 */
const LATE_FIXTURE: Fixture = {
    sources: {
        [LATE_SOURCE]: [
            'import { armLateTimer } from \'../lib/late-timer.js\';',
            'export function track(value) {',
            '    if (value > 100) {',
            lateThrowingTimer('__late', 'late failure'),
            '    }',
            '    return value;',
            '}',
            '',
        ].join('\n'),
    },
    files: {
        'lib/late-timer.js': LATE_TIMER_LIB,
        // Exercises the mutated module, so the likely-killer order runs it first.
        [LATE_TEST]:         [
            'import { expect, test } from \'bun:test\';',
            'import { track } from \'../src/late.js\';',
            'test(\'tracks\', () => {',
            '    expect(track(1)).toBe(1);',
            '});',
            '',
        ].join('\n'),
        // Never reaches the mutated module; after late.test.js under the mutant, it loads only once the timer has thrown.
        [SLOW_TEST]: [
            'import { expect, test } from \'bun:test\';',
            ...waitForLateError('__late'),
            'test(\'slow to load\', () => {',
            '    expect(2).toBe(2);',
            '});',
            '',
        ].join('\n'),
    },
};

const SETUP_SOURCE = 'src/setup.js';
const SETUP_TEST = 'tests/a-setup.test.js';
const NEEDS_SETUP_TEST = 'tests/b-needs-setup.test.js';

/**
 * A file that fails to load alone for a reason of its own: b-needs-setup.test.js needs setup that a-setup.test.js's test
 * does (a global), and throws `missing setup from a` at load without it, with or without the mutant. The mutant
 * (`value > 100` to `true`) makes a-setup.test.js's test, which still passes, leave behind a timer that throws while
 * b-needs-setup.test.js loads, so the block is printed right below b-needs-setup.test.js's header. Alone with the
 * mutant, b-needs-setup.test.js fails to load with no test run, as a file the mutant stopped would; alone without
 * the mutant (the control run), it fails the same way, so it is not credited.
 */
const SETUP_FIXTURE: Fixture = {
    sources: {
        [SETUP_SOURCE]: [
            'import { armLateTimer } from \'../lib/late-timer.js\';',
            'export function prepare(value) {',
            '    globalThis.__setupFromA = \'ready\';',
            '    if (value > 100) {',
            lateThrowingTimer('__setup', 'late failure from a'),
            '    }',
            '    return value;',
            '}',
            '',
        ].join('\n'),
    },
    files: {
        'lib/late-timer.js': LATE_TIMER_LIB,
        // Exercises the mutated module, so the likely-killer order runs it first; it also sorts first, for the dry run.
        [SETUP_TEST]:        [
            'import { expect, test } from \'bun:test\';',
            'import { prepare } from \'../src/setup.js\';',
            'test(\'prepares\', () => {',
            '    expect(prepare(1)).toBe(1);',
            '});',
            '',
        ].join('\n'),
        [NEEDS_SETUP_TEST]: [
            'import { expect, test } from \'bun:test\';',
            ...waitForLateError('__setup'),
            'if (globalThis.__setupFromA !== \'ready\') {',
            '    throw new Error(\'missing setup from a\');',
            '}',
            'test(\'uses the setup\', () => {',
            '    expect(globalThis.__setupFromA).toBe(\'ready\');',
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

            // The whole suite without bail: other.test.js and sibling.test.js's first test pass, so the summary cannot
            // show that no test ran. Each file a block names is run alone: emoji and barrel fail to load with no test
            // run and are credited; sibling's describe body throws beside a test that passes, so it is not.
            const suite = await runFlagMutant(runner, undefined, true);
            expect(suite.status).toBe(MutantRunStatus.Killed);
            expect(suite.status === MutantRunStatus.Killed && suite.killedBy.toSorted(byName)).toEqual([...barrel, ...emoji].toSorted(byName));
            expect(unattributed(logged)).toEqual([]);
            // A describe body that throws prints the same block beside a test of the file that passes; the run was that
            // file alone, so running it alone again would show the same.
            const sibling = idsOf(dry, SIBLING_TEST);
            expect(sibling.toSorted(byName)).toEqual(['tests/sibling.test.js > lazy > finds lazily', 'tests/sibling.test.js > sibling passes']);
            expect(await runFlagMutant(runner, sibling)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributed(logged)).toHaveLength(1);
            expect(unattributed(logged)[0]).toContain('the run was that one file alone, so re-running it alone would repeat the run');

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

    // Issue #9. The whole run's summary counts the namesake's passing test beside the load failure ("Ran 2 tests across
    // 2 files" / "Bailed out after 1 failure"), so the saga file is run alone, and fails to load with no test run.
    it('credits the file that failed to load in a static run with bail, after another file\'s tests passed', async () => {
        const entered = await enter('static', STATIC_FIXTURE);
        dir = entered.dir;
        const sourceFile = path.join(dir, 'src/journal/types.js');
        const [staticMutant] = mutantIds(entered.instrumented, sourceFile, 'StringLiteral', '""');
        expect(staticMutant).toBeDefined();

        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger);
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);
            // Static: executed while the files loaded, outside any test, so Stryker plans it with no covering tests.
            expect(dry.status === DryRunStatus.Complete && dry.mutantCoverage?.static[staticMutant]).toBeGreaterThan(0);
            const saga = idsOf(dry, SAGA_TEST);
            expect(saga).toEqual(['tests/saga/types.test.js > saga']);

            const result = await runner.mutantRun({
                activeMutant:      { id: staticMutant, fileName: sourceFile },
                mutantActivation:  'static',
                timeout:           30_000,
                sandboxFileName:   sourceFile,
                testFilter:        undefined,
                disableBail:       false,
                reloadEnvironment: true,
            } as unknown as MutantRunOptions);

            // The namesake ran first and passed (onlyFailures hides it), and the saga file then failed to load right below
            // its own header; bun's summary counts both files' tests, and bail stopped the run before backend.test.js.
            const message = result.status === MutantRunStatus.Killed ? result.failureMessage : '';
            expect(message).toStartWith(`Tests failed with exit code 1: ${SAGA_TEST}:\n\n# Unhandled error between tests`);
            expect(message).toContain('Ran 2 tests across 2 files.');
            expect(message).toContain('Bailed out after 1 failure');
            expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: saga });
            expect(unattributed(logged)).toEqual([]);
            expect(logged.debug).toContain(`Mutant ${staticMutant}: other tests may have run, and 1 test file(s) failed to load with no test run when re-run alone (${SAGA_TEST}); killedBy holds their 1 selected test(s)`);
        } finally {
            await runner.dispose();
        }
    }, 60_000);

    it('credits nothing when the file a block names loads and passes alone (an earlier file\'s timer threw while it loaded), and warns why', async () => {
        const entered = await enter('late', LATE_FIXTURE);
        dir = entered.dir;
        const sourceFile = path.join(dir, LATE_SOURCE);
        const [lateMutant] = mutantIds(entered.instrumented, sourceFile, 'ConditionalExpression', 'true');
        expect(lateMutant).toBeDefined();

        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger);
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);

            const result = await runner.mutantRun({
                activeMutant:      { id: lateMutant, fileName: sourceFile },
                mutantActivation:  'static',
                timeout:           30_000,
                sandboxFileName:   sourceFile,
                testFilter:        undefined,
                disableBail:       false,
                reloadEnvironment: true,
            } as unknown as MutantRunOptions);

            // late.test.js ran first and passed, leaving the timer behind; it threw while slow-load.test.js loaded, so the
            // block is printed right below slow-load.test.js's header, though that file has nothing to do with the mutant.
            const message = result.status === MutantRunStatus.Killed ? result.failureMessage : '';
            expect(message).toStartWith(`Tests failed with exit code 1: ${SLOW_TEST}:\n\n# Unhandled error between tests`);
            expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            const warned = unattributed(logged);
            expect(warned).toHaveLength(1);
            expect(warned[0]).toContain(`and re-run alone with the mutant, no file reproduced the load failure: ${SLOW_TEST} exited 0 (summary: 1 pass / 0 fail / 1 expect() calls / Ran 1 test across 1 file.`);
            // Bun 1.5 counts the timer's error as an error, not a failure, so bail does not stop the run.
            expect(warned[0]).toContain('(summary: 2 pass / 0 fail / 1 error / 2 expect() calls / Ran 2 tests across 2 files.');
        } finally {
            await runner.dispose();
        }
    }, 60_000);

    it('credits nothing when the file a block names fails to load alone without the mutant too (it needs an earlier file\'s setup), and warns why', async () => {
        const entered = await enter('setup', SETUP_FIXTURE);
        dir = entered.dir;
        const sourceFile = path.join(dir, SETUP_SOURCE);
        const [setupMutant] = mutantIds(entered.instrumented, sourceFile, 'ConditionalExpression', 'true');
        expect(setupMutant).toBeDefined();

        const { logger, logged } = recordingLogger();
        const runner = newRunner(logger);
        try {
            await runner.init();
            const dry = await runner.dryRun(DRY_RUN_OPTIONS);
            expect(dry.status, await dryRunDiagnosis(dry, logged)).toBe(DryRunStatus.Complete);
            expect(idsOf(dry, NEEDS_SETUP_TEST)).toEqual(['tests/b-needs-setup.test.js > uses the setup']);

            const result = await runner.mutantRun({
                activeMutant:      { id: setupMutant, fileName: sourceFile },
                mutantActivation:  'static',
                timeout:           30_000,
                sandboxFileName:   sourceFile,
                testFilter:        undefined,
                disableBail:       false,
                reloadEnvironment: true,
            } as unknown as MutantRunOptions);

            // a-setup.test.js ran first and passed, leaving the timer behind; it threw while b-needs-setup.test.js loaded.
            const message = result.status === MutantRunStatus.Killed ? result.failureMessage : '';
            expect(message).toStartWith(`Tests failed with exit code 1: ${NEEDS_SETUP_TEST}:\n\n# Unhandled error between tests`);
            expect(message).toContain('late failure from a');
            expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            const warned = unattributed(logged);
            expect(warned).toHaveLength(1);
            // Alone with the mutant it fails to load with no test run (missing setup), which alone would have been credited.
            expect(warned[0]).toContain(`no file reproduced the load failure: ${NEEDS_SETUP_TEST} failed to load alone with the mutant, but its control run alone without the mutant printed an error block right below the file's header without the mutant too`);
            expect(warned[0]).toContain('so the failure is not the mutant\'s');
        } finally {
            await runner.dispose();
        }
    }, 60_000);
});
