/**
 * Mutated files that the tests run in a Worker or a child process (issue #6),
 * through BunTestRunner with real `bun test` children, the real import scan
 * helper and Stryker's real instrumentation: the dry run does not import such a
 * file in the test process because it is handed, and credits its mutants to the
 * tests of the test files that start it (or, when a preload can, to every test,
 * as static), whether or not a test also imports it; a mutant run of those tests
 * then kills them through the worker or the child. The instrumentation header
 * reads the active mutant from `process.env.__STRYKER_ACTIVE_MUTANT__`, which a
 * bun Worker shares and a spawned child inherits, so the mutant is active there too.
 */

import { rm } from 'node:fs/promises';
import path from 'node:path';
import { DryRunStatus, MutantRunStatus, type DryRunResult, type MutantRunOptions } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import { readRegistryCampaign } from '../../src/coverage/dry-run-files.js';
import { HAND_OFF_GRACE_MS, runImportScan, type ImportScanReport } from '../../src/coverage/import-scan-runner.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import { DRY_RUN_OPTIONS, dryRunDiagnosis, newRunner, ownersOf, recordingLogger, runsOf, scanAnswerOf, useDryRunProjects, type Fixture, type Logged, type RunnerSetup } from '../helpers/dry-run-project.js';
import { mutantIds, type Instrumented } from '../helpers/instrumenter.js';

/** Runners created by a test, disposed at its end (before the projects' own afterEach resets the shared mocks). */
const created: BunTestRunner[] = [];
afterEach(async () => {
    await Promise.all(created.splice(0).map(async made => made.dispose()));
});

const projects = useDryRunProjects('worker-child-', { beforeAll, afterEach, afterAll });

const T = 'import { expect, test } from \'bun:test\';\n';

/** A test that starts src/w.js in a worker and expects its first message to be `evaluated`. */
const WORKER_TEST = 'test(\'worker\', async () => {\n'
  + '    const worker = new Worker(new URL(\'./src/w.js\', import.meta.url).href);\n'
  + '    const data = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); });\n'
  + '    worker.terminate();\n'
  + '    expect(data).toBe(\'evaluated\');\n'
  + '});\n';

/** A test that runs src/c.js in a child process and expects it to print `evaluated`. */
const CHILD_TEST = 'test(\'child\', () => {\n'
  + '    expect(Bun.spawnSync([process.execPath, new URL(\'./src/c.js\', import.meta.url).pathname]).stdout.toString()).toContain(\'evaluated\');\n'
  + '});\n';

/** The issue's own shape: one test file starts both, and no test imports either. `unused` gives each file a mutant no test can see. */
const ISSUE: Fixture = {
    sources: {
        'src/w.js': 'const unused = \'w\';\npostMessage(\'evaluated\');\n',
        'src/c.js': 'const unused = \'c\';\nconsole.log(\'evaluated\');\n',
    },
    files: { 'a.test.js': `${T}${WORKER_TEST}${CHILD_TEST}` },
};

/** A runner for the project in the working directory, disposed after the test, with what it logs. */
function runner(setup: RunnerSetup = {}): { made: BunTestRunner, logged: Logged } {
    const { logger, logged } = recordingLogger();
    const made = newRunner(logger, setup);
    created.push(made);
    return { made, logged };
}

/**
 * The hit limit Stryker's planner gives mutant `id` after the dry run `result` (mutants/mutant-test-planner.js):
 * 100 × the hits the dry run reported for it, in `static` and in every test's entry; none without any.
 */
function plannerHitLimit(result: DryRunResult, id: string): number | undefined {
    const coverage = result.status === DryRunStatus.Complete ? result.mutantCoverage : undefined;
    const counts = coverage === undefined ? [] : [coverage.static, ...Object.values(coverage.perTest)].filter(entry => id in entry);
    return counts.length === 0 ? undefined : 100 * counts.reduce((sum, entry) => sum + entry[id], 0);
}

/**
 * A mutant run of `id` in `file` (project-relative) as Stryker's planner asks for it after the dry run `result`: with the
 * tests that cover it as the test filter, or none (the whole suite) for a static mutant or one without coverage, and with
 * the planner's hit limit: its status, and the ids of the tests that killed it.
 */
async function mutantRunOf(made: BunTestRunner, result: DryRunResult, dir: string, file: string, id: string): Promise<{ status: MutantRunStatus, killedBy: string[], reason?: string }> {
    const fileName = path.join(dir, file);
    const owners = ownersOf(result, id);
    const testFilter = owners.length === 0 || owners.includes('static') ? {} : { testFilter: owners };
    const run = await made.mutantRun({ activeMutant: { id, fileName }, timeout: 30_000, sandboxFileName: fileName, hitLimit: plannerHitLimit(result, id), ...testFilter } as unknown as MutantRunOptions);
    if(run.status === MutantRunStatus.Timeout) {
        return { status: run.status, killedBy: [], reason: run.reason };
    }
    return { status: run.status, killedBy: run.status === MutantRunStatus.Killed ? [...run.killedBy] : [] };
}

/**
 * A mutant run of `id` as Stryker's planner asks for it with `ignoreStatic` (mutants/mutant-test-planner.js): a static
 * mutant without per-test entries is Ignored, and any other runs against the tests of its per-test entries alone.
 */
async function ignoreStaticRunOf(made: BunTestRunner, result: DryRunResult, dir: string, file: string, id: string): Promise<{ status: MutantRunStatus | 'Ignored', killedBy: string[] }> {
    const tests = ownersOf(result, id).filter(owner => owner !== 'static');
    if(tests.length === 0) {
        return { status: 'Ignored', killedBy: [] };
    }
    const fileName = path.join(dir, file);
    const run = await made.mutantRun({ activeMutant: { id, fileName }, timeout: 30_000, sandboxFileName: fileName, hitLimit: plannerHitLimit(result, id), testFilter: tests } as unknown as MutantRunOptions);
    return { status: run.status, killedBy: run.status === MutantRunStatus.Killed ? [...run.killedBy] : [] };
}

/** The id of the test `name` of `file` (a.test.js by default), which the dry run reported. */
function testIdOf(result: DryRunResult, name: string, file = 'a.test.js'): string {
    const id = `${file} > ${name}`;
    expect(result.status === DryRunStatus.Complete && result.tests.map(test => test.id)).toContain(id);
    return id;
}

/** A test file's own record of the tests that ran: `ran(name)` appends the name to ran.log in the project directory. */
const RAN = 'import { appendFileSync } from \'node:fs\';\nconst ran = (name) => appendFileSync(new URL(\'./ran.log\', import.meta.url), name + \'\\n\');\n';

/** The names the tests recorded in ran.log since `clearRan`, in the order they ran. */
async function ranOf(dir: string): Promise<string[]> {
    const text = await Bun.file(path.join(dir, 'ran.log')).text().catch(() => '');
    return text.split('\n').filter(line => line !== '');
}

/** Forget what the tests recorded so far (the dry run's runs). */
async function clearRan(dir: string): Promise<void> {
    await rm(path.join(dir, 'ran.log'), { force: true });
}

