/**
 * killedBy for a mutant run in which a test file failed to load: no test failed, bun exited
 * non-zero with a fail or error count, and printed an `# Unhandled error between tests` block
 * right below the header of each file that could not load.
 *
 * - The dry run indexes its tests' ids by test file (skipped tests left out) and shares the
 *   index through the dry-run registry.
 * - When bun's summary shows that no test ran, such a run's killedBy is the selected dry-run
 *   tests of every file of the spawn a block was printed right below the header of: the covering
 *   tests among them when the mutant has any (on a full-suite fallback too), otherwise all of
 *   them. The `no killing test identifiable` warning is not logged.
 * - A summary showing a test that passed, a block under no header of its own, a header that
 *   names a file the spawn did not hand bun or none the dry run indexed, a covering set with none
 *   of the file's tests, or a registry without a usable index leaves killedBy empty, and the
 *   warning is logged.
 *
 * The outputs are shaped as bun 1.4.5 prints them with onlyFailures (the mutant runs' setting).
 * load-failure-killers.test.ts tests the parts one by one. The mock setup is the same as
 * bun-test-runner.cheapest-first.test.ts's.
 */

import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, MutantRunStatus, type MutantRunResult } from '@stryker-mutator/api/test-runner';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import * as coverageCollector from '../../src/coverage/collector.js';
import * as coverageMapper from '../../src/coverage/coverage-mapper.js';
import * as preloadGenerator from '../../src/coverage/preload-generator.js';
import * as dryRunCompleteness from '../../src/dry-run-completeness.js';
import * as inspectorModule from '../../src/inspector/inspector-client.js';
import type { TestInfo } from '../../src/inspector/types.js';
import * as processRunner from '../../src/process-runner.js';
import * as bunVersion from '../../src/utils/bun-version.js';
import * as bunfigSanitizer from '../../src/utils/bunfig-sanitizer.js';
import * as privateTempDir from '../../src/utils/private-temp-dir.js';
import * as syncServerModule from '../../src/utils/sync-server.js';
import * as testFileDiscovery from '../../src/utils/test-file-discovery.js';
import { mockReadFile, mockRename, mockWriteFile, resetAllMocks } from '../test-preload.js';

/** The run's private temp directory, derived independently (see survivors-a's copy of this helper). */
function expectedRunTempDir(cwd: string = process.cwd(), ppid: number = process.ppid): string {
    const hash = createHash('sha256').update(`${cwd}:${ppid}`).digest('hex').slice(0, 16);
    return path.join(tmpdir(), `stryker-bun-runner-${process.getuid!()}-${privateTempDir.pidSpace().tag}-${ppid}-${hash}-0`);
}

const REGISTRY_PATH = (): string => path.join(expectedRunTempDir(), 'registry.json');

const ALPHA = 'tests/alpha.test.ts';
const BETA  = 'tests/beta.test.ts';
const GAMMA = 'tests/gamma.test.ts';
const id = (file: string, name: string): string => `${file} > ${name}`;
const A1 = id(ALPHA, 'a1');
const A2 = id(ALPHA, 'a2');
const B1 = id(BETA, 'b1');
const G1 = id(GAMMA, 'g1');
const UNATTRIBUTED = 'no killing test identifiable';

const RULE = '-'.repeat(31);

/** One block as bun 1.4.5 prints it for a module that throws while `file` loads (the source path replaced with /project). */
function loadFailure(file: string | undefined): string[] {
    return [
        ...file === undefined ? [] : ['', `${file}:`],
        '',
        '# Unhandled error between tests',
        RULE,
        String.raw`2 | export const EMOJI = new RegExp('[\\u{1F600}-\\u{1F64F}]', flag);`,
        '                         ^',
        'SyntaxError: Invalid regular expression: range out of order in character class',
        '      at /project/src/emoji.ts:2:22',
        RULE,
        '',
    ];
}

interface SpawnOutcome {
    exitCode: number
    stdout:   string
    stderr:   string
    timedOut: boolean
}

