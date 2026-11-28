/**
 * The mutant-run witness and the campaign abort through BunTestRunner, with real
 * `bun test` children and Stryker's real instrumentation (amendments C, D.3 and
 * G of the issue #3 design):
 *
 * - non-interference: a test that spies on `node:fs.readFileSync` around the
 *   mutated call sees no read, and the mutant's status is the one it has
 *   without a watch list;
 * - attribution: a project preload that ran the mutant first disarms the
 *   witness; with two tests of which only B loads the fallback, the message
 *   names the tests the mutant run selected;
 * - two campaigns one after the other from one process in one directory, the
 *   first stopped by the witness.
 *
 * In these fixtures a test loads the watched file through a package only once
 * the file `armed` exists in the project, which a test here creates after the
 * dry run: the dry run neither imports nor sees it, and the mutant runs do load it.
 */

import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { DryRunStatus, MutantRunStatus, type MutantRunOptions } from '@stryker-mutator/api/test-runner';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import type { BunTestRunner } from '../../src/bun-test-runner.js';
import { readRegistryCampaign } from '../../src/coverage/dry-run-files.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import { DRY_RUN_OPTIONS, newRunner, recordingLogger, useDryRunProjects, type Fixture, type RunnerSetup } from '../helpers/dry-run-project.js';
import { instrument, mutantIds } from '../helpers/instrumenter.js';

/** Runners created by a test, disposed at its end (before the projects' own afterEach resets the shared mocks). */
const created: BunTestRunner[] = [];
afterEach(async () => {
    await Promise.all(created.splice(0).map(async made => made.dispose()));
});

const projects = useDryRunProjects('witness-campaign-', { beforeAll, afterEach, afterAll });

const T = 'import { expect, test } from \'bun:test\';\n';

/** A package that loads whatever file it is given: package code the scan does not follow. */
const LOADER_PACKAGE = {
    'node_modules/loader/package.json': '{ "name": "loader", "version": "1.0.0", "main": "index.js" }\n',
    'node_modules/loader/index.js':     'module.exports.load = (file) => require(file);\n',
};

const UTIL = 'export function util(x) {\n  return x + 1;\n}\n';

/** Test code that loads src/flag.js through the package once the project holds `armed`. */
const LOAD_FLAG_WHEN_ARMED = 'if (existsSync(join(import.meta.dir, \'armed\'))) { expect(load(join(import.meta.dir, \'src\', \'flag.js\')).flag).toBe(true); }';
const LOADER_IMPORTS = 'import { existsSync } from \'node:fs\';\nimport { join } from \'node:path\';\nimport { load } from \'loader\';\n';

/** util.js and the watched flag.js; the one test loads flag.js when armed, then calls util. */
const ONE_TEST: Fixture = {
    sources: { 'src/util.js': UTIL, 'src/flag.js': 'export const flag = true;\n' },
    files:   {
        ...LOADER_PACKAGE,
        'a.test.js': `${T}${LOADER_IMPORTS}import { util } from './src/util.js';\ntest('uses util', () => {\n    ${LOAD_FLAG_WHEN_ARMED}\n    expect(util(1)).toBe(2);\n});\n`,
    },
};

/** A mutant run of `id` in src/util.js of the project in the working directory. */
function utilMutantRun(dir: string, id: string, testFilter: string[]): MutantRunOptions {
    const fileName = path.join(dir, 'src/util.js');
    return { activeMutant: { id, fileName }, testFilter, timeout: 30_000, sandboxFileName: fileName } as unknown as MutantRunOptions;
}

/** A runner for the project in the working directory, disposed after the test. */
function runner(setup: RunnerSetup = {}): BunTestRunner {
    const made = newRunner(recordingLogger().logger, setup);
    created.push(made);
    return made;
}

/** The first ArithmeticOperator mutant of util.js (x + 1 -> x - 1). */
function arithmeticOf(instrumented: Awaited<ReturnType<typeof projects.enter>>['instrumented'], dir: string): string {
    const [id] = mutantIds(instrumented, path.join(dir, 'src/util.js'), 'ArithmeticOperator', 'x - 1');
    return id;
}

/** The files the mutant runs of the project in the working directory watch, project-relative. */
async function watchedFiles(dir: string): Promise<string[]> {
    const campaign = await readRegistryCampaign(path.join(await resolveRunTempDir(), 'registry.json'));
    return (campaign?.watchList ?? []).map(file => path.relative(dir, file));
}

