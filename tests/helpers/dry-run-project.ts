/**
 * Fixture projects for the dry run's import plan, run through BunTestRunner with
 * real `bun test` children, the real import scan helper and Stryker's real
 * instrumentation: each fixture is a project of its own, written into a fresh
 * directory that becomes the working directory, as in a Stryker sandbox.
 *
 * {@link useDryRunProjects} installs the hooks a test file needs (the scratch
 * root, the environment the inspector scrape needs, the cleanup of each
 * project's run directory) and returns the functions that work in it.
 */

import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CoverageAnalysis, StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, type DryRunResult } from '@stryker-mutator/api/test-runner';
import type { afterAll, afterEach, beforeAll } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import { killAllLiveChildren, removeSignalCleanup } from '../../src/process-runner.js';
import { resolveRunTempDir } from '../../src/utils/private-temp-dir.js';
import { allowRealTimersFromSource } from '../real-clock-guard.js';
import { resetAllMocks } from '../test-preload.js';
import { instrument, type Instrumented } from './instrumenter.js';

/** Babel, inside the instrumenter, warns on stderr about the age of its browser data unless told not to. */
const BROWSERSLIST_QUIET = 'BROWSERSLIST_IGNORE_OLD_DATA';

/** A fixture project: mutated sources (instrumented when written), other files as they are, and symbolic links. */
export interface Fixture {
    readonly sources: Readonly<Record<string, string>>
    readonly files:   Readonly<Record<string, string>>
    /** Link path -> target, both relative to the project (the target as the link holds it). */
    readonly links?:  Readonly<Record<string, string>>
}

/** What a dry run said, every message by level. */
export interface Logged {
    readonly debug: string[]
    readonly info:  string[]
    readonly warn:  string[]
    readonly error: string[]
}

/** A log template with its `%s`/`%d`/`%o` filled in from `args`. */
function format(template: unknown, ...args: unknown[]): string {
    let index = 0;
    return String(template).replaceAll(/%[sdo]/g, () => String(args[index++]));
}

/** A logger that keeps every message, formatted. */
export function recordingLogger(): { logger: Logger, logged: Logged } {
    const logged: Logged = { debug: [], info: [], warn: [], error: [] };
    const logger = {
        debug:          (template: unknown, ...args: unknown[]) => logged.debug.push(format(template, ...args)),
        info:           (template: unknown, ...args: unknown[]) => logged.info.push(format(template, ...args)),
        warn:           (template: unknown, ...args: unknown[]) => logged.warn.push(format(template, ...args)),
        error:          (template: unknown, ...args: unknown[]) => logged.error.push(format(template, ...args)),
        trace:          () => undefined,
        fatal:          () => undefined,
        isDebugEnabled: () => true,
        isInfoEnabled:  () => true,
        isWarnEnabled:  () => true,
        isErrorEnabled: () => true,
        isTraceEnabled: () => false,
        isFatalEnabled: () => false,
    } as unknown as Logger;
    return { logger, logged };
}

/** The runner's options besides `bun`: the mutate globs, Stryker's `inPlace`, and Stryker's `coverageAnalysis` ('perTest' by default). */
export interface RunnerSetup {
    readonly bun?:              Readonly<Record<string, unknown>>
    readonly mutate?:           readonly string[]
    readonly inPlace?:          boolean
    readonly coverageAnalysis?: CoverageAnalysis
    /** Stryker's ignoreStatic (false by default, as Stryker's own default). */
    readonly ignoreStatic?:     boolean
    /** The runner class to construct: BunTestRunner, or a subclass that changes what it lets a test change. */
    readonly runnerClass?:      typeof BunTestRunner
}

/** A runner for the project in the working directory. */
export function newRunner(logger: Logger, setup: RunnerSetup = {}): BunTestRunner {
    const Runner = setup.runnerClass ?? BunTestRunner;
    return new Runner(logger, {
        bun: {
            bunPath:          'bun',
            timeout:          60_000,
            inspectorTimeout: 30_000,
            maxSpawnDepth:    2, // under Stryker this suite is itself a depth-1 run
            ...setup.bun,
        },
        mutate:           setup.mutate ?? ['src/**/*.js'],
        inPlace:          setup.inPlace === true,
        coverageAnalysis: setup.coverageAnalysis ?? 'perTest',
        ignoreStatic:     setup.ignoreStatic === true,
        testRunner:       { name: 'bun' },
    } as unknown as StrykerOptions);
}