/**
 * A run's output: `lines` on stderr, then bun's summary without bail for `pass` passing tests, `fails` files that
 * failed to load (each counts a fail and an error), and `errors` errors outside any test.
 */
function runOutput(lines: readonly string[], fails: number, pass = 0, errors = fails): SpawnOutcome {
    return {
        exitCode: 1,
        stdout:   'bun test v1.4.5 (a7733435c)\n',
        stderr:   [...lines, '', ` ${pass} pass`, ` ${fails} fail`, ` ${errors} error${errors === 1 ? '' : 's'}`, `Ran ${pass + fails} tests across ${fails + (pass > 0 ? 1 : 0)} files. [4.00ms]`, ''].join('\n'),
        timedOut: false,
    };
}

/** A mutant run's output with a block under each of `files` (undefined: a block under no header), and no test that ran. */
function loadFailures(...files: (string | undefined)[]): SpawnOutcome {
    return runOutput(files.flatMap(file => loadFailure(file)), files.length);
}

/** The same with bail: bun prints no counts, only `Ran N tests` (each failure, passing and skipped test) and the bail line. */
function bailedLoadFailure(file: string, ran: number): SpawnOutcome {
    return {
        exitCode: 1,
        stdout:   'bun test v1.4.5 (a7733435c)\n',
        stderr:   [...loadFailure(file), `Ran ${ran} test${ran === 1 ? '' : 's'} across ${ran} file${ran === 1 ? '' : 's'}. [4.00ms]`, 'Bailed out after 1 failure', ''].join('\n'),
        timedOut: false,
    };
}