describe('the witness does not interfere with the tests', () => {
    const SPY: Fixture = {
        sources: { 'src/util.js': UTIL, 'src/never.js': 'export const never = \'never\';\n' },
        files:   {
            // No assertion on util's result: the mutant survives unless something reads a file during the call.
            'a.test.js': `${T}import fs from 'node:fs';\nimport { spyOn } from 'bun:test';\nimport { util } from './src/util.js';\n`
              + 'test(\'the mutated call reads no file\', () => {\n'
              + '    const read = spyOn(fs, \'readFileSync\');\n'
              + '    try {\n        util(1);\n        expect(read).not.toHaveBeenCalled();\n    } finally {\n        read.mockRestore();\n    }\n});\n',
        },
    };

    it('a test spying on node:fs.readFileSync around the mutated call sees no read: the same status with a watch list as without one', async () => {
        const { dir, instrumented } = await projects.enter('spy', SPY);
        const id = arithmeticOf(instrumented, dir);
        const filter = ['a.test.js > the mutated call reads no file'];

        const watching = runner();
        await watching.init();
        await watching.dryRun(DRY_RUN_OPTIONS);
        expect(await watchedFiles(dir)).toEqual(['src/never.js']);
        const withList = await watching.mutantRun(utilMutantRun(dir, id, filter));

        const plain = runner({ bun: { alwaysImport: 'all' } });
        await plain.init();
        await plain.dryRun(DRY_RUN_OPTIONS);
        expect(await watchedFiles(dir)).toEqual([]);
        const withoutList = await plain.mutantRun(utilMutantRun(dir, id, filter));

        expect(withList.status).toBe(MutantRunStatus.Survived);
        expect(withoutList.status).toBe(MutantRunStatus.Survived);
    }, 60_000);
});

describe('what the witness attributes a load to', () => {
    it('is disarmed when a project preload already ran the mutant: the run keeps its own verdict', async () => {
        const { dir, instrumented } = await projects.enter('pre-activated', {
            sources: ONE_TEST.sources,
            files:   {
                ...ONE_TEST.files,
                'bunfig.toml': '[test]\npreload = ["./pre.mjs"]\n',
                'pre.mjs':     'import { util } from \'./src/util.js\';\nutil(0);\n',
            },
        });
        const id = arithmeticOf(instrumented, dir);
        const worker = runner();
        await worker.init();
        await worker.dryRun(DRY_RUN_OPTIONS);
        expect(await watchedFiles(dir)).toEqual(['src/flag.js']);
        await fsPromises.writeFile(path.join(dir, 'armed'), '');

        const result = await worker.mutantRun(utilMutantRun(dir, id, ['a.test.js > uses util']));

        expect(result.status).toBe(MutantRunStatus.Killed);
    }, 60_000);

    it('names the tests the mutant run selected: only test B loads the fallback, so only a run of B is stopped', async () => {
        const { dir, instrumented } = await projects.enter('a-b', {
            sources: ONE_TEST.sources,
            files:   {
                ...LOADER_PACKAGE,
                'a.test.js': `${T}${LOADER_IMPORTS}import { util } from './src/util.js';\n`
                  + 'test(\'A\', () => {\n    expect(util(1)).toBe(2);\n});\n'
                  + `test('B', () => {\n    ${LOAD_FLAG_WHEN_ARMED}\n    expect(util(2)).toBe(3);\n});\n`,
            },
        });
        const id = arithmeticOf(instrumented, dir);
        const worker = runner();
        await worker.init();
        await worker.dryRun(DRY_RUN_OPTIONS);
        await fsPromises.writeFile(path.join(dir, 'armed'), '');

        const onlyA = await worker.mutantRun(utilMutantRun(dir, id, ['a.test.js > A']));
        expect(onlyA.status).toBe(MutantRunStatus.Killed);

        await expect(worker.mutantRun(utilMutantRun(dir, id, ['a.test.js > B']))).rejects.toThrow(
            `stryker-bun-runner: src/flag.js was present in bun's module cache in this mutant run (mutant ${id}, tests: 1 covering test(s): a.test.js > B) when the mutant first executed, `
        );
    }, 60_000);
});

/** Campaign 1: a dry run, then a mutant run the witness stops; Stryker's recovery init() is refused too. */
async function stoppedCampaign(name: string, inPlace: boolean): Promise<{ dir: string, id: string, message: string }> {
    const { dir, instrumented } = await projects.enter(name, ONE_TEST);
    const id = arithmeticOf(instrumented, dir);
    const { logger, logged } = recordingLogger();
    const first = newRunner(logger, { inPlace });
    created.push(first);
    await first.init();
    const dry = await first.dryRun(DRY_RUN_OPTIONS);
    expect({ status: dry.status, error: logged.error, warn: logged.warn }).toEqual({ status: DryRunStatus.Complete, error: [], warn: [] });
    expect(await watchedFiles(dir)).toEqual(['src/flag.js']);
    await fsPromises.writeFile(path.join(dir, 'armed'), '');
    const message = `stryker-bun-runner: src/flag.js was present in bun's module cache in this mutant run (mutant ${id}, tests: the whole suite) when the mutant first executed`;
    await expect(first.mutantRun(utilMutantRun(dir, id, []))).rejects.toThrow(message);
    await expect(runner({ inPlace }).init()).rejects.toThrow(message);
    await first.dispose();
    return { dir, id, message };
}