/** The dry-run options Stryker passes. */
export const DRY_RUN_OPTIONS = { coverageAnalysis: 'perTest', timeout: 300_000 } as Parameters<BunTestRunner['dryRun']>[0];

/** init() and one dry run of a new runner, disposed afterwards. */
export async function dryRunOnce(setup: RunnerSetup = {}): Promise<{ result: DryRunResult, logged: Logged }> {
    const { logger, logged } = recordingLogger();
    const runner = newRunner(logger, setup);
    try {
        await runner.init();
        const result = await runner.dryRun({ ...DRY_RUN_OPTIONS, coverageAnalysis: setup.coverageAnalysis ?? 'perTest' } as Parameters<BunTestRunner['dryRun']>[0]);
        return { result, logged };
    } finally {
        await runner.dispose();
    }
}

/** How many plain (discovery) and inspected runs of the tests a dry run launched, from its debug log. */
export function runsOf(logged: Logged): { plain: number, inspected: number } {
    return {
        plain:     logged.debug.filter(line => line.startsWith('Dry run: the plain run of the tests ended')).length,
        inspected: logged.debug.filter(line => line.startsWith('Inspector URL: ')).length,
    };
}

/** The import scan's answer, from its M-scan line; 'none' when no scan ran, 'unusable' when it gave no answer. */
export function scanAnswerOf(logged: Logged): string {
    const line = logged.debug.find(entry => entry.startsWith('Import scan: '));
    if(line !== undefined) {
        return line.slice('Import scan: '.length).split(' ')[0];
    }
    return [...logged.debug, ...logged.info].some(entry => entry.startsWith('The import scan ')) ? 'unusable' : 'none';
}

/** Every mutant id with a hit, statically or in a test. */
export function coveredIds(result: DryRunResult): Set<string> {
    const coverage = result.status === DryRunStatus.Complete ? result.mutantCoverage : undefined;
    return new Set([coverage?.static ?? {}, ...Object.values(coverage?.perTest ?? {})].flatMap(counts => Object.keys(counts)));
}

/** What a dry run published, for comparing two dry runs: status, each test's id and status, and the coverage. */
export function publishedOf(result: DryRunResult): unknown {
    if(result.status !== DryRunStatus.Complete) {
        return { status: result.status };
    }
    return {
        status:   result.status,
        tests:    result.tests.map(test => [test.id, test.status]),
        coverage: result.mutantCoverage,
    };
}

/** The most characters of one logged line, and of the saved child output, that {@link dryRunDiagnosis} shows. */
const DIAGNOSIS_LINE_CHARS = 4000;
const DIAGNOSIS_OUTPUT_CHARS = 20_000;

/**
 * A dry run's result and log, for an assertion's message, so that a one-off failure of an integration
 * test can be diagnosed from the test's output alone: the result's status and reason, every line the
 * runner logged (each cut at {@link DIAGNOSIS_LINE_CHARS} characters), and, when `outputFile` names the
 * file the runner's `bun.dryRunOutputFile` option wrote, the end of the child's saved output.
 */
export async function dryRunDiagnosis(result: DryRunResult, logged: Logged, outputFile?: string): Promise<string> {
    const parts = [`the dry run: ${result.status}`];
    if(result.status === DryRunStatus.Error) {
        parts.push(`reason: ${result.errorMessage}`);
    } else if(result.status === DryRunStatus.Timeout) {
        parts.push(`reason: ${result.reason ?? '(none)'}`);
    }
    for(const level of ['error', 'warn', 'info', 'debug'] as const) {
        parts.push(`${level}:`, ...logged[level].map(line => '  '.concat(cutLine(line))));
    }
    if(outputFile !== undefined) {
        const saved = await fsPromises.readFile(outputFile, 'utf8').catch(() => undefined);
        parts.push(saved === undefined ? 'no child output was saved' : 'the child\'s saved output (its end):'.concat('\n', saved.slice(-DIAGNOSIS_OUTPUT_CHARS)));
    }
    return parts.join('\n');
}

/** A logged line, cut at {@link DIAGNOSIS_LINE_CHARS} characters. */
function cutLine(line: string): string {
    return line.length > DIAGNOSIS_LINE_CHARS ? `${line.slice(0, DIAGNOSIS_LINE_CHARS)}…` : line;
}