describe('BunTestRunner killedBy for a test file that failed to load', () => {
    let mockLogger: Logger;
    let mockRunBunTests: ReturnType<typeof mock>;
    let mockInspectorClient: Record<string, unknown> & {
        getTests:          ReturnType<typeof mock>
        getExecutionOrder: ReturnType<typeof mock>
    };
    let writePrivateFileSpy: ReturnType<typeof spyOn>;
    /** What each mutant-run spawn returns, in order; the last one repeats. */
    let mutantOutcomes: { exitCode: number, stdout: string, stderr: string, timedOut: boolean }[];

    beforeEach(() => {
        mockLogger = {
            debug:          mock(),
            info:           mock(),
            warn:           mock(),
            error:          mock(),
            trace:          mock(),
            fatal:          mock(),
            isTraceEnabled: mock().mockReturnValue(false),
            isDebugEnabled: mock().mockReturnValue(true),
            isInfoEnabled:  mock().mockReturnValue(true),
            isWarnEnabled:  mock().mockReturnValue(true),
            isErrorEnabled: mock().mockReturnValue(true),
            isFatalEnabled: mock().mockReturnValue(true),
        };

        mutantOutcomes = [{ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false }];
        mockRunBunTests = mock((options: { onInspectorReady?: (url: string) => void }) => {
            if(options.onInspectorReady) {
                options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
            }
            return Promise.resolve(mutantOutcomes.length > 1 ? mutantOutcomes.shift() : mutantOutcomes[0]);
        });
        spyOn(processRunner, 'runBunTests').mockImplementation(mockRunBunTests);

        spyOn(coverageCollector, 'collectCoverage').mockResolvedValue({ perTest: {}, 'static': { '1': 1 } });
        spyOn(coverageCollector, 'collectLateHits').mockResolvedValue([]);
        spyOn(coverageCollector, 'cleanupCoverageFile').mockResolvedValue(undefined);
        spyOn(preloadGenerator, 'generatePreloadScript').mockResolvedValue('/tmp/preload.ts');
        spyOn(preloadGenerator, 'cleanupPreloadScript').mockResolvedValue(undefined);
        spyOn(preloadGenerator, 'resolveEagerModulesFromGlobs').mockResolvedValue([]);
        spyOn(bunfigSanitizer, 'generateSanitizedBunfig').mockResolvedValue('/tmp/stryker-bun-runner-bunfig-0-0.toml');
        spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig').mockResolvedValue(undefined);

        const mockSyncServer = {
            start:           mock().mockResolvedValue(undefined),
            signalReady:     mock(),
            setDrainHandler: mock(),
            close:           mock().mockResolvedValue(undefined),
            clientCount:     0,
            port:            6500,
            token:           'run-token',
        };
        // @ts-expect-error - Mocking constructor, type system doesn't understand this pattern
        spyOn(syncServerModule, 'SyncServer').mockImplementation(() => mockSyncServer);

        mockInspectorClient = {
            connect:                  mock().mockResolvedValue(undefined),
            send:                     mock().mockResolvedValue(undefined),
            getTests:                 mock().mockReturnValue([]),
            getExecutionOrder:        mock().mockReturnValue([]),
            close:                    mock().mockResolvedValue(undefined),
            expectClose:              mock(),
            waitForClose:             mock().mockResolvedValue(undefined),
            wasClosedUnexpectedly:    false,
            getMsSinceLastFrame:      mock().mockReturnValue(0),
            getFoundIdGaps:           mock().mockReturnValue([]),
            getEventCounts:           mock().mockReturnValue({ found: 0, start: 0, end: 0 }),
            getCloseInfo:             mock().mockReturnValue({ code: undefined, reason: undefined, wasClean: undefined, msFromLastFrameToClose: undefined }),
            getFoundIdCollisionStats: mock().mockReturnValue({ rawFoundCount: 0, uniqueFoundIdCount: 0, duplicateFoundIdCount: 0 }),
        };
        // @ts-expect-error - Mocking constructor, type system doesn't understand this pattern
        spyOn(inspectorModule, 'InspectorClient').mockImplementation(() => mockInspectorClient);

        spyOn(coverageMapper, 'mapCoverageToInspectorIds').mockImplementation(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional pass-through mock
            (coverage: any) => ({ coverage, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 0, orphanedKeyCount: 0 })
        );
        // These dry runs mock only the tests they are about; the completeness checks have their own tests.
        spyOn(dryRunCompleteness, 'findDryRunDataLoss').mockReturnValue([]);

        // No real fs: the registry write goes to the mocked writeFile and is read back from writePrivateFile's calls.
        mockWriteFile.mockResolvedValue(undefined);
        mockRename.mockResolvedValue(undefined);

        spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue([ALPHA, BETA, GAMMA]);
        spyOn(bunVersion, 'checkBunVersion').mockResolvedValue('1.4.5');
        spyOn(privateTempDir, 'ensurePrivateDir').mockImplementation((dir: string) => Promise.resolve(dir));
        spyOn(privateTempDir, 'resolveRunTempDir').mockImplementation(() => Promise.resolve(expectedRunTempDir()));
        writePrivateFileSpy = spyOn(privateTempDir, 'writePrivateFile').mockImplementation(
            (file: string, data: string) => fsPromises.writeFile(file, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        );
    });

    afterEach(() => {
        jest.restoreAllMocks();
        resetAllMocks();
    });

    /** One inspector test in `file`. */
    function inspectorTest(inspectorId: number, file: string, name: string, status: TestInfo['status'] = 'pass'): TestInfo {
        return { id: inspectorId, name, fullName: name, bunName: name, type: 'test', status, url: path.join(process.cwd(), file), elapsed: 1_000_000 };
    }

    /** alpha: a1, a2 and a skipped a3; beta: b1; gamma: g1. */
    function standardSuite(): void {
        const tests = [
            inspectorTest(1, ALPHA, 'a1'),
            inspectorTest(2, ALPHA, 'a2'),
            inspectorTest(3, ALPHA, 'a3', 'skip'),
            inspectorTest(4, BETA, 'b1'),
            inspectorTest(5, GAMMA, 'g1'),
        ];
        mockInspectorClient.getTests.mockReturnValue(tests);
        mockInspectorClient.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
    }

    async function initRunner(): Promise<BunTestRunner> {
        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        await runner.init();
        return runner;
    }

    async function dryRunWorker(): Promise<BunTestRunner> {
        standardSuite();
        const runner = await initRunner();
        const result = await runner.dryRun();
        expect(result.status).toBe(DryRunStatus.Complete);
        return runner;
    }

    /** A worker that never ran the dry run, loading `registry` from the shared file. */
    async function registryWorker(registry: Record<string, unknown>): Promise<BunTestRunner> {
        mockReadFile.mockImplementation((file: unknown) => (String(file) === REGISTRY_PATH()
            ? Promise.resolve(JSON.stringify(registry))
            : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }))));
        return initRunner();
    }

    function mutantRun(runner: BunTestRunner, testFilter: string[] | undefined): Promise<MutantRunResult> {
        return runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant:    { id: '7' } as any,
            testFilter,
            sandboxFileName: 'sandbox',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
        } as any);
    }

    /** The registry the dry run wrote, parsed. */
    function writtenRegistry(): Record<string, unknown> {
        const call = (writePrivateFileSpy.mock.calls as [string, string][]).find(([file]) => file.endsWith('registry.json.tmp'));
        return JSON.parse(call![1]) as Record<string, unknown>;
    }

    const unattributedWarns = (): unknown[] => (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes(UNATTRIBUTED));

    const baseRegistry = {
        version:         2,
        writtenAt:       0,
        cachedTestNames: [A1, A2, B1, G1],
        baseNameIndex:   [],
        testNameIndex:   [],
    };

    describe('the dry run indexes its tests by test file', () => {
        it('writes each file\'s ids, without skipped tests, to the registry', async () => {
            await dryRunWorker();

            expect(writtenRegistry().testIdsByFile).toEqual([[ALPHA, [A1, A2]], [BETA, [B1]], [GAMMA, [G1]]]);
        });

        it('leaves out a file whose tests\' ids do not start with it', async () => {
            // A control character in the project file is replaced in the id (normalizeTestName), not in fileName.
            const odd = 'tests/al\u0007pha.test.ts';
            spyOn(coverageMapper, 'mapCoverageToInspectorIds').mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional pass-through mock
                (coverage: any) => ({ coverage, inspectorIdToProjectFile: new Map([[1, odd]]), counterKeyToTestName: new Map(), rawKeyCount: 0, orphanedKeyCount: 0 })
            );

            await dryRunWorker();

            expect(writtenRegistry().testIdsByFile).toEqual([[ALPHA, [A2]], [BETA, [B1]], [GAMMA, [G1]]]);
        });

        it('indexes no test whose id carries no file (console-fallback ids)', async () => {
            mockInspectorClient.getExecutionOrder.mockReturnValue([]);
            mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({ exitCode: 0, stdout: '✓ bare test [3.00ms]\n 1 pass\n', stderr: '', timedOut: false });
            });
            const runner = await initRunner();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(writtenRegistry().testIdsByFile).toEqual([]);
        });
    });

    describe('on the worker that ran the dry run', () => {
        it('credits every test of the file that failed to load when the mutant has no covering tests, and does not warn', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(ALPHA)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1, A2] });
            expect(unattributedWarns()).toEqual([]);
            expect(mockLogger.debug).toHaveBeenCalledWith(
                'Mutant %s: no test ran, and %d test file(s) failed to load (%s); killedBy holds their %d selected test(s)',
                '7', 1, ALPHA, 2
            );
        });

        it('credits only the covering tests of that file when the run was narrowed', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(ALPHA)];

            expect(await mutantRun(runner, [A2, B1])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A2] });
            expect(unattributedWarns()).toEqual([]);
        });

        it('credits every file a block was printed under', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(ALPHA, GAMMA)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1, A2, G1] });
        });

        it('credits the covering tests of the file on the full-suite retry of a zero-match pattern', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [{ exitCode: 1, stdout: '', stderr: 'error: regex "x" matched 0 tests. Searched 3 files', timedOut: false }, loadFailures(ALPHA, BETA)];

            expect(await mutantRun(runner, [A1])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1] });
        });

        it('credits a test file outside the working directory, whose header bun prints as a ../ path', async () => {
            // The dry run names such a file by its absolute path (normalizeTestFilePath keeps it as it is).
            const outside = path.resolve(process.cwd(), '../outside/o.test.ts');
            spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue([ALPHA, outside]);
            const tests = [inspectorTest(1, ALPHA, 'a1'), inspectorTest(2, '../outside/o.test.ts', 'o1')];
            mockInspectorClient.getTests.mockReturnValue(tests);
            mockInspectorClient.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
            const runner = await initRunner();
            const dry = await runner.dryRun();
            expect(dry.status === DryRunStatus.Complete && dry.tests.map(test => test.fileName ?? '').toSorted((a, b) => a.localeCompare(b))).toEqual([outside, ALPHA].toSorted((a, b) => a.localeCompare(b)));
            mutantOutcomes = [loadFailures('../outside/o.test.ts')];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [id(outside, 'o1')] });
        });

        it('keeps an empty killedBy, and warns, for a block printed under no file header', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(undefined)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributedWarns()).toHaveLength(1);
        });

        it('keeps an empty killedBy, and warns, for a header that names no file of the dry run', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures('tests/unknown.test.ts')];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributedWarns()).toHaveLength(1);
        });

        it('keeps an empty killedBy, and warns, when none of the file\'s tests is a covering test', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(ALPHA)];

            expect(await mutantRun(runner, [B1])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributedWarns()).toHaveLength(1);
        });

        it('credits the file named in the header, and only the selected tests, beside a block under no header', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(undefined, BETA)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
            expect(unattributedWarns()).toEqual([]);
        });

        it('still scores a signal death with a load-failure block as Error', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [{ ...loadFailures(ALPHA), exitCode: null as unknown as number, signal: 'SIGSEGV' } as never];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Error });
        });

        it('still scores an exit 0 before the summary with a load-failure block as Error', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [{ exitCode: 0, stdout: 'bun test v1.4.5 (a7733435c)\n', stderr: loadFailure(ALPHA).join('\n'), timedOut: false }];

            const result = await mutantRun(runner, undefined);

            expect(result.status).toBe(MutantRunStatus.Error);
            expect(result.status === MutantRunStatus.Error && result.errorMessage).toContain('bun exited 0 before running every selected test');
        });

        it('credits the one file bun ran with bail when the run counts nothing but the failure that stopped it', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [bailedLoadFailure(ALPHA, 1)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1, A2] });
            expect(unattributedWarns()).toEqual([]);
        });

        it('credits exactly the covering duplicate-titled test, by its [N] id, and both without covering tests', async () => {
            const tests = [inspectorTest(1, ALPHA, 'dup'), inspectorTest(2, ALPHA, 'dup'), inspectorTest(3, BETA, 'b1')];
            mockInspectorClient.getTests.mockReturnValue(tests);
            mockInspectorClient.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
            const runner = await initRunner();
            const dry = await runner.dryRun();
            const dups = dry.status === DryRunStatus.Complete ? dry.tests.filter(test => test.fileName === ALPHA).map(test => test.id) : [];
            expect(dups).toEqual([id(ALPHA, 'dup [0]'), id(ALPHA, 'dup [1]')]);
            mutantOutcomes = [loadFailures(ALPHA)];

            expect(await mutantRun(runner, [dups[1]])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [dups[1]] });
            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: dups });
        });

        it('credits only the covering tests of the file on the full-suite fallback for a pattern too long for the command line', async () => {
            const runner = await dryRunWorker();
            mutantOutcomes = [loadFailures(ALPHA)];
            // Enough covering ids that the encoded pattern exceeds MAX_TEST_NAME_PATTERN_LENGTH.
            const filler = Array.from({ length: 3000 }, (_, i) => id(BETA, `a test with a fairly long descriptive title number ${i}`));

            expect(await mutantRun(runner, [A1, ...filler])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1] });
            const spawn = mockRunBunTests.mock.calls.at(-1)![0] as { testNamePattern?: string, testFiles?: string[] };
            expect(spawn.testNamePattern).toBeUndefined();
            expect(spawn.testFiles?.toSorted((a, b) => a.localeCompare(b))).toEqual([ALPHA, BETA, GAMMA]);
        });

        describe('credits nothing, and warns, when a test may have run', () => {
            it.each([
                // Measured on bun 1.4.5: a describe body that throws beside a test that passes, and a rejection an afterAll hook
                // leaves behind, both print a block under the file's header and count the passing test.
                ['a describe body throws beside a passing test', runOutput(['', `${ALPHA}:`, '', '# Unhandled error between tests', RULE, 'error: describe threw', RULE], 0, 1, 1)],
                ['an afterAll hook leaves a rejection behind', runOutput(['', `${ALPHA}:`, '', '# Unhandled error between tests', RULE, 'error: detached afterAll rejection', RULE], 0, 1, 1)],
                ['another file\'s test passed', runOutput(loadFailure(ALPHA), 1, 1)],
                ['with bail, the run counts a test beside the failure that stopped it', bailedLoadFailure(ALPHA, 3)],
                ['the summary counts more fails than there are blocks', { ...loadFailures(ALPHA), stderr: loadFailures(ALPHA).stderr.replace(' 1 fail', ' 2 fail').replace('Ran 1 tests', 'Ran 2 tests') }],
                ['bun printed no Ran line', { ...loadFailures(ALPHA), stderr: loadFailures(ALPHA).stderr.replace(/^Ran .*$/m, '') }],
            ])('%s', async (_label, outcome) => {
                const runner = await dryRunWorker();
                mutantOutcomes = [outcome];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(unattributedWarns()).toHaveLength(1);
                expect((mockLogger.debug as ReturnType<typeof mock>).mock.calls.map(call => call[0])).not.toContain(
                    'Mutant %s: no test ran, and %d test file(s) failed to load (%s); killedBy holds their %d selected test(s)'
                );
            });
        });

        describe('names a file only by a header of a file the spawn handed bun, right above the block', () => {
            /** Discovery finds `files`, and the dry run runs one test `t` in each. */
            async function workerWith(files: string[]): Promise<BunTestRunner> {
                spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue(files);
                const tests = files.map((file, i) => inspectorTest(i + 1, file, 't'));
                mockInspectorClient.getTests.mockReturnValue(tests);
                mockInspectorClient.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
                const runner = await initRunner();
                const dry = await runner.dryRun();
                expect(dry.status).toBe(DryRunStatus.Complete);
                return runner;
            }

            it.each(['tests/b:bad.test.ts', 'tests/b-test.ts', 'tests/b.fail.ts'])('credits %s, whose header has no test-file shape', async (file) => {
                const runner = await workerWith([ALPHA, file]);
                mutantOutcomes = [loadFailures(file)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [id(file, 't')] });
            });

            it.each(['tests/b:bad.test.ts', 'tests/b-test.ts'])('credits neither file when %s fails to load after another file printed (its header in effect)', async (file) => {
                const runner = await workerWith([ALPHA, file]);
                // ALPHA printed something (so bun printed its header), then `file` failed to load. A test could print the same
                // lines to forge ALPHA's header, so the block cannot be pinned on `file` either.
                mutantOutcomes = [runOutput(['', `${ALPHA}:`, 'alpha logs', ...loadFailure(file)], 1)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(unattributedWarns()).toHaveLength(1);
            });

            it('credits nothing when the header right above the block is not one of the spawn\'s files', async () => {
                const runner = await workerWith([ALPHA, BETA]);
                mutantOutcomes = [runOutput(['', `${ALPHA}:`, 'alpha logs', '', 'tests/elsewhere-spec.ts:', '', '# Unhandled error between tests', RULE, 'error: boom', RULE], 1)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(unattributedWarns()).toHaveLength(1);
            });

            it('credits nothing for a block with no header since the block before it', async () => {
                const runner = await workerWith([ALPHA, BETA]);
                mutantOutcomes = [runOutput([...loadFailure(BETA), ...loadFailure(undefined)], 2)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [id(BETA, 't')] });
            });

            it.each([
                ['bun\'s own header, then the forged one', [`${BETA}:`, `${ALPHA}:`]],
                ['the forged one, then bun\'s own header', [`${ALPHA}:`, `${BETA}:`]],
            ])('credits neither file when a test prints another file\'s header beside bun\'s own (%s)', async (_label, headers) => {
                const runner = await workerWith([ALPHA, BETA]);
                mutantOutcomes = [runOutput(['', ...headers, '', '# Unhandled error between tests', RULE, 'error: forged then thrown', RULE], 1)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(unattributedWarns()).toHaveLength(1);
            });

            it('credits nothing when Stryker\'s testFiles option scoped the run to other files', async () => {
                standardSuite();
                const cwd = process.cwd();
                const [alpha, beta, gamma] = [ALPHA, BETA, GAMMA].map(file => path.join(cwd, file));
                const runner = await initRunner();
                const dry = await runner.dryRun({ testFiles: [alpha, beta, gamma] } as unknown as Parameters<BunTestRunner['dryRun']>[0]);
                expect(dry.status).toBe(DryRunStatus.Complete);
                spyOn(fsPromises, 'stat').mockResolvedValue({ isFile: () => true } as Awaited<ReturnType<typeof fsPromises.stat>>);
                // A header of a file of the project, but not of this run: bun only ran beta.
                mutantOutcomes = [loadFailures(ALPHA)];

                expect(await mutantRun(runner, [beta])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect((mockRunBunTests.mock.calls.at(-1)![0] as { testFiles?: string[] }).testFiles).toEqual([beta]);
                expect(unattributedWarns()).toHaveLength(1);

                mutantOutcomes = [loadFailures(BETA)];
                expect(await mutantRun(runner, [beta])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
            });

            it('credits nothing when the spawn handed bun no file list', async () => {
                // Over the argv budget, auto-discovered files are not listed: bun finds and runs them itself.
                const many = Array.from({ length: 4000 }, (_, i) => `tests/some/deeply/nested/directory/of/generated/tests/file-${i}.test.ts`);
                const runner = await workerWith([ALPHA, ...many]);
                mutantOutcomes = [loadFailures(ALPHA)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(unattributedWarns()).toHaveLength(1);
                expect((mockRunBunTests.mock.calls.at(-1)![0] as { testFiles?: string[] }).testFiles).toBeUndefined();
            });
        });
    });

    describe('on a worker that loaded the registry', () => {
        it('credits the file\'s tests from the registry\'s index', async () => {
            const runner = await registryWorker({ ...baseRegistry, testIdsByFile: [[ALPHA, [A1, A2]], [BETA, [B1]], [GAMMA, [G1]]] });
            mutantOutcomes = [loadFailures(BETA)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
            expect(unattributedWarns()).toEqual([]);
        });

        it.each([
            ['absent', undefined],
            ['not an array', { [ALPHA]: [A1] }],
            ['an entry that is not a [file, ids] pair', [[ALPHA, A1]]],
            ['an entry with more than a file and its ids', [[ALPHA, [A1], 'extra']]],
            ['an entry whose file is not a string', [[1, [A1]]]],
            ['an id that is not a string', [[ALPHA, [A1, 2]]]],
            ['an id the registry\'s test names do not hold', [[ALPHA, [A1, id(ALPHA, 'gone')]]]],
            ['another file\'s id listed under the file', [[ALPHA, [A1, B1]], [BETA, [B1]]]],
            ['an id that only starts with the file\'s name', [[ALPHA, [A1]], ['tests/alpha', [A1]]]],
            ['a file listed twice', [[ALPHA, [A1]], [BETA, [B1]], [ALPHA, [A1, A2]]]],
        ])('credits nothing, and warns, when the index is %s', async (_label, testIdsByFile) => {
            const runner = await registryWorker({ ...baseRegistry, testIdsByFile });
            mutantOutcomes = [loadFailures(ALPHA)];

            expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
            expect(unattributedWarns()).toHaveLength(1);
        });
    });
});
