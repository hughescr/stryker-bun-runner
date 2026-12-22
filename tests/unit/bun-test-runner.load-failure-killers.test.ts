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
 * - A covering test the run's --test-name-pattern does not certainly select is never credited.
 * - When the summary shows that a test may have run beside the blocks, each such file (up to
 *   three) is run alone with the same mutant, pattern and bail setting, and is credited only when
 *   that run shows the same evidence and a control run of the file alone with no mutant shows it
 *   loading (one control run per file and pattern for the runner's life); a run of one file
 *   alone, or a credit given directly, spawns nothing more. A run alone gets what is left of the
 *   deadline less the time stopping it can take, or is not made; one that throws credits nothing
 *   and leaves the run's result as it was; and none starts once dispose() has begun.
 * - A block under no header of its own, a header that names a file the spawn did not hand bun or
 *   none the dry run indexed, a covering set with none of the file's tests, a registry without a
 *   usable index, or a run alone that does not show the file failing to load leaves killedBy
 *   empty, and the warning is logged with the condition that refused the credit.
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
import { formatHitLimitSentinel } from '../../src/coverage/preload-logic.js';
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

    function mutantRun(runner: BunTestRunner, testFilter: string[] | undefined, disableBail?: boolean): Promise<MutantRunResult> {
        return runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant:    { id: '7' } as any,
            testFilter,
            sandboxFileName: 'sandbox',
            disableBail,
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

        describe('re-runs a file alone when other tests may have run beside its block', () => {
            /** The options of a spawn. */
            interface Spawn {
                testFiles?:       string[]
                testNamePattern?: string
                activeMutant?:    string
                watchList?:       string
                bail?:            boolean
                hitLimit?:        number
                hitLimitToken?:   string
                profile?:         unknown
                timeout:          number
                signal?:          AbortSignal
                onMemoryLimitExceeded?(rssBytes: number): void
            }
            const spawns = (): Spawn[] => (mockRunBunTests.mock.calls as [Spawn][]).map(([options]) => options);
            /** The spawns with the mutant active so far: the run's own, and its runs alone (the dry run's carry no active mutant). */
            const mutantSpawns = (): Spawn[] => spawns().filter(options => options.activeMutant !== undefined);
            /** The control runs so far: a mutant run's spawns all carry a hit-limit token, and only these have no mutant. */
            const controlSpawns = (): Spawn[] => spawns().filter(options => options.activeMutant === undefined && options.hitLimitToken !== undefined);
            const alone = (file: string): string => path.join(process.cwd(), file);
            /** The `no killing test identifiable` warning's reason. */
            const warnedReason = (): unknown => unattributedWarns().map(call => (call as unknown[])[2])[0];
            /** A run alone of a file that passes: the error came from another file of the run. Also a control run that shows the file loading. */
            const passesAlone = { exitCode: 0, stdout: 'bun test v1.4.5 (a7733435c)\n', stderr: '\n 1 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n', timedOut: false };
            const CONFIRMED_DEBUG = 'Mutant %s: other tests may have run, and %d test file(s) failed to load with no test run when re-run alone (%s); killedBy holds their %d selected test(s)%s';
            const RERUN_DEBUG = 'Mutant %s: re-run alone, %s %s';

            /** Date.now() as the runner reads it, from `start` on, moved only by the test. */
            function fakeClock(start = 1_000_000): { now: () => number, advance: (ms: number) => void } {
                let now = start;
                spyOn(Date, 'now').mockImplementation(() => now);
                return {
                    now:     () => now,
                    advance: (ms) => {
                        now += ms;
                    },
                };
            }

            it('credits the file\'s selected tests when its run alone shows it failed to load with no test run and its control run shows it loading, spawned as the run was but for its file list', async () => {
                const runner = await dryRunWorker();
                const clock = fakeClock();
                const SPENT_BY_RUN = 1000;
                // alpha's covering test passed (hidden), and beta failed to load right below its header; alone, beta fails to
                // load with the mutant, and loads (and passes) without it. The run takes SPENT_BY_RUN of the deadline.
                const outcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone];
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.hitLimitToken === undefined) {
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    if(options.testFiles?.length === 2) {
                        clock.advance(SPENT_BY_RUN);
                    }
                    return Promise.resolve(outcomes.shift());
                });

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '7' } as any,
                    testFilter:      [A1, B1],
                    sandboxFileName: 'sandbox',
                    hitLimit:        900,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // The run's own counts (alpha's passing test and beta's failure), not the run alone's.
                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1], nrOfTests: 2 });
                const [run, solo, ...more] = mutantSpawns();
                expect(more).toEqual([]);
                expect(run.testFiles?.toSorted((a, b) => a.localeCompare(b))).toEqual([ALPHA, BETA]);
                expect(solo).toMatchObject({ testFiles: [alone(BETA)], testNamePattern: run.testNamePattern, activeMutant: '7', bail: true, hitLimit: 900 });
                expect(solo.testNamePattern).toBeDefined();
                expect(solo.watchList).toBeUndefined();
                expect(solo.profile).toBeUndefined();
                // A token of its own: the preload signs a hit-limit report with it, and the run's cannot vouch for this child.
                expect(solo.hitLimitToken).toMatch(/^[\da-f]{32}$/);
                expect(solo.hitLimitToken).not.toBe(run.hitLimitToken);
                // What the run left of the deadline, less the time stopping the child can take: never a fresh budget.
                expect(solo.timeout).toBe(run.timeout - SPENT_BY_RUN - processRunner.TERMINATION_WORST_CASE_MS);
                const [control, ...moreControls] = controlSpawns();
                expect(moreControls).toEqual([]);
                expect(control).toMatchObject({ testFiles: [alone(BETA)], testNamePattern: run.testNamePattern, bail: true });
                expect(control.activeMutant).toBeUndefined();
                expect(control.hitLimit).toBeUndefined();
                expect(control.watchList).toBeUndefined();
                expect(control.profile).toBeUndefined();
                expect(control.hitLimitToken).toMatch(/^[\da-f]{32}$/);
                expect(new Set([run.hitLimitToken, solo.hitLimitToken, control.hitLimitToken]).size).toBe(3);
                expect(control.timeout).toBe(solo.timeout);
                expect(unattributedWarns()).toEqual([]);
                expect(mockLogger.debug).toHaveBeenCalledWith(CONFIRMED_DEBUG, '7', 1, BETA, 1, '');
                expect(mockLogger.debug).toHaveBeenCalledWith(RERUN_DEBUG, '7', BETA, 'failed to load and no test ran, and it loads alone without the mutant');
            });

            it('re-runs alone without bail when the run had none, and credits a whole suite\'s file that failed to load (the full suite ran)', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(GAMMA), 1, 3), loadFailures(GAMMA), passesAlone];

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '7' } as any,
                    testFilter:      undefined,
                    sandboxFileName: 'sandbox',
                    disableBail:     true,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [G1] });
                expect(mutantSpawns().map(spawn => [spawn.testFiles?.length, spawn.bail, spawn.testNamePattern])).toEqual([[3, false, undefined], [1, false, undefined]]);
                expect(controlSpawns().map(spawn => [spawn.testFiles, spawn.bail, spawn.testNamePattern])).toEqual([[[alone(GAMMA)], false, undefined]]);
            });

            it('credits nothing when the file fails to load alone without the mutant too (it needs setup an earlier file does), and warns why', async () => {
                const runner = await dryRunWorker();
                // alpha passed and set up what beta needs; alone, beta fails to load with or without the mutant.
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(2);
                expect(controlSpawns()).toHaveLength(1);
                expect(warnedReason()).toEndWith(
                    `no file reproduced the load failure: ${BETA} failed to load alone with the mutant, but its control run alone without the mutant `
                    + 'printed an error block right below the file\'s header without the mutant too (summary: 0 pass / 1 fail / 1 error / Ran 1 tests across 1 files. [4.00ms]), '
                    + 'so the failure is not the mutant\'s'
                );
            });

            it.each([
                ['was stopped at its time limit', { ...passesAlone, exitCode: null as unknown as number, timedOut: true }, 'was stopped by the runner'],
                ['was killed by a signal', { ...passesAlone, exitCode: null as unknown as number, signal: 'SIGKILL' }, 'was terminated by SIGKILL'],
                ['printed no summary', { exitCode: 1, stdout: '', stderr: '', timedOut: false }, 'did not count a test that ran'],
                ['printed a block under no header', runOutput(loadFailure(undefined), 1), 'printed an error block that is not right below the file\'s header'],
            ])('credits nothing when the control run %s, and runs the control again for the next mutant', async (_label, control, shown) => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), control, runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(warnedReason()).toContain(`${BETA} failed to load alone with the mutant, but its control run alone without the mutant ${shown}`);
                expect(warnedReason()).toEndWith('so whether it loads without the mutant is not known');
                // Not kept: the next mutant's confirmation runs the control again, and is credited.
                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(controlSpawns()).toHaveLength(2);
            });

            it('runs the control of a file and pattern once per runner, for every mutant whose run alone confirms', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone, runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                const second = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '8' } as any,
                    testFilter:      undefined,
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(second).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(mutantSpawns().map(spawn => spawn.activeMutant)).toEqual(['7', '7', '8', '8']);
                expect(controlSpawns()).toHaveLength(1);
            });

            it('runs the control again for another test-name pattern', async () => {
                const runner = await dryRunWorker();
                const confirmed = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone];
                mutantOutcomes = [...confirmed, ...confirmed];

                expect(await mutantRun(runner, [A1, B1])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(await mutantRun(runner, [A2, B1])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(controlSpawns().map(spawn => spawn.testNamePattern)).toEqual([mutantSpawns()[0].testNamePattern, mutantSpawns()[2].testNamePattern]);
                expect(mutantSpawns()[0].testNamePattern).not.toBe(mutantSpawns()[2].testNamePattern);
            });

            it('runs a file nothing alone for a later mutant once its control showed it failing to load without the mutant', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), loadFailures(BETA), runOutput(loadFailure(BETA), 1, 1)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                // The first mutant's run, run alone and control; the second mutant's run only.
                expect(mutantSpawns()).toHaveLength(3);
                expect(controlSpawns()).toHaveLength(1);
                // The second mutant's warning of the kind is logged at debug (see MutantWarnAggregator).
                const reasons = [...(mockLogger.warn as ReturnType<typeof mock>).mock.calls, ...(mockLogger.debug as ReturnType<typeof mock>).mock.calls]
                    .filter(call => String(call[0]).includes(UNATTRIBUTED))
                    .map(call => String((call as unknown[])[2]));
                expect(reasons).toHaveLength(2);
                expect(reasons[1]).toContain(`${BETA} was not run: its control run alone without the mutant, made for an earlier mutant, printed an error block right below the file's header without the mutant too`);
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Mutant %s: not re-run alone, %s: %s',
                    '7',
                    BETA,
                    'its control run alone without the mutant, made for an earlier mutant, printed an error block right below the file\'s header without the mutant too '
                    + '(summary: 0 pass / 1 fail / 1 error / Ran 1 tests across 1 files. [4.00ms]), so a load failure alone would not be this mutant\'s'
                );
            });

            it('runs the control again for a mutant run with another bail setting', async () => {
                const runner = await dryRunWorker();
                const confirmed = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone];
                mutantOutcomes = [...confirmed, ...confirmed];

                expect(await mutantRun(runner, undefined, true)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(await mutantRun(runner, undefined, false)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(controlSpawns().map(spawn => spawn.bail)).toEqual([false, true]);
            });

            it('credits nothing when the run alone reached the hit limit, though it printed the file\'s block and counted no test', async () => {
                const runner = await dryRunWorker();
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.testFiles?.length !== 1) {
                        return Promise.resolve(runOutput(loadFailure(BETA), 1, 1));
                    }
                    const solo = loadFailures(BETA);
                    return Promise.resolve({ ...solo, stderr: formatHitLimitSentinel(options.hitLimitToken!, 901) + solo.stderr });
                });

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(controlSpawns()).toEqual([]);
                expect(warnedReason()).toEndWith(`${BETA} reached Stryker's hit limit (summary: 0 pass / 1 fail / 1 error / Ran 1 tests across 1 files. [4.00ms])`);
            });

            it.each([
                ['only the failing tests, not one that passed', ['✓ b0 [1.00ms]', '(fail) b1 [1.00ms]', '(fail) b2 [1.00ms]'], 2],
                // Shaped like a file header, but of a file that is not the one run.
                ['a failing test whose title ends like a file header', ['(fail) reads a.test.ts:'], 1],
            ])('credits nothing when tests of the file fail in its run alone, and counts %s', async (_label, testLines, failing) => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), runOutput([...loadFailure(BETA), ...testLines], 1)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(warnedReason()).toContain(`no file reproduced the load failure: ${BETA} reported ${failing} failing test(s) (summary: `);
            });

            it.each([
                [
                    'the run alone',
                    (options: Spawn): boolean => options.activeMutant !== undefined,
                    ['Mutant %s: the run of %s alone exceeded maxChildRss (%d bytes observed); killing it', '7', BETA, 123_456],
                    `: ${BETA} exceeded bun.maxChildRss and was stopped (summary: none)`,
                ],
                [
                    'the control run',
                    (options: Spawn): boolean => options.activeMutant === undefined,
                    ['The control run of %s alone without a mutant exceeded maxChildRss (%d bytes observed); killing it', BETA, 123_456],
                    'its control run alone without the mutant exceeded bun.maxChildRss and was stopped (summary: none), so whether it loads without the mutant is not known',
                ],
            ])('credits nothing when %s exceeds bun.maxChildRss, and logs the memory seen', async (_label, exceeds, logged, reason) => {
                const runner = await dryRunWorker();
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.testFiles?.length !== 1) {
                        return Promise.resolve(runOutput(loadFailure(BETA), 1, 1));
                    }
                    if(!exceeds(options)) {
                        return Promise.resolve(loadFailures(BETA));
                    }
                    options.onMemoryLimitExceeded?.(123_456);
                    return Promise.resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: true, memoryLimitExceeded: true });
                });

                // The mutant run itself stayed within the limit, so it is still a kill.
                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mockLogger.debug).toHaveBeenCalledWith(...logged);
                expect(warnedReason()).toEndWith(reason);
            });

            it('keeps an empty killedBy when the file passes alone (the error came from another file), and warns with what the run alone showed', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), passesAlone];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(2);
                expect(unattributedWarns()).toHaveLength(1);
                expect(warnedReason()).toBe(
                    'bun\'s summary does not show that no other test ran (summary: 1 pass / 1 fail / 1 error / Ran 2 tests across 2 files. [4.00ms]), '
                    + `and re-run alone with the mutant, no file reproduced the load failure: ${BETA} exited 0 (summary: 1 pass / 0 fail / Ran 1 test across 1 file. [3.00ms])`
                );
                expect(mockLogger.debug).toHaveBeenCalledWith(RERUN_DEBUG, '7', BETA, 'exited 0 (summary: 1 pass / 0 fail / Ran 1 test across 1 file. [3.00ms])');
                expect((mockLogger.debug as ReturnType<typeof mock>).mock.calls.map(call => call[0])).not.toContain(CONFIRMED_DEBUG);
                const [format] = unattributedWarns()[0] as unknown[];
                expect(format).toBe(
                    'Mutant %s: no killing test identifiable — emitting empty killedBy (%s); this mutant will re-run on every incremental run\n'
                    + 'exit=%s\n--- STDOUT (first 600 chars, then bun\'s summary) ---\n%s\n--- STDERR (first 600 chars, then bun\'s summary) ---\n%s'
                );
            });

            it('keeps bun\'s summary lines in the warning and the failure message when the output is cut short', async () => {
                const runner = await dryRunWorker();
                const long = runOutput([...loadFailure(BETA), 'x'.repeat(2000)], 1, 1);
                mutantOutcomes = [long, passesAlone];

                const result = await mutantRun(runner, undefined);

                const tail = '…\n1 pass\n1 fail\n1 error\nRan 2 tests across 2 files. [4.00ms]';
                expect(result.status === MutantRunStatus.Killed && result.failureMessage).toEndWith(tail);
                expect((unattributedWarns()[0] as unknown[])[5]).toEndWith(tail);
            });

            it('spawns nothing more for a credit given directly', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [loadFailures(ALPHA)];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1, A2] });
                expect(mutantSpawns()).toHaveLength(1);
            });

            it.each([
                ['a block under no header', [A1, B1], runOutput(loadFailure(undefined), 1, 1), 'no error block was printed right below the header of exactly one file of the run'],
                [
                    'a run of that one file alone',
                    [A1],
                    runOutput(loadFailure(ALPHA), 1, 1),
                    'bun\'s summary does not show that no other test ran (summary: 1 pass / 1 fail / 1 error / Ran 2 tests across 2 files. [4.00ms]), and the run was that one file alone, so re-running it alone would repeat the run',
                ],
            ])('spawns nothing more for %s, and warns why', async (_label, filter, outcome, reason) => {
                const runner = await dryRunWorker();
                mutantOutcomes = [outcome];

                expect(await mutantRun(runner, filter)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(1);
                expect(warnedReason()).toBe(reason);
            });

            const FIVE = ['tests/f1.test.ts', 'tests/f2.test.ts', 'tests/f3.test.ts', 'tests/f4.test.ts', 'tests/f5.test.ts'];

            /** A worker whose dry run ran one test `t` in each of {@link FIVE}. */
            async function fiveFileWorker(): Promise<BunTestRunner> {
                spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue(FIVE);
                const tests = FIVE.map((file, i) => inspectorTest(i + 1, file, 't'));
                mockInspectorClient.getTests.mockReturnValue(tests);
                mockInspectorClient.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
                const runner = await initRunner();
                const dry = await runner.dryRun();
                expect(dry.status).toBe(DryRunStatus.Complete);
                return runner;
            }

            it('re-runs at most three files alone, and credits those that confirm', async () => {
                const runner = await fiveFileWorker();
                const [, f2, f3, f4, f5] = FIVE;
                // f2 passes alone; f3 fails to load alone and its control run passes; f4 passes alone.
                mutantOutcomes = [runOutput([f2, f3, f4, f5].flatMap(file => loadFailure(file)), 4, 1), passesAlone, loadFailures(f3), passesAlone, passesAlone];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [id(f3, 't')] });
                expect(mutantSpawns().slice(1).map(spawn => spawn.testFiles)).toEqual([[alone(f2)], [alone(f3)], [alone(f4)]]);
                expect(controlSpawns().map(spawn => spawn.testFiles)).toEqual([[alone(f3)]]);
                // The file past the cap is named at debug when a file is credited.
                expect(mockLogger.debug).toHaveBeenCalledWith(CONFIRMED_DEBUG, '7', 1, f3, 1, '; 1 more file(s) past the cap of 3 were not re-run (tests/f5.test.ts)');
            });

            it('names the files past the cap in the warning when none of those re-run confirms', async () => {
                const runner = await fiveFileWorker();
                mutantOutcomes = [runOutput(FIVE.slice(1).flatMap(file => loadFailure(file)), 4, 1), passesAlone];

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(4);
                expect(warnedReason()).toEndWith('; 1 more file(s) past the cap of 3 were not re-run (tests/f5.test.ts)');
            });

            it('runs nothing alone once the mutant run\'s time limit has passed', async () => {
                const runner = await dryRunWorker();
                mockRunBunTests.mockImplementation((options: { activeMutant?: string }) => {
                    if(options.activeMutant !== undefined) {
                        // The run itself took the whole budget.
                        spyOn(Date, 'now').mockReturnValue(Number.MAX_SAFE_INTEGER);
                    }
                    return Promise.resolve(runOutput(loadFailure(BETA), 1, 1));
                });

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(1);
                expect(warnedReason()).toEndWith(
                    `no file reproduced the load failure: ${BETA} was not run: 0 ms of the mutant run's time limit were left, less than the 500 ms a run alone needs plus the 2500 ms stopping it can take`
                );
            });

            it('runs nothing alone when what is left of the time limit cannot also cover stopping the run (a short per-mutant timeout)', async () => {
                const runner = await dryRunWorker();
                fakeClock();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1)];

                // 1200 ms leaves the runner a 900 ms limit (Stryker's timeout less a quarter): less than a run alone and
                // the worst case of stopping it.
                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '7' } as any,
                    testFilter:      undefined,
                    sandboxFileName: 'sandbox',
                    timeout:         1200,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(1);
                expect(controlSpawns()).toEqual([]);
                expect(warnedReason()).toMatch(new RegExp(`${BETA} was not run: \\d+ ms of the mutant run's time limit were left, less than the 500 ms a run alone needs plus the 2500 ms stopping it can take$`));
            });

            it('ends a run alone that has to be stopped, with the whole of its termination, within Stryker\'s per-mutant timeout', async () => {
                const runner = await dryRunWorker();
                const clock = fakeClock();
                const start = clock.now();
                const STRYKER_TIMEOUT = 6000;
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.testFiles?.length !== 1) {
                        return Promise.resolve(runOutput(loadFailure(BETA), 1, 1));
                    }
                    // A run alone that hangs and ignores SIGTERM, with its pipes held open: runBunTests resolves only once its
                    // timeout, the SIGKILL grace and the wait for its output have all passed.
                    clock.advance(options.timeout + processRunner.TERMINATION_WORST_CASE_MS);
                    return Promise.resolve({ exitCode: null, signal: 'SIGKILL', stdout: '', stderr: '', timedOut: true });
                });

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '7' } as any,
                    testFilter:      undefined,
                    sandboxFileName: 'sandbox',
                    timeout:         STRYKER_TIMEOUT,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(mutantSpawns()).toHaveLength(2);
                // Stryker's TimeoutDecorator would have reported Timeout past this.
                expect(clock.now() - start).toBeLessThan(STRYKER_TIMEOUT);
                expect(warnedReason()).toEndWith(`${BETA} was stopped by the runner (the mutant run's time limit, or a dispose) (summary: none)`);
            });

            it.each([
                ['throws as it is started', (): never => {
                    throw new Error('spawn EAGAIN');
                }],
                ['rejects', (): Promise<never> => Promise.reject(new Error('spawn EAGAIN'))],
            ])('returns the run\'s own result, with a reason, when the run alone %s', async (_label, fail) => {
                const runner = await dryRunWorker();
                const run = runOutput(loadFailure(BETA), 1, 1);
                mockRunBunTests.mockImplementation((options: Spawn) => (options.testFiles?.length === 1 ? fail() : Promise.resolve(run)));

                const result = await mutantRun(runner, undefined);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [], nrOfTests: 2 });
                expect(result.status === MutantRunStatus.Killed && result.failureMessage).toBe(`Tests failed with exit code 1: ${run.stderr.trim()}`);
                expect(warnedReason()).toEndWith(`no file reproduced the load failure: ${BETA} was not run: starting it or waiting for it failed (spawn EAGAIN)`);
            });

            it('returns the run\'s own result, with a reason, when the control run rejects', async () => {
                const runner = await dryRunWorker();
                const outcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA)];
                mockRunBunTests.mockImplementation((options: Spawn) => (options.activeMutant === undefined ? Promise.reject(new Error('spawn EAGAIN')) : Promise.resolve(outcomes.shift())));

                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(warnedReason()).toEndWith(`${BETA} was not run: starting it or waiting for it failed (spawn EAGAIN)`);
            });

            /** A worker whose mutant run (without bail) prints blocks under beta and gamma beside a passing test, so both are run alone. */
            async function twoCandidateWorker(): Promise<{ runner: BunTestRunner, started: Promise<void> }> {
                const runner = await dryRunWorker();
                let soloStarted!: () => void;
                const started = new Promise<void>((resolve) => {
                    soloStarted = resolve;
                });
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.testFiles?.length !== 1) {
                        return Promise.resolve(runOutput([...loadFailure(BETA), ...loadFailure(GAMMA)], 2, 1));
                    }
                    soloStarted();
                    // As runBunTests resolves once the abort has killed the child.
                    return new Promise((resolve) => {
                        options.signal?.addEventListener('abort', () => {
                            resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true });
                        });
                    });
                });
                return { runner, started };
            }

            it('kills a run alone still in flight on dispose(), starts no run of the next file, and credits nothing', async () => {
                const { runner, started } = await twoCandidateWorker();

                const pending = mutantRun(runner, undefined);
                await started;
                const [, solo, ...more] = mutantSpawns();
                expect(more).toEqual([]);
                expect(solo.testFiles).toEqual([alone(BETA)]);
                expect(solo.signal?.aborted).toBe(false);
                await runner.dispose();

                expect(solo.signal?.aborted).toBe(true);
                expect(await pending).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                // gamma's run alone was queued behind beta's, and never started; nor did any control run.
                expect(mutantSpawns()).toHaveLength(2);
                expect(controlSpawns()).toEqual([]);
                expect(warnedReason()).toEndWith('and the runner was disposed while files were being re-run alone, so nothing is credited from those runs');
            });

            it('starts no control run once dispose() has begun, even for a run alone that confirms', async () => {
                const runner = await dryRunWorker();
                let release!: () => void;
                let soloStarted!: () => void;
                const started = new Promise<void>((resolve) => {
                    soloStarted = resolve;
                });
                mockRunBunTests.mockImplementation((options: Spawn) => {
                    if(options.testFiles?.length !== 1) {
                        return Promise.resolve(runOutput(loadFailure(BETA), 1, 1));
                    }
                    soloStarted();
                    // A run alone that finishes, failing to load, just as dispose() begins.
                    return new Promise((resolve) => {
                        release = (): void => {
                            resolve(loadFailures(BETA));
                        };
                    });
                });

                const pending = mutantRun(runner, undefined);
                await started;
                const disposed = runner.dispose();
                release();
                await disposed;

                expect(await pending).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(controlSpawns()).toEqual([]);
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    RERUN_DEBUG,
                    '7',
                    BETA,
                    'failed to load alone with the mutant, but its control run alone without the mutant was not run: the runner is being disposed, so whether it loads without the mutant is not known'
                );
                expect(mockLogger.debug).toHaveBeenCalledWith('Mutant %s: the runner is being disposed, so no file re-run alone is credited', '7');
                expect(warnedReason()).toEndWith('and the runner was disposed while files were being re-run alone, so nothing is credited from those runs');
            });

            it('runs files alone again after a dispose() and a new init()', async () => {
                const { runner, started } = await twoCandidateWorker();
                const pending = mutantRun(runner, undefined);
                await started;
                await runner.dispose();
                await pending;

                await runner.init();
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), passesAlone];
                mockRunBunTests.mockImplementation(() => Promise.resolve(mutantOutcomes.shift()));
                expect(await mutantRun(runner, undefined)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
            });

            it('ends the failure message with the summary lines when a file that failed to load is credited, since no failing test explains the kill', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput([...loadFailure(BETA), 'x'.repeat(1200)], 1)];

                const result = await mutantRun(runner, undefined);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
                expect(result.status === MutantRunStatus.Killed && result.failureMessage).toEndWith('x\n…\n0 pass\n1 fail\n1 error\nRan 1 tests across 1 files. [4.00ms]');
            });

            it('ends the failure message with the summary lines when the failing test is no test of the dry run', async () => {
                const runner = await dryRunWorker();
                mutantOutcomes = [runOutput(['', `${ALPHA}:`, '(fail) renamed [1.00ms]', 'x'.repeat(1200)], 1, 0, 0)];

                const result = await mutantRun(runner, undefined);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(result.status === MutantRunStatus.Killed && result.failureMessage).toEndWith('x\n…\n0 pass\n1 fail\n0 errors\nRan 1 tests across 1 files. [4.00ms]');
            });

            it('keeps the summary lines out of the failure message of an ordinary kill, whose failing test carries no message', async () => {
                const runner = await dryRunWorker();
                const stderr = ['', `${ALPHA}:`, '(fail) a1 [1.00ms]', 'x'.repeat(1200), '', ' 0 pass', ' 1 fail', 'Ran 1 test across 1 file. [4.00ms]', ''].join('\n');
                mutantOutcomes = [{ exitCode: 1, stdout: 'bun test v1.4.5 (a7733435c)\n', stderr, timedOut: false }];

                const result = await mutantRun(runner, undefined);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [A1] });
                expect(result.status === MutantRunStatus.Killed && result.failureMessage).toBe(`Tests failed with exit code 1: ${stderr.trim().slice(0, 1000)}`);
            });
        });

        // The run alone of each file gets the same output (the last outcome repeats), so it confirms nothing either.
        describe('credits nothing, and warns, when a test may have run, and the file\'s run alone shows the same', () => {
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

            it('credits only the file a header names, beside a later block with no header', async () => {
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

        describe('credits only the covering tests the run\'s --test-name-pattern selects', () => {
            // A test titled `a > b` at the top level of beta, or a test `b` in a describe `a`: the id cannot tell, and without
            // bun's exact name the pattern holds the rebuilt `a b`, which bun's name for the first does not match.
            const NESTED = id(BETA, 'a > b');
            const registry = (testNameIndex: [string, string][]): Record<string, unknown> => ({
                ...baseRegistry,
                cachedTestNames: [A1, A2, B1, G1, NESTED],
                testNameIndex,
                testIdsByFile:   [[ALPHA, [A1, A2]], [BETA, [B1, NESTED]], [GAMMA, [G1]]],
            });
            const reasonWarned = (): unknown => unattributedWarns().map(call => (call as unknown[])[2])[0];
            const spawnedPattern = (): string | undefined => (mockRunBunTests.mock.calls.at(-1)![0] as { testNamePattern?: string }).testNamePattern;

            it('credits nothing for a covering test whose name the pattern was rebuilt with a rewrite, and warns why', async () => {
                const runner = await registryWorker(registry([]));
                mutantOutcomes = [loadFailures(BETA)];

                expect(await mutantRun(runner, [A1, NESTED])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [] });
                expect(spawnedPattern()).toBe('^(?:a1|a b)$');
                expect(reasonWarned()).toBe(`no selected test belongs to the file(s) the error blocks name (${BETA})`);
            });

            it('credits the file\'s other covering tests, which the pattern selects, directly and after a run alone', async () => {
                const runner = await registryWorker(registry([]));
                mutantOutcomes = [loadFailures(BETA)];
                expect(await mutantRun(runner, [B1, NESTED])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });

                // alpha's test passed beside beta's block: beta is run alone, fails to load, and loads without the mutant.
                mutantOutcomes = [runOutput(loadFailure(BETA), 1, 1), loadFailures(BETA), { exitCode: 0, stdout: '', stderr: ' 1 pass\n 0 fail\nRan 1 test across 1 file. [3.00ms]\n', timedOut: false }];
                expect(await mutantRun(runner, [A1, B1, NESTED])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1] });
            });

            it('credits such a test when the registry holds bun\'s exact name for it, which the pattern then selects', async () => {
                const runner = await registryWorker(registry([[NESTED, 'a > b']]));
                mutantOutcomes = [loadFailures(BETA)];

                expect(await mutantRun(runner, [A1, NESTED])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [NESTED] });
                expect(spawnedPattern()).toBe('^(?:a1|a > b)$');
            });

            it('credits every covering test of the file on the full-suite retry, which has no pattern', async () => {
                const runner = await registryWorker(registry([]));
                mutantOutcomes = [{ exitCode: 1, stdout: '', stderr: 'error: regex "x" matched 0 tests. Searched 3 files', timedOut: false }, loadFailures(BETA)];

                expect(await mutantRun(runner, [B1, NESTED])).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [B1, NESTED] });
                expect(spawnedPattern()).toBeUndefined();
            });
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