/** The ids of `file`'s StringLiteral mutants that empty a string, in source order. */
function emptiedIds(instrumented: Instrumented, dir: string, file: string): string[] {
    return mutantIds(instrumented, path.join(dir, file), 'StringLiteral', '""');
}

/** The one StringLiteral mutant of `file` (project-relative): the one that empties its only string. */
function emptied(instrumented: Instrumented, dir: string, file: string): string {
    const ids = emptiedIds(instrumented, dir, file);
    expect(ids).toHaveLength(1);
    return ids[0];
}

/** The ids of `file`'s StringLiteral mutants, in source order: [the one for `unused`, the one for `evaluated`]. */
function literalIds(instrumented: Instrumented, dir: string, file: string): [unused: string, evaluated: string] {
    const ids = emptiedIds(instrumented, dir, file);
    expect(ids).toHaveLength(2);
    return [ids[0], ids[1]];
}

/** A dry run, its result, its log and a diagnosis for an assertion's message. */
async function dryRunOf(setup: RunnerSetup = {}): Promise<{ made: BunTestRunner, result: DryRunResult, logged: Logged, diagnosis: string }> {
    const { made, logged } = runner(setup);
    await made.init();
    const result = await made.dryRun({ ...DRY_RUN_OPTIONS, coverageAnalysis: setup.coverageAnalysis ?? 'perTest' } as Parameters<BunTestRunner['dryRun']>[0]);
    return { made, result, logged, diagnosis: await dryRunDiagnosis(result, logged) };
}

/** The files the mutant runs of the project in the working directory watch, project-relative. */
async function watchedFiles(dir: string): Promise<string[]> {
    const campaign = await readRegistryCampaign(path.join(await resolveRunTempDir(), 'registry.json'));
    return (campaign?.watchList ?? []).map(file => path.relative(dir, file));
}

/** The import scan's debug line. */
const scanLine = (logged: Logged): string | undefined => logged.debug.find(line => line.startsWith('Import scan: '));