/** Which tests (or 'static') reached `id`, sorted. */
export function ownersOf(result: DryRunResult, id: string): string[] {
    const coverage = result.status === DryRunStatus.Complete ? result.mutantCoverage : undefined;
    const owners = Object.entries(coverage?.perTest ?? {}).filter(([, counts]) => (counts[id] ?? 0) > 0).map(([test]) => test);
    return [...(coverage?.static[id] ?? 0) > 0 ? ['static'] : [], ...owners.toSorted((a, b) => a.localeCompare(b))];
}

/** The ids of every mutant placed in `file` (project-relative). */
export function idsIn(instrumented: Instrumented, dir: string, file: string): string[] {
    return instrumented.mutants.filter(mutant => mutant.fileName === path.join(dir, file)).map(mutant => mutant.id);
}

/** The functions {@link useDryRunProjects} hands a test file. */
export interface DryRunProjects {
    /** Write `fixture` into a new project directory and make it the working directory; returns the directory and the placed mutants. */
    enter(name: string, fixture: Fixture): Promise<{ dir: string, instrumented: Instrumented }>
    /** Leave the project directory (removing its run directory), as after each test. */
    leave(): Promise<void>
}

/**
 * The test file's own hook functions: the leak guard (tests/leak-guard.ts) wraps
 * the bun:test that test files import, and only a hook registered through that
 * wrapper counts as the file's beforeAll/afterAll.
 */
export interface FileHooks {
    readonly beforeAll: typeof beforeAll
    readonly afterEach: typeof afterEach
    readonly afterAll:  typeof afterAll
}

/** Install the hooks a test file of fixture projects needs, through the file's own `hooks`; see the module comment. */
export function useDryRunProjects(prefix: string, hooks: FileHooks): DryRunProjects {
    const { beforeAll, afterEach, afterAll } = hooks;
    let root = '';
    let originalCwd = '';
    let originalForceColor: string | undefined;
    let browserslistQuiet: string | undefined;

    // Real bun children: the runner's own timers have to run on real time here.
    allowRealTimersFromSource();

    const leave = async (): Promise<void> => {
        // Each fixture's run directory is keyed by its cwd: remove it while still there.
        if(process.cwd() !== originalCwd) {
            await fsPromises.rm(await resolveRunTempDir(), { recursive: true, force: true });
            process.chdir(originalCwd);
        }
    };

    beforeAll(async () => {
        // See inspector-integration.test.ts: a set FORCE_COLOR breaks the inspector-URL scrape.
        originalForceColor = process.env.FORCE_COLOR;
        delete process.env.FORCE_COLOR;
        browserslistQuiet = process.env[BROWSERSLIST_QUIET];
        process.env[BROWSERSLIST_QUIET] = '1';
        originalCwd = process.cwd();
        // Resolved (macOS: /var -> /private/var): bun's module cache holds real paths, and the private directory check refuses a symlinked ancestor.
        root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(tmpdir(), prefix)));
    });

    afterEach(async () => {
        await leave();
        killAllLiveChildren();
        removeSignalCleanup();
        resetAllMocks();
    });

    afterAll(async () => {
        if(originalForceColor !== undefined) {
            process.env.FORCE_COLOR = originalForceColor;
        }
        if(browserslistQuiet === undefined) {
            delete process.env[BROWSERSLIST_QUIET];
        } else {
            process.env[BROWSERSLIST_QUIET] = browserslistQuiet;
        }
        await fsPromises.rm(root, { recursive: true, force: true });
        resetAllMocks();
    });

    const enter = async (name: string, fixture: Fixture): Promise<{ dir: string, instrumented: Instrumented }> => {
        const dir = path.join(root, name);
        const at = (relative: string): string => path.join(dir, relative);
        const instrumented = await instrument(Object.fromEntries(Object.entries(fixture.sources).map(([file, text]) => [at(file), text])));
        const files = [
            ...Object.entries(instrumented.files),
            ...Object.entries({ 'package.json': '{ "type": "module" }\n', ...fixture.files }).map(([relative, text]) => [at(relative), text]),
        ];
        await Promise.all(files.map(async ([file, text]) => {
            await fsPromises.mkdir(path.dirname(file), { recursive: true });
            await fsPromises.writeFile(file, text);
        }));
        await Promise.all(Object.entries(fixture.links ?? {}).map(async ([link, target]) => {
            await fsPromises.mkdir(path.dirname(at(link)), { recursive: true });
            await fsPromises.symlink(target, at(link));
        }));
        process.chdir(dir);
        return { dir, instrumented };
    };

    return { enter, leave };
}