/** Write the project's instrumented files again, with the same content, as Stryker does at the start of a campaign, and as a test or a watcher could. */
async function rewriteInstrumented(dir: string): Promise<void> {
    const sources = { [path.join(dir, 'src/util.js')]: UTIL, [path.join(dir, 'src/flag.js')]: 'export const flag = true;\n' };
    const again = await instrument(sources);
    await Promise.all(Object.entries(again.files).map(async ([file, text]) => fsPromises.writeFile(file, text)));
}

describe('a campaign the witness stopped, without inPlace (each campaign has a sandbox, so a run directory, of its own)', () => {
    it('stays stopped when a file matched by mutate is written again after the witness: the recovery init() is still refused', async () => {
        const { dir, message } = await stoppedCampaign('sandbox-touched', false);

        await rewriteInstrumented(dir);

        await expect(runner().init()).rejects.toThrow(message);
    }, 90_000);
});

describe('two campaigns one after the other, from one process in one directory (inPlace)', () => {
    it('the second campaign, which writes the instrumented files again as Stryker does, starts, runs its dry run and its mutants', async () => {
        const { dir, id } = await stoppedCampaign('campaigns-rewritten', true);

        // Stryker writes the instrumented files at the start of every campaign (over the project with inPlace).
        await rewriteInstrumented(dir);

        // The remedy the message names: flag.js is now imported before the tests.
        const setup: RunnerSetup = { bun: { alwaysImport: ['src/flag.js'] }, inPlace: true };
        const { logger, logged } = recordingLogger();
        const second = newRunner(logger, setup);
        created.push(second);
        await second.init();
        const dry = await second.dryRun(DRY_RUN_OPTIONS);
        expect({ status: dry.status, error: logged.error, warn: logged.warn }).toEqual({ status: DryRunStatus.Complete, error: [], warn: [] });
        await expect(fsPromises.stat(path.join(await resolveRunTempDir(), 'abort-marker.json'))).rejects.toThrow('ENOENT');
        const own = await second.mutantRun(utilMutantRun(dir, id, []));
        expect(own.status).toBe(MutantRunStatus.Killed);
        const otherWorker = runner(setup);
        await otherWorker.init();
        const other = await otherWorker.mutantRun(utilMutantRun(dir, id, []));
        expect(other.status).toBe(MutantRunStatus.Killed);
    }, 90_000);

    it('known limit: a second campaign that writes no file matched by mutate again is still refused at init(), before its dry run', async () => {
        // Core writes only the files it instruments; when it writes none of those mutate matches, the files are byte
        // for byte, inode and modification time the ones the stopped campaign's dry run saw (docs/internals.md).
        const { message } = await stoppedCampaign('campaigns-unchanged', true);

        await expect(runner({ bun: { alwaysImport: ['src/flag.js'] }, inPlace: true }).init()).rejects.toThrow(message);
    }, 90_000);

    it('known limit: a file matched by mutate written again after the witness lets a recovery init() of the stopped campaign through', async () => {
        // In place, a changed fingerprint is how a new campaign is told from the stopped one (docs/internals.md).
        const { dir } = await stoppedCampaign('campaigns-touched', true);

        await rewriteInstrumented(dir);

        await expect(runner({ inPlace: true }).init()).resolves.toBeUndefined();
    }, 90_000);

    it('a new in-place dry run removes the earlier campaign\'s marker when it starts', async () => {
        const { dir } = await stoppedCampaign('campaigns-start', true);
        await rewriteInstrumented(dir);
        const second = runner({ bun: { alwaysImport: 'all' }, inPlace: true });
        await second.init();
        const marker = path.join(await resolveRunTempDir(), 'abort-marker.json');
        expect(await Bun.file(marker).exists()).toBe(true);

        // A dry run whose tests fail starts no campaign, and still removed the marker at its start.
        await fsPromises.writeFile(path.join(dir, 'a.test.js'), `${T}test('fails', () => {\n    expect(1).toBe(2);\n});\n`);
        await second.dryRun(DRY_RUN_OPTIONS);

        await expect(fsPromises.stat(marker)).rejects.toThrow('ENOENT');
    }, 90_000);
});