describe('a file the tests run only in a worker or a child process', () => {
    it('the issue\'s shape: one run, neither file imported, every mutant of both credited to the tests of the file that starts them; killed through the worker and the child, and the ones no test sees survive', async () => {
        const { dir, instrumented } = await projects.enter('issue', ISSUE);
        const [workerUnused, workerEvaluated] = literalIds(instrumented, dir, 'src/w.js');
        const [childUnused, childEvaluated] = literalIds(instrumented, dir, 'src/c.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        expect(result.status, diagnosis).toBe(DryRunStatus.Complete);
        expect([...logged.warn, ...logged.error]).toEqual([]);
        // Every file left out is handed, so no bun.alwaysImport advice: importing one in the test process is what must not happen.
        expect(logged.info, diagnosis).toEqual([
            'Dry run: of the 2 files matched by mutate, the runner imports none before the tests. It does not import any of them itself: src/c.js, src/w.js. '
            + 'The tests hand 2 of them to a worker or a child process (src/c.js, src/w.js), so their mutants are reported as covered by the tests in 1 test file that start them.',
        ]);
        for(const id of [workerUnused, workerEvaluated, childUnused, childEvaluated]) {
            expect(ownersOf(result, id), diagnosis).toEqual([testIdOf(result, 'child'), testIdOf(result, 'worker')]);
        }

        const runs = {
            workerEvaluated: await mutantRunOf(made, result, dir, 'src/w.js', workerEvaluated),
            childEvaluated:  await mutantRunOf(made, result, dir, 'src/c.js', childEvaluated),
            workerUnused:    await mutantRunOf(made, result, dir, 'src/w.js', workerUnused),
            childUnused:     await mutantRunOf(made, result, dir, 'src/c.js', childUnused),
        };

        // Killed through the worker and the child, each by the test that checks it; the mutants no test can see survive, so the kills are the tests' own.
        expect(runs).toEqual({
            workerEvaluated: { status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'worker')] },
            childEvaluated:  { status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] },
            workerUnused:    { status: MutantRunStatus.Survived, killedBy: [] },
            childUnused:     { status: MutantRunStatus.Survived, killedBy: [] },
        });
    }, 120_000);

    it('a mutant in a function of the worker that runs only when a message arrives, not at load, is killed', async () => {
        const fixture: Fixture = {
            sources: { 'src/w.js': 'self.onmessage = (event) => {\n  postMessage(event.data + \'!\');\n};\n' },
            files:   {
                'a.test.js': `${T}test('reply', async () => {\n`
                  + '    const worker = new Worker(new URL(\'./src/w.js\', import.meta.url).href);\n'
                  + '    const reply = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); worker.postMessage(\'hi\'); });\n'
                  + '    worker.terminate();\n'
                  + '    expect(reply).toBe(\'hi!\');\n'
                  + '});\n',
            },
        };
        const { dir, instrumented } = await projects.enter('on-message', fixture);
        const bang = emptied(instrumented, dir, 'src/w.js');

        const { made, result, diagnosis } = await dryRunOf();

        expect(ownersOf(result, bang), diagnosis).toEqual([testIdOf(result, 'reply')]);
        expect(await mutantRunOf(made, result, dir, 'src/w.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'reply')] });
    }, 120_000);

    it('the pool shape: project code the tests import starts the worker and the child; their files and what the worker imports are credited to the tests of that test file, the handler\'s body included', async () => {
        const fixture: Fixture = {
            sources: {
                'src/pool.js':     'export function startWorker() {\n  return new Worker(new URL(\'./worker.js\', import.meta.url).href);\n}\n',
                'src/worker.js':   'import { greeting } from \'./greeting.js\';\npostMessage(greeting);\nself.onmessage = (event) => {\n  postMessage(event.data + \'!\');\n};\n',
                'src/greeting.js': 'export const greeting = \'ready\';\n',
                'src/cli.js':      'console.log(\'hello\');\n',
            },
            files: {
                'lib/run-cli.js': 'import { spawnSync } from \'node:child_process\';\nimport path from \'node:path\';\n'
                  + 'export const runCli = () => spawnSync(process.execPath, [path.join(import.meta.dir, \'..\', \'src\', \'cli.js\')]).stdout.toString();\n',
                'a.test.js': `${T}import { startWorker } from './src/pool.js';\nimport { runCli } from './lib/run-cli.js';\n`
                  + 'test(\'pool\', async () => {\n'
                  + '    const worker = startWorker();\n'
                  + '    const messages = [];\n'
                  + '    await new Promise((resolve) => { worker.onmessage = (event) => { messages.push(event.data); if(messages.length === 1) { worker.postMessage(\'x\'); } else { resolve(); } }; });\n'
                  + '    worker.terminate();\n'
                  + '    expect(messages).toEqual([\'ready\', \'x!\']);\n'
                  + '});\n'
                  + 'test(\'cli\', () => { expect(runCli()).toContain(\'hello\'); });\n',
            },
        };
        const { dir, instrumented } = await projects.enter('pool', fixture);
        const greeting = emptied(instrumented, dir, 'src/greeting.js');
        const hello = emptied(instrumented, dir, 'src/cli.js');
        const bang = emptied(instrumented, dir, 'src/worker.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(scanLine(logged), diagnosis).toContain(
            '1 imported statically [src/pool.js], 0 named in import() or require() [], 3 handed to a worker or a child process [src/cli.js, src/greeting.js, src/worker.js], '
        );
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        for(const id of [greeting, hello, bang]) {
            expect(ownersOf(result, id), diagnosis).toEqual([testIdOf(result, 'cli'), testIdOf(result, 'pool')]);
        }

        expect(await mutantRunOf(made, result, dir, 'src/greeting.js', greeting)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'pool')] });
        expect(await mutantRunOf(made, result, dir, 'src/worker.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'pool')] });
        expect(await mutantRunOf(made, result, dir, 'src/cli.js', hello)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'cli')] });
    }, 120_000);

    it('an entry point outside mutate: the mutated file it imports is credited to the test that starts it, and its mutant killed through the worker', async () => {
        const fixture: Fixture = {
            sources: { 'src/engine.js': 'export const answer = \'evaluated\';\n', 'src/unused.js': 'export const unused = 1;\n' },
            files:   {
                'launch.js': 'import { answer } from \'./src/engine.js\';\npostMessage(answer);\n',
                'a.test.js': `${T}test('worker', async () => {\n`
                  + '    const worker = new Worker(new URL(\'./launch.js\', import.meta.url));\n'
                  + '    const data = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); });\n'
                  + '    worker.terminate();\n'
                  + '    expect(data).toBe(\'evaluated\');\n'
                  + '});\n',
            },
        };
        const { dir, instrumented } = await projects.enter('entry-point', fixture);
        const answer = emptied(instrumented, dir, 'src/engine.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        expect(ownersOf(result, answer), diagnosis).toEqual([testIdOf(result, 'worker')]);
        expect(await mutantRunOf(made, result, dir, 'src/engine.js', answer)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'worker')] });
    }, 120_000);

    it('a child script with a side effect at load runs in the child only: the code the tests import keeps its coverage, in one run (the reviewer\'s case)', async () => {
        const fixture: Fixture = {
            sources: {
                'src/00-child.js': 'globalThis.handed = true;\nconsole.log(\'child\');\n',
                'src/10-app.js':   'export const mode = globalThis.handed ? \'flagged\' : \'plain\';\n',
            },
            files: {
                'a.test.js': `${T}import { mode } from './src/10-app.js';\n`
                  + 'test(\'app\', () => {\n'
                  + '    expect(Bun.spawnSync([process.execPath, \'./src/00-child.js\']).stdout.toString()).toContain(\'child\');\n'
                  + '    expect(mode).toBe(\'plain\');\n'
                  + '});\n',
            },
        };
        const { dir, instrumented } = await projects.enter('side-effect', fixture);
        const [, plain] = emptiedIds(instrumented, dir, 'src/10-app.js');
        const child = emptied(instrumented, dir, 'src/00-child.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(scanLine(logged), diagnosis).toContain('1 handed to a worker or a child process [src/00-child.js]');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        expect(result.status, diagnosis).toBe(DryRunStatus.Complete);
        expect(ownersOf(result, plain), diagnosis).toEqual(['static']);
        expect(ownersOf(result, child), diagnosis).toEqual([testIdOf(result, 'app')]);
        expect(await mutantRunOf(made, result, dir, 'src/10-app.js', plain)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'app')] });
        expect(await mutantRunOf(made, result, dir, 'src/00-child.js', child)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'app')] });
    }, 120_000);

    it('a handed file that a test also imports keeps its measured coverage, and what runs only in the worker is credited to the tests of the file that starts it', async () => {
        const fixture: Fixture = {
            sources: { 'src/w.js': 'export const label = \'w\';\nself.onmessage = (event) => {\n  postMessage(event.data + \'!\');\n};\n' },
            files:   {
                'a.test.js': `${T}import { label } from './src/w.js';\n`
                  + 'test(\'both\', async () => {\n'
                  + '    expect(label).toBe(\'w\');\n'
                  + '    const worker = new Worker(new URL(\'./src/w.js\', import.meta.url).href);\n'
                  + '    const reply = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); worker.postMessage(\'hi\'); });\n'
                  + '    worker.terminate();\n'
                  + '    expect(reply).toBe(\'hi!\');\n'
                  + '});\n',
            },
        };
        const { dir, instrumented } = await projects.enter('also-imported', fixture);
        const [label, bang] = emptiedIds(instrumented, dir, 'src/w.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('full');
        // Measured as static when the file loaded in the test process: it stays so, and the test that starts the worker is credited beside it.
        expect(ownersOf(result, label), diagnosis).toEqual(['static', testIdOf(result, 'both')]);
        expect(ownersOf(result, bang), diagnosis).toEqual([testIdOf(result, 'both')]);
        expect(await mutantRunOf(made, result, dir, 'src/w.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'both')] });
    }, 120_000);

    it('the mixed file: a weak unit test imports it and a strong CLI test runs it in a child; covered by the unit test and the CLI file\'s tests, and Killed', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.js': 'export function render() {\n  return \'payload\';\n}\n' },
            files:   {
                'bin/cli.js':   'import { render } from \'../src/lib.js\';\nconsole.log(render());\n',
                'unit.test.js': `${T}import { render } from './src/lib.js';\ntest('API produces text', () => { expect(typeof render()).toBe('string'); });\n`,
                'cli.test.js':  `${T}test('command payload', () => {\n`
                  + '    expect(Bun.spawnSync([process.execPath, \'./bin/cli.js\']).stdout.toString().trim()).toBe(\'payload\');\n'
                  + '});\n'
                  + 'test(\'another\', () => { expect(1).toBe(1); });\n',
            },
        };
        const { dir, instrumented } = await projects.enter('mixed', fixture);
        const payload = emptied(instrumented, dir, 'src/lib.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('full');
        expect(scanLine(logged), diagnosis).toContain('1 imported statically [src/lib.js], 0 named in import() or require() [], 1 handed to a worker or a child process [src/lib.js], ');
        // Exactly the unit test, which measured it in the test process, and the tests of the CLI test file, which start the child.
        expect(ownersOf(result, payload), diagnosis).toEqual([
            testIdOf(result, 'another', 'cli.test.js'),
            testIdOf(result, 'command payload', 'cli.test.js'),
            testIdOf(result, 'API produces text', 'unit.test.js'),
        ]);
        expect(await mutantRunOf(made, result, dir, 'src/lib.js', payload)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'command payload', 'cli.test.js')] });
    }, 120_000);

    /** src/w.js, run only in a worker by b.test.js; a.test.js and c.test.js neither import nor start it. Every test records that it ran. */
    const ONE_OF_THREE: Fixture = {
        sources: { 'src/w.js': 'postMessage(\'evaluated\');\n' },
        files:   {
            'a.test.js': `${T}${RAN}test('a', () => { ran('a'); });\n`,
            'b.test.js': `${T}${RAN}test('b2', () => { ran('b2'); });\n`
              + 'test(\'b\', async () => {\n'
              + '    ran(\'b\');\n'
              + '    const worker = new Worker(new URL(\'./src/w.js\', import.meta.url).href);\n'
              + '    const data = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); });\n'
              + '    worker.terminate();\n'
              + '    expect(data).toBe(\'evaluated\');\n'
              + '});\n',
            'c.test.js': `${T}${RAN}test('c', () => { ran('c'); });\n`,
        },
    };

    for(const [name, setup] of [['', {}], [', under --isolate', { bun: { bunArgs: ['--isolate'] } }]] as const) {
        it(`a file only one of three test files starts: its mutant's run executes that file's tests alone, and kills it${name}`, async () => {
            const { dir, instrumented } = await projects.enter(`one-of-three${name === '' ? '' : '-isolate'}`, ONE_OF_THREE);
            const evaluated = emptied(instrumented, dir, 'src/w.js');

            const { made, result, logged, diagnosis } = await dryRunOf(setup);

            expect(scanAnswerOf(logged), diagnosis).toBe('static');
            expect(logged.info.join('\n'), diagnosis).toContain('The tests hand 1 of them to a worker or a child process (src/w.js), so its mutants are reported as covered by the tests in 1 test file that start it.');
            expect(ownersOf(result, evaluated), diagnosis).toEqual([testIdOf(result, 'b', 'b.test.js'), testIdOf(result, 'b2', 'b.test.js')]);
            const dryRan = await ranOf(dir);
            expect(dryRan.toSorted((x, y) => x.localeCompare(y)), diagnosis).toEqual(['a', 'b', 'b2', 'c']);
            await clearRan(dir);

            expect(await mutantRunOf(made, result, dir, 'src/w.js', evaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'b', 'b.test.js')] });
            // What ran: the tests of b.test.js, in its order, and nothing of the other two files.
            expect(await ranOf(dir)).toEqual(['b2', 'b']);
        }, 120_000);
    }

    it('a file a preload starts is credited to every test (static, and, with ignoreStatic, each test\'s own entry), also when a test imports it, and killed by the test that checks what the child printed, with ignoreStatic too', async () => {
        const fixture: Fixture = {
            // Its script part runs only where it is the entry point: in the child.
            sources: { 'src/c.js': 'export const name = \'c\';\nif(import.meta.main) {\n  console.log(\'evaluated\');\n}\n' },
            files:   {
                'bunfig.toml': '[test]\npreload = ["./pre.js"]\n',
                'pre.js':      'globalThis.childSaid = Bun.spawnSync([process.execPath, \'./src/c.js\']).stdout.toString();\n',
                'a.test.js':   `${T}test('child', () => { expect(globalThis.childSaid).toContain('evaluated'); });\n`,
                'b.test.js':   `${T}import { name } from './src/c.js';\ntest('other', () => { expect(name).toBe('c'); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('preload', fixture);
        const [, evaluated] = emptiedIds(instrumented, dir, 'src/c.js');

        const { made, result, logged, diagnosis } = await dryRunOf({ ignoreStatic: true });

        expect(scanAnswerOf(logged), diagnosis).toBe('full');
        expect(scanLine(logged), diagnosis).toContain('1 handed to a worker or a child process [src/c.js]');
        expect(ownersOf(result, evaluated), diagnosis).toEqual(['static', testIdOf(result, 'child'), testIdOf(result, 'other', 'b.test.js')]);
        expect(await mutantRunOf(made, result, dir, 'src/c.js', evaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] });
        expect(await ignoreStaticRunOf(made, result, dir, 'src/c.js', evaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] });
    }, 120_000);

    it('a preload with a launch the scan cannot read credits the file to every test, static, and per-test with ignoreStatic, so that it is then killed, not Ignored (the reviewer\'s wild-pre)', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.js': 'export function value() {\n  return \'good\';\n}\n' },
            files:   {
                'bunfig.toml':   '[test]\npreload = ["./setup.js"]\n',
                'setup.js':      'const cmd = process.env.CI_TOOL || \'echo\';\nBun.spawnSync([cmd, \'ready\']);\n',
                'cli.js':        'import { value } from \'./src/lib.js\';\nconsole.log(value());\n',
                'a.test.js':     `${T}test('strong', () => { expect(Bun.spawnSync([process.execPath, './cli.js']).stdout.toString().trim()).toBe('good'); });\n`,
                'b.test.js':     `${T}test('weak', () => { expect(Bun.spawnSync([process.execPath, './cli.js']).exitCode).toBe(0); });\n`,
                'other.test.js': `${T}test('other', () => { expect(1).toBe(1); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('wild-preload', fixture);
        const good = emptied(instrumented, dir, 'src/lib.js');

        // Without ignoreStatic, static and the tests of the test files that start cli.js, but no other test's entry:
        // Stryker runs every test for a static mutant anyway.
        const plain = await dryRunOf();
        expect(ownersOf(plain.result, good), plain.diagnosis).toEqual(['static', testIdOf(plain.result, 'strong'), testIdOf(plain.result, 'weak', 'b.test.js')]);

        const { made, result, logged, diagnosis } = await dryRunOf({ ignoreStatic: true });
        const strong = testIdOf(result, 'strong');
        const weak = testIdOf(result, 'weak', 'b.test.js');

        expect(ownersOf(result, good), diagnosis).toEqual(['static', strong, weak, testIdOf(result, 'other', 'other.test.js')]);
        expect(logged.info.join('\n'), diagnosis).toContain('so its mutants are reported as covered by every test.');
        expect(await ignoreStaticRunOf(made, result, dir, 'src/lib.js', good)).toEqual({ status: MutantRunStatus.Killed, killedBy: [strong] });
    }, 120_000);

    it('issue #12: a preload helper that runs whatever argv its caller names makes the CLI\'s mutants static, and with the preload in bun.ignoreUnreadableLaunches they are covered by the test that starts the CLI alone, which kills them', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.js': 'export function value() {\n  return \'good\';\n}\n' },
            files:   {
                'bunfig.toml':   '[test]\npreload = ["./setup.js"]\n',
                // No test calls it.
                'setup.js':      'globalThis.start = argv => Bun.spawnSync(argv);\n',
                'cli.js':        'import { value } from \'./src/lib.js\';\nconsole.log(value());\n',
                'a.test.js':     `${T}test('strong', () => { expect(Bun.spawnSync([process.execPath, './cli.js']).stdout.toString().trim()).toBe('good'); });\n`,
                'other.test.js': `${T}test('other', () => { expect(1).toBe(1); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('ignored-preload-launch', fixture);
        const good = emptied(instrumented, dir, 'src/lib.js');

        const plain = await dryRunOf();
        expect(ownersOf(plain.result, good), plain.diagnosis).toEqual(['static', testIdOf(plain.result, 'strong')]);
        expect(plain.logged.info.join('\n'), plain.diagnosis).toContain('so its mutants are reported as covered by every test.');

        const { made, result, logged, diagnosis } = await dryRunOf({ bun: { ignoreUnreadableLaunches: ['setup.js'] } });
        const strong = testIdOf(result, 'strong');

        expect(ownersOf(result, good), diagnosis).toEqual([strong]);
        expect(logged.info.join('\n'), diagnosis).toContain('so its mutants are reported as covered by the tests in 1 test file that start it.');
        expect(await mutantRunOf(made, result, dir, 'src/lib.js', good)).toEqual({ status: MutantRunStatus.Killed, killedBy: [strong] });
    }, 120_000);

    it('a file found only through the literal require of a test file whose require is not the plain one keeps the launchers of every other file, so that with ignoreStatic a weak test that imports one of them is not its only test (the reviewer\'s unproven-hybrid)', async () => {
        const R = 'const { test, expect, beforeEach } = require(\'bun:test\');\n';
        const fixture: Fixture = {
            sources: {
                'src/one.cjs': 'exports.value = () => \'first\';\n',
                'src/two.cjs': 'console.log(\'second\');\n',
            },
            files: {
                'cli.cjs':        'console.log(require(\'./src/one.cjs\').value());\n',
                'launcher.cjs':   'exports.run = () => Bun.spawnSync([process.execPath, \'./src/two.cjs\']).stdout.toString().trim();\n',
                'one.test.cjs':   `${R}test('first', () => { expect(Bun.spawnSync([process.execPath, './cli.cjs']).stdout.toString().trim()).toBe('first'); });\n`,
                'smoke.test.cjs': `${R}const lib = require('./src/one.cjs');\ntest('smoke', () => { expect(typeof lib.value()).toBe('string'); });\n`,
                'two.test.cjs':   `${R}beforeEach(() => { delete require.cache[require.resolve('./launcher.cjs')]; });\n`
                  + 'test(\'second\', () => { expect(require(\'./launcher.cjs\').run()).toBe(\'second\'); });\n',
            },
        };
        const { dir, instrumented } = await projects.enter('unproven-hybrid', fixture);
        const first = emptied(instrumented, dir, 'src/one.cjs');
        const second = emptied(instrumented, dir, 'src/two.cjs');

        const { made, result, logged, diagnosis } = await dryRunOf({ mutate: ['src/**/*.cjs'], ignoreStatic: true });
        const strong = testIdOf(result, 'first', 'one.test.cjs');
        const weak = testIdOf(result, 'smoke', 'smoke.test.cjs');
        const other = testIdOf(result, 'second', 'two.test.cjs');

        // two.test.cjs may load anything (require.cache): it is among the tests of src/one.cjs too.
        expect(scanLine(logged), diagnosis).not.toContain('hand-offs credited to every test');
        expect(ownersOf(result, first), diagnosis).toEqual([strong, weak, other]);
        expect(ownersOf(result, second), diagnosis).toEqual([other]);
        expect(await ignoreStaticRunOf(made, result, dir, 'src/one.cjs', first)).toEqual({ status: MutantRunStatus.Killed, killedBy: [strong] });
        expect(await ignoreStaticRunOf(made, result, dir, 'src/two.cjs', second)).toEqual({ status: MutantRunStatus.Killed, killedBy: [other] });
    }, 120_000);

    it('a handed entry point that loads the CLI through a require() or an import() of an unmutated file: the mutated file the CLI imports is credited, and killed (the reviewer\'s cjs and lazybridge)', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.js': 'export function value() {\n  return \'good\';\n}\n' },
            files:   {
                'cli.js':    'import { value } from \'./src/lib.js\';\nconsole.log(value());\n',
                'entry.cjs': 'require(\'./cli.js\');\n',
                'entry.js':  'await import(\'./cli.js\');\n',
                'a.test.js': `${T}test('cjs', () => { expect(Bun.spawnSync([process.execPath, './entry.cjs']).stdout.toString().trim()).toBe('good'); });\n`,
                'b.test.js': `${T}test('lazy', () => { expect(Bun.spawnSync([process.execPath, './entry.js']).stdout.toString().trim()).toBe('good'); });\n`,
                'c.test.js': `${T}test('other', () => { expect(1).toBe(1); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('bridge', fixture);
        const good = emptied(instrumented, dir, 'src/lib.js');

        const { made, result, diagnosis } = await dryRunOf();
        const cjs = testIdOf(result, 'cjs');
        const lazy = testIdOf(result, 'lazy', 'b.test.js');

        expect(ownersOf(result, good), diagnosis).toEqual([cjs, lazy]);
        const run = await mutantRunOf(made, result, dir, 'src/lib.js', good);
        expect(run.status).toBe(MutantRunStatus.Killed);
        expect(run.killedBy.length > 0 && run.killedBy.every(id => id === cjs || id === lazy)).toBe(true);
    }, 120_000);

    it('a CommonJS entry point with a main guard: the library it requires is credited to the test that starts it beside a weaker one, and killed by it (the reviewer\'s guard-mixed-weak)', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.cjs': 'exports.value = () => \'good\';\n' },
            files:   {
                'entry.cjs':      'const { value } = require(\'./src/lib.cjs\');\nif (require.main === module) console.log(value());\n',
                'direct.cjs':     'console.log(require(\'./src/lib.cjs\').value());\n',
                'strong.test.js': `${T}test('strong', () => { expect(Bun.spawnSync([process.execPath, './entry.cjs']).stdout.toString().trim()).toBe('good'); });\n`,
                'weak.test.js':   `${T}test('smoke', () => { expect(Bun.spawnSync([process.execPath, './direct.cjs']).exitCode).toBe(0); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('main-guard', fixture);
        const good = emptied(instrumented, dir, 'src/lib.cjs');

        const { made, result, diagnosis } = await dryRunOf({ mutate: ['src/**/*.cjs'] });
        const strong = testIdOf(result, 'strong', 'strong.test.js');
        const weak = testIdOf(result, 'smoke', 'weak.test.js');

        expect(ownersOf(result, good), diagnosis).toEqual([strong, weak]);
        expect(await mutantRunOf(made, result, dir, 'src/lib.cjs', good)).toEqual({ status: MutantRunStatus.Killed, killedBy: [strong] });
    }, 120_000);

    it('a CLI with a main guard that starts the child through a require binding: what the child runs is credited to the test that requires the CLI beside a weaker one, and killed by it (the reviewer\'s guardlaunch)', async () => {
        const R = 'const { test, expect } = require(\'bun:test\');\n';
        const fixture: Fixture = {
            sources: { 'src/value.cjs': 'exports.message = () => \'ready\';\n' },
            files:   {
                'src/cli.cjs': 'const { execFileSync } = require(\'node:child_process\');\n'
                  + 'function run() { return execFileSync(process.execPath, [\'./src/tool.cjs\'], { encoding: \'utf8\' }).trim(); }\n'
                  + 'if (require.main === module) console.log(run());\nmodule.exports = { run };\n',
                'src/tool.cjs':    'console.log(require(\'./value.cjs\').message());\n',
                'strong.test.cjs': `${R}const { run } = require('./src/cli.cjs');\ntest('banner', () => { expect(run()).toBe('ready'); });\n`,
                'weak.test.cjs':   `${R}const { message } = require('./src/value.cjs');\ntest('text', () => { expect(typeof message()).toBe('string'); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('main-guard-launch', fixture);
        const ready = emptied(instrumented, dir, 'src/value.cjs');

        const { made, result, logged, diagnosis } = await dryRunOf({ mutate: ['src/value.cjs'] });
        const strong = testIdOf(result, 'banner', 'strong.test.cjs');
        const weak = testIdOf(result, 'text', 'weak.test.cjs');

        expect(scanLine(logged), diagnosis).toContain('1 handed to a worker or a child process [src/value.cjs]');
        expect(ownersOf(result, ready), diagnosis).toEqual([strong, weak]);
        expect(await mutantRunOf(made, result, dir, 'src/value.cjs', ready)).toEqual({ status: MutantRunStatus.Killed, killedBy: [strong] });
    }, 120_000);

    it('a mutant at load of a file a weak test imports, and a strong test runs in a child: static as measured, and credited to the strong test too, so that with ignoreStatic it is killed, not Ignored (the reviewer\'s static-hybrid)', async () => {
        const fixture: Fixture = {
            sources: { 'src/lib.cjs': 'exports.value = \'good\';\n' },
            files:   {
                'entry.cjs':      'console.log(require(\'./src/lib.cjs\').value);\n',
                'strong.test.js': `${T}test('strong', () => { expect(Bun.spawnSync([process.execPath, './entry.cjs']).stdout.toString().trim()).toBe('good'); });\n`,
                'weak.test.js':   `${T}import lib from './src/lib.cjs';\ntest('smoke', () => { expect(lib).toBeDefined(); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('static-hybrid', fixture);
        const good = emptied(instrumented, dir, 'src/lib.cjs');

        const { made, result, diagnosis } = await dryRunOf({ mutate: ['src/**/*.cjs'], ignoreStatic: true });
        const strong = testIdOf(result, 'strong', 'strong.test.js');

        expect(ownersOf(result, good), diagnosis).toEqual(['static', strong]);
        // Stryker's planner with ignoreStatic runs a static mutant with per-test entries against those tests alone.
        const run = await made.mutantRun({ activeMutant: { id: good, fileName: path.join(dir, 'src/lib.cjs') }, timeout: 30_000, sandboxFileName: path.join(dir, 'src/lib.cjs'), testFilter: [strong] } as unknown as MutantRunOptions);
        expect(run.status === MutantRunStatus.Killed && run.killedBy).toEqual([strong]);
    }, 120_000);

    it('coverageAnalysis \'all\': the handed files\' mutants are reported reached, and killed through the worker and the child', async () => {
        const { dir, instrumented } = await projects.enter('all', ISSUE);
        const [, workerEvaluated] = literalIds(instrumented, dir, 'src/w.js');
        const [, childEvaluated] = literalIds(instrumented, dir, 'src/c.js');

        const { made, result, diagnosis } = await dryRunOf({ coverageAnalysis: 'all' });

        expect(result.status === DryRunStatus.Complete && result.mutantCoverage?.perTest, diagnosis).toEqual({});
        expect(ownersOf(result, workerEvaluated), diagnosis).toEqual(['static']);
        expect(ownersOf(result, childEvaluated), diagnosis).toEqual(['static']);
        expect(await mutantRunOf(made, result, dir, 'src/w.js', workerEvaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'worker')] });
        expect(await mutantRunOf(made, result, dir, 'src/c.js', childEvaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] });
    }, 120_000);

    it('a child script that would end the test process if imported there is not imported: one run, and its mutant killed through the child', async () => {
        const fixture: Fixture = {
            sources: {
                'src/c.js':      'console.log(\'evaluated\');\nprocess.exit(0);\n',
                'src/unused.js': 'export const unused = 1;\n',
            },
            files: { 'a.test.js': `${T}${CHILD_TEST}` },
        };
        const { dir, instrumented } = await projects.enter('exits', fixture);
        const evaluated = emptied(instrumented, dir, 'src/c.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        expect([...logged.warn, ...logged.error], diagnosis).toEqual([]);
        expect(ownersOf(result, evaluated), diagnosis).toEqual([testIdOf(result, 'child')]);
        expect(await mutantRunOf(made, result, dir, 'src/c.js', evaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] });
    }, 120_000);

    it('a path the scan cannot read (held in a let) is not handed: a file only it starts keeps no coverage, as before (a limit)', async () => {
        const fixture: Fixture = {
            sources: { 'src/w.js': 'postMessage(\'evaluated\');\n', 'src/c.js': 'console.log(\'evaluated\');\n' },
            files:   {
                'a.test.js': `${T}let script = new URL('./src/w.js', import.meta.url).href;\n`
                  + 'test(\'worker\', async () => {\n'
                  + '    const worker = new Worker(script);\n'
                  + '    await new Promise((resolve) => { worker.onmessage = resolve; });\n'
                  + '    worker.terminate();\n'
                  + `});\n${CHILD_TEST}`,
            },
        };
        const { dir, instrumented } = await projects.enter('variable', fixture);

        const { result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(ownersOf(result, emptied(instrumented, dir, 'src/w.js')), diagnosis).toEqual([]);
        // Every test of the file that starts it, the one that only starts the unread worker included.
        expect(ownersOf(result, emptied(instrumented, dir, 'src/c.js')), diagnosis).toEqual([testIdOf(result, 'child'), testIdOf(result, 'worker')]);
    }, 120_000);

    it('a test file whose launch the scan cannot read is among the tests credited for a file another test file\'s launch names, and kills its mutant', async () => {
        const fixture: Fixture = {
            sources: { 'src/c.js': 'console.log(\'evaluated\');\n' },
            files:   {
                // The strong test computes the path; the weak one names it but checks nothing.
                'a.test.js': `${T}test('strong', () => {\n`
                  + '    const script = [\'.\', \'src\', \'c.js\'].join(\'/\');\n'
                  + '    expect(Bun.spawnSync([process.execPath, script]).stdout.toString()).toContain(\'evaluated\');\n'
                  + '});\n',
                'b.test.js': `${T}test('weak', () => { Bun.spawnSync([process.execPath, './src/c.js']); });\n`,
                'c.test.js': `${T}test('git', () => { Bun.spawnSync(['git', 'status']); });\n`,
            },
        };
        const { dir, instrumented } = await projects.enter('unreadable-launch', fixture);
        const evaluated = emptied(instrumented, dir, 'src/c.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(ownersOf(result, evaluated), diagnosis).toEqual([testIdOf(result, 'strong'), testIdOf(result, 'weak', 'b.test.js')]);
        expect(await mutantRunOf(made, result, dir, 'src/c.js', evaluated)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'strong')] });
    }, 120_000);

    /**
     * The worker replies through reply(); when the reply is wrong (as under the mutant), the test falls back to
     * importing a support module and calling reply() `calls` times in the test process, through imports the scan
     * cannot read (so the dry run takes two runs, and both files are watched).
     */
    const fallbackFixture = (calls: number): Fixture => ({
        sources: {
            'src/w.js':       'export function reply(text) {\n  return text + \'!\';\n}\nif(!Bun.isMainThread) {\n  self.onmessage = (event) => {\n    postMessage(reply(event.data));\n  };\n}\n',
            'src/support.js': 'export const tries = 1;\n',
        },
        files: {
            'a.test.js': `${T}const fallback = './src/w.js';\nconst support = './src/support.js';\n`
              + 'test(\'reply\', async () => {\n'
              + '    const worker = new Worker(new URL(\'./src/w.js\', import.meta.url).href);\n'
              + '    let answer = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); worker.postMessage(\'hi\'); });\n'
              + '    worker.terminate();\n'
              + '    if(answer !== \'hi!\') {\n'
              + '        const { tries } = await import(support);\n'
              + '        const { reply } = await import(fallback);\n'
              + `        for(let call = 0; call < ${calls} * tries; call++) { answer = reply('hi'); }\n`
              + '    }\n'
              + '    expect(answer).toBe(\'hi!\');\n'
              + '});\n',
        },
    });

    it('a mutant that runs in the worker first, then in the test process after a fallback loads a watched support file and its own file, is killed: no witness in its run (the reviewer\'s case)', async () => {
        const { dir, instrumented } = await projects.enter('witness', fallbackFixture(1));
        const bang = emptied(instrumented, dir, 'src/w.js');

        const { made, result, logged, diagnosis } = await dryRunOf();

        expect(scanAnswerOf(logged), diagnosis).toBe('dynamic');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 1, inspected: 1 });
        // The test file's computed import() can load anything, which only makes it a launcher of every hand-off: it is one already.
        expect(ownersOf(result, bang), diagnosis).toEqual([testIdOf(result, 'reply')]);
        expect(await watchedFiles(dir), diagnosis).toEqual(['src/support.js', 'src/w.js']);
        expect(await mutantRunOf(made, result, dir, 'src/w.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'reply')] });
        expect(logged.error).toEqual([]);

        // The same mutant without coverage analysis (no campaign, so no witness): Killed the same way.
        const off = await dryRunOf({ coverageAnalysis: 'off' });
        expect(off.result.status, off.diagnosis).toBe(DryRunStatus.Complete);
        expect(await mutantRunOf(off.made, off.result, dir, 'src/w.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(off.result, 'reply')] });
    }, 120_000);

    it('a mutant whose in-process fallback executes it more often than Stryker\'s hit limit for one hit is killed, not a Timeout: no hit limit in its run', async () => {
        const { dir, instrumented } = await projects.enter('hit-limit', fallbackFixture(150));
        const bang = emptied(instrumented, dir, 'src/w.js');

        const { made, result, diagnosis } = await dryRunOf();

        // The planner's limit for the one hit publication reported: 100, which the fallback's 150 calls pass.
        expect(plannerHitLimit(result, bang), diagnosis).toBe(100);
        expect(await mutantRunOf(made, result, dir, 'src/w.js', bang)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'reply')] });
    }, 120_000);

    it('an entry point named as bun remaps it (./src/cli.js, ./src/worker.js and an extensionless path for TypeScript files, with no .js file): credited, and killed through the child and the worker', async () => {
        const fixture: Fixture = {
            sources: {
                'src/cli.ts':    'console.log(\'evaluated\');\n',
                'src/worker.ts': 'postMessage(\'evaluated\');\n',
                'src/plain.ts':  'postMessage(\'plain\');\n',
            },
            files: {
                'a.test.js': `${T}test('child', () => {\n`
                  + '    expect(Bun.spawnSync([process.execPath, \'./src/cli.js\']).stdout.toString()).toContain(\'evaluated\');\n'
                  + '});\n'
                  + 'const first = async (worker) => { const data = await new Promise((resolve) => { worker.onmessage = event => resolve(event.data); }); worker.terminate(); return data; };\n'
                  + 'test(\'worker\', async () => { expect(await first(new Worker(\'./src/worker.js\'))).toBe(\'evaluated\'); });\n'
                  + 'test(\'plain\', async () => { expect(await first(new Worker(\'./src/plain\'))).toBe(\'plain\'); });\n',
            },
        };
        const { dir, instrumented } = await projects.enter('entry-spelling', fixture);
        const ids = { cli: emptied(instrumented, dir, 'src/cli.ts'), worker: emptied(instrumented, dir, 'src/worker.ts'), plain: emptied(instrumented, dir, 'src/plain.ts') };

        const { made, result, logged, diagnosis } = await dryRunOf({ mutate: ['src/**/*.ts'] });

        expect(scanAnswerOf(logged), diagnosis).toBe('static');
        expect(scanLine(logged), diagnosis).toContain('3 handed to a worker or a child process [src/cli.ts, src/plain.ts, src/worker.ts]');
        expect(runsOf(logged), diagnosis).toEqual({ plain: 0, inspected: 1 });
        for(const id of Object.values(ids)) {
            expect(ownersOf(result, id), diagnosis).toEqual([testIdOf(result, 'child'), testIdOf(result, 'plain'), testIdOf(result, 'worker')]);
        }
        expect(await mutantRunOf(made, result, dir, 'src/cli.ts', ids.cli)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] });
        expect(await mutantRunOf(made, result, dir, 'src/worker.ts', ids.worker)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'worker')] });
        expect(await mutantRunOf(made, result, dir, 'src/plain.ts', ids.plain)).toEqual({ status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'plain')] });
    }, 120_000);

    it('issue #18: when the scan has no time to read the hand-offs, the mutants of the files no test was seen to load are run against every test, not reported as NoCoverage, and a warning says why', async () => {
        /** A runner whose hand-off work is out of time at once, as on a machine whose CPU other processes hold. */
        class NoTimeRunner extends BunTestRunner {
            protected override readonly handOffBudget = { wallMs: 0, files: 1000, ids: 100_000 };
        }
        const fixture: Fixture = {
            sources: { ...ISSUE.sources, 'src/a.js': 'export const a = \'a\';\n', 'src/untested.js': 'console.log(\'untested\');\n' },
            files:   { ...ISSUE.files, 'b.test.js': `${T}import { a } from './src/a.js';\ntest('a', () => { expect(a).toBe('a'); });\n` },
        };
        const { dir, instrumented } = await projects.enter('no-time', fixture);
        const [, workerEvaluated] = literalIds(instrumented, dir, 'src/w.js');
        const [childUnused, childEvaluated] = literalIds(instrumented, dir, 'src/c.js');
        const untested = emptied(instrumented, dir, 'src/untested.js');

        const { made, result, logged, diagnosis } = await dryRunOf({ runnerClass: NoTimeRunner });

        expect(scanLine(logged), diagnosis).toContain('notes: hand-offs not read: reading them took more than 0 ms');
        for(const id of [workerEvaluated, childUnused, childEvaluated, untested]) {
            expect(ownersOf(result, id), diagnosis).toEqual(['static']);
        }
        expect(logged.warn, diagnosis).toHaveLength(1);
        expect(logged.warn[0]).toStartWith('The import scan could not fully read which mutated files the tests run in a worker or a child process: reading them took more than 0 ms. '
          + 'No test was seen to load 3 of the 4 files matched by mutate (src/c.js, src/untested.js, src/w.js), and ');
        expect({
            worker:      await mutantRunOf(made, result, dir, 'src/w.js', workerEvaluated),
            child:       await mutantRunOf(made, result, dir, 'src/c.js', childEvaluated),
            childUnused: await mutantRunOf(made, result, dir, 'src/c.js', childUnused),
            untested:    await mutantRunOf(made, result, dir, 'src/untested.js', untested),
        }).toEqual({
            worker:      { status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'worker')] },
            child:       { status: MutantRunStatus.Killed, killedBy: [testIdOf(result, 'child')] },
            childUnused: { status: MutantRunStatus.Survived, killedBy: [] },
            untested:    { status: MutantRunStatus.Survived, killedBy: [] },
        });
    }, 120_000);

    it('a never-called hand-off to an entry point whose closure is past the hand-off budget gives the answer, the runs and the scan time of the project without it, and the left-out file to every test', async () => {
        /** A runner whose hand-off budget is 20 ms of wall time, which a few megabytes of entry-point closure exceed. */
        class SmallBudgetRunner extends BunTestRunner {
            protected override readonly handOffBudget = { wallMs: 20, files: 1000, ids: 100_000 };
        }
        const modules = Object.fromEntries(Array.from({ length: 60 }, (_, index) => [
            `lib/m${index}.js`,
            Array.from({ length: 2500 }, (_value, line) => `export const v${line} = "${'x'.repeat(30)}";`).join('\n'),
        ]));
        const files = (handOff: boolean): Fixture => ({
            sources: {
                'src/a.js': `export const a = 'a';\n${handOff ? 'export function neverCalled() {\n  return new Worker(\'./lib/entry.js\');\n}\n' : ''}`,
                'src/z.js': 'export const z = \'z\';\n',
            },
            files: {
                ...modules,
                'lib/entry.js': [...Object.keys(modules).map(file => `import './${path.basename(file)}';`), 'import \'../src/z.js\';', ''].join('\n'),
                'a.test.js':    `${T}import { a } from './src/a.js';\ntest('a', () => { expect(a).toBe('a'); });\n`,
            },
        });
        /** The real helper's launches over the project in the working directory, three times: the shortest time to its answer, and the longest time from its answer to its end. */
        const scanTimes = async (): Promise<{ answerMs: number, afterAnswerMs: number }> => {
            const cwd = process.cwd();
            const input = {
                eager:         ['src/a.js', 'src/z.js'].map(file => path.join(cwd, file)),
                roots:         [path.join(cwd, 'a.test.js')],
                tests:         [path.join(cwd, 'a.test.js')],
                always:        [],
                tsconfig:      null,
                projectDir:    cwd,
                handOffBudget: { wallMs: 20, files: 1000, ids: 100_000 },
            };
            const reports: ImportScanReport[] = [];
            for(let launch = 0; launch < 3; launch++) {
                // eslint-disable-next-line no-await-in-loop -- one launch after the other, so that they do not compete
                reports.push(await runImportScan(input, { bunPath: 'bun', workDir: path.join(cwd, '.scan-work') }));
            }
            expect(reports.map(report => report.failure)).toEqual([null, null, null]);
            return { answerMs: Math.min(...reports.map(report => report.answerMs)), afterAnswerMs: Math.max(...reports.map(report => report.wallMs - report.answerMs)) };
        };
        const outcome = async (name: string, handOff: boolean): Promise<{ facts: unknown, leftOut: unknown, times: Awaited<ReturnType<typeof scanTimes>>, line: string }> => {
            const { dir, instrumented } = await projects.enter(name, files(handOff));
            const { result, logged } = await dryRunOf({ runnerClass: SmallBudgetRunner });
            const line = scanLine(logged) ?? '';
            const facts = {
                answer: scanAnswerOf(logged),
                runs:   runsOf(logged),
                status: result.status,
                // What the dry run publishes for the tested file's mutant.
                owners: ownersOf(result, emptiedIds(instrumented, dir, 'src/a.js')[0]),
                // Without the note of the hand-off work, and the empty set of handed files that it brings into the line.
                sets:   line.replace(/ in \d+ ms over /, ' over ').replace(/; notes: .*\. One run/, '. One run').replace('0 handed to a worker or a child process [], ', ''),
                // Up to the advice on the left-out file, which the hand-off changes.
                info:   logged.info.map(message => message.replace(/ If the tests do load .*/, '')),
                error:  logged.error,
            };
            // The left-out file, which the hand-off leads to, had the scan the time to read it.
            const leftOut = { owners: ownersOf(result, emptied(instrumented, dir, 'src/z.js')), warnings: logged.warn.length };
            return { facts, leftOut, times: await scanTimes(), line };
        };

        const without = await outcome('budget-without', false);
        const withHandOff = await outcome('budget-with', true);

        expect(withHandOff.facts).toEqual(without.facts);
        expect(without.leftOut).toEqual({ owners: [], warnings: 0 });
        expect(withHandOff.leftOut).toEqual({ owners: ['static'], warnings: 1 });
        expect(without.facts).toMatchObject({ answer: 'static', runs: { plain: 0, inspected: 1 } });
        expect(withHandOff.line).toContain('notes: hand-offs not read: reading them took more than 20 ms');
        // The time to the answer is the same work with and without the hand-off (within the noise of a loaded
        // machine); what follows the answer is bounded by the hand-off budget and the grace after it, whatever
        // a file of the closure costs, with room for the helper's exit.
        expect(withHandOff.times.answerMs).toBeLessThan(without.times.answerMs + 250);
        expect(withHandOff.times.afterAnswerMs).toBeLessThan(20 + HAND_OFF_GRACE_MS + 150);
    }, 180_000);

    it('a file that only looks handed (a path given to another command) is not handed, and keeps no coverage', async () => {
        const fixture: Fixture = {
            sources: { 'src/a.js': 'export const a = \'a\';\n' },
            files:   { 'a.test.js': `${T}test('echo', () => { expect(Bun.spawnSync(['echo', 'src/a.js']).stdout.toString()).toContain('src/a.js'); });\n` },
        };
        const { dir, instrumented } = await projects.enter('echo', fixture);

        const { result, logged, diagnosis } = await dryRunOf();

        // Nothing handed and no note of the hand-off work: the line of earlier versions.
        expect(scanLine(logged), diagnosis).toContain('of the 1 files matched by mutate, 0 imported statically [], 0 named in import() or require() [], 0 kept by bun.alwaysImport []. ');
        expect(scanLine(logged), diagnosis).not.toContain('handed');
        expect(ownersOf(result, emptied(instrumented, dir, 'src/a.js')), diagnosis).toEqual([]);
    }, 120_000);
});
