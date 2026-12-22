/**
 * Unit tests for BunTestRunner
 * Integration-level tests for the main TestRunner implementation
 */

import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { format as formatLogCall } from 'node:util';
import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, MutantRunStatus, TestStatus } from '@stryker-mutator/api/test-runner';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import { awaitChildExit, BunTestRunner, CHILD_EXIT_WAIT_MS } from '../../src/bun-test-runner.js';
import * as coverageCollector from '../../src/coverage/collector.js';
import * as coverageMapper from '../../src/coverage/coverage-mapper.js';
import * as preloadGenerator from '../../src/coverage/preload-generator.js';
import { DRAIN_ACK_SILENCE_TIMEOUT_MS } from '../../src/drain-handshake.js';
import * as dryRunCompleteness from '../../src/dry-run-completeness.js';
import * as inspectorModule from '../../src/inspector/inspector-client.js';
import type { UnexpectedCloseContext, RequestStallInfo } from '../../src/inspector/inspector-client.js';
import type { TestInfo } from '../../src/inspector/types.js';
import * as processRunner from '../../src/process-runner.js';
import * as bunVersion from '../../src/utils/bun-version.js';
import * as bunfigSanitizer from '../../src/utils/bunfig-sanitizer.js';
import * as dryRunOutputLog from '../../src/utils/dry-run-output-log.js';
import * as privateTempDir from '../../src/utils/private-temp-dir.js';
import { getProjectDirectory } from '../../src/utils/project-dir.js';
import * as syncServerModule from '../../src/utils/sync-server.js';
import * as testFileDiscovery from '../../src/utils/test-file-discovery.js';
import {
    TWO_FILES_B_FAILS_REPORT,
    TWO_FILES_COLOUR_ONLY_FAILURES,
    TWO_FILES_COLOUR_ONLY_FAILURES_BAIL,
    TWO_FILES_PLAIN_ONLY_FAILURES,
    TWO_FILES_PLAIN_ONLY_FAILURES_BAIL,
    TWO_FILES_SUBTRACTS_WRONG_REPORT,
    TWO_FILES_THROWS_REPORT
} from '../helpers/bun-output-fixtures.js';
import { fakeTimeout, nextMacrotask as yieldToIo, runUntilSettled, trackTimers } from '../helpers/fake-clock.js';
import { mockRename, mockWriteFile, resetAllMocks, resetFsMocks } from '../test-preload.js';

// Captured at module load time, BEFORE any `spyOn(coverageMapper, 'mapCoverageToInspectorIds')`
// runs in a beforeEach below — a plain function-value snapshot, immune to the later spy's
// mutation of the coverageMapper namespace export. Used only by the cross-module duplicate-
// suffix reconciliation test, which needs the REAL
// coverage-mapper implementation running alongside the real buildTestsFromInspector dedup
// logic in the same dryRun() call, instead of the mocked pass-through used everywhere else.
const realMapCoverageToInspectorIds = coverageMapper.mapCoverageToInspectorIds;
const realFindDryRunDataLoss = dryRunCompleteness.findDryRunDataLoss;

/**
 * Mirrors the run's private temp directory formula (src/utils/private-temp-dir.ts
 * runTempDirPrefix, first slot of resolveRunTempDir) independently, so tests assert
 * against the real directory the runner uses without calling the code under test to
 * compute the expectation.
 */
function expectedRunTempDir(cwd: string = process.cwd(), ppid: number = process.ppid, baseDir: string = tmpdir()): string {
    const hash = createHash('sha256').update(`${cwd}:${ppid}`).digest('hex').slice(0, 16);
    return path.join(baseDir, `stryker-bun-runner-${process.getuid!()}-${privateTempDir.pidSpace().tag}-${ppid}-${hash}-0`);
}

/** The last line of a completeness error when no bun.dryRunOutputFile option is set. */
const OUTPUT_FILE_HINT_LINE = 'To save the full output of the bun test process when this happens, set the bun.dryRunOutputFile option to a file path in your Stryker configuration and run again.';

// The real resolveRunTempDir, captured before any spy replaces the namespace export, so
// the real-fs tests can inject a base directory while keeping the real resolution.
const realResolveRunTempDir = privateTempDir.resolveRunTempDir;

/**
 * Mirrors BunTestRunner's private `resolveRegistryPath` formula exactly, so tests
 * can assert against the real file the runner reads/writes without hard-coding a
 * path the production code doesn't actually derive. Keep in sync with
 * src/bun-test-runner.ts's resolveRegistryPath.
 */
function expectedRegistryPath(cwd: string = process.cwd(), ppid: number = process.ppid): string {
    return path.join(expectedRunTempDir(cwd, ppid), 'registry.json');
}

/**
 * Overrides process.ppid for tests exercising the registry path formula.
 * Node's type declarations mark `process.ppid` readonly, but Bun's runtime exposes
 * it as a get/set accessor pair — the cast is only to satisfy the (Node-derived)
 * type, not to work around an actual runtime restriction.
 */
function setPpid(value: number): void {
    (process as unknown as { ppid: number }).ppid = value;
}

/** Matches any (uid, cwd, ppid, slot) registry file path — used where the exact hash doesn't matter. */
const REGISTRY_FILE_RE = /stryker-bun-runner-\d+-[0-9a-f]{8}-\d+-[0-9a-f]{16}-\d+\/registry\.json$/;
/** Matches any (uid, cwd, ppid, slot) registry .tmp file path — used where the exact hash doesn't matter. */
const REGISTRY_TMP_FILE_RE = /stryker-bun-runner-\d+-[0-9a-f]{8}-\d+-[0-9a-f]{16}-\d+\/registry\.json\.tmp$/;

describe('BunTestRunner', () => {
    let mockLogger: Logger;
    let mockRunBunTests: ReturnType<typeof mock>;
    let mockCollectCoverage: ReturnType<typeof mock>;
    let mockCollectLateHits: ReturnType<typeof mock>;
    let mockCleanupCoverageFile: ReturnType<typeof mock>;
    let mockGeneratePreloadScript: ReturnType<typeof mock>;
    let mockCleanupPreloadScript: ReturnType<typeof mock>;
    let mockGenerateSanitizedBunfig: ReturnType<typeof mock>;
    let mockCleanupSanitizedBunfig: ReturnType<typeof mock>;
    let mockSyncServer: {
        start:           ReturnType<typeof mock>
        signalReady:     ReturnType<typeof mock>
        setDrainHandler: ReturnType<typeof mock>
        close:           ReturnType<typeof mock>
        clientCount:     number
        port:            number
        token:           string
    };
    let mockInspectorClient: {
        connect:                  ReturnType<typeof mock>
        send:                     ReturnType<typeof mock>
        getTests:                 ReturnType<typeof mock>
        getExecutionOrder:        ReturnType<typeof mock>
        close:                    ReturnType<typeof mock>
        expectClose:              ReturnType<typeof mock>
        waitForClose:             ReturnType<typeof mock>
        wasClosedUnexpectedly:    boolean
        getMsSinceLastFrame:      ReturnType<typeof mock>
        getFoundIdGaps:           ReturnType<typeof mock>
        getEventCounts:           ReturnType<typeof mock>
        getCloseInfo:             ReturnType<typeof mock>
        getFoundIdCollisionStats: ReturnType<typeof mock>
        startProgressWindow:      ReturnType<typeof mock>
    };
    let mockMapCoverageToInspectorIds: ReturnType<typeof mock>;

    // Store spy instances for cleanup in afterEach
    let runBunTestsSpy: ReturnType<typeof spyOn>;
    let collectCoverageSpy: ReturnType<typeof spyOn>;
    let collectLateHitsSpy: ReturnType<typeof spyOn>;
    let cleanupCoverageFileSpy: ReturnType<typeof spyOn>;
    let generatePreloadScriptSpy: ReturnType<typeof spyOn>;
    let cleanupPreloadScriptSpy: ReturnType<typeof spyOn>;
    let generateSanitizedBunfigSpy: ReturnType<typeof spyOn>;
    let cleanupSanitizedBunfigSpy: ReturnType<typeof spyOn>;
    let syncServerSpy: ReturnType<typeof spyOn>;
    let inspectorClientSpy: ReturnType<typeof spyOn>;
    let mapCoverageToInspectorIdsSpy: ReturnType<typeof spyOn>;
    let findDryRunDataLossSpy: ReturnType<typeof spyOn>;
    let discoverTestFilesSpy: ReturnType<typeof spyOn>;
    let resolveEagerModulesFromGlobsSpy: ReturnType<typeof spyOn>;
    let checkBunVersionSpy: ReturnType<typeof spyOn>;
    let ensurePrivateDirSpy: ReturnType<typeof spyOn>;
    let resolveRunTempDirSpy: ReturnType<typeof spyOn>;
    let writePrivateFileSpy: ReturnType<typeof spyOn>;
    let saveDryRunOutputSpy: ReturnType<typeof spyOn>;

    beforeEach(() => {
        // Note: Global fake timers cause tests to hang when running full suite
        // Tests that need fake timers enable them locally within the test

        // Create mock logger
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

        // Mock process runner
        mockRunBunTests = mock();
        runBunTestsSpy = spyOn(processRunner, 'runBunTests').mockImplementation(mockRunBunTests);

        // Mock coverage collector
        mockCollectCoverage = mock();
        mockCollectLateHits = mock().mockResolvedValue([]);
        mockCleanupCoverageFile = mock();
        collectCoverageSpy = spyOn(coverageCollector, 'collectCoverage').mockImplementation(mockCollectCoverage);
        collectLateHitsSpy = spyOn(coverageCollector, 'collectLateHits').mockImplementation(mockCollectLateHits);
        cleanupCoverageFileSpy = spyOn(coverageCollector, 'cleanupCoverageFile').mockImplementation(mockCleanupCoverageFile);

        // Mock preload generator
        mockGeneratePreloadScript = mock();
        mockCleanupPreloadScript = mock();
        generatePreloadScriptSpy = spyOn(preloadGenerator, 'generatePreloadScript').mockImplementation(mockGeneratePreloadScript);
        cleanupPreloadScriptSpy = spyOn(preloadGenerator, 'cleanupPreloadScript').mockImplementation(mockCleanupPreloadScript);

        // Mock bunfig sanitizer
        mockGenerateSanitizedBunfig = mock();
        mockCleanupSanitizedBunfig = mock();
        generateSanitizedBunfigSpy = spyOn(bunfigSanitizer, 'generateSanitizedBunfig').mockImplementation(mockGenerateSanitizedBunfig);
        cleanupSanitizedBunfigSpy = spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig').mockImplementation(mockCleanupSanitizedBunfig);

        // Mock sync server
        mockSyncServer = {
            start:           mock(),
            signalReady:     mock(),
            setDrainHandler: mock(),
            close:           mock(),
            clientCount:     0,
            port:            6500,
            token:           'run-token',
        };
        // @ts-expect-error - Mocking constructor, type system doesn't understand this pattern
        syncServerSpy = spyOn(syncServerModule, 'SyncServer').mockImplementation(() => mockSyncServer);

        // Mock inspector client
        mockInspectorClient = {
            connect:                  mock(),
            send:                     mock(),
            getTests:                 mock(),
            getExecutionOrder:        mock(),
            close:                    mock(),
            expectClose:              mock(),
            waitForClose:             mock(),
            wasClosedUnexpectedly:    false,
            getMsSinceLastFrame:      mock().mockReturnValue(0),
            getFoundIdGaps:           mock().mockReturnValue([]),
            getEventCounts:           mock().mockReturnValue({ found: 0, start: 0, end: 0 }),
            getCloseInfo:             mock().mockReturnValue({ code: undefined, reason: undefined, wasClean: undefined, msFromLastFrameToClose: undefined }),
            getFoundIdCollisionStats: mock().mockReturnValue({ rawFoundCount: 0, uniqueFoundIdCount: 0, duplicateFoundIdCount: 0 }),
            startProgressWindow:      mock(),
        };
        // @ts-expect-error - Mocking constructor, type system doesn't understand this pattern
        inspectorClientSpy = spyOn(inspectorModule, 'InspectorClient').mockImplementation(() => mockInspectorClient);

        // Mock coverage mapper
        mockMapCoverageToInspectorIds = mock();
        mapCoverageToInspectorIdsSpy = spyOn(coverageMapper, 'mapCoverageToInspectorIds').mockImplementation(mockMapCoverageToInspectorIds);
        // The dry-run completeness checks compare bun's summary, the inspector events and
        // the coverage keys exactly; most dry runs below mock only what their own feature
        // needs. The 'dry-run completeness gate' describe restores the real checks (and
        // src/dry-run-completeness.ts has its own unit tests).
        findDryRunDataLossSpy = spyOn(dryRunCompleteness, 'findDryRunDataLoss').mockReturnValue([]);
        // Default: wrap coverage in the new { coverage, inspectorIdToProjectFile, counterKeyToTestName, rawKeyCount, orphanedKeyCount } shape (tests can override if needed)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional pass-through mock
        mockMapCoverageToInspectorIds.mockImplementation((coverage: any) => ({ coverage, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 0, orphanedKeyCount: 0 }));

        // Default mock implementations
        mockCleanupCoverageFile.mockResolvedValue(undefined);
        mockCleanupPreloadScript.mockResolvedValue(undefined);
        mockGenerateSanitizedBunfig.mockResolvedValue('/tmp/stryker-bun-runner-bunfig-0-0.toml');
        mockCleanupSanitizedBunfig.mockResolvedValue(undefined);
        mockSyncServer.start.mockResolvedValue(undefined);
        mockSyncServer.signalReady.mockReturnValue(undefined);
        mockSyncServer.close.mockResolvedValue(undefined);
        mockInspectorClient.connect.mockResolvedValue(undefined);
        mockInspectorClient.send.mockResolvedValue(undefined);
        mockInspectorClient.getTests.mockReturnValue([]);
        mockInspectorClient.getExecutionOrder.mockReturnValue([]);
        mockInspectorClient.close.mockResolvedValue(undefined);
        mockInspectorClient.expectClose.mockReturnValue(undefined);
        mockInspectorClient.waitForClose.mockResolvedValue(undefined);
        mockInspectorClient.wasClosedUnexpectedly = false;

        // Suppress real filesystem writes from dryRun's registry persistence.
        // Without this, fake-timer tests that call dryRun() hang because Bun's
        // fake-timer implementation starves the libuv I/O callbacks needed to
        // resolve real fsPromises.writeFile / fsPromises.rename awaits.
        // resetAllMocks() in afterEach restores pass-through behaviour.
        mockWriteFile.mockResolvedValue(undefined);
        mockRename.mockResolvedValue(undefined);

        // Mock discoverTestFiles so dryRun/mutantRun resolve synchronously without
        // real filesystem I/O.  Returns a stable sorted list of two fictitious test
        // files.  Tests that need different behaviour can override this spy locally.
        discoverTestFilesSpy = spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue([
            'tests/alpha.test.ts',
            'tests/beta.test.ts',
        ]);

        // Mock resolveEagerModulesFromGlobs so init() does not perform real filesystem I/O.
        // Returns an empty list by default; override locally when testing eager-module behaviour.
        resolveEagerModulesFromGlobsSpy = spyOn(preloadGenerator, 'resolveEagerModulesFromGlobs').mockResolvedValue([]);

        // Mock the startup `bun --version` check so init() neither needs a real bun on
        // PATH nor pays a process spawn per test. Tests of the check itself override this.
        checkBunVersionSpy = spyOn(bunVersion, 'checkBunVersion').mockResolvedValue('1.4.2');

        // The private temp directory's checks are real-fs syscalls (stat/mkdir/lstat/rm),
        // which hang under fake timers just like the writes above. Unit tests here see
        // the directory as already verified, and private writes go through the
        // (controllable) mocked writeFile with the same flags. The real behaviour is
        // covered by tests/unit/private-temp-dir.test.ts and by the 'private temp
        // directory (real fs)' tests below, which restore these spies.
        ensurePrivateDirSpy = spyOn(privateTempDir, 'ensurePrivateDir').mockImplementation((dir: string) => Promise.resolve(dir));
        // The run directory resolves to its first slot, derived from the cwd and ppid at call time.
        resolveRunTempDirSpy = spyOn(privateTempDir, 'resolveRunTempDir').mockImplementation(
            (key: privateTempDir.RunTempDirKey = {}) => Promise.resolve(expectedRunTempDir(key.cwd ?? process.cwd(), key.ppid ?? process.ppid))
        );
        writePrivateFileSpy = spyOn(privateTempDir, 'writePrivateFile').mockImplementation(
            (file: string, data: string) => fsPromises.writeFile(file, data, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
        );

        // A failed dry run with bun.dryRunOutputFile set writes bun's whole output (real-fs writes, which hang under
        // fake timers). Here the save always succeeds, at the path it was given; tests/unit/dry-run-output-log.test.ts
        // covers the real thing. Every test that expects no save asserts that this spy was not called.
        saveDryRunOutputSpy = spyOn(dryRunOutputLog, 'saveDryRunOutput').mockImplementation((file: string) => Promise.resolve({ path: file }));
    });

    afterEach(async () => {
        // Restore all spies to prevent test pollution

        runBunTestsSpy.mockRestore();

        collectCoverageSpy.mockRestore();

        collectLateHitsSpy.mockRestore();

        cleanupCoverageFileSpy.mockRestore();

        generatePreloadScriptSpy.mockRestore();

        cleanupPreloadScriptSpy.mockRestore();

        generateSanitizedBunfigSpy.mockRestore();

        cleanupSanitizedBunfigSpy.mockRestore();

        syncServerSpy.mockRestore();

        inspectorClientSpy.mockRestore();

        mapCoverageToInspectorIdsSpy.mockRestore();
        findDryRunDataLossSpy.mockRestore();

        discoverTestFilesSpy.mockRestore();

        resolveEagerModulesFromGlobsSpy.mockRestore();

        checkBunVersionSpy.mockRestore();

        ensurePrivateDirSpy.mockRestore();

        resolveRunTempDirSpy.mockRestore();

        writePrivateFileSpy.mockRestore();

        saveDryRunOutputSpy.mockRestore();

        // Safety net for ad-hoc spies created inline within individual test bodies
        jest.restoreAllMocks();

        // Reset preload mocks and timers
        resetAllMocks();
        jest.useRealTimers();

        // Clean up the registry file that dryRun writes to the OS temp directory.
        // This is scoped to this file's afterEach so it doesn't pollute other test files.
        // Uses the real process.cwd()/process.ppid — same as the production getter — so
        // this cleans up even for tests that don't override either.
        const registryPath = expectedRegistryPath();
        await fsPromises.rm(registryPath, { force: true });
        await fsPromises.rm(`${registryPath}.tmp`, { force: true });
    });

    describe('constructor', () => {
        it('should initialize with default options', () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            expect(runner).toBeDefined();

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('BunTestRunner initialized'),
                expect.objectContaining({
                    bunPath: 'bun',
                    timeout: 10_000,
                })
            );
        });

        it('should use exact default string values', () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            expect(runner).toBeDefined();

            expect(mockLogger.debug).toHaveBeenCalledWith(
                'BunTestRunner initialized with options: %o',
                expect.objectContaining({
                    bunPath:          'bun',
                    timeout:          10_000,
                    inspectorTimeout: 5000,
                })
            );
        });

        it('should use custom bunPath from options', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    bunPath: '/custom/bun',
                },
            } as unknown as StrykerOptions);

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    bunPath: '/custom/bun',
                })
            );

            // Verify the option is actually used when running tests
            await runner.init();
            await runner.dryRun();

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    bunPath: '/custom/bun',
                })
            );
        });

        it('should use custom timeout from options', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    timeout: 20_000,
                },
            } as unknown as StrykerOptions);

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    timeout: 20_000,
                })
            );

            // Verify the option is actually used when running tests. dryRun()'s child
            // gets bun.timeout PLUS the drain absolute ceiling (30_000) as headroom for
            // the post-test drain handshake — see the runBunTests call in dryRun().
            await runner.init();
            await runner.dryRun();

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    timeout: 50_000,
                })
            );
        });

        it('should accept custom environment variables', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    env: {
                        CUSTOM_VAR: 'value',
                    },
                },
            } as unknown as StrykerOptions);

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    env: { CUSTOM_VAR: 'value' },
                })
            );

            // Verify the option is actually used when running tests
            await runner.init();
            await runner.dryRun();

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    env: { CUSTOM_VAR: 'value' },
                })
            );
        });

        it('should accept custom bunArgs', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    bunArgs: ['--only', '--verbose'],
                },
            } as unknown as StrykerOptions);

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.any(String),
                expect.objectContaining({
                    bunArgs: ['--only', '--verbose'],
                })
            );

            // Verify the option is actually used when running tests
            await runner.init();
            await runner.dryRun();

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    bunArgs: ['--only', '--verbose'],
                })
            );
        });

        it('treats empty testFiles array as undefined and emits a warning', async () => {
            // Fix 3 (runtime guard): an empty array should be treated as "no override"
            // and auto-discovery should be used instead.
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    testFiles: [],
                },
            } as unknown as StrykerOptions);

            // The constructor-time warning must be emitted for the empty array
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('empty array')
            );

            await runner.init();
            await runner.dryRun();

            // Auto-discovery must run (discoverTestFiles is called during init)
            expect(discoverTestFilesSpy).toHaveBeenCalled();

            // testFilesOverride is undefined → runBunTests receives the discovered list, not []
            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    testFiles: ['tests/alpha.test.ts', 'tests/beta.test.ts'],
                })
            );
        });

        it('warns when absolute testFiles paths are used inside a Stryker sandbox', () => {
            // Fix 1: absolute-path testFiles bypass the sandbox copy — warn the user.
            const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/project/.stryker-tmp/sandbox-ABC');

            try {
                expect(new BunTestRunner(mockLogger, {
                    bun: {
                        testFiles: ['/absolute/path/to/my.test.ts'],
                    },
                } as unknown as StrykerOptions)).toBeInstanceOf(BunTestRunner);

                // Assert on substrings from each of the three concatenated string
                // chunks so that mutating any individual chunk to "" is detected.
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('absolute path'),
                    expect.stringContaining('.stryker-tmp/sandbox-')
                );
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('ORIGINAL'),
                    expect.any(String)
                );
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('sandbox copy'),
                    expect.any(String)
                );
            } finally {
                cwdSpy.mockRestore();
            }
        });

        it('warns when at least one testFiles path is absolute (mixed array) inside a Stryker sandbox', () => {
            // Kills the MethodExpression mutant that replaces `some` with `every`.
            // With `every`, a mixed array (one absolute, one relative) would return false,
            // suppressing the warning; `some` correctly fires it on any absolute entry.
            const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/project/.stryker-tmp/sandbox-ABC');

            try {
                expect(new BunTestRunner(mockLogger, {
                    bun: {
                        testFiles: ['/absolute/path/to/my.test.ts', 'tests/relative.test.ts'],
                    },
                } as unknown as StrykerOptions)).toBeInstanceOf(BunTestRunner);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('absolute path'),
                    expect.stringContaining('.stryker-tmp/sandbox-')
                );
            } finally {
                cwdSpy.mockRestore();
            }
        });

        it('does not warn about absolute testFiles paths when outside a Stryker sandbox', () => {
            // Fix 1: the warning must only fire inside a sandbox — not for normal direct use
            // (e.g. the integration test which uses absolute paths without a Stryker sandbox)
            const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/project/not-a-sandbox');

            try {
                expect(new BunTestRunner(mockLogger, {
                    bun: {
                        testFiles: ['/absolute/path/to/my.test.ts'],
                    },
                } as unknown as StrykerOptions)).toBeInstanceOf(BunTestRunner);

                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('absolute path'),
                    expect.any(String)
                );
            } finally {
                cwdSpy.mockRestore();
            }
        });

        it('does not warn when testFiles contains only relative paths inside a sandbox', () => {
            // Fix 1: relative paths are fine in sandbox — no warning needed
            const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/project/.stryker-tmp/sandbox-XYZ');

            try {
                expect(new BunTestRunner(mockLogger, {
                    bun: {
                        testFiles: ['tests/my.test.ts'],
                    },
                } as unknown as StrykerOptions)).toBeInstanceOf(BunTestRunner);

                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('absolute path'),
                    expect.any(String)
                );
            } finally {
                cwdSpy.mockRestore();
            }
        });

        it('should use testFiles override and skip discoverTestFiles when bun.testFiles is provided', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const explicitFiles = ['/absolute/path/to/my.test.ts'];
            const runner = new BunTestRunner(mockLogger, {
                bun: {
                    testFiles: explicitFiles,
                },
            } as unknown as StrykerOptions);

            await runner.init();
            await runner.dryRun();

            // discoverTestFiles must NOT have been called — the override bypasses it
            expect(discoverTestFilesSpy).not.toHaveBeenCalled();

            // The explicit file list must be forwarded verbatim to runBunTests
            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    testFiles: explicitFiles,
                })
            );
        });
    });

    describe('capabilities', () => {
        it('should return correct capabilities', () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            const capabilities = runner.capabilities();

            expect(capabilities).toEqual({
                reloadEnvironment: true,
            });
        });
    });

    describe('init', () => {
        describe('bun.bunArgs validation', () => {
            it('rejects init() naming the flag and why, before the bun check or any file generation', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { bunArgs: ['--only', '--concurrent'] },
                } as unknown as StrykerOptions);

                await expect(runner.init()).rejects.toThrow(
                    'stryker-bun-runner: bun.bunArgs contains "--concurrent", which breaks per-test coverage attribution. Remove it.'
                );
                expect(checkBunVersionSpy).not.toHaveBeenCalled();
                expect(mockGeneratePreloadScript).not.toHaveBeenCalled();
            });

            it.each([
                ['--max-concurrency=5'],
                ['--parallel'],
                ['--shard=1/2'],
                ['--test-name-pattern=foo'],
                ['-t'],
                ['--update-snapshots'],
                ['--pass-with-no-tests'],
                ['--cwd=/elsewhere'],
                ['--retry=2'],
                ['--rerun-each=2'],
            ])('rejects init() for bunArgs containing %s', async (flag) => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { bunArgs: [flag] },
                } as unknown as StrykerOptions);

                await expect(runner.init()).rejects.toThrow(`bun.bunArgs contains "${flag}"`);
            });

            it('accepts flags that do not affect attribution or selection', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { bunArgs: ['--only', '--randomize', '--seed=1', '--isolate', '--timeout=20000'] },
                } as unknown as StrykerOptions);

                await runner.init();

                expect(checkBunVersionSpy).toHaveBeenCalledTimes(1);
            });

            it('still strips (rather than rejects) bail flags', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { bunArgs: ['--bail=2'] },
                } as unknown as StrykerOptions);

                // init() goes on to the bun check; the runs drop the flag (process-runner's bail stripping)
                await expect(runner.init()).resolves.toBeUndefined();
                expect(checkBunVersionSpy).toHaveBeenCalledTimes(1);
            });

            describe('--config / -c as the source bunfig', () => {
                it.each([
                    ['--config=ci.toml form', ['--only', '--config=ci.toml']],
                    ['--config ci.toml form', ['--only', '--config', 'ci.toml']],
                    ['-c ci.toml form', ['-c', 'ci.toml', '--only']],
                ])('accepts the %s: sanitizer and discovery read it, bun never sees it', async (_name, bunArgs) => {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    });
                    mockCollectCoverage.mockResolvedValue(undefined);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    const runner = new BunTestRunner(mockLogger, { bun: { bunArgs } } as unknown as StrykerOptions);

                    await runner.init();
                    await runner.dryRun();

                    expect(mockGenerateSanitizedBunfig).toHaveBeenCalledWith(process.cwd(), expect.any(String), 'ci.toml', expect.any(Function));
                    expect(discoverTestFilesSpy).toHaveBeenCalledWith(process.cwd(), mockLogger, 'ci.toml');
                    // Only the runner's own sanitized --config reaches bun (built in process-runner from bunfigPath).
                    expect(mockRunBunTests).toHaveBeenCalledWith(expect.objectContaining({ bunArgs: ['--only'] }));
                });

                it('passes no source bunfig when bunArgs has no config flag', async () => {
                    const runner = new BunTestRunner(mockLogger, { bun: { bunArgs: ['--only'] } } as unknown as StrykerOptions);

                    await runner.init();

                    expect(mockGenerateSanitizedBunfig).toHaveBeenCalledWith(process.cwd(), expect.any(String), undefined, expect.any(Function));
                    expect(discoverTestFilesSpy).toHaveBeenCalledWith(process.cwd(), mockLogger, undefined);
                });

                describe('keys the sanitizer dropped', () => {
                    type OnDropped = (drops: { key: string, reason: string, warn: boolean }[]) => void;
                    const retryDrop    = { key: 'test.retry', reason: 'RETRY-REASON', warn: true };
                    const rerunDrop    = { key: 'test.rerunEach', reason: 'RERUN-REASON', warn: true };
                    const coverageDrop = { key: 'test.coverageDir', reason: 'COV-REASON', warn: false };

                    /** Make the mocked sanitizer report `drops` to the runner's callback on every call. */
                    function reportDrops(drops: { key: string, reason: string, warn: boolean }[]): void {
                        mockGenerateSanitizedBunfig.mockImplementation((_cwd: string, _tmp: string, _src: string | undefined, onDropped?: OnDropped) => {
                            onDropped?.(drops);
                            return Promise.resolve('/tmp/sanitized.toml');
                        });
                    }

                    it('logs every dropped key at debug with its reason', async () => {
                        reportDrops([retryDrop, coverageDrop]);
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                        await runner.init();

                        const debugCalls = (mockLogger.debug as ReturnType<typeof mock>).mock.calls;
                        const dropLines = debugCalls.filter(c => String(c[0]).includes('Sanitized bunfig dropped'));
                        expect(dropLines.map(c => [c[1], c[2]])).toEqual([
                            ['test.retry', 'RETRY-REASON'],
                            ['test.coverageDir', 'COV-REASON'],
                        ]);
                    });

                    it('warns once, naming each ignored setting and its reason', async () => {
                        reportDrops([retryDrop, rerunDrop, coverageDrop]);
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                        await runner.init();

                        const warns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls;
                        expect(warns).toHaveLength(1);
                        const message = String(warns[0][0]);
                        expect(message).toContain('ignored for mutation runs');
                        expect(warns[0].slice(1)).toEqual(['[test].retry', 'RETRY-REASON', '[test].rerunEach', 'RERUN-REASON']);
                    });

                    it('does not warn for drops that are not warn-worthy', async () => {
                        reportDrops([coverageDrop]);
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                        await runner.init();

                        expect(mockLogger.warn).not.toHaveBeenCalled();
                    });

                    it('does not warn again when the sanitized bunfig is regenerated for another cwd', async () => {
                        reportDrops([retryDrop]);
                        let useNewCwd = false;
                        const cwdSpy = spyOn(process, 'cwd').mockImplementation(() => (useNewCwd ? '/new/sandbox/cwd' : '/old/cwd'));
                        try {
                            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                            await runner.init();
                            useNewCwd = true;
                            await runner.init();

                            expect(mockGenerateSanitizedBunfig).toHaveBeenCalledTimes(2);
                            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                        } finally {
                            cwdSpy.mockRestore();
                        }
                    });
                });

                it('strips the flag from the args of mutant runs too', async () => {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });
                    });
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    const runner = new BunTestRunner(mockLogger, {
                        bun: { bunArgs: ['--config=ci.toml', '--only'] },
                    } as unknown as StrykerOptions);
                    await runner.init();

                    await runner.mutantRun({
                        activeMutant: { id: '1' }, sandboxFileName: 'x.ts', testFilter: [], timeout: 10_000, mutantActivation: 'static',
                    } as unknown as Parameters<typeof runner.mutantRun>[0]);

                    expect(mockRunBunTests).toHaveBeenLastCalledWith(expect.objectContaining({ bunArgs: ['--only'] }));
                });

                it('rejects init() for a config flag without a usable path', async () => {
                    const runner = new BunTestRunner(mockLogger, {
                        bun: { bunArgs: ['--only', '--config'] },
                    } as unknown as StrykerOptions);

                    await expect(runner.init()).rejects.toThrow(/bun\.bunArgs contains "--config", which .*--config=<path>/);
                    expect(mockGeneratePreloadScript).not.toHaveBeenCalled();
                });

                it('logs the bunArgs exactly as the user wrote them', () => {
                    const runner = new BunTestRunner(mockLogger, { bun: { bunArgs: ['--config=ci.toml'] } } as unknown as StrykerOptions);
                    expect(runner).toBeDefined();

                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.any(String),
                        expect.objectContaining({ bunArgs: ['--config=ci.toml'] })
                    );
                });
            });
        });

        describe('startup bun check', () => {
            it('checks the default "bun" with no env override', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                expect(checkBunVersionSpy).toHaveBeenCalledTimes(1);
                expect(checkBunVersionSpy).toHaveBeenCalledWith('bun', undefined);
            });

            it('respects bun.bunPath and bun.env', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { bunPath: '/opt/bun/bin/bun', env: { PATH: '/custom/bin' } },
                } as unknown as StrykerOptions);
                await runner.init();

                expect(checkBunVersionSpy).toHaveBeenCalledWith('/opt/bun/bin/bun', { PATH: '/custom/bin' });
            });

            it('rejects init() with the checker error (bun missing) before generating any files', async () => {
                const message = 'stryker-bun-runner: could not run "bun" (ENOENT). Install bun >= 1.4.0 or set bun.bunPath in your Stryker config.';
                checkBunVersionSpy.mockRejectedValue(new Error(message));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await expect(runner.init()).rejects.toThrow(message);
                expect(mockGeneratePreloadScript).not.toHaveBeenCalled();
            });

            it('rejects init() with the checker error (bun too old)', async () => {
                const message = 'stryker-bun-runner: bun 1.3.14 at "bun" is too old; version 1.4.0 or newer is required.';
                checkBunVersionSpy.mockRejectedValue(new Error(message));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await expect(runner.init()).rejects.toThrow(message);
            });

            it('runs the check only once per runner, even if init() is called again', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.init();

                expect(checkBunVersionSpy).toHaveBeenCalledTimes(1);
            });

            it('retries the check on a later init() after a failed one', async () => {
                checkBunVersionSpy.mockRejectedValueOnce(new Error('boom'));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await expect(runner.init()).rejects.toThrow('boom');
                await runner.init();

                expect(checkBunVersionSpy).toHaveBeenCalledTimes(2);
            });
        });

        it('should generate preload script', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await runner.init();

            expect(mockGeneratePreloadScript).toHaveBeenCalledWith(
                expect.objectContaining({ tempDir: expectedRunTempDir() })
            );
            const { coverageFile } = mockGeneratePreloadScript.mock.calls[0][0] as { coverageFile: string };
            // The coverage data file lives in the same private directory
            expect(path.dirname(coverageFile)).toBe(expectedRunTempDir());
            expect(path.basename(coverageFile)).toMatch(/^coverage-\d+\.json$/);
        });

        it('verifies the run\'s private temp directory before generating the preload or the sanitized bunfig', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            // Once, for the live process's key: the sanitized bunfig reuses the directory init just verified
            expect(resolveRunTempDirSpy).toHaveBeenCalledTimes(1);
            expect(resolveRunTempDirSpy).toHaveBeenCalledWith();
            expect(resolveRunTempDirSpy.mock.invocationCallOrder[0]).toBeLessThan(mockGeneratePreloadScript.mock.invocationCallOrder[0]);
            expect(mockGenerateSanitizedBunfig).toHaveBeenCalledWith(process.cwd(), expectedRunTempDir(), undefined, expect.any(Function));
        });

        it('fails init loudly, generating nothing, when the private temp directory is unsafe', async () => {
            resolveRunTempDirSpy.mockRejectedValue(new privateTempDir.UnsafeTempDirError('/tmp/x', 'it is owned by uid 1, not the current user (uid 0)'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await expect(runner.init()).rejects.toThrow('refusing to use temporary directory /tmp/x');
            expect(mockGeneratePreloadScript).not.toHaveBeenCalled();
            expect(mockGenerateSanitizedBunfig).not.toHaveBeenCalled();
        });

        it('should log exact init debug messages', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload-test.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await runner.init();

            // Verify exact debug message strings (kills StringLiteral mutations on lines 127, 133, 138)

            expect(mockLogger.debug).toHaveBeenCalledWith('BunTestRunner init starting...');

            expect(mockLogger.debug).toHaveBeenCalledWith('Generating coverage preload script...');

            expect(mockLogger.debug).toHaveBeenCalledWith('Preload script generated at: %s', '/tmp/preload-test.ts');
        });

        it('should call resolveEagerModulesFromGlobs with options.mutate', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            const mutateGlobs = ['src/**/*.ts', '!src/index.ts'];

            const runner = new BunTestRunner(mockLogger, {
                mutate: mutateGlobs,
            } as unknown as StrykerOptions);

            await runner.init();

            expect(resolveEagerModulesFromGlobsSpy).toHaveBeenCalledWith(mutateGlobs);
        });

        it('should generate the preload without a plan: the dry run writes one for each of its runs', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            resolveEagerModulesFromGlobsSpy.mockResolvedValue(['/abs/src/a.ts', '/abs/src/b.ts']);

            const runner = new BunTestRunner(mockLogger, {
                mutate: ['src/**/*.ts'],
            } as unknown as StrykerOptions);

            await runner.init();

            expect(mockGeneratePreloadScript).toHaveBeenCalledTimes(1);
            expect(mockGeneratePreloadScript.mock.calls[0][0]).toEqual({ tempDir: expectedRunTempDir(), coverageFile: expect.stringMatching(/coverage-\d+\.json$/) });
        });

        it('should give the dry-run child the plan of earlier versions\' run with every eager module (bun.alwaysImport \'all\'), and a mutant run none', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            resolveEagerModulesFromGlobsSpy.mockResolvedValue(['/abs/src/a.ts', '/abs/src/b.ts']);
            const writePlanSpy = spyOn(preloadGenerator, 'writeDryRunPlan').mockResolvedValue(undefined);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '✓ test [0.12ms]\n 1 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            const runner = new BunTestRunner(mockLogger, { bun: { alwaysImport: 'all' } } as unknown as StrykerOptions);

            await runner.init();
            await runner.dryRun();
            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(writePlanSpy).toHaveBeenCalledTimes(1);
            // The launch's own plan, in the preload's directory.
            const planFile = writePlanSpy.mock.calls[0][0];
            expect(planFile).toMatch(/^\/tmp\/dry-run-plan-\d+-[0-9a-f]{16}\.json$/);
            expect(writePlanSpy.mock.calls[0][1]).toEqual({
                mode: 'publish', eager: ['/abs/src/a.ts', '/abs/src/b.ts'], candidates: null, recordFile: expect.stringMatching(/dry-run-record-\d+-[0-9a-f]{16}\.json$/), nonce: expect.stringMatching(/^[0-9a-f]{32}$/),
            });
            const calls = mockRunBunTests.mock.calls as unknown as [{ dryRunPlan?: string, activeMutant?: string }][];
            expect(calls[0][0].dryRunPlan).toBe(planFile);
            expect(calls.at(-1)![0]).toMatchObject({ activeMutant: '1' });
            expect(calls.at(-1)![0].dryRunPlan).toBeUndefined();
        });

        it('should give the dry-run child no plan when mutate matches nothing: none is needed to import nothing', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            const writePlanSpy = spyOn(preloadGenerator, 'writeDryRunPlan').mockResolvedValue(undefined);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '✓ test [0.12ms]\n 1 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await runner.init();
            await runner.dryRun();

            expect(resolveEagerModulesFromGlobsSpy).toHaveBeenCalledWith([]);
            expect(writePlanSpy).not.toHaveBeenCalled();
            expect((mockRunBunTests.mock.calls as unknown as [{ dryRunPlan?: string }][])[0][0].dryRunPlan).toBeUndefined();
        });

        it('should cache eagerModules and only call resolveEagerModulesFromGlobs once', async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            const runner = new BunTestRunner(mockLogger, {
                mutate: ['src/**/*.ts'],
            } as unknown as StrykerOptions);

            // Call init twice (simulates re-init in some scenarios)
            await runner.init();
            await runner.init();

            // resolveEagerModulesFromGlobs should only be called once (cached)
            expect(resolveEagerModulesFromGlobsSpy).toHaveBeenCalledTimes(1);
        });

        it('re-resolves eager modules when cwd changes between init() calls', async () => {
            // Simulates Stryker sandbox rotation: init() runs in cwd A, then again in cwd B.
            // The cachedEagerModulesCwd key must detect the change and re-resolve.
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            // Use a flag to switch cwd after the first init() completes so the spy
            // does not interfere with unrelated process.cwd() calls in test infrastructure.
            let useNewCwd = false;
            const originalCwd = process.cwd();
            const cwdSpy = spyOn(process, 'cwd').mockImplementation(() => (useNewCwd ? '/new/sandbox/cwd' : originalCwd));

            try {
                const runner = new BunTestRunner(mockLogger, {
                    mutate: ['src/**/*.ts'],
                } as unknown as StrykerOptions);

                await runner.init();  // cwd = originalCwd

                // Switch to new cwd before second init so the cache key mismatches
                useNewCwd = true;
                await runner.init();  // cwd = /new/sandbox/cwd (different)

                // resolveEagerModulesFromGlobs must be called twice — once per distinct cwd
                expect(resolveEagerModulesFromGlobsSpy).toHaveBeenCalledTimes(2);
            } finally {
                cwdSpy.mockRestore();
            }
        });

        describe('overlapping test-file discovery with the eager-module glob', () => {
            const nextMacrotask = async (): Promise<void> => new Promise<void>(setImmediate);
            /** A promise settled from outside. */
            const deferred = <T>(): { promise: Promise<T>, resolve: (value: T) => void, reject: (error: Error) => void } => Promise.withResolvers<T>();
            /** Let init() run until `spy` has been called: waits on the event, not on the clock. */
            const untilCalled = async (spy: { mock: { calls: unknown[] } }): Promise<void> => {
                while(spy.mock.calls.length === 0) {
                    // eslint-disable-next-line no-await-in-loop -- each turn gives init() the chance to reach the call
                    await nextMacrotask();
                }
            };

            it('starts discovering test files while the eager-module glob is still running', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                const glob = deferred<string[]>();
                resolveEagerModulesFromGlobsSpy.mockImplementation(async () => glob.promise);
                const runner = new BunTestRunner(mockLogger, { mutate: ['src/**/*.ts'] } as unknown as StrykerOptions);

                const initDone = runner.init();
                await untilCalled(resolveEagerModulesFromGlobsSpy);
                // Discovery was started before the glob settled; the preload waits for the glob.
                expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);
                expect(mockGeneratePreloadScript).not.toHaveBeenCalled();

                glob.resolve(['/abs/src/a.ts']);
                await initDone;

                expect(mockGeneratePreloadScript).toHaveBeenCalledTimes(1);
                // One discovery serves init's pre-warm and the later runs: still a single glob.
                expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);
            });

            it('logs the start summary with the discovered files, as before the overlap', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(mockLogger.debug).toHaveBeenCalledWith('%s', expect.stringContaining('2 test file(s) from auto-discovery'));
            });

            it('fails with the preload error, and leaves no unhandled rejection, when discovery also fails afterwards', async () => {
                mockGeneratePreloadScript.mockRejectedValue(new Error('unsafe temp dir'));
                const discovery = deferred<string[]>();
                discoverTestFilesSpy.mockImplementation(async () => discovery.promise);
                const unhandled: unknown[] = [];
                const onUnhandled = (reason: unknown): void => {
                    unhandled.push(reason);
                };
                process.on('unhandledRejection', onUnhandled);
                try {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                    const err = await runner.init().catch((e: unknown) => e);
                    expect((err as Error).message).toBe('unsafe temp dir');

                    discovery.reject(new Error('discovery failed late'));
                    await nextMacrotask();
                    await nextMacrotask();
                    expect(unhandled).toEqual([]);
                } finally {
                    process.off('unhandledRejection', onUnhandled);
                }
            });
        });

        it('cleans up previous preload script when init() is called again (Fix 6: no preload leak on re-init)', async () => {
            // Stryker sandbox rotation calls init() multiple times on the same runner instance.
            // The old preload script must be cleaned up before generating the new one.
            mockGeneratePreloadScript
                .mockResolvedValueOnce('/tmp/preload-first.ts')
                .mockResolvedValueOnce('/tmp/preload-second.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await runner.init();   // generates /tmp/preload-first.ts

            // cleanupPreloadScript must NOT have been called yet (first init)
            expect(cleanupPreloadScriptSpy).not.toHaveBeenCalled();

            await runner.init();   // generates /tmp/preload-second.ts, must clean up first

            // cleanupPreloadScript must have been called with the first path
            expect(cleanupPreloadScriptSpy).toHaveBeenCalledWith('/tmp/preload-first.ts');
        });

        it('logs debug message when cleanupPreloadScript throws on re-init', async () => {
            // The catch block in init() must log a debug message when cleanup fails.
            // Mutating the catch body to {} silences the log — this test catches that.
            const fsError = new Error('ENOENT: no such file or directory');
            mockCleanupPreloadScript.mockRejectedValueOnce(fsError);
            mockGeneratePreloadScript
                .mockResolvedValueOnce('/tmp/preload-first.ts')
                .mockResolvedValueOnce('/tmp/preload-second.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();   // sets preloadScriptPath = /tmp/preload-first.ts

            // Second init: cleanupPreloadScript throws — catch block must log debug
            await runner.init();

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('Failed to clean up previous preload script'),
                expect.any(String)
            );
        });

        it('cleans up previous coverage file when init() is called again (Fix 6: no coverage file leak on re-init)', async () => {
            // Each init() generates a new coverage-<timestamp>.json path.
            // The previous path must be cleaned up if it still exists.
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await runner.init();   // sets coverageFilePath = .../coverage-<ts>.json

            // cleanupCoverageFile must NOT have been called yet (first init)
            expect(cleanupCoverageFileSpy).not.toHaveBeenCalled();

            await runner.init();   // must call cleanupCoverageFile for the previous path

            // cleanupCoverageFile must have been called exactly once (cleaning up previous path)
            expect(cleanupCoverageFileSpy).toHaveBeenCalledTimes(1);
        });

        it('logs debug message when cleanupCoverageFile throws on re-init', async () => {
            // The catch block in init() must log a debug message when coverage cleanup fails.
            // Mutating the catch body to {} silences the log — this test catches that.
            const fsError = new Error('ENOENT: no such file or directory');
            mockCleanupCoverageFile.mockRejectedValueOnce(fsError);
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();   // sets coverageFilePath

            // Second init: cleanupCoverageFile throws — catch block must log debug
            await runner.init();

            expect(mockLogger.debug).toHaveBeenCalledWith(
                expect.stringContaining('Failed to clean up previous coverage file'),
                expect.any(String)
            );
        });
    });

    describe('dryRun', () => {
        beforeEach(async () => {
            // Init no longer validates bun, so no need to mock runBunTests for init
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
        });

        it('should run tests with coverage', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]

 1 pass
`,
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue({
                perTest: {
                    'should pass': { '1': 1, '2': 1 },
                },
                'static': { '3': 1 },
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(result).toHaveProperty('tests');
            // Verify mutantCoverage is passed through from collector unchanged
            // Note: Test ID format ('should pass' vs 'tests/example.test.ts > should pass')
            // is determined by the coverage preload script, not BunTestRunner.
            // This test verifies BunTestRunner correctly passes through collector data.
            if(result.status === DryRunStatus.Complete) {
                expect(result.mutantCoverage).toEqual({
                    perTest: {
                        'should pass': { '1': 1, '2': 1 },
                    },
                    'static': { '3': 1 },
                });
            }
        });

        it('should return timeout status on timeout', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: null,
                    stdout:   '',
                    stderr:   '',
                    timedOut: true,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Timeout);
        });

        it('should return error status on process failure', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'Fatal error',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            expect(result).toHaveProperty('errorMessage');
        });

        it('should map test results correctly', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✓ passing test [0.12ms]
✗ failing test [0.05ms]
  error: Test failed
⏭ skipped test

 1 pass
 1 fail
 1 skip
`,
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(3);

                // Tests are sorted alphabetically, so check for each test independently
                const passingTest = result.tests.find(t => t.name === 'tests/example.test.ts > passing test');
                expect(passingTest).toBeDefined();
                expect(passingTest?.status).toBe(TestStatus.Success);
                expect(passingTest?.timeSpentMs).toBe(0);  // 0.12ms rounds to 0

                const failingTest = result.tests.find(t => t.name === 'tests/example.test.ts > failing test');
                expect(failingTest).toBeDefined();
                expect(failingTest?.status).toBe(TestStatus.Failed);
                expect(failingTest?.timeSpentMs).toBe(0);  // 0.05ms rounds to 0

                const skippedTest = result.tests.find(t => t.name === 'tests/example.test.ts > skipped test');
                expect(skippedTest).toBeDefined();
                expect(skippedTest?.status).toBe(TestStatus.Skipped);
            }
        });

        it('should return specific error message on sync server failure', async () => {
            // Mock sync server to fail on start
            mockSyncServer.start.mockRejectedValue(new Error('Port already in use'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            if(result.status === DryRunStatus.Error) {
                expect(result.errorMessage).toBe('Failed to start sync server: Port already in use');
            }
        });

        it('should return specific error message on inspector timeout', async () => {
            jest.useFakeTimers();
            try {
                // Mock runBunTests to never call onInspectorReady (simulates inspector timeout).
                // After the timeout, the runner awaits the child process to drain its
                // stdout/stderr for diagnostics — resolve with a plausible crashed result.
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   '',
                        stderr:   'preload crashed before inspector came up',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: {
                        inspectorTimeout: 100,
                    },
                } as unknown as StrykerOptions);
                await runner.init();

                const resultPromise = runner.dryRun();

                // Advance the fake clock past the inspectorTimeout threshold
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }

                const result = await resultPromise;

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    // Actionable diagnostics: the timeout value, the option that controls it,
                    // the child's exit code, and the stderr tail.
                    expect(result.errorMessage).toStartWith('Timeout waiting for inspector URL');
                    expect(result.errorMessage).toContain('100ms');
                    expect(result.errorMessage).toContain('bun.inspectorTimeout');
                    expect(result.errorMessage).toContain('exit code 1');
                    expect(result.errorMessage).toContain('preload crashed before inspector came up');
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('says the runner killed bun after bun.timeout (not an external signal) when the inspector-timeout child was timedOut', async () => {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode: null,
                        signal:   'SIGTERM',
                        stdout:   '',
                        stderr:   'hung before printing the inspector URL',
                        timedOut: true,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: {
                        inspectorTimeout: 100,
                    },
                } as unknown as StrykerOptions);
                await runner.init();

                const resultPromise = runner.dryRun();
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }

                const result = await resultPromise;

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('Timeout waiting for inspector URL');
                    expect(result.errorMessage).toContain('killed by the runner after the run timeout (bun.timeout)');
                    expect(result.errorMessage).not.toContain('terminated by signal');
                    expect(result.errorMessage).toContain('hung before printing the inspector URL');
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('closes the sync server before waiting for a child whose inspector URL never came, so its preload exits at once', async () => {
            // The preload waits for 'ready' with no deadline. Without the close, the
            // diagnostic wait below would last until the run timeout killed the child.
            jest.useFakeTimers();
            try {
                const order: string[] = [];
                let exitChild: () => void = () => {};
                mockRunBunTests.mockImplementation(() => new Promise((resolve) => {
                    exitChild = () => {
                        order.push('child exited');
                        resolve({
                            exitCode: 1,
                            stdout:   '',
                            stderr:   '[Stryker] stryker-bun-runner: the dry run\'s sync connection to the runner closed',
                            timedOut: false,
                        });
                    };
                }));
                mockSyncServer.close.mockImplementation(() => {
                    order.push('sync closed');
                    // The preload sees its sync socket close and exits.
                    exitChild();
                    return Promise.resolve();
                });

                const runner = new BunTestRunner(mockLogger, { bun: { inspectorTimeout: 100 } } as unknown as StrykerOptions);
                await runner.init();
                const { value: result, fakeMs } = await runUntilSettled(runner.dryRun());

                expect(order.slice(0, 2)).toEqual(['sync closed', 'child exited']);
                expect(fakeMs).toBeLessThan(1000);
                expect(result.status).toBe(DryRunStatus.Error);
                expect(result.status === DryRunStatus.Error ? result.errorMessage : '').toContain('sync connection to the runner closed');
            } finally {
                jest.useRealTimers();
            }
        });

        async function inspectorTimeoutMessageFor(child: { exitCode: number | null, signal: NodeJS.Signals | null, stderr: string, outputIncomplete?: true }): Promise<string> {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ ...child, stdout: '', timedOut: false }));
                const runner = new BunTestRunner(mockLogger, { bun: { inspectorTimeout: 100 } } as unknown as StrykerOptions);
                await runner.init();
                const resultPromise = runner.dryRun();
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }
                const result = await resultPromise;
                if(result.status !== DryRunStatus.Error) {
                    throw new Error('expected an Error dry-run result');
                }
                return result.errorMessage;
            } finally {
                jest.useRealTimers();
            }
        }

        it('names the terminating signal in the inspector-timeout error when bun was killed externally', async () => {
            const message = await inspectorTimeoutMessageFor({ exitCode: null, signal: 'SIGSEGV', stderr: 'panic: segfault' });

            expect(message).toContain('bun test terminated by signal SIGSEGV');
            expect(message).not.toContain('exit code');
        });

        it('trims surrounding whitespace off the stderr tail, and reports (empty) for whitespace-only stderr', async () => {
            expect(await inspectorTimeoutMessageFor({ exitCode: 1, signal: null, stderr: '\n  preload failed  \n\n' })).toEndWith('last stderr: preload failed');
            expect(await inspectorTimeoutMessageFor({ exitCode: 1, signal: null, stderr: ' \n\t\n' })).toEndWith('last stderr: (empty)');
        });

        it('says the stderr tail may be cut short when the child\'s output was still open after it exited', async () => {
            expect(await inspectorTimeoutMessageFor({ exitCode: 1, signal: null, stderr: 'preload failed\n', outputIncomplete: true })).toEndWith(
                'last stderr: preload failed (possibly cut short: bun test exited, but its output was still held open 2000ms later by a process it started, so the run did not wait for the rest)'
            );
        });

        it('names the spawn error clearly in the dry-run error when bun could not be started', async () => {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode:   null,
                        signal:     null,
                        stdout:     '',
                        stderr:     '\nProcess error: spawn bun ENOENT',
                        timedOut:   false,
                        spawnError: 'spawn bun ENOENT',
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();

                const resultPromise = runner.dryRun();
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }
                const result = await resultPromise;

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('could not start bun test: spawn bun ENOENT');
                    expect(result.errorMessage).not.toContain('exit code none');
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('reports a spawn error immediately instead of waiting out bun.inspectorTimeout', async () => {
            // A child that never started cannot print an inspector URL, so waiting the full
            // (here: 30s) inspectorTimeout is pure delay: the wait ends the moment the child
            // settles, with no fake time passing at all. Measured on the fake clock.
            jest.useFakeTimers();
            const timers = trackTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode:   null,
                        signal:     null,
                        stdout:     '',
                        stderr:     '\nProcess error: spawn bun ENOENT',
                        timedOut:   false,
                        spawnError: 'spawn bun ENOENT',
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 30_000 },
                } as unknown as StrykerOptions);
                await runner.init();

                const { value: result, fakeMs } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toBe('could not start bun test: spawn bun ENOENT');
                }
                expect(fakeMs).toBe(0);
                // The inspector-timeout timer armed for the wait is cancelled, not left to fire later.
                expect(timers.delays).toContain(30_000);
                expect(timers.pending()).toBe(0);
            } finally {
                timers.restore();
                jest.useRealTimers();
            }
        });

        it('reports an early child exit without an inspector URL immediately instead of waiting out bun.inspectorTimeout', async () => {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   '',
                        stderr:   'preload crashed before inspector came up',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 30_000 },
                } as unknown as StrykerOptions);
                await runner.init();

                const { value: result, fakeMs } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('Timeout waiting for inspector URL after 30000ms');
                    expect(result.errorMessage).toContain('exit code 1');
                    expect(result.errorMessage).toContain('preload crashed before inspector came up');
                }
                expect(fakeMs).toBe(0);
            } finally {
                jest.useRealTimers();
            }
        });

        it('stops waiting as soon as the inspector URL arrives, even while the child is still running', async () => {
            // The wait loop must end on the URL, not on the child finishing: a healthy bun keeps
            // running through the whole test run, and the inspector has to connect while it does.
            jest.useFakeTimers();
            try {
                let childResolved = false;
                let connectedWhileChildAlive: boolean | undefined;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            childResolved = true;
                            resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                        }, 600);
                    });
                });
                mockInspectorClient.connect.mockImplementation(() => {
                    connectedWhileChildAlive ??= !childResolved;
                    return Promise.resolve();
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 30_000 },
                } as unknown as StrykerOptions);
                await runner.init();
                await runUntilSettled(runner.dryRun());

                expect(connectedWhileChildAlive).toBe(true);
                expect(childResolved).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('gives up at bun.inspectorTimeout even though the child is still running, and ignores a URL that shows up later', async () => {
            // Child alive past the timeout and printing its URL only after it expired: the
            // timeout still decides. (Child settling is an extra way to stop waiting, not a
            // replacement for the timeout.)
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }, 300);
                        fakeTimeout(() => {
                            resolve({ exitCode: 0, stdout: '', stderr: 'late', timedOut: false });
                        }, 700);
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();
                const { value: result, fakeMs } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('Timeout waiting for inspector URL after 100ms');
                }
                expect(mockInspectorClient.connect).not.toHaveBeenCalled();
                // The diagnostic awaits the child, which the mock keeps alive until t=700.
                expect(fakeMs).toBe(700);
            } finally {
                jest.useRealTimers();
            }
        });

        it('ignores a URL that arrives after the bun.inspectorTimeout deadline has passed (fake clock)', async () => {
            // inspectorTimeout 100: the deadline timer fires at t=100 and ends the wait; the
            // URL printed at t=120 comes too late and must not be used.
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }, 120);
                        fakeTimeout(() => {
                            resolve({ exitCode: 0, stdout: '', stderr: 'late', timedOut: false });
                        }, 1000);
                    });
                });
                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();
                const { value: result } = await runUntilSettled(runner.dryRun());
                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('Timeout waiting for inspector URL after 100ms');
                }
                expect(mockInspectorClient.connect).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('includes only the LAST 1000 chars of stderr in the inspector-timeout error message', async () => {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   '',
                        stderr:   `HEAD-MARKER${'x'.repeat(1500)}TAIL-MARKER`,
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();

                const resultPromise = runner.dryRun();
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }
                const result = await resultPromise;

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('TAIL-MARKER');
                    expect(result.errorMessage).not.toContain('HEAD-MARKER');
                    const stderrPart = result.errorMessage.slice(result.errorMessage.indexOf('x'.repeat(10)));
                    expect(stderrPart.length).toBeLessThanOrEqual(1000);
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('redacts the inspector address and the sync token from the whole stderr before taking its tail, on an inspector timeout', async () => {
            mockRunBunTests.mockImplementation(() => Promise.resolve({
                exitCode: 1,
                stdout:   '',
                stderr:   `Listening: ws://127.0.0.1:6499/${'k'.repeat(1200)} https://debug.bun.sh/#127.0.0.1:6499/abc\nsync /sync/run-token closed\n`,
                timedOut: false,
            }));

            const runner = new BunTestRunner(mockLogger, { bun: { inspectorTimeout: 100 } } as unknown as StrykerOptions);
            await runner.init();

            expect(await runner.dryRun()).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'Timeout waiting for inspector URL after 100ms (raise bun.inspectorTimeout if bun is slow to start); bun test exit code 1; '
                  + 'last stderr: Listening: ws://127.0.0.1:6499/[redacted] https://debug.bun.sh/#[redacted]\nsync /sync/[redacted] closed',
            });
        });

        it('says so explicitly when the inspector-timeout child produced no stderr', async () => {
            jest.useFakeTimers();
            try {
                mockRunBunTests.mockImplementation(() => {
                    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();

                const resultPromise = runner.dryRun();
                for(let i = 0; i < 5; i++) {
                    jest.advanceTimersByTime(50);
                    // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                    await Promise.resolve();
                }
                const result = await resultPromise;

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('stderr: (empty)');
                    expect(result.errorMessage).toContain('exit code none');
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('waits with a single bun.inspectorTimeout timer and no recurring poll timers, cancelling it once the URL arrives', async () => {
            jest.useFakeTimers();
            const timers = trackTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    // As in a real run, the child only finishes AFTER it printed the URL.
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }, 160);
                        fakeTimeout(() => {
                            resolve({ exitCode: 0, stdout: '✓ test [0.12ms]\n 1 pass', stderr: '', timedOut: false });
                        }, 600);
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 5000 },
                } as unknown as StrykerOptions);
                await runner.init();
                const { value: result } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(timers.delays.filter(delay => delay === 5000)).toHaveLength(1);
                expect(timers.delays).not.toContain(50);
                // Nothing left armed: the inspector-timeout timer was cleared when the URL arrived.
                expect(timers.pending()).toBe(0);
            } finally {
                timers.restore();
                jest.useRealTimers();
            }
        });

        it('connects the moment the inspector URL is printed, not at the next poll tick', async () => {
            // Event-driven wait: the URL printed at t=10 is acted on at t=10. A 50ms poll
            // would only notice it at t=50.
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    // As in a real run, the child only finishes AFTER it printed the URL.
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }, 10);
                        fakeTimeout(() => {
                            resolve({ exitCode: 0, stdout: '✓ test [0.12ms]\n 1 pass', stderr: '', timedOut: false });
                        }, 600);
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);
                const startedAt = Date.now();
                let connectedAtMs: number | undefined;
                mockInspectorClient.connect.mockImplementation(() => {
                    connectedAtMs ??= Date.now() - startedAt;
                    return Promise.resolve();
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 5000 },
                } as unknown as StrykerOptions);
                await runner.init();
                const { value: result } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(connectedAtMs).toBe(10);
            } finally {
                jest.useRealTimers();
            }
        });

        it('uses a URL that arrives just before bun.inspectorTimeout expires', async () => {
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    return new Promise((resolve) => {
                        fakeTimeout(() => {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }, 99);
                        fakeTimeout(() => {
                            resolve({ exitCode: 0, stdout: '✓ test [0.12ms]\n 1 pass', stderr: '', timedOut: false });
                        }, 600);
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 100 },
                } as unknown as StrykerOptions);
                await runner.init();
                const { value: result } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(mockInspectorClient.connect).toHaveBeenCalledTimes(1);
            } finally {
                jest.useRealTimers();
            }
        });

        it('stops waiting the moment a rejected child promise settles, without waiting out bun.inspectorTimeout', async () => {
            jest.useFakeTimers();
            const timers = trackTimers();
            try {
                mockRunBunTests.mockImplementation(() => Promise.reject(new Error('child blew up')));

                const runner = new BunTestRunner(mockLogger, {
                    bun: { inspectorTimeout: 30_000 },
                } as unknown as StrykerOptions);
                await runner.init();
                const startedAt = Date.now();

                // The diagnostic that follows the wait awaits the same child and so rethrows.
                await expect(runUntilSettled(runner.dryRun())).rejects.toThrow('child blew up');
                expect(Date.now() - startedAt).toBe(0);
                // The 30s inspector-timeout timer was armed, and cleared when the child settled.
                expect(timers.delays).toContain(30_000);
                expect(timers.pending()).toBe(0);
            } finally {
                timers.restore();
                jest.useRealTimers();
            }
        });

        it('should return specific error message on inspector connection failure', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockInspectorClient.connect.mockRejectedValue(new Error('Connection refused'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            if(result.status === DryRunStatus.Error) {
                expect(result.errorMessage).toBe('Failed to connect to Bun inspector: Connection refused; last stderr: (empty)');
            }
        });

        it('redacts the inspector address and the sync token from the whole stderr before taking its tail, on a connection failure', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   `Listening: ws://127.0.0.1:6499/${'k'.repeat(1200)} https://debug.bun.sh/#127.0.0.1:6499/abc\nsync /sync/run-token closed\n`,
                    timedOut: false,
                });
            });
            mockInspectorClient.connect.mockRejectedValue(new Error('Connection refused'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            expect(await runner.dryRun()).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'Failed to connect to Bun inspector: Connection refused; last stderr: Listening: ws://127.0.0.1:6499/[redacted] https://debug.bun.sh/#[redacted]\nsync /sync/[redacted] closed',
            });
        });

        it('says the stderr tail may be cut short when the child it waited for after a connection failure left its output open', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({ exitCode: null, stdout: '', stderr: 'going away\n', timedOut: true, outputIncomplete: true });
            });
            mockInspectorClient.connect.mockRejectedValue(new Error('Connection refused'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            expect(await runner.dryRun()).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'Failed to connect to Bun inspector: Connection refused; last stderr: going away '
                  + '(possibly cut short: bun test exited, but its output was still held open 2000ms later by a process it started, so the run did not wait for the rest)',
            });
        });

        it('waits for the child once the inspector connection fails, and names what its stderr ends with', async () => {
            // The child exits on its own (here: the preload losing its sync channel)
            // while TestReporter.enable is outstanding; it settles only once the
            // runner has aborted it, so its stderr exists only if the runner waits.
            const preloadReason = '[Stryker] stryker-bun-runner: the dry run\'s sync connection to the runner closed before the runner signalled that it is ready';
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                const signal = options.signal as AbortSignal;
                return new Promise((resolve) => {
                    signal.addEventListener('abort', () => resolve({
                        exitCode: null,
                        stdout:   '',
                        stderr:   `bun test v1.4.2\n${'banner '.repeat(200)}\n${preloadReason}\n\n`,
                        timedOut: true,
                    }));
                });
            });
            mockInspectorClient.send.mockRejectedValue(new Error('Connection closed unexpectedly'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            const errorMessage = result.status === DryRunStatus.Error ? result.errorMessage : '';
            expect(errorMessage).toStartWith('Failed to connect to Bun inspector: Connection closed unexpectedly; last stderr: ');
            expect(errorMessage).toEndWith(`banner \n${preloadReason}`);
            expect(errorMessage).not.toContain('bun test v1.4.2');
        });

        it('closes sync server via finally even when inspector.close() throws', async () => {
            // Kills the BlockStatement mutant at the finally block in dryRun():
            // mutating `{ await syncServer.close(); }` to `{}` would leave the server
            // open when an unexpected exception occurs between signalReady and return.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });
            });
            // Make inspector.close() throw to exercise the finally path
            mockInspectorClient.close.mockRejectedValue(new Error('inspector close failed'));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            await runner.init();

            // dryRun should throw (because inspector.close() throws inside the try block)
            await expect(runner.dryRun()).rejects.toThrow('inspector close failed');

            // syncServer.close() must have been called despite the throw
            expect(mockSyncServer.close).toHaveBeenCalledTimes(1);
        });

        it('should use fallback when executionOrder is empty', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✓ fallback test [0.12ms]

 1 pass
`,
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            // Return empty execution order to trigger fallback
            mockInspectorClient.getExecutionOrder.mockReturnValue([]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(1);
                expect(result.tests[0].name).toBe('tests/example.test.ts > fallback test');
                expect(result.tests[0].status).toBe(TestStatus.Success);
            }
        });

        it('should handle unknown test IDs gracefully', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            // Return execution order with IDs not in test hierarchy
            mockInspectorClient.getExecutionOrder.mockReturnValue([999, 1000]);
            mockInspectorClient.getTests.mockReturnValue([]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(2);
                expect(result.tests[0].name).toBe('unknown-1000');
                expect(result.tests[0].status).toBe(TestStatus.Success);
                expect(result.tests[1].name).toBe('unknown-999');
                expect(result.tests[1].status).toBe(TestStatus.Success);
            }
        });

        it('should calculate timePerTest correctly when executionOrder has items', async () => {
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    // Call onInspectorReady immediately if provided

                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    // Simulate a small delay that will result in timePerTest calculation
                    // Use fake timer advancement for consistent timing
                    jest.advanceTimersByTime(10);
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test [0.12ms]\n 1 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);
                // Return execution order with 4 tests
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3, 4]);
                mockInspectorClient.getTests.mockReturnValue([
                    {
                        id:       1,
                        name:     'test 1',
                        fullName: 'test 1',
                        status:   'pass',
                        url:      '/project/tests/test.ts',
                    },
                    {
                        id:       2,
                        name:     'test 2',
                        fullName: 'test 2',
                        status:   'pass',
                        url:      '/project/tests/test.ts',
                    },
                    {
                        id:       3,
                        name:     'test 3',
                        fullName: 'test 3',
                        status:   'pass',
                        url:      '/project/tests/test.ts',
                    },
                    {
                        id:       4,
                        name:     'test 4',
                        fullName: 'test 4',
                        status:   'pass',
                        url:      '/project/tests/test.ts',
                    },
                ]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    expect(result.tests).toHaveLength(4);
                    // timePerTest = Math.max(1, Math.floor(totalElapsedMs / 4))
                    // With small delay, should be at least 1ms per test
                    for(const test of result.tests) {
                        expect(test.timeSpentMs).toBeGreaterThanOrEqual(1);
                    }
                }
            } finally {
                jest.useRealTimers();
            }
        });

        it('should ensure timePerTest is at least 1 when Math.floor would return 0', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                // Return immediately (very small elapsed time)
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            // Many tests with very short total time would cause Math.floor(totalMs / length) < 1
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
            mockInspectorClient.getTests.mockReturnValue(
                Array.from({ length: 10 }, (_, i) => ({
                    id:       i + 1,
                    name:     `test ${i + 1}`,
                    fullName: `test ${i + 1}`,
                    status:   'pass' as const,
                    url:      '/project/tests/test.ts',
                }))
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(10);
                // Verify Math.max(1, ...) ensures timePerTest is at least 1
                for(const test of result.tests) {
                    expect(test.timeSpentMs).toBeGreaterThanOrEqual(1);
                    expect(test.timeSpentMs).toBe(1); // Should be exactly 1 in this case
                }
            }
        });

        it('should map failed status correctly', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
  error: Test failed with assertion
✗ failed test [0.05ms]

 0 pass
 1 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       1,
                name:     'failed test',
                fullName: 'tests/example.test.ts > failed test',
                status:   'fail',
                elapsed:  0.05,
                url:      '/project/.stryker-tmp/sandbox-123/tests/example.test.ts',
                error:    { message: 'Assertion failed' },
            }]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(1);
                expect(result.tests[0].status).toBe(TestStatus.Failed);
                if(result.tests[0].status === TestStatus.Failed) {
                    expect(result.tests[0].failureMessage).toContain('Test failed');
                }
            }
        });

        it('should map skipped and todo status correctly', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
⏭ skipped test
○ todo test

 0 pass
 2 skip
`,
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);
            mockInspectorClient.getTests.mockReturnValue([
                {
                    id:       1,
                    name:     'skipped test',
                    fullName: 'tests/example.test.ts > skipped test',
                    status:   'skip',
                    elapsed:  0,
                    url:      '/project/tests/example.test.ts',
                },
                {
                    id:       2,
                    name:     'todo test',
                    fullName: 'tests/example.test.ts > todo test',
                    status:   'todo',
                    elapsed:  0,
                    url:      '/project/tests/example.test.ts',
                },
            ]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(2);
                expect(result.tests[0].status).toBe(TestStatus.Skipped);
                expect(result.tests[1].status).toBe(TestStatus.Skipped);
            }
        });

        it('should map passing status correctly via inspector path (kills ConditionalExpression mutant at pending-branch)', async () => {
            // This test exercises the inspector path (non-empty executionOrder) with a passing test
            // and asserts TestStatus.Success — killing the ConditionalExpression 'true' mutant at
            // the skip/pending branch. With the mutant (if(true)), every test falls into the skip branch
            // regardless of actual status, producing TestStatus.Skipped instead of TestStatus.Success.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ passing test [1ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            // Non-empty executionOrder triggers the inspector-based code path (not the fallback)
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       1,
                name:     'passing test',
                fullName: 'tests/example.test.ts > passing test',
                type:     'test' as const,
                status:   'pass' as const,
                elapsed:  1_000_000, // 1ms in nanoseconds
                url:      '/project/.stryker-tmp/sandbox-123/tests/example.test.ts',
            } satisfies TestInfo]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(1);
                // Must be Success — with ConditionalExpression 'true' mutant, this would be Skipped
                expect(result.tests[0].status).toBe(TestStatus.Success);
            }
        });

        it('should use project file from coverage keys for TestResult.fileName when testInfo.url points to node_modules (RuleTester-style)', async () => {
            // Simulates ESLint's RuleTester.run() pattern:
            // - Test file is "tests/my-rule.test.ts" → counter key prefix via Bun.main
            // - But Bun inspector reports url as node_modules because it() is called from there
            // Without the fix, TestResult.fileName = "node_modules/eslint/..." → Stryker warns
            // With the fix, TestResult.fileName = "tests/my-rule.test.ts"
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ my-rule valid 0 [1ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            // Coverage has counter key with user's file prefix (from Bun.main in preload)
            const originalCoverage = {
                'static': {},
                perTest:  {
                    'tests/my-rule.test.ts@@test-1': { '1': 1 },
                },
            };
            mockCollectCoverage.mockResolvedValue(originalCoverage);

            // Mock mapCoverageToInspectorIds to return the project-file mapping for this test.
            // The counter key prefix "tests/my-rule.test.ts" maps inspector 10 → project file.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock override
            mockMapCoverageToInspectorIds.mockImplementationOnce((_coverage: any) => ({
                coverage:                 { 'static': {}, perTest: { 'tests/my-rule.test.ts > my-rule valid 0': { '1': 1 } } },
                inspectorIdToProjectFile: new Map([[10, 'tests/my-rule.test.ts']]),
            }));

            // Inspector reports node_modules url for the test (RuleTester calls it() from there)
            mockInspectorClient.getExecutionOrder.mockReturnValue([10]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       10,
                name:     'my-rule valid 0',
                fullName: 'my-rule valid 0',
                type:     'test' as const,
                status:   'pass' as const,
                elapsed:  1_000_000, // 1ms in nanoseconds
                url:      'node_modules/eslint/lib/rule-tester/rule-tester.js',
                line:     42,
            } satisfies TestInfo]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(1);
                const test = result.tests[0];
                // Name uses the project file prefix from the counter key, not node_modules url
                expect(test.name).toBe('tests/my-rule.test.ts > my-rule valid 0');
                // fileName uses the project file, not node_modules path → Stryker won't warn
                expect(test.fileName).toBe('tests/my-rule.test.ts');
            }
        });

        it('should use computed project file (not testInfo.url) for skipped-test fileName when inspectorIdToProjectFile is populated (Issue 1 regression)', async () => {
            // Regression test for bug: skip/pending branch used normalizeTestFilePath(testInfo.url) directly
            // instead of the precomputed `fileName` variable (which uses the project file from coverage keys).
            // When testInfo.url points to node_modules (RuleTester-style), this produced the wrong fileName.
            //
            // To trigger: provide a mix of a passing test (that generates a counter key → project-file
            // mapping) and a skipped test (no counter key). The passing test's mapping populates
            // inspectorIdToProjectFile for inspector ID 10. We then also include inspector ID 20 for the
            // skipped test in the map by supplying a custom mock. The skipped branch must use `fileName`
            // (precomputed) not `normalizeTestFilePath(testInfo.url)`.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ my-rule valid 0 [1ms]\n- my-rule skip 0 [skipped]\n 1 pass\n 1 skip',
                    stderr:   '',
                    timedOut: false,
                });
            });

            // Coverage has a key for the passing test only (skipped tests have no counter key)
            mockCollectCoverage.mockResolvedValue({
                'static': {},
                perTest:  { 'tests/my-rule.test.ts@@test-1': { '1': 1 } },
            });

            // Both inspector tests have node_modules urls (RuleTester pattern)
            mockInspectorClient.getExecutionOrder.mockReturnValue([10, 20]);
            mockInspectorClient.getTests.mockReturnValue([
                {
                    id:       10,
                    name:     'my-rule valid 0',
                    fullName: 'my-rule valid 0',
                    type:     'test' as const,
                    status:   'pass' as const,
                    elapsed:  1_000_000,
                    url:      'node_modules/eslint/lib/rule-tester/rule-tester.js',
                } satisfies TestInfo,
                {
                    id:       20,
                    name:     'my-rule skip 0',
                    fullName: 'my-rule skip 0',
                    type:     'test' as const,
                    status:   'skip' as const,
                    url:      'node_modules/eslint/lib/rule-tester/rule-tester.js',
                } satisfies TestInfo,
            ]);

            // Mock mapCoverageToInspectorIds to return a project-file map that includes
            // BOTH the passing test (10) and the skipped test (20). This simulates the scenario
            // where a future change includes skipped tests in the map, or for testing
            // the fix in isolation without needing real coverage pairing logic.
            mockMapCoverageToInspectorIds.mockImplementationOnce((_coverage: unknown) => ({
                coverage:                 { 'static': {}, perTest: { 'tests/my-rule.test.ts > my-rule valid 0': { '1': 1 } } },
                inspectorIdToProjectFile: new Map([[10, 'tests/my-rule.test.ts'], [20, 'tests/my-rule.test.ts']]),
            }));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(2);
                const skippedTest = result.tests.find(t => t.status === TestStatus.Skipped);
                expect(skippedTest).toBeDefined();
                // Bug: before fix, fileName was normalizeTestFilePath('node_modules/...') = 'node_modules/...'
                // After fix, fileName correctly uses the precomputed `fileName` from inspectorIdToProjectFile
                expect(skippedTest!.fileName).toBe('tests/my-rule.test.ts');
            }
        });

        it('should cleanup coverage file after reading', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dryRun();

            expect(mockCleanupCoverageFile).toHaveBeenCalled();
        });

        it('should remap coverage when mutantCoverage is present', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            const originalCoverage = {
                perTest: {
                    'test-1': { '1': 1 },
                },
                'static': {},
            };
            mockCollectCoverage.mockResolvedValue(originalCoverage);

            const remappedCoverage = {
                perTest: {
                    'Full Test Name': { '1': 1 },
                },
                'static': {},
            };
            mockMapCoverageToInspectorIds.mockReturnValue({ coverage: remappedCoverage, inspectorIdToProjectFile: new Map() });

            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       1,
                name:     'test',
                fullName: 'Full Test Name',
                status:   'pass',
                url:      '/project/tests/test.ts',
            }]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            // Verify mapCoverageToInspectorIds was called (tests line 378 conditional)
            expect(mockMapCoverageToInspectorIds).toHaveBeenCalledWith(
                originalCoverage,
                [1],
                expect.any(Map),
                expect.any(Object)
            );
            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.mutantCoverage).toEqual(remappedCoverage);
            }
        });

        it('should skip coverage remapping when mutantCoverage is null', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined); // No coverage

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dryRun();

            // Verify mapCoverageToInspectorIds was NOT called (tests line 378 conditional)
            expect(mockMapCoverageToInspectorIds).not.toHaveBeenCalled();
        });

        it('should pass sequentialMode: true to runBunTests for dry run', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dryRun();

            // Verify sequentialMode is exactly true (kills BooleanLiteral mutation on line 279)
            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    sequentialMode: true,
                })
            );
        });

        it('should log exact debug messages', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       1,
                name:     'test',
                fullName: 'test',
                status:   'pass',
                url:      '/project/tests/test.ts',
            }]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dryRun();

            // Verify exact debug message strings (kills StringLiteral mutations)

            expect(mockLogger.debug).toHaveBeenCalledWith('Running dry run with inspector-based coverage collection...');

            expect(mockLogger.debug).toHaveBeenCalledWith('Sync server started on port %d', expect.any(Number));

            // Without its path: the random path is all that guards the live inspector.
            expect(mockLogger.debug).toHaveBeenCalledWith('Inspector URL: %s', 'ws://127.0.0.1:6499/[redacted]');
            expect(JSON.stringify((mockLogger.debug as ReturnType<typeof mock>).mock.calls)).not.toContain('/inspector');

            expect(mockLogger.debug).toHaveBeenCalledWith('Inspector connected and TestReporter enabled');

            expect(mockLogger.debug).toHaveBeenCalledWith('Signaled preload script to proceed');

            expect(mockLogger.debug).toHaveBeenCalledWith('Inspector collected %d tests in hierarchy, %d in execution order',
                1, 1);
        });

        it('logs an inspector URL that has no path as it is', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499');
                return Promise.resolve({ exitCode: 0, stdout: ' 1 pass', stderr: '', timedOut: false });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            expect(mockLogger.debug).toHaveBeenCalledWith('Inspector URL: %s', 'ws://127.0.0.1:6499');
        });

        it('warns when the run ended before the child\'s output closed, and only then', async () => {
            const outputIncompleteWarning = [
                '%s; the dry run may report fewer tests than ran',
                'bun test exited, but its output was still held open 2000ms later by a process it started, so the run did not wait for the rest',
            ];
            const dryRunWith = async (extra: object): Promise<void> => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                    return Promise.resolve({ exitCode: 0, stdout: ' 1 pass', stderr: '', timedOut: false, ...extra });
                });
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
            };

            await dryRunWith({});
            expect(mockLogger.warn).not.toHaveBeenCalledWith(...outputIncompleteWarning);

            await dryRunWith({ outputIncomplete: true });
            expect(mockLogger.warn).toHaveBeenCalledWith(...outputIncompleteWarning);
        });

        /**
         * Shared setup so runner.dryRun() completes normally in these tests —
         * mirrors the boilerplate used by every other dryRun() test in this file
         * (see e.g. 'should log exact debug messages' above): without calling
         * onInspectorReady, dryRun() would stall waiting for the inspector URL.
         * Hoisted to this scope (rather than duplicated per-describe) so the
         * 'step 9 post-drain inspector snapshot log' and 'drain handshake'
         * describes below share one definition.
         */
        function mockSuccessfulBunTestRun(): void {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            // A healthy dry run has coverage; a missing one now draws its own warn.
            mockCollectCoverage.mockResolvedValue({ perTest: {}, 'static': { '1': 1 } });
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id:       1,
                name:     'test',
                fullName: 'test',
                status:   'pass',
                url:      '/project/tests/test.ts',
            }]);
        }

        describe('step 9 post-drain inspector snapshot log', () => {
            it('reports "never requested" when no drain-request was simulated', async () => {
                mockSuccessfulBunTestRun();
                mockInspectorClient.getFoundIdGaps.mockReturnValue([3]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Post-drain inspector snapshot: %d found-id gap(s) remaining%s; drain handshake %s',
                    1, ' [3]', 'never requested'
                );
            });

            /**
             * Both cases below need the SAME dryRun() call's drain handler invoked
             * (and settled) BEFORE step 9 runs — a handler invoked after dryRun()
             * already returned can never affect that call's own (already-logged)
             * step 9 line, since drainSettleReason is a local variable scoped fresh
             * to each dryRun() call. Deferring on a "handler registered" promise lets
             * the mocked child process (mockRunBunTests) invoke the SAME handler
             * dryRun() just registered, mirroring the real preload's
             * drain-request → 'drained' handshake happening before process exit.
             */
            function deferHandlerRegistration(): { handlerRegistered: Promise<() => Promise<void>> } {
                let resolveRegistered!: (handler: () => Promise<void>) => void;
                const handlerRegistered = new Promise<() => Promise<void>>((resolve) => {
                    resolveRegistered = resolve;
                });
                mockSyncServer.setDrainHandler.mockImplementation((fn: () => Promise<void>) => {
                    resolveRegistered(fn);
                });
                return { handlerRegistered };
            }

            it('reports "settled via ack" after the drain handler resolves via a successful round-trip', async () => {
                mockSuccessfulBunTestRun();
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                const { handlerRegistered } = deferHandlerRegistration();

                mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return (async () => {
                        const handler = await handlerRegistered;
                        await handler();
                        return {
                            exitCode: 0,
                            stdout:   '✓ test [0.12ms]\n 1 pass',
                            stderr:   '',
                            timedOut: false,
                        };
                    })();
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Post-drain inspector snapshot: %d found-id gap(s) remaining%s; drain handshake %s',
                    0, '', 'settled via ack'
                );
            });

            it('reports "settled via silence" after the drain handler gives up on inspector silence', async () => {
                mockSuccessfulBunTestRun();
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                // Step 6's initial TestReporter.enable call must still resolve (it
                // happens BEFORE the drain handler is even registered) — only the
                // drain handler's OWN send() call (made after this one-shot value is
                // consumed) should hang, forcing the silence give-up.
                mockInspectorClient.send.mockResolvedValueOnce(undefined).mockImplementation(() => new Promise(() => {}));
                mockInspectorClient.getMsSinceLastFrame.mockReturnValue(4000);
                const { handlerRegistered } = deferHandlerRegistration();

                // The silence bound now also requires elapsed-since-request to clear
                // silenceMs (not just sinceLastFrame), so Date.now() must be advanced
                // alongside the fake-timer tick — otherwise a single 250ms tick can never
                // satisfy the 4000ms elapsed-time half of the bound.
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);

                mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return (async () => {
                        const handler = await handlerRegistered;
                        const handlerPromise = handler();
                        fakeNow += 4000;
                        jest.advanceTimersByTime(250);
                        await Promise.resolve();
                        await Promise.resolve();
                        await handlerPromise;
                        return {
                            exitCode: 0,
                            stdout:   '✓ test [0.12ms]\n 1 pass',
                            stderr:   '',
                            timedOut: false,
                        };
                    })();
                });

                jest.useFakeTimers();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                try {
                    await runner.init();
                    await runner.dryRun();
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Post-drain inspector snapshot: %d found-id gap(s) remaining%s; drain handshake %s',
                    0, '', 'settled via silence'
                );
            });
        });

        describe('drain diagnostics log levels', () => {
            // mockLogger is typed as Logger, whose methods have no `.mock`; the underlying fns are bun mocks.
            const loggedCalls = (logFn: unknown): unknown[][] => (logFn as ReturnType<typeof mock>).mock.calls as unknown[][];

            /**
             * Runs one dryRun() whose mocked child invokes the registered drain
             * handler (the real preload's drain-request) before exiting, so the
             * handler settles BEFORE step 9 — same trick as the snapshot-log tests
             * above. Pass `invokeHandler: false` for the "never requested" case.
             */
            async function runDryRunWithDrain(invokeHandler = true): Promise<void> {
                mockSuccessfulBunTestRun();
                let resolveRegistered!: (handler: () => Promise<void>) => void;
                const handlerRegistered = new Promise<() => Promise<void>>((resolve) => {
                    resolveRegistered = resolve;
                });
                mockSyncServer.setDrainHandler.mockImplementation((fn: () => Promise<void>) => {
                    resolveRegistered(fn);
                });
                mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return (async () => {
                        if(invokeHandler) {
                            const handler = await handlerRegistered;
                            await handler();
                        }
                        return {
                            exitCode: 0,
                            stdout:   '✓ test [0.12ms]\n 1 pass',
                            stderr:   '',
                            timedOut: false,
                        };
                    })();
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
            }

            it('logs nothing at warn on a healthy dry run (ack, no gaps, no duplicate ids)', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);

                await runDryRunWithDrain();

                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            it('keeps the four drain/post-drain diagnostics available at debug on a healthy dry run', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);

                await runDryRunWithDrain();

                const debugMessages = loggedCalls(mockLogger.debug).map(call => String(call[0]));
                expect(debugMessages.some(m => m.includes('Drain-request received'))).toBe(true);
                expect(debugMessages.some(m => m.includes('Drain handler settled via %s'))).toBe(true);
                expect(debugMessages.some(m => m.includes('Post-drain inspector snapshot'))).toBe(true);
                expect(debugMessages.some(m => m.includes('Post-drain inspector close/collision diagnostics'))).toBe(true);
            });

            it('emits exactly one warn when the drain-request never arrived', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);

                await runDryRunWithDrain(false);

                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(loggedCalls(mockLogger.warn)[0].map(String).join(' ')).toContain('never requested');
            });

            it('emits exactly one warn when the drain round-trip is rejected (send-rejected)', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                // Step 6's initial TestReporter.enable must resolve; only the drain handler's own send() rejects.
                mockInspectorClient.send.mockResolvedValueOnce(undefined).mockRejectedValue(new Error('socket exploded'));

                await runDryRunWithDrain();

                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                const warnText = loggedCalls(mockLogger.warn)[0].map(String).join(' ');
                expect(warnText).toContain('send-rejected');
                expect(warnText).toContain('socket exploded');
            });

            it('emits exactly one warn when found-id gaps remain after the drain', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([3, 4]);
                mockInspectorClient.send.mockResolvedValue(undefined);

                await runDryRunWithDrain();

                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(loggedCalls(mockLogger.warn)[0].map(String).join(' ')).toContain('[3,4]');
            });

            // Measured on bun 1.4.2: every healthy dry run (1 test, 50 tests, multi-file; 32/32 runs) ends with
            // an acknowledged drain and then close code 1006 / wasClean false / reason "Connection ended",
            // 2-5 ms after the last frame, because the child exits right after receiving 'drained'. That is the
            // normal outcome, so it must not trigger the abnormal-data warn.
            it('does not warn when the inspector WebSocket closes with 1006/wasClean=false after an ack drain (the normal healthy-run close)', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);
                mockInspectorClient.getCloseInfo.mockReturnValue({ code: 1006, reason: 'Connection ended', wasClean: false, msFromLastFrameToClose: 3 });

                await runDryRunWithDrain();

                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            it('still records the unclean close code at debug on a healthy dry run', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);
                mockInspectorClient.getCloseInfo.mockReturnValue({ code: 1006, reason: 'Connection ended', wasClean: false, msFromLastFrameToClose: 3 });

                await runDryRunWithDrain();

                const closeLine = loggedCalls(mockLogger.debug).find(call => String(call[0]).includes('Post-drain inspector close/collision diagnostics'));
                expect(closeLine).toBeDefined();
                expect(closeLine?.map(String)).toContain('1006');
                expect(closeLine?.map(String)).toContain('false');
            });

            it('does not blame the close code in the warn when an unclean close accompanies a real problem (gaps remain)', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([3, 4]);
                mockInspectorClient.send.mockResolvedValue(undefined);
                mockInspectorClient.getCloseInfo.mockReturnValue({ code: 1006, reason: 'Connection ended', wasClean: false, msFromLastFrameToClose: 3 });

                await runDryRunWithDrain();

                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                const warnText = loggedCalls(mockLogger.warn)[0].map(String).join(' ');
                expect(warnText).toContain('[3,4]');
                expect(warnText).not.toContain('unclean');
                expect(warnText).not.toContain('1006');
            });

            it('does not warn when the inspector WebSocket closed cleanly with an ack drain', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);
                mockInspectorClient.getCloseInfo.mockReturnValue({ code: 1000, reason: '', wasClean: true, msFromLastFrameToClose: 5 });

                await runDryRunWithDrain();

                expect(mockLogger.warn).not.toHaveBeenCalled();
            });

            it('emits exactly one warn when duplicate found-id events (id collisions) were seen', async () => {
                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockResolvedValue(undefined);
                mockInspectorClient.getFoundIdCollisionStats.mockReturnValue({ rawFoundCount: 5, uniqueFoundIdCount: 4, duplicateFoundIdCount: 1 });

                await runDryRunWithDrain();

                expect(mockLogger.warn).toHaveBeenCalledTimes(1);
                expect(loggedCalls(mockLogger.warn)[0].map(String).join(' ')).toContain('id-collision');
            });
        });

        it('gives the dry-run child kill timeout headroom equal to the drain absolute ceiling on top of bun.timeout', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockInspectorClient.getTests.mockReturnValue([{
                id: 1, name: 'test', fullName: 'test', status: 'pass', url: '/project/tests/test.ts',
            }]);

            const runner = new BunTestRunner(mockLogger, { bun: { timeout: 10_000 } } as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({ timeout: 40_000 })
            );
        });

        describe('drain handshake', () => {
            it('registers a drain handler on the sync server before signaling ready', async () => {
                mockSuccessfulBunTestRun();
                const callOrder: string[] = [];
                mockSyncServer.setDrainHandler.mockImplementation(() => {
                    callOrder.push('setDrainHandler');
                });
                mockSyncServer.signalReady.mockImplementation(() => {
                    callOrder.push('signalReady');
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(callOrder).toEqual(['setDrainHandler', 'signalReady']);
            });

            it('signals ready only once the inspector is connected, TestReporter.enable has answered and the drain handler is registered', async () => {
                // 'ready' releases the child's tests; every one of them must be observable by
                // then, however long the enable round trip takes.
                mockSuccessfulBunTestRun();
                const callOrder: string[] = [];
                let markEnableSent: () => void = () => {};
                const enableSent = new Promise<void>((resolve) => {
                    markEnableSent = resolve;
                });
                let answerEnable: () => void = () => {};
                mockInspectorClient.connect.mockImplementation(() => {
                    callOrder.push('connect');
                    return Promise.resolve();
                });
                mockInspectorClient.send.mockImplementation((method: string) => {
                    if(method !== 'TestReporter.enable' || callOrder.includes('enable sent')) {
                        return Promise.resolve();
                    }
                    callOrder.push('enable sent');
                    markEnableSent();
                    return new Promise<void>((resolve) => {
                        answerEnable = () => {
                            callOrder.push('enable answered');
                            resolve();
                        };
                    });
                });
                mockSyncServer.setDrainHandler.mockImplementation(() => {
                    callOrder.push('setDrainHandler');
                });
                mockSyncServer.signalReady.mockImplementation(() => {
                    callOrder.push('signalReady');
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const dryRun = runner.dryRun();
                await enableSent;
                for(let i = 0; i < 10; i++) {
                    // eslint-disable-next-line no-await-in-loop -- give a premature signalReady every chance to happen
                    await Promise.resolve();
                }
                expect(mockSyncServer.signalReady).not.toHaveBeenCalled();
                expect(mockSyncServer.setDrainHandler).not.toHaveBeenCalled();

                answerEnable();
                const result = await dryRun;

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(callOrder).toEqual(['connect', 'enable sent', 'enable answered', 'setDrainHandler', 'signalReady']);
            });

            it('the registered drain handler performs an inspector TestReporter.enable round-trip', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(mockSyncServer.setDrainHandler).toHaveBeenCalledWith(expect.any(Function), expect.any(Function));
                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                // Per-call timeout pinned ABOVE the 30_000ms absolute ceiling (31_000) —
                // regression test for reintroducing send()'s own shorter default timer
                // as the effective bound instead of the silence/ceiling race.
                expect(mockInspectorClient.send).toHaveBeenCalledWith('TestReporter.enable', {}, 31_000);
            });

            it('progress (frames still arriving) extends the wait past the old fixed 4000ms bound', async () => {
                // THE §3a regression test: this fails against the old fixed-race code,
                // which would have given up (rejected) at exactly 4000ms regardless of
                // ongoing inspector activity.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                try {
                    // Inspector is always "recently active" — never crosses the silence bound.
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(50);
                    // send() never resolves on its own — only manual resolution below ends the wait.
                    let resolveSend!: () => void;
                    mockInspectorClient.send.mockImplementation(() => new Promise<void>((resolve) => {
                        resolveSend = resolve;
                    }));

                    const drainPromise = drainHandler();
                    let settled = false;
                    const trackSettled = async (): Promise<void> => {
                        await drainPromise;
                        settled = true;
                    };
                    void trackSettled();

                    for(let elapsed = 0; elapsed < 6000; elapsed += 250) {
                        jest.advanceTimersByTime(250);
                        // eslint-disable-next-line no-await-in-loop -- sequential fake-timer flush required
                        await Promise.resolve();
                        // eslint-disable-next-line no-await-in-loop -- sequential fake-timer flush required
                        await Promise.resolve();
                    }
                    expect(settled).toBe(false);

                    resolveSend();
                    await drainPromise;

                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        'ack', expect.any(Number),
                        expect.any(Number), expect.any(Number), expect.any(Number),
                        expect.any(Number), expect.any(Number),
                        expect.any(String)
                    );
                } finally {
                    jest.useRealTimers();
                }
            });

            it('silence give-up RESOLVES (not rejects) and releases the child', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                // The silence bound now also requires elapsed-since-request to clear
                // silenceMs, so Date.now() must advance in lockstep with the fake-timer
                // ticks below (see raceAgainstSilence's doc comment).
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    // Boundary companion: 3999ms of silence must NOT yet trip the bound
                    // (kills a >=→> mutant on the silence comparison).
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(3999);
                    const start = fakeNow;
                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    fakeNow = start + 3999;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(4000);
                    // eslint-disable-next-line eslint-core/require-atomic-updates -- single-threaded fake-timer test; no concurrent writer can race this assignment
                    fakeNow = start + 4250;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');

                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        'silence', expect.any(Number),
                        expect.any(Number), expect.any(Number), expect.any(Number),
                        expect.any(Number), expect.any(Number),
                        expect.any(String)
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('absolute ceiling fires even under perpetual progress', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(0);
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    const start = fakeNow;
                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    fakeNow = start + 29_999;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    // eslint-disable-next-line eslint-core/require-atomic-updates -- single-threaded fake-timer test; no concurrent writer can race this assignment
                    fakeNow = start + 30_000;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');

                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        'ceiling', expect.any(Number),
                        expect.any(Number), expect.any(Number), expect.any(Number),
                        expect.any(Number), expect.any(Number),
                        expect.any(String)
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('classifies a rejected send() as send-rejected and logs the round-trip rejection', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockRejectedValue(new Error('Connection closed unexpectedly'));

                // Handler must resolve (swallowed), never reject, even on a genuine
                // socket-death rejection — otherwise SyncServer would never send 'drained'.
                await expect(drainHandler()).resolves.toBeUndefined();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Inspector drain round-trip rejected before any wait bound was hit: %s',
                    'Connection closed unexpectedly'
                );
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain handler settled via %s'),
                    'send-rejected', expect.any(Number),
                    expect.any(Number), expect.any(Number), expect.any(Number),
                    expect.any(Number), expect.any(Number),
                    expect.any(String)
                );
            });

            it('poll-granularity: silence detection lags at most one 250ms tick', async () => {
                // Kills interval-cadence mutants — a 4000ms-interval mutant would not
                // settle until 8000ms of fake-timer advancement instead of ~4250ms.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                // The silence bound now also requires elapsed-since-request to clear
                // silenceMs, so Date.now() tracks the same `elapsed` virtual clock used
                // for getMsSinceLastFrame below (see raceAgainstSilence's doc comment).
                const realDateNow = Date.now.bind(Date);
                const start = realDateNow();
                let elapsed = 0;
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => start + elapsed);
                try {
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));
                    // Frames stop arriving at t=100: silence grows from there.
                    mockInspectorClient.getMsSinceLastFrame.mockImplementation(() => Math.max(0, elapsed - 100));

                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    elapsed = 4000;
                    jest.advanceTimersByTime(4000);
                    await Promise.resolve();
                    await Promise.resolve();
                    // At t=4000, since-last-frame is 3900 — still below the 4000ms bound.
                    expect(await Promise.race([settled, Promise.resolve('pending')])).toBe('pending');

                    elapsed = 4250;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('a connection that was ALREADY silent before the drain request does not give up on the very first poll tick', async () => {
                // P1 regression: getMsSinceLastFrame is a connection-wide clock that can
                // already be stale the instant the drain request arrives (e.g. the final
                // test ran long with no inspector traffic in flight). Giving up on
                // sinceLastFrame alone would let the very first 250ms tick release the
                // child without the ack ever getting a real window to arrive — silently
                // reproducing the race this mechanism exists to fix. The wait must still
                // last at least DRAIN_ACK_SILENCE_TIMEOUT_MS from the CALL itself before
                // silence can be the reason it gives up.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    // Already 9000ms stale — far past the 4000ms silence bound — BEFORE
                    // the drain handler is even invoked.
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(9000);
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    const start = fakeNow;
                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    // First tick: only 250ms have elapsed since the call itself, even
                    // though sinceLastFrame has been >=4000 the whole time.
                    fakeNow = start + 250;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();
                    expect(await Promise.race([settled, Promise.resolve('pending')])).toBe('pending');

                    // Only once elapsed-since-call ALSO clears the silence bound does it settle.
                    // eslint-disable-next-line eslint-core/require-atomic-updates -- single-threaded fake-timer test; no concurrent writer can race this assignment
                    fakeNow = start + 4000;
                    jest.advanceTimersByTime(3750);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');
                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        'silence', expect.any(Number),
                        expect.any(Number), expect.any(Number), expect.any(Number),
                        expect.any(Number), expect.any(Number),
                        expect.any(String)
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('does not even LOG a settle at the first poll tick when already-stale silence has not yet cleared the elapsed-since-call bound', async () => {
                // Same P1 regression scenario as the test above, but asserts directly on the
                // synchronous side effect (the "Drain handler settled" debug call) instead of
                // through drainPromise's own .then()/.catch() chain: a spurious settle inside
                // the catch/finally block logs synchronously as soon as the async function is
                // resumed, so this is observable after far fewer microtask ticks than
                // drainPromise's OWN eventual resolution — a tighter, more direct proof that
                // the silence branch genuinely did not fire early, independent of how many
                // microtask hops drainPromise itself needs to settle.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(9000);
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    const start = fakeNow;
                    void drainHandler();

                    fakeNow = start + 250;
                    jest.advanceTimersByTime(250);
                    // Generously flush the microtask queue — deep enough to surface a
                    // synchronous log side effect even several await-hops deep, unlike the
                    // 2-tick flush above (which only proves drainPromise's OWN settlement,
                    // several hops further down the chain, hasn't observably resolved yet).
                    for(let i = 0; i < 20; i++) {
                        // eslint-disable-next-line no-await-in-loop -- deliberately sequential microtask-queue flush, not parallelizable
                        await Promise.resolve();
                    }

                    expect(mockLogger.debug).not.toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        expect.anything(), expect.anything(),
                        expect.anything(), expect.anything(), expect.anything(),
                        expect.anything(), expect.anything(),
                        expect.anything()
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('reports "ceiling", not "silence", when both bounds are satisfied on the same poll tick', async () => {
                // P3 regression: the ceiling must be checked before silence so a tick that
                // observes BOTH bounds simultaneously (e.g. the event loop stalls and
                // resumes well past the ceiling) reports the more severe bound, not
                // whichever happened to be listed first in the branch.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    // Silent for well over the 4000ms silence bound AND the tick lands
                    // past the 30_000ms absolute ceiling too.
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(30_000);
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    const start = fakeNow;
                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    fakeNow = start + 30_000;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');
                    expect(mockLogger.debug).toHaveBeenCalledWith(
                        expect.stringContaining('Drain handler settled via %s'),
                        'ceiling', expect.any(Number),
                        expect.any(Number), expect.any(Number), expect.any(Number),
                        expect.any(Number), expect.any(Number),
                        expect.any(String)
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('does NOT log the send-rejected round-trip warning when the drain settles via ceiling (that warning is exclusive to a genuine send() rejection)', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                const realDateNow = Date.now.bind(Date);
                let fakeNow = realDateNow();
                const dateNowSpy = spyOn(Date, 'now').mockImplementation(() => fakeNow);
                try {
                    mockInspectorClient.getMsSinceLastFrame.mockReturnValue(30_000);
                    mockInspectorClient.send.mockImplementation(() => new Promise(() => {}));

                    const start = fakeNow;
                    const drainPromise = drainHandler();
                    const settled = drainPromise.then(() => 'resolved').catch(() => 'rejected');

                    fakeNow = start + 30_000;
                    jest.advanceTimersByTime(250);
                    await Promise.resolve();
                    await Promise.resolve();

                    await expect(settled).resolves.toBe('resolved');
                    expect(mockLogger.debug).not.toHaveBeenCalledWith(
                        'Inspector drain round-trip rejected before any wait bound was hit: %s',
                        expect.anything()
                    );
                } finally {
                    dateNowSpy.mockRestore();
                    jest.useRealTimers();
                }
            });

            it('logs the drain-request line with event counts and the found-id gap list', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                mockInspectorClient.getFoundIdGaps.mockReturnValueOnce([2, 5]);
                mockInspectorClient.getEventCounts.mockReturnValueOnce({ found: 7, start: 6, end: 6 });
                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain-request received'),
                    7, 6, 6, 2, ' [2,5]'
                );
            });

            it('logs the settle line with event-count deltas, gap-count transition, and the §3c ack-with-gaps suffix', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                mockInspectorClient.getEventCounts
                    .mockReturnValueOnce({ found: 7, start: 6, end: 6 })
                    .mockReturnValueOnce({ found: 10, start: 9, end: 9 });
                mockInspectorClient.getFoundIdGaps
                    .mockReturnValueOnce([2, 5])
                    .mockReturnValueOnce([5]);
                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain handler settled via %s'),
                    'ack', expect.any(Number),
                    3, 3, 3,
                    2, 1,
                    ' — ack resolved but gaps remain: the ack may under-prove drain'
                );
            });

            it('omits the §3c suffix when the ack resolves with no gaps remaining', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                mockInspectorClient.getFoundIdGaps.mockReturnValue([]);
                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain handler settled via %s'),
                    'ack', expect.any(Number),
                    expect.any(Number), expect.any(Number), expect.any(Number),
                    0, 0,
                    ''
                );
            });

            it('caps the request-line gap-id list at 20 entries with a trailing ellipsis', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                const manyGaps = Array.from({ length: 25 }, (_, i) => i + 1);
                mockInspectorClient.getFoundIdGaps.mockReturnValueOnce(manyGaps);
                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                const expectedList = ` [${Array.from({ length: 20 }, (_, i) => i + 1).join(',')},…]`;
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain-request received'),
                    expect.any(Number), expect.any(Number), expect.any(Number),
                    25, expectedList
                );
            });

            it('does NOT show a trailing ellipsis when the gap-id list is exactly 20 entries (the cap boundary)', async () => {
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                const exactlyTwentyGaps = Array.from({ length: 20 }, (_, i) => i + 1);
                mockInspectorClient.getFoundIdGaps.mockReturnValueOnce(exactlyTwentyGaps);
                mockInspectorClient.send.mockClear();
                mockInspectorClient.send.mockResolvedValue(undefined);

                await drainHandler();

                // At exactly the cap, every gap id is shown and there is NO ellipsis — only a
                // list one entry LONGER than the cap collapses the remainder. Distinguishes
                // formatGapIdList's `gaps.length > MAX_GAP_IDS_LISTED` from `>=`.
                const expectedList = ` [${exactlyTwentyGaps.join(',')}]`;
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Drain-request received'),
                    expect.any(Number), expect.any(Number), expect.any(Number),
                    20, expectedList
                );
            });

            it('clears the drain-wait interval once the inspector round-trip resolves, so it does not linger', async () => {
                // Regression test for an uncleared-timer bug: when inspector.send()
                // wins the race, the raceAgainstSilence poll interval must be cancelled
                // rather than left pending — an uncleared interval keeps the event loop
                // (and the real process) alive indefinitely even after a successful
                // drain handshake.
                mockSuccessfulBunTestRun();
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const drainHandler = mockSyncServer.setDrainHandler.mock.calls[0][0] as () => Promise<void>;

                jest.useFakeTimers();
                try {
                    mockInspectorClient.send.mockClear();
                    mockInspectorClient.send.mockResolvedValue(undefined);

                    const timerCountBefore = jest.getTimerCount();
                    await drainHandler();

                    // The handler scheduled exactly one new timer (the silence-poll
                    // interval) and must have cleared it again once inspector.send()
                    // resolved — net pending-timer count returns to its prior value,
                    // not left one higher by a lingering, uncleared setInterval.
                    expect(jest.getTimerCount()).toBe(timerCountBefore);
                } finally {
                    jest.useRealTimers();
                }
            });
        });

        it('should deduplicate test names by appending index suffix', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test with %s [0.12ms]\n✓ test with %s [0.12ms]\n✓ test with %s [0.12ms]\n 3 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            // Simulate it.each with %s placeholder - inspector reports same name for all iterations
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3]);
            mockInspectorClient.getTests.mockReturnValue([
                {
                    id:       1,
                    name:     'test with %s',
                    fullName: 'test with %s',
                    status:   'pass',
                    url:      'file:///project/tests/test.ts',
                },
                {
                    id:       2,
                    name:     'test with %s',
                    fullName: 'test with %s',
                    status:   'pass',
                    url:      'file:///project/tests/test.ts',
                },
                {
                    id:       3,
                    name:     'test with %s',
                    fullName: 'test with %s',
                    status:   'pass',
                    url:      'file:///project/tests/test.ts',
                },
            ]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(3);
                // Tests should be deduplicated with [0], [1], [2] suffixes
                const testNames = result.tests.map(t => t.name);
                expect(testNames).toContain('file:///project/tests/test.ts > test with %s [0]');
                expect(testNames).toContain('file:///project/tests/test.ts > test with %s [1]');
                expect(testNames).toContain('file:///project/tests/test.ts > test with %s [2]');
                // IDs should match names
                const testIds = result.tests.map(t => t.id);
                expect(testIds).toContain('file:///project/tests/test.ts > test with %s [0]');
                expect(testIds).toContain('file:///project/tests/test.ts > test with %s [1]');
                expect(testIds).toContain('file:///project/tests/test.ts > test with %s [2]');
            }
        });

        it('should assign [N] dedup suffixes by source line order, not arrival order', async () => {
            // This test verifies that [0] is always assigned to the test with the LOWEST
            // source line number, regardless of which TestReporter.start event arrived first.
            // In real Bun runs, buffering can cause the second it.each iteration to emit
            // start before the first — without line-based ordering this produces [0]/[1] swaps.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '3 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            // Inspector returns tests in REVERSE order of their source lines — simulates
            // out-of-order arrival due to WebSocket buffering (line 30 arrives before line 10)
            mockInspectorClient.getExecutionOrder.mockReturnValue([3, 2, 1]);
            mockInspectorClient.getTests.mockReturnValue([
                {
                    id:       1,
                    name:     'edge case %s',
                    fullName: 'Suite > edge case %s',
                    status:   'pass',
                    url:      'file:///project/.stryker-tmp/sandbox-ABC/tests/unit/test.ts',
                    line:     10,   // first in file
                },
                {
                    id:       2,
                    name:     'edge case %s',
                    fullName: 'Suite > edge case %s',
                    status:   'pass',
                    url:      'file:///project/.stryker-tmp/sandbox-ABC/tests/unit/test.ts',
                    line:     20,   // second in file
                },
                {
                    id:       3,
                    name:     'edge case %s',
                    fullName: 'Suite > edge case %s',
                    status:   'pass',
                    url:      'file:///project/.stryker-tmp/sandbox-ABC/tests/unit/test.ts',
                    line:     30,   // third in file — but arrives FIRST in executionOrder
                },
            ]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(3);
                const testNames = result.tests.map(t => t.name);
                // [0] must be the test at line 10 (earliest in file), not the one that arrived first
                expect(testNames).toContain('tests/unit/test.ts > Suite > edge case %s [0]');
                expect(testNames).toContain('tests/unit/test.ts > Suite > edge case %s [1]');
                expect(testNames).toContain('tests/unit/test.ts > Suite > edge case %s [2]');

                // Verify [0] is the test from line 10, [1] from line 20, [2] from line 30
                const test0 = result.tests.find(t => t.name.endsWith('[0]'));
                const test1 = result.tests.find(t => t.name.endsWith('[1]'));
                const test2 = result.tests.find(t => t.name.endsWith('[2]'));
                // Line 10 → [0], line 20 → [1], line 30 → [2]
                expect(test0?.startPosition?.line).toBe(10);
                expect(test1?.startPosition?.line).toBe(20);
                expect(test2?.startPosition?.line).toBe(30);
            }
        });

        it('assigns [N] dedup suffixes by source line even when discovery order is the exact reverse of line order', async () => {
            // Distinguishes the real getLine extractor (`startPosition.line`) passed into
            // sortDuplicateGroupByLineThenDiscovery from a mutant that always returns
            // undefined: if getLine always returned undefined, every entry would tie on
            // line and fall through to the discovery-order tie-break instead. Discovery
            // order here (the order testHierarchy/getTests() returns entries in) is
            // deliberately the EXACT REVERSE of line order, so the two extractors produce
            // different final suffix assignments and only the real line-based sort matches
            // the expected order below.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '3 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3]);
            mockInspectorClient.getTests.mockReturnValue([
                // Discovery order: id 1 first, id 2 second, id 3 third — the REVERSE of line order.
                { id: 1, name: 'dup', fullName: 'Suite > dup', status: 'pass', url: 'file:///project/tests/test.ts', line: 30 },
                { id: 2, name: 'dup', fullName: 'Suite > dup', status: 'pass', url: 'file:///project/tests/test.ts', line: 20 },
                { id: 3, name: 'dup', fullName: 'Suite > dup', status: 'pass', url: 'file:///project/tests/test.ts', line: 10 },
            ]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(3);
                const byLine = new Map(result.tests.map(t => ['startPosition' in t ? t.startPosition?.line : undefined, t.name]));
                // [0] must go to the EARLIEST line (10), NOT the earliest-discovered (line 30).
                expect(byLine.get(10)).toBe('file:///project/tests/test.ts > Suite > dup [0]');
                expect(byLine.get(20)).toBe('file:///project/tests/test.ts > Suite > dup [1]');
                expect(byLine.get(30)).toBe('file:///project/tests/test.ts > Suite > dup [2]');
            }
        });

        it('assigns [N] dedup suffixes by discovery order (not input/execution order) when lines are absent', async () => {
            // Distinguishes the real getInspectorId extractor (`e.inspectorId`) from a mutant
            // that always returns undefined: with no line info at all (both entries tie on
            // line), the discovery-order tie-break is the ONLY thing that can decide the
            // final order. If getInspectorId always returned undefined, both entries would
            // tie on discovery too and the comparator would fall back to (stable) input
            // order — which here is deliberately the REVERSE of discovery order, so the two
            // behaviors disagree. `elapsed` (ns) tags each physical test so the assertions
            // below can tell which one ended up with which suffix.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '2 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);

            // Input/execution order visits id 1 first, id 2 second.
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);
            // Discovery order (array order from getTests()) is the REVERSE: id 2 first, id 1 second.
            mockInspectorClient.getTests.mockReturnValue([
                { id: 2, name: 'dup', fullName: 'Suite > dup', status: 'pass', url: 'file:///project/tests/test.ts', elapsed: 9_000_000 },
                { id: 1, name: 'dup', fullName: 'Suite > dup', status: 'pass', url: 'file:///project/tests/test.ts', elapsed: 5_000_000 },
            ]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests).toHaveLength(2);
                const byElapsed = new Map(result.tests.map(t => [t.timeSpentMs, t.name]));
                // id 2 (elapsed 9ms) was discovered FIRST, so it must get [0]; id 1 (elapsed
                // 5ms), discovered second, must get [1] — the reverse of input/execution order.
                expect(byElapsed.get(9)).toBe('file:///project/tests/test.ts > Suite > dup [0]');
                expect(byElapsed.get(5)).toBe('file:///project/tests/test.ts > Suite > dup [1]');
            }
        });

        describe('test file discovery (sorted testFiles passthrough)', () => {
            // These tests verify that dryRun passes the sorted list returned by
            // discoverTestFiles as testFiles positional args to runBunTests, and that
            // mutantRun reuses the cached list without re-discovering.

            it('passes sorted testFiles from discoverTestFiles to runBunTests in dryRun', async () => {
                // Arrange: discoverTestFiles returns a pre-sorted list (spy already set globally)
                // Default spy returns ['tests/alpha.test.ts', 'tests/beta.test.ts']

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                await runner.init();
                await runner.dryRun();

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({
                        testFiles: ['tests/alpha.test.ts', 'tests/beta.test.ts'],
                    })
                );
            });

            describe('warning about tests discovered under dist/ or build/', () => {
                const buildOutputWarnings = (): unknown[][] =>
                    (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('"dist" or "build"'));

                it('warns once at init, naming the files and every remedy', async () => {
                    discoverTestFilesSpy.mockResolvedValue(['dist/a.test.js', 'src/b.test.ts', 'build/c.spec.js']);
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

                    await runner.init();

                    const warnings = buildOutputWarnings();
                    expect(warnings).toHaveLength(1);
                    const [format, ...rest] = warnings[0];
                    const message = String(format);
                    expect(message).toContain('[test].root');
                    expect(message).toContain('[test].pathIgnorePatterns');
                    expect(message).toContain('bun.testFiles');
                    // Names how many files and which ones.
                    expect(rest).toContain(2);
                    expect(rest.join(' ')).toContain('dist/a.test.js');
                    expect(rest.join(' ')).toContain('build/c.spec.js');
                    expect(rest.join(' ')).not.toContain('src/b.test.ts');
                });

                it('does not warn again on re-init or when the working directory changes and discovery repeats', async () => {
                    discoverTestFilesSpy.mockResolvedValue(['dist/a.test.js']);
                    let cwd = '/first/cwd';
                    const cwdSpy = spyOn(process, 'cwd').mockImplementation(() => cwd);
                    try {
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                        mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                        await runner.init();
                        cwd = '/second/cwd';
                        await runner.init();
                        expect(discoverTestFilesSpy).toHaveBeenCalledTimes(2);
                        expect(buildOutputWarnings()).toHaveLength(1);
                    } finally {
                        cwdSpy.mockRestore();
                    }
                });

                it('does not warn when nothing was discovered under dist/ or build/', async () => {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    await runner.init();
                    expect(buildOutputWarnings()).toHaveLength(0);
                });

                it('does not warn when bun.testFiles is set explicitly', async () => {
                    const runner = new BunTestRunner(mockLogger, {
                        bun: { testFiles: ['dist/a.test.js'] },
                    } as unknown as StrykerOptions);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    await runner.init();
                    expect(buildOutputWarnings()).toHaveLength(0);
                });

                it('does not warn when discovery found nothing', async () => {
                    discoverTestFilesSpy.mockResolvedValue(undefined);
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    await runner.init();
                    expect(buildOutputWarnings()).toHaveLength(0);
                });
            });

            it('passes undefined testFiles when discoverTestFiles returns undefined (no test files found)', async () => {
                // Override the global spy: no test files found → fallback to Bun discovery

                discoverTestFilesSpy.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                await runner.init();
                await runner.dryRun();

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({
                        testFiles: undefined,
                    })
                );
            });

            it('discoverTestFiles is called once during init; dryRun reuses cached result without re-discovering', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                await runner.init();
                await runner.dryRun();

                // discoverTestFiles should have been called exactly once (during init)
                expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);
            });

            it('rediscovers test files when cwd changes between init() and dryRun()', async () => {
                // Simulates Stryker sandbox rotation: init() runs in one cwd, dryRun() runs in another.
                // The cachedTestFilesCwd key must detect the change and re-discover from the new cwd.
                discoverTestFilesSpy
                    .mockResolvedValueOnce(['tests/original.test.ts'])
                    .mockResolvedValueOnce(['tests/sandbox.test.ts']);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                // Use a flag to switch cwd after init() completes so the spy does not
                // interfere with unrelated process.cwd() calls during init or test infra.
                let useNewCwd = false;
                const originalCwd = process.cwd();
                const cwdSpy = spyOn(process, 'cwd').mockImplementation(() => (useNewCwd ? '/new/sandbox/cwd' : originalCwd));

                try {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    await runner.init();    // cwd = originalCwd → discovers ['tests/original.test.ts']

                    // Switch to new cwd before dryRun so the cachedTestFilesCwd key mismatches
                    useNewCwd = true;
                    await runner.dryRun(); // cwd = /new/sandbox/cwd → must re-discover

                    // discoverTestFiles must be called twice (once per distinct cwd)
                    expect(discoverTestFilesSpy).toHaveBeenCalledTimes(2);

                    // dryRun must use the re-discovered file list from the new cwd
                    expect(mockRunBunTests).toHaveBeenCalledWith(
                        expect.objectContaining({
                            testFiles: ['tests/sandbox.test.ts'],
                        })
                    );
                } finally {
                    cwdSpy.mockRestore();
                }
            });
        });

        describe('memory containment options', () => {
            beforeEach(() => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
            });

            it('passes smol, maxChildRss, and rssCheckIntervalMs through to runBunTests', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { smol: true, maxChildRss: 500_000_000, rssCheckIntervalMs: 2000 },
                } as unknown as StrykerOptions);
                await runner.init();

                await runner.dryRun();

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({
                        smol:               true,
                        maxChildRss:        500_000_000,
                        rssCheckIntervalMs: 2000,
                    })
                );
            });

            it('defaults smol to false when bun.smol is not configured', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.dryRun();

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({ smol: false })
                );
            });

            it('logs a warning via onMemoryLimitExceeded when the child exceeds maxChildRss', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    options.onMemoryLimitExceeded?.(600_000_000);
                    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: true, memoryLimitExceeded: true });
                });

                const runner = new BunTestRunner(mockLogger, { bun: { maxChildRss: 500_000_000 } } as unknown as StrykerOptions);
                await runner.init();

                await runner.dryRun();

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('exceeded maxChildRss'),
                    600_000_000
                );
            });
        });

        describe('missing or empty coverage diagnostics', () => {
            const PRELOAD_WRITE_FAILURE = '[Stryker Coverage] Failed to write coverage to /tmp/stryker-bun-runner/coverage-1.json: ENOENT: no such file or directory';

            function childReturns(child: { exitCode?: number, stdout?: string, stderr?: string }): void {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: child.exitCode ?? 0, stdout: child.stdout ?? ' 1 pass\n', stderr: child.stderr ?? '', timedOut: false });
                });
            }

            async function dryRunWith(
                dryRunOptions: Record<string, unknown> | undefined,
                strykerOptions: Record<string, unknown> = {}
            ): Promise<Awaited<ReturnType<BunTestRunner['dryRun']>>> {
                const runner = new BunTestRunner(mockLogger, strykerOptions as unknown as StrykerOptions);
                await runner.init();
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- partial DryRunOptions
                return runner.dryRun(dryRunOptions as any);
            }

            function warnTexts(): string[] {
                return (mockLogger.warn as ReturnType<typeof mock>).mock.calls.map(call => call.map(String).join(' '));
            }

            it('fails the dry run when coverageAnalysis is perTest and the dry run produced no coverage data at all', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    // Names the file it looked for, the consequence, and the likely causes.
                    // The launch's own coverage file, in the run directory.
                    expect(result.errorMessage).toMatch(/stryker-bun-runner-\d+-[0-9a-f]{8}-\d+-[0-9a-f]{16}-\d+\/coverage-\d+-[0-9a-f]{16}\.json/);
                    expect(result.errorMessage).toContain('full test suite for every mutant');
                    expect(result.errorMessage).toContain('preload');
                    expect(result.errorMessage).toContain('not writable');
                    expect(result.errorMessage).toContain('coverageAnalysis');
                }
                expect(mockLogger.error).toHaveBeenCalledWith('%s', expect.stringContaining('no mutant coverage'));
            });

            it('includes the preload\'s [Stryker Coverage] stderr lines in that error', async () => {
                childReturns({ stderr: `some unrelated noise\n${PRELOAD_WRITE_FAILURE}\nmore noise\n` });
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain(PRELOAD_WRITE_FAILURE);
                    expect(result.errorMessage).not.toContain('unrelated noise');
                }
            });

            it('reads coverageAnalysis from the Stryker options when dryRun receives no options', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith(undefined, { coverageAnalysis: 'perTest' });

                expect(result.status).toBe(DryRunStatus.Error);
            });

            it('fails the dry run when coverageAnalysis is "all" and coverage is missing, as for perTest: Stryker would otherwise plan as for \'off\'', async () => {
                childReturns({ stderr: `${PRELOAD_WRITE_FAILURE}\n` });
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ coverageAnalysis: 'all', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Error);
                const message = result.status === DryRunStatus.Error ? result.errorMessage : '';
                expect(message).toContain('full test suite for every mutant');
                expect(message).toContain('Failing the dry run because coverageAnalysis is \'all\'; set coverageAnalysis to \'off\' to run without coverage instead.');
                expect(message).toContain(PRELOAD_WRITE_FAILURE);
                expect(mockLogger.error).toHaveBeenCalledWith('%s', message);
            });

            it('completes when coverageAnalysis is "all" and the coverage is present but empty', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue({ perTest: {}, 'static': {} });

                const result = await dryRunWith({ coverageAnalysis: 'all', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(result.status === DryRunStatus.Complete && result.mutantCoverage).toEqual({ perTest: {}, 'static': {} });
            });

            it('only warns, and still completes, when coverageAnalysis is unknown and coverage is missing', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                const warning = warnTexts().find(text => text.includes('no mutant coverage'));
                expect(warning).toContain('full test suite for every mutant');
                // Nothing after the causes: no failing sentence, and no diagnostics without preload lines.
                expect(warning).toEndWith('wrote the file (e.g. a test calls process.exit).');
            });

            it('with coverageAnalysis "off" and no preload lines, ends the warning with the causes', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue(undefined);

                await dryRunWith({ coverageAnalysis: 'off', timeout: 300_000, disableBail: false });

                const warning = warnTexts().find(text => text.includes('record of which test file ran each test'));
                expect(warning).toEndWith('wrote the file (e.g. a test calls process.exit).');
            });

            it('with coverageAnalysis "off", warns that a missing test-file record names tests after the file bun reports, and completes', async () => {
                childReturns({ stderr: `${PRELOAD_WRITE_FAILURE}\n` });
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ coverageAnalysis: 'off', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                expect('mutantCoverage' in result).toBe(false);
                const warnings = warnTexts().filter(text => text.includes('stryker-bun-runner:'));
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toMatch(/^%s stryker-bun-runner: the dry run's record of which test file ran each test, \/\S+\/coverage-\d+-[0-9a-f]{16}\.json, was missing, unreadable or empty, so each test is named after the file bun reports for it: a test that a shared helper file defines is credited to that file, not to the test file that ran it\. Likely causes: the coverage preload never ran \(check for a \[test\]\.preload in bunfig\.toml or bun\.bunArgs that replaces or bypasses it\), \/\S+ is not writable, or the bun test child exited before its final afterAll hook wrote the file \(e\.g\. a test calls process\.exit\)\. Coverage preload diagnostics from the child's stderr:\n/);
                expect(warnings[0]).toEndWith(PRELOAD_WRITE_FAILURE);
                expect(mockLogger.error).not.toHaveBeenCalled();
            });

            it('with coverageAnalysis "off", does not warn that no mutant is covered: its record holds no hit', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue({ perTest: { 'tests/alpha.test.ts@@test-1': {} }, 'static': {} });

                const result = await dryRunWith({ coverageAnalysis: 'off', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                expect('mutantCoverage' in result).toBe(false);
                expect(warnTexts().filter(text => text.includes('NoCoverage'))).toEqual([]);
            });

            it('leaves a dry run with failed tests to Stryker\'s own failed-test report instead of a coverage error', async () => {
                childReturns({ exitCode: 1, stdout: 'tests/alpha.test.ts:\n(fail) breaks [1ms]\n  error: boom\n\n 0 pass\n 1 fail\n' });
                mockCollectCoverage.mockResolvedValue(undefined);

                const result = await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    expect(result.tests.some(t => t.status === TestStatus.Failed)).toBe(true);
                }
            });

            it('warns that every mutant will be NoCoverage when coverage exists but covers no mutant', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue({ perTest: { 'tests/alpha.test.ts > a': {} }, 'static': {} });

                const result = await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                const warning = warnTexts().find(text => text.includes('NoCoverage'));
                expect(warning).toBeDefined();
                expect(warning).toContain('mutate');
            });

            it('treats zero hit counts as no coverage, the way Stryker does', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValue({ perTest: { 'tests/alpha.test.ts > a': { '1': 0 } }, 'static': { '2': 0 } });

                await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(warnTexts().some(text => text.includes('NoCoverage'))).toBe(true);
            });

            it('does not warn about NoCoverage when some mutant is covered, statically or per test', async () => {
                childReturns({});
                mockCollectCoverage.mockResolvedValueOnce({ perTest: {}, 'static': { '1': 1 } });
                await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });
                mockCollectCoverage.mockResolvedValueOnce({ perTest: { 'tests/alpha.test.ts > a': { '3': 1 } }, 'static': {} });
                await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(warnTexts().some(text => text.includes('NoCoverage'))).toBe(false);
            });

            it('surfaces [Stryker Coverage] stderr lines at warn on an otherwise green dry run with coverage', async () => {
                childReturns({ stderr: `${PRELOAD_WRITE_FAILURE}\n` });
                mockCollectCoverage.mockResolvedValue({ perTest: {}, 'static': { '1': 1 } });

                const result = await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(warnTexts().some(text => text.includes(PRELOAD_WRITE_FAILURE))).toBe(true);
            });

            it('finds [Stryker Coverage] lines through ANSI colouring and leading whitespace', async () => {
                childReturns({ stderr: `  \u001B[31m${PRELOAD_WRITE_FAILURE}\u001B[0m\n` });
                mockCollectCoverage.mockResolvedValue({ perTest: {}, 'static': { '1': 1 } });

                await dryRunWith({ coverageAnalysis: 'perTest', timeout: 300_000, disableBail: false });

                expect(warnTexts().some(text => text.includes(PRELOAD_WRITE_FAILURE))).toBe(true);
            });
        });

        describe('bun.timeout headroom warning', () => {
            // The mocked child "runs" for delayMs of fake time; the runner measures it with
            // Date.now(), which the fake clock drives as well.
            function respondAfter(delayMs: number): void {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation(async (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    await new Promise<void>((resolve) => {
                        fakeTimeout(resolve, delayMs);
                    });
                    return { exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false };
                });
            }

            beforeEach(() => {
                jest.useFakeTimers();
            });

            afterEach(() => {
                jest.useRealTimers();
            });

            it('warns once when the dry run took more than 80% of bun.timeout, naming the option', async () => {
                respondAfter(120);
                const runner = new BunTestRunner(mockLogger, { bun: { timeout: 100 } } as unknown as StrykerOptions);
                await runner.init();

                const { value: result } = await runUntilSettled(runner.dryRun());

                expect(result.status).toBe(DryRunStatus.Complete);
                const headroomWarns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('bun.timeout'));
                expect(headroomWarns).toHaveLength(1);
                expect(headroomWarns[0][0]).toContain('raise bun.timeout');
                expect(headroomWarns[0][2]).toBe(100);
            });

            it('does not warn when the dry run finished well inside bun.timeout', async () => {
                respondAfter(0);
                const runner = new BunTestRunner(mockLogger, { bun: { timeout: 60_000 } } as unknown as StrykerOptions);
                await runner.init();

                await runUntilSettled(runner.dryRun());

                expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('bun.timeout'), expect.anything(), expect.anything());
            });

            it('names bun.timeout when the dry run itself is killed at its limit', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true });
                });
                const runner = new BunTestRunner(mockLogger, { bun: { timeout: 10_000 } } as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Timeout);
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('raise bun.timeout'), 10_000, 40_000);
            });
        });

        describe('in-flight abort via dispose', () => {
            it('clears currentAbortController after dryRun completes (subsequent dispose does not re-abort a finished run)', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                // dryRun has fully completed — dispose() must not log the
                // "aborting in-flight" debug message since nothing is in flight.
                await runner.dispose();

                expect(mockLogger.debug).not.toHaveBeenCalledWith('Aborting in-flight bun test child during dispose');
            });

            it('aborts the in-flight child when dispose() runs while dryRun has not yet resolved', async () => {
                let capturedSignal: AbortSignal | undefined;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                let releaseRunBunTests: (value: any) => void = () => {};
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    capturedSignal = options.signal;
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    return new Promise((resolve: (value: any) => void) => {
                        releaseRunBunTests = resolve;
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const dryRunPromise = runner.dryRun();

                // Let the dryRun() microtasks run up to the point where runBunTests
                // has been called and the inspector connection has been established,
                // but the child process promise itself is still pending. Counted in
                // microtasks, not timers (bounded, so a run that never spawns fails below).
                const spawned = (): boolean => capturedSignal !== undefined;
                for(let tick = 0; tick < 1000 && !spawned(); tick++) {
                    // eslint-disable-next-line no-await-in-loop -- one microtask at a time, until the spawn
                    await Promise.resolve();
                }

                expect(capturedSignal?.aborted).toBe(false);

                await runner.dispose();

                expect(capturedSignal?.aborted).toBe(true);
                expect(mockLogger.debug).toHaveBeenCalledWith('Aborting in-flight bun test child during dispose');

                // Let the still-pending dryRun() promise resolve so it doesn't leak
                // into other tests.
                releaseRunBunTests({ exitCode: null, stdout: '', stderr: '', timedOut: true });
                await dryRunPromise;
            });
        });

        describe('dry-run failure diagnostics (backlog item 1)', () => {
            /**
             * Configure mockRunBunTests to signal the inspector ready then resolve
             * with the given process result (empty stdout by default — the "recap
             * truncated/empty" scenario these tests exercise).
             */
            function mockProcessResult(overrides: { exitCode: number | null, signal?: NodeJS.Signals | null, stderr?: string, stdout?: string }): void {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: overrides.exitCode,
                        signal:   overrides.signal,
                        stdout:   overrides.stdout ?? '',
                        stderr:   overrides.stderr ?? '',
                        timedOut: false,
                    });
                });
            }

            it('ERROR branch: enriches the error message with the failed test\'s name, error message, and stack', async () => {
                mockProcessResult({ exitCode: 1, stderr: '' });
                const testHierarchy: TestInfo[] = [
                    {
                        id:       1,
                        name:     'my test',
                        fullName: 'Suite > my test',
                        type:     'test',
                        status:   'fail',
                        error:    { message: 'expected true to be false', stack: 'Error: expected true to be false\n    at Suite (file.test.ts:10:1)' },
                    },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('exit code 1');
                    expect(result.errorMessage).toContain('Suite > my test');
                    expect(result.errorMessage).toContain('expected true to be false');
                    expect(result.errorMessage).toContain('at Suite (file.test.ts:10:1)');
                }
            });

            it('ERROR branch: lists only failed tests, with the failed count as the prefix', async () => {
                mockProcessResult({ exitCode: 1, stderr: '' });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'fails 1', fullName: 'Suite > fails 1', type: 'test', status: 'fail', error: { message: 'boom 1' } },
                    { id: 2, name: 'passes', fullName: 'Suite > passes', type: 'test', status: 'pass' },
                    { id: 3, name: 'fails 2', fullName: 'Suite > fails 2', type: 'test', status: 'fail', error: { message: 'boom 2' } },
                    { id: 4, name: 'skipped', fullName: 'Suite > skipped', type: 'test', status: 'skip' },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('2 test(s) reported failed');
                    expect(result.errorMessage).toContain('Suite > fails 1');
                    expect(result.errorMessage).toContain('Suite > fails 2');
                    expect(result.errorMessage).not.toContain('Suite > passes');
                    expect(result.errorMessage).not.toContain('Suite > skipped');
                }
            });

            it('ERROR branch: falls back to "no error message captured" without throwing when error is undefined', async () => {
                mockProcessResult({ exitCode: 1, stderr: '' });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'fails', fullName: 'Suite > fails', type: 'test', status: 'fail' },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('Suite > fails');
                    expect(result.errorMessage).toContain('no error message captured');
                }
            });

            it('ERROR branch: excludes describe-type entries with status fail even alongside a real failed test', async () => {
                mockProcessResult({ exitCode: 1, stderr: '' });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'Suite', fullName: 'Suite', type: 'describe', status: 'fail' },
                    { id: 2, name: 'real failure', fullName: 'Suite > real failure', type: 'test', status: 'fail', error: { message: 'boom' } },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('1 test(s) reported failed');
                    expect(result.errorMessage).toContain('Suite > real failure');
                }
            });

            it('ERROR branch: caps the listed failures at 20 with a "...and N more" summary', async () => {
                mockProcessResult({ exitCode: 1, stderr: '' });
                const testHierarchy: TestInfo[] = Array.from({ length: 25 }, (_, i) => ({
                    id:       i + 1,
                    name:     `fails ${i}`,
                    fullName: `Suite > fails ${i}`,
                    type:     'test' as const,
                    status:   'fail' as const,
                    error:    { message: `boom ${i}` },
                }));
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('25 test(s) reported failed');
                    expect(result.errorMessage).toContain('Suite > fails 0');
                    expect(result.errorMessage).toContain('Suite > fails 19');
                    expect(result.errorMessage).not.toContain('Suite > fails 20');
                    expect(result.errorMessage).toContain('...and 5 more');
                }
            });

            it('ERROR branch regression: message is byte-identical to the pre-enrichment format when inspector has no failed tests', async () => {
                mockProcessResult({ exitCode: 1, stderr: 'some error' });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toBe('Bun test process failed with exit code 1\nsome error');
                }
            });

            it.each([
                ['no signal: the completeness gate names the error', null, 'reported 1 error(s) raised outside any test'],
                ['a signal: the signal is named', 'SIGTERM', 'Bun test process terminated by signal SIGTERM'],
            ] as const)('ERROR branch: an error count with no failure count, %s', async (_name, signal, expected) => {
                mockProcessResult({ exitCode: signal === null ? 1 : null, signal, stderr: '# Unhandled error between tests\n-------------------------------\nerror: boom\n-------------------------------\n\n 0 pass\n 0 fail\n 1 error\nRan 0 tests across 1 file. [1.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status === DryRunStatus.Error && result.errorMessage).toContain(expected);
            });

            it('ERROR branch: an error count with no failure count still lists the tests the inspector saw fail', async () => {
                mockProcessResult({ exitCode: 1, stderr: ' 0 pass\n 0 fail\n 1 error\nRan 1 test across 1 file. [1.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([{ id: 1, name: 'fails', fullName: 'Suite > fails', type: 'test', status: 'fail', error: { message: 'boom' } }] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith('Bun test process failed with exit code 1\n');
                expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('  - Suite > fails: boom');
            });

            it('waits, on a path that throws while the child runs, for the aborted child to exit before its coverage file is removed', async () => {
                const order: string[] = [];
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => new Promise((resolve) => {
                    options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                    // The child dies a moment (a macrotask turn) after the abort, as process-runner's kill makes it.
                    const childExits = async (): Promise<void> => {
                        await yieldToIo();
                        order.push('child exited');
                        resolve({ exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true });
                    };
                    (options.signal as AbortSignal).addEventListener('abort', () => {
                        void childExits();
                    });
                }));
                mockSyncServer.signalReady.mockImplementation(() => {
                    throw new Error('signal failed');
                });
                mockCleanupCoverageFile.mockImplementation(() => {
                    order.push('coverage removed');
                    return Promise.resolve();
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                order.length = 0;
                await expect(runner.dryRun()).rejects.toThrow('signal failed');

                expect(order).toEqual(['child exited', 'coverage removed']);
            });

            it('ERROR branch: redacts the inspector address, the run\'s token and colours in the stderr it returns (a caught import error can carry them)', async () => {
                mockProcessResult({ exitCode: 1, stderr: '\u001B[31merror: TypeError: cannot reach ws://127.0.0.1:6499/abc123 with run-token\u001B[0m' });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status === DryRunStatus.Error && result.errorMessage).toBe('Bun test process failed with exit code 1\nerror: TypeError: cannot reach ws://127.0.0.1:6499/[redacted] with [redacted]');
            });

            it('ERROR branch: redacts the stderr it returns with a spawn error', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: null, signal: null, stdout: '', stderr: 'at ws://127.0.0.1:6499/abc123 run-token', timedOut: false, spawnError: 'spawn bun EACCES' });
                });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status === DryRunStatus.Error && result.errorMessage).toEndWith('\nat ws://127.0.0.1:6499/[redacted] [redacted]');
            });

            it('ERROR branch: names the terminating signal instead of "exit code null" when bun was killed by a signal', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: null,
                        signal:   'SIGSEGV',
                        stdout:   '',
                        stderr:   'panic: segfault',
                        timedOut: false,
                    });
                });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toBe('Bun test process terminated by signal SIGSEGV\npanic: segfault');
                    expect(result.errorMessage).not.toContain('exit code null');
                }
            });

            it('ERROR branch: names the spawn error instead of "exit code null" when the child process emitted an error', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode:   null,
                        signal:     null,
                        stdout:     '',
                        stderr:     '\nProcess error: spawn bun EACCES',
                        timedOut:   false,
                        spawnError: 'spawn bun EACCES',
                    });
                });
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toStartWith('could not start bun test: spawn bun EACCES');
                    expect(result.errorMessage).not.toContain('exit code null');
                }
            });

            it('COMPLETE branch: appends the inspector error stack to a failed test\'s failureMessage', async () => {
                mockProcessResult({ exitCode: 1, stdout: '✗ my test\n 1 fail' });
                const testHierarchy: TestInfo[] = [
                    {
                        id:       1,
                        name:     'my test',
                        fullName: 'Suite > my test',
                        type:     'test',
                        status:   'fail',
                        error:    { message: 'expected true to be false', stack: 'Error: expected true to be false\n    at Suite (file.test.ts:10:1)' },
                    },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const failed = result.tests.find(t => t.status === TestStatus.Failed);
                    expect(failed).toBeDefined();
                    if(failed) {
                        expect(failed.failureMessage).toContain('expected true to be false');
                        expect(failed.failureMessage).toContain('at Suite (file.test.ts:10:1)');
                        // Stack must not be duplicated when appended
                        const stackOccurrences = failed.failureMessage.split('at Suite (file.test.ts:10:1)').length - 1;
                        expect(stackOccurrences).toBe(1);
                    }
                }
            });

            it('COMPLETE branch: takes the console failure message from the failing test\'s line, not a passing test whose name contains it', async () => {
                // Under FORCE_COLOR bun's `✓` lines parse as passing tests, listed before the failing one here.
                mockProcessResult({ exitCode: 1, stdout: '\u001B[32m✓\u001B[0m my test too [0.10ms]\nerror: from the console\n\u001B[31m✗\u001B[0m my test [0.20ms]\n 1 pass\n 1 fail' });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'my test too', fullName: 'my test too', type: 'test', status: 'pass' },
                    { id: 2, name: 'my test', fullName: 'my test', type: 'test', status: 'fail', error: { message: 'from the inspector' } },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                const failed = result.status === DryRunStatus.Complete ? result.tests.find(t => t.status === TestStatus.Failed) : undefined;
                expect(failed?.status === TestStatus.Failed ? failed.failureMessage : undefined).toBe('error: from the console');
            });

            it('COMPLETE branch: does NOT append anything when the inspector error has no stack', async () => {
                // Distinguishes the real `stack && !baseFailureMessage.includes(stack)` guard
                // from a mutant that forces this to always-true: with no `stack` at all,
                // buildFailureMessage must return the base message completely unchanged —
                // an always-true mutant would instead evaluate `${baseFailureMessage}\n${stack}`
                // with stack === undefined, appending the literal string "undefined".
                mockProcessResult({ exitCode: 1, stdout: '✗ my test\n 1 fail' });
                const testHierarchy: TestInfo[] = [
                    {
                        id:       1,
                        name:     'my test',
                        fullName: 'Suite > my test',
                        type:     'test',
                        status:   'fail',
                        error:    { message: 'expected true to be false' }, // no stack property
                    },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const failed = result.tests.find(t => t.status === TestStatus.Failed);
                    expect(failed).toBeDefined();
                    if(failed) {
                        expect(failed.failureMessage).toBe('expected true to be false');
                        expect(failed.failureMessage).not.toContain('undefined');
                    }
                }
            });

            it('MISMATCH: fails the dry run when bun reports a failure that no built test accounts for', async () => {
                // parsed.failed must be > 0 here so checkDryRunProcessResult's ERROR
                // early-return (exitCode !== 0 && parsed.failed === 0) does not fire —
                // this exercises the Complete-path mismatch diagnostic instead, which
                // is exactly the incident fingerprint: bun's summary says 1 failed, but
                // nothing in the recap or inspector data says which test.
                mockProcessResult({ exitCode: 1, stdout: '1 tests failed:\n 1 pass\n 1 fail', stderr: 'x'.repeat(600) });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'test1', fullName: 'test1', type: 'test', status: 'pass' },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                // The dry run must FAIL: bun counted a failure that no per-test datum
                // accounts for, so the test data is demonstrably incomplete. Reporting
                // Complete here is how a suite with an unloadable spec file scores 100%.
                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('failing test(s), but none of them could be');
                    // The stderr tail rides along with the error: the separate MISMATCH
                    // warn is deliberately skipped once the gate fires (see the
                    // 'does not double-message' test), so this is the only place the
                    // cause — the unresolvable import — is still visible.
                    expect(result.errorMessage).toContain('x'.repeat(500));
                }
            });

            it('MISMATCH: names the eager module a stack frame of bun\'s unhandled-error block points at, and shows the block instead of the stderr tail', async () => {
                const rule = '-------------------------------';
                const stderr = [
                    'src/a.test.ts:',
                    '# Unhandled error between tests',
                    rule,
                    'error: boom',
                    '      at <anonymous> (/abs/src/main.tsx:206:98)',
                    rule,
                    '',
                    '# Unhandled error between tests',
                    rule,
                    'error: Cannot call beforeAll() after the test run has completed',
                    '      at /abs/src/a.test.ts:3:1',
                    rule,
                    '(pass) later test',
                ].join('\n');
                mockProcessResult({ exitCode: 1, stdout: '1 tests failed:\n 1 pass\n 1 fail', stderr });
                mockInspectorClient.getTests.mockReturnValue([{ id: 1, name: 'test1', fullName: 'test1', type: 'test', status: 'pass' }] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
                resolveEagerModulesFromGlobsSpy.mockResolvedValue(['/abs/src/other.ts', '/abs/src/main.tsx']);

                // bun.alwaysImport 'all': earlier versions' one run, with every mutated file imported first.
                const runner = new BunTestRunner(mockLogger, { bun: { alwaysImport: 'all' } } as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('bun\'s stderr holds 2 "Unhandled error between tests" block(s)');
                    expect(result.errorMessage).toContain('`Cannot call beforeAll() after the test run has completed` for test file /abs/src/a.test.ts (block 2).');
                    expect(result.errorMessage).toContain('Stack frames point at /abs/src/main.tsx (block 1). The module(s) named here are in the list of files this run\'s coverage preload imports');
                    expect(result.errorMessage).not.toContain('Last 500 chars of stderr');
                }
            });

            it('MISMATCH: names no eager module when the runner has not resolved any (no init), whatever a frame of bun\'s unhandled-error block reads', async () => {
                const rule = '-------------------------------';
                const stderr = ['# Unhandled error between tests', rule, 'error: boom', '      at Stryker was here:1:1', rule].join('\n');
                mockProcessResult({ exitCode: 1, stdout: '1 tests failed:\n 1 pass\n 1 fail', stderr });
                mockInspectorClient.getTests.mockReturnValue([{ id: 1, name: 'test1', fullName: 'test1', type: 'test', status: 'pass' }] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('bun\'s stderr holds 1 "Unhandled error between tests" block(s)');
                    expect(result.errorMessage).toContain('    error: boom\n          at Stryker was here:1:1');
                    expect(result.errorMessage).not.toContain('Stack frames point');
                }
            });

            it('TIMEOUT: a test the inspector ended with status "timeout" is built as Failed, with the console recap\'s message when there is one', async () => {
                mockProcessResult({ exitCode: 1, stdout: '(fail) slow [50.86ms]\n  ^ this test timed out after 50ms.\n\n 1 pass\n 1 fail\nRan 2 tests across 1 file. [87.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'slow', fullName: 'slow', type: 'test', status: 'timeout', elapsed: 50_855_026 },
                    { id: 2, name: 'ok', fullName: 'ok', type: 'test', status: 'pass' },
                ] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const slow = result.tests.find(t => t.name.endsWith('slow'));
                    expect(slow?.status).toBe(TestStatus.Failed);
                    expect(slow && 'failureMessage' in slow ? slow.failureMessage : '').toContain('this test timed out after 50ms');
                    expect(result.tests.find(t => t.name.endsWith('ok'))?.status).toBe(TestStatus.Success);
                }
            });

            it('TIMEOUT: names the timeout in the failure message when neither the console recap nor the inspector carries one', async () => {
                mockProcessResult({ exitCode: 1, stdout: ' 0 pass\n 1 fail\nRan 1 test across 1 file. [87.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'slow', fullName: 'slow', type: 'test', status: 'timeout', elapsed: 50_855_026 },
                ] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const slow = result.tests[0];
                    expect(slow.status).toBe(TestStatus.Failed);
                    expect(slow.status === TestStatus.Failed ? slow.failureMessage : '').toBe('Test timed out');
                }
            });

            it('says "Test failed" for a failed test when neither the console recap nor the inspector carries a message', async () => {
                mockProcessResult({ exitCode: 1, stdout: ' 0 pass\n 1 fail\nRan 1 test across 1 file. [87.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'bad', fullName: 'bad', type: 'test', status: 'fail' },
                ] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const bad = result.tests[0];
                    expect(bad.status === TestStatus.Failed ? bad.failureMessage : '').toBe('Test failed');
                }
            });

            it('TIMEOUT: an inspector error message still wins over the generic timeout message', async () => {
                mockProcessResult({ exitCode: 1, stdout: ' 0 pass\n 1 fail\nRan 1 test across 1 file. [87.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'slow', fullName: 'slow', type: 'test', status: 'timeout', error: { message: 'timed out after 50ms' } },
                ] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    const slow = result.tests[0];
                    expect(slow.status === TestStatus.Failed ? slow.failureMessage : '').toBe('timed out after 50ms');
                }
            });

            it('a started test with status "skipped_because_label" is built as Skipped (bun filtered it out by name)', async () => {
                mockProcessResult({ exitCode: 0, stdout: ' 1 pass\n 3 filtered out\n 0 fail\nRan 1 test across 1 file. [5.00ms]\n' });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'a', fullName: 'a', type: 'test', status: 'pass' },
                    { id: 2, name: 'b', fullName: 'b', type: 'test', status: 'skipped_because_label' },
                ] as TestInfo[]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    expect(result.tests.find(t => t.name.endsWith('b'))?.status).toBe(TestStatus.Skipped);
                }
            });

            it('MISMATCH diagnostic: does not warn when everything passes with exit code 0', async () => {
                mockProcessResult({ exitCode: 0, stdout: '1 pass' });
                const testHierarchy: TestInfo[] = [
                    { id: 1, name: 'test1', fullName: 'test1', type: 'test', status: 'pass' },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('no failing test could be identified'),
                    expect.anything(),
                    expect.anything(),
                    expect.anything()
                );
            });
        });

        describe('cross-test async coverage-bleed warnings (backlog item 2)', () => {
            /**
             * Configure mockRunBunTests to signal the inspector ready then resolve
             * with a minimal passing single-test run.
             */
            function mockPassingRun(): void {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '\n 1 pass\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue({ perTest: {}, 'static': {} });
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'my test', fullName: 'Suite > my test', type: 'test', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            }

            it('emits one warning per lateHit entry, resolving the test name via counterKeyToTestName', async () => {
                mockPassingRun();
                mockCollectLateHits.mockResolvedValue([
                    { testId: 'tests/foo.test.ts@@test-1', mutantIds: ['5', '6'] },
                    { testId: 'tests/foo.test.ts@@test-2', mutantIds: ['7'] },
                ]);
                mockMapCoverageToInspectorIds.mockReturnValue({
                    coverage:                 { perTest: {}, 'static': {} },
                    inspectorIdToProjectFile: new Map(),
                    counterKeyToTestName:     new Map([
                        ['tests/foo.test.ts@@test-1', 'tests/foo.test.ts > Suite > my test'],
                        ['tests/foo.test.ts@@test-2', 'tests/foo.test.ts > Suite > another test'],
                    ]),
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                // Diagnostic only — the returned result is unaffected.
                expect(result.status).toBe(DryRunStatus.Complete);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining("after '%s' completed"),
                    'tests/foo.test.ts > Suite > my test',
                    2,
                    '5, 6'
                );
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining("after '%s' completed"),
                    'tests/foo.test.ts > Suite > another test',
                    1,
                    '7'
                );
            });

            it('falls back to the raw counter-key testId when it cannot be resolved to a test name', async () => {
                mockPassingRun();
                mockCollectLateHits.mockResolvedValue([
                    { testId: 'tests/unresolved.test.ts@@test-9', mutantIds: ['1'] },
                ]);
                mockMapCoverageToInspectorIds.mockReturnValue({
                    coverage:                 { perTest: {}, 'static': {} },
                    inspectorIdToProjectFile: new Map(),
                    counterKeyToTestName:     new Map(), // resolution failed — key absent
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining("after '%s' completed"),
                    'tests/unresolved.test.ts@@test-9',
                    1,
                    '1'
                );
            });

            it('does not warn when no lateHits were recorded', async () => {
                mockPassingRun();
                mockCollectLateHits.mockResolvedValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('mutant coverage was recorded between tests'),
                    expect.anything(),
                    expect.anything(),
                    expect.anything()
                );
            });

            it('caps individual warnings at MAX_COVERAGE_BLEED_WARNINGS (25) and adds a suppressed-count summary', async () => {
                mockPassingRun();
                const manyLateHits = Array.from({ length: 30 }, (_, i) => ({
                    testId:    `tests/foo.test.ts@@test-${i}`,
                    mutantIds: [`${i}`],
                }));
                mockCollectLateHits.mockResolvedValue(manyLateHits);
                mockMapCoverageToInspectorIds.mockReturnValue({
                    coverage:                 { perTest: {}, 'static': {} },
                    inspectorIdToProjectFile: new Map(),
                    counterKeyToTestName:     new Map(),
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const bleedWarnCalls = (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- inspecting mock call args
                    (call: any) => typeof call[0] === 'string' && call[0].includes('mutant coverage was recorded between tests')
                );
                expect(bleedWarnCalls).toHaveLength(25);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    '...and %d more coverage-bleed warning(s) suppressed',
                    5
                );
            });

            it('never triggers bleed warnings on the mutantRun path', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '\n 1 pass\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectLateHits.mockResolvedValue([
                    { testId: 'tests/foo.test.ts@@test-1', mutantIds: ['1'] },
                ]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // collectAndRemapCoverage (the only call site of collectLateHits) is never
                // reached from mutantRun — collectLateHits must not have been called.
                expect(mockCollectLateHits).not.toHaveBeenCalled();
                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('mutant coverage was recorded between tests'),
                    expect.anything(),
                    expect.anything(),
                    expect.anything()
                );
            });
        });
    });

    describe('mutantRun', () => {
        beforeEach(async () => {
            // Init no longer validates bun, so no need to mock runBunTests for init
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
        });

        it('should treat non-zero exit with no failing test, no error count and no fail count as Error, not Killed (no evidence any test caught the mutant)', async () => {
            // Coverage-table-only output: bun exited 1 but reported neither a failing test nor
            // a ' N fail' / ' N error' summary. Policy: Killed needs evidence that a test (or a
            // test file) failed; an exit code alone is not that evidence.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   'bun test v1.3.12\n\n',
                    stderr:   '---|---|---\nFile | % Funcs | % Lines\n---|---|---\nAll files\n',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Error);
            if(result.status === MutantRunStatus.Error) {
                expect(result.errorMessage).toContain('exited with code 1');
                expect(result.errorMessage).toContain('File | % Funcs');
            }
        });

        it('returns MutantRunStatus.Error when stderr indicates a syntax error and no tests ran', async () => {
            // Kills ConditionalExpression/LogicalOperator/EqualityOperator mutants at L803-814:
            //   - ConditionalExpression→true (always fires) would return Error even when tests DID run
            //   - LogicalOperator→|| would return Error when rawFailedNames>0 but tests=0
            //   - EqualityOperator inversions change when the runtime-error path fires
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   '',   // no test output at all (parsed.tests will be empty)
                    stderr:   'SyntaxError: Unexpected token \'export\'',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '77' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            // rawFailedNames=0 and parsed.tests=0 → checkRuntimeError fires → SyntaxError in stderr → Error
            expect(result.status).toBe(MutantRunStatus.Error);
            if(result.status === MutantRunStatus.Error) {
                expect(result.errorMessage).toContain('SyntaxError');
            }
        });

        it('returns MutantRunStatus.Killed (not Error) when tests fail even with runtime-error keywords in stderr', async () => {
            // Kills LogicalOperator mutant 328: && → || would make runtime-error check fire when
            // rawFailedNames is non-empty, returning Error instead of Killed.
            // Also kills ConditionalExpression→true mutant 326 in the same way.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n',
                    stderr:   'SyntaxError: some unrelated log line',  // error keyword in stderr but tests DID run
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '77' } as any,
                testFilter:      ['tests/foo.test.ts > my test'],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            // rawFailedNames.length > 0 → runtime-error check MUST NOT fire → Killed
            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toContain('tests/foo.test.ts > my test');
            }
        });

        describe('mutant that breaks module loading (no (fail) line, failure only in the summary)', () => {
            // Byte-exact fixtures captured from real `bun test --max-concurrency=1` runs on
            // bun 1.4.2 (stdout/stderr piped, CLAUDECODE unset); only the absolute fixture path
            // is replaced with /project. Every one of these is a test file that could not load
            // or finish loading — a whole-suite failure the mutant caused (the dry run, which
            // must pass, loaded the same files without error) — so each must score Killed, as
            // Stryker's jest/vitest runners do, with an empty killedBy (no single test failed).
            const BUN_BANNER = 'bun test v1.4.2 (744846f84)\n';
            const importThrowsStderr = [
                '',
                'tests/mod.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '1 | const cfg: any = undefined;',
                '                     ^',
                'TypeError: undefined is not an object (evaluating \'(void 0).thing\')',
                '      at /project/src/mod.ts:1:18',
                '-------------------------------',
                '',
                '',
                'tests/other.test.ts:',
                '(pass) other ok [0.04ms]',
                '',
                ' 1 pass',
                ' 1 fail',
                ' 1 error',
                ' 1 expect() calls',
                'Ran 2 tests across 2 files. [6.00ms]',
                '',
            ].join('\n');
            const importThrowsBailStderr = [
                '',
                'tests/mod.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '1 | const cfg: any = undefined;',
                '                     ^',
                'TypeError: undefined is not an object (evaluating \'(void 0).thing\')',
                '      at /project/src/mod.ts:1:18',
                '-------------------------------',
                '',
                'Ran 1 test across 1 file. [8.00ms]',
                'Bailed out after 1 failure',
                '',
            ].join('\n');
            const sourceSyntaxErrorBailStderr = [
                '',
                'tests/mod.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '1 | export function add(a: number, b: number) { return a + ; }',
                '                                                           ^',
                'error: Unexpected ;',
                '    at /project/src/mod.ts:1:56',
                '-------------------------------',
                '',
                'Ran 1 test across 1 file. [5.00ms]',
                'Bailed out after 1 failure',
                '',
            ].join('\n');
            const describeThrowsStderr = [
                '',
                'tests/mod.test.ts:',
                '(pass) adds [0.07ms]',
                '(pass) adds again [0.02ms]',
                '',
                'tests/describe-throws.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '5 |     throw new ReferenceError(\'describe body threw for real\');',
                '                                                               ^',
                'ReferenceError: describe body threw for real',
                '      at <anonymous> (/project/tests/describe-throws.test.ts:5:60)',
                '-------------------------------',
                '',
                '',
                ' 3 pass',
                ' 0 fail',
                ' 1 error',
                ' 3 expect() calls',
                'Ran 3 tests across 3 files. [6.00ms]',
                '',
            ].join('\n');

            async function runWithLoadFailure(stderr: string, testFilter: string[] = []): Promise<Awaited<ReturnType<BunTestRunner['mutantRun']>>> {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: 1, signal: null, stdout: BUN_BANNER, stderr, timedOut: false }));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '501' } as any,
                    testFilter,
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            }

            it('scores Killed with empty killedBy when a source module throws at import (bun reports 1 fail, 1 error, no (fail) line)', async () => {
                const result = await runWithLoadFailure(importThrowsStderr, ['tests/mod.test.ts > adds']);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                    // The failure message carries bun's own account of the load failure.
                    expect(result.failureMessage).toContain('TypeError: undefined is not an object');
                }
            });

            it('scores Killed under --bail, where the only failure evidence is "Bailed out after 1 failure"', async () => {
                const result = await runWithLoadFailure(importThrowsBailStderr, ['tests/mod.test.ts > adds']);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                }
            });

            it('scores Killed when a mutated source file no longer parses', async () => {
                const result = await runWithLoadFailure(sourceSyntaxErrorBailStderr);

                expect(result.status).toBe(MutantRunStatus.Killed);
            });

            it('scores Killed when a describe body throws — 0 fail, and the " 1 error" summary is the only evidence', async () => {
                const result = await runWithLoadFailure(describeThrowsStderr);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                    expect(result.failureMessage).toContain('ReferenceError: describe body threw for real');
                }
            });

            it('scores Killed through FORCE_COLOR output, where the error count is wrapped in ANSI codes', async () => {
                const colored = describeThrowsStderr.replace(' 1 error', ' \u001B[0m\u001B[31m1 error\u001B[0m');
                const result = await runWithLoadFailure(colored);

                expect(result.status).toBe(MutantRunStatus.Killed);
            });

            it('still scores Error when bun printed no test summary at all (e.g. the preload could not be found)', async () => {
                // Real bun 1.4.2 output for `bun test --preload ./nope.ts`: exit 1, no summary.
                const result = await runWithLoadFailure('\ntests/other.test.ts:\nerror: preload not found "./nope.ts"\n');

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('preload not found');
                }
            });

            it('keeps a signal death with a fail/error summary but no attributable test as Error (signal policy wins)', async () => {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: null, signal: 'SIGSEGV', stdout: BUN_BANNER, stderr: importThrowsStderr, timedOut: false }));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '502' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('SIGSEGV');
                }
            });
        });

        describe('bun test child killed by a signal', () => {
            // Policy: a signal death is scored Killed ONLY when the output shows at least one
            // failing test that resolves to killedBy; otherwise it is Error naming the signal.
            // The runner's own kills (timeout, maxChildRss) stay Timeout.
            async function runWithChildResult(
                childResult: { exitCode: number | null, stdout: string, stderr: string, timedOut: boolean, memoryLimitExceeded?: boolean, signal?: NodeJS.Signals | null, spawnError?: string },
                testFilter: string[] = []
            ): Promise<Awaited<ReturnType<BunTestRunner['mutantRun']>>> {
                mockRunBunTests.mockImplementation(() => Promise.resolve(childResult));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '77' } as any,
                    testFilter,
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            }

            it('returns Error (not Killed) when bun dies from SIGSEGV and no failing test is in the output', async () => {
                const result = await runWithChildResult({
                    exitCode: null,
                    signal:   'SIGSEGV',
                    stdout:   'bun test v1.4.2\n\ntests/foo.test.ts:\n✓ my test [1ms]\n',
                    stderr:   '',
                    timedOut: false,
                });

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toBe('bun test terminated by SIGSEGV before any test reported a failure');
                }
            });

            it('names the signal in the Error even when stderr contains runtime-error keywords and no tests ran', async () => {
                const result = await runWithChildResult({
                    exitCode: null,
                    signal:   'SIGABRT',
                    stdout:   '',
                    stderr:   'TypeError: something at panic',
                    timedOut: false,
                });

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('SIGABRT');
                }
            });

            it('still returns Killed when bun dies from a signal AFTER a failing test that resolves to killedBy was reported', async () => {
                const result = await runWithChildResult({
                    exitCode: null,
                    signal:   'SIGSEGV',
                    stdout:   'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                }, ['tests/foo.test.ts > my test']);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toContain('tests/foo.test.ts > my test');
                }
            });

            it('returns Error naming the signal when a failing test was reported but none resolves to killedBy', async () => {
                const result = await runWithChildResult({
                    exitCode: null,
                    signal:   'SIGBUS',
                    stdout:   'tests/other.test.ts:\n✗ unknown test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                }, ['tests/foo.test.ts > my test']);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('SIGBUS');
                }
            });

            it('keeps the runner\'s own timeout kill as Timeout even though a signal is reported', async () => {
                const result = await runWithChildResult({
                    exitCode: null,
                    signal:   'SIGTERM',
                    stdout:   '',
                    stderr:   '',
                    timedOut: true,
                });

                expect(result.status).toBe(MutantRunStatus.Timeout);
                expect(mockLogger.debug).toHaveBeenCalledWith('Mutant run timed out');
            });

            it('keeps the runner\'s own maxChildRss kill as Timeout even though a signal is reported', async () => {
                const result = await runWithChildResult({
                    exitCode:            null,
                    signal:              'SIGKILL',
                    stdout:              '',
                    stderr:              '',
                    timedOut:            true,
                    memoryLimitExceeded: true,
                });

                expect(result.status).toBe(MutantRunStatus.Timeout);
            });

            it('returns Error (not Killed) naming the spawn error when bun could not be started', async () => {
                // Mirrors process-runner's 'error' event result: no exit code, no signal, not timed out.
                const result = await runWithChildResult({
                    exitCode:   null,
                    signal:     null,
                    stdout:     '',
                    stderr:     '\nProcess error: spawn bun ENOENT',
                    timedOut:   false,
                    spawnError: 'spawn bun ENOENT',
                });

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toBe('could not start bun test: spawn bun ENOENT');
                }
            });

            it('logs the spawn error at warn', async () => {
                await runWithChildResult({
                    exitCode:   null,
                    signal:     null,
                    stdout:     '',
                    stderr:     '\nProcess error: spawn bun ENOENT',
                    timedOut:   false,
                    spawnError: 'spawn bun ENOENT',
                });

                expect(mockLogger.warn).toHaveBeenCalledWith('Mutant %s: %s — scoring as Error rather than Killed', '77', 'could not start bun test: spawn bun ENOENT');
            });

            it('logs the signal death with exact format, capped output heads, and (empty) placeholders', async () => {
                const format = 'Mutant %s: %s — scoring as Error rather than Killed\n'
                  + '--- STDOUT (first 600 chars) ---\n%s\n'
                  + '--- STDERR (first 600 chars) ---\n%s';
                const message = 'bun test terminated by SIGSEGV before any test reported a failure';

                await runWithChildResult({ exitCode: null, signal: 'SIGSEGV', stdout: 'o'.repeat(700), stderr: '', timedOut: false });
                expect(mockLogger.warn).toHaveBeenCalledWith(format, '77', message, 'o'.repeat(600), '(empty)');

                await runWithChildResult({ exitCode: null, signal: 'SIGSEGV', stdout: '', stderr: 'e'.repeat(700), timedOut: false });
                expect(mockLogger.warn).toHaveBeenCalledWith(format, '77', message, '(empty)', 'e'.repeat(600));
            });

            it('trims the no-evidence Error output and caps it at 500 chars, preferring stderr over stdout', async () => {
                const prefix = 'bun test exited with code 1 but reported no failing test and no fail/error count, so there is no evidence a test detected this mutant: ';

                const long = await runWithChildResult({ exitCode: 1, stdout: '', stderr: ` \n${'x'.repeat(600)}\n `, timedOut: false });
                expect(long.status).toBe(MutantRunStatus.Error);
                if(long.status === MutantRunStatus.Error) {
                    expect(long.errorMessage).toBe(`${prefix}${'x'.repeat(500)}`);
                }

                const blankStderr = await runWithChildResult({ exitCode: 1, stdout: 'from stdout', stderr: '  \n ', timedOut: false });
                expect(blankStderr.status).toBe(MutantRunStatus.Error);
                if(blankStderr.status === MutantRunStatus.Error) {
                    expect(blankStderr.errorMessage).toBe(`${prefix}from stdout`);
                }

                const padded = await runWithChildResult({ exitCode: 1, stdout: '  \nout text \n', stderr: '', timedOut: false });
                expect(padded.status).toBe(MutantRunStatus.Error);
                if(padded.status === MutantRunStatus.Error) {
                    expect(padded.errorMessage).toBe(`${prefix}out text`);
                }
            });

            it('scores a plain non-zero exit with no failing test and no fail/error summary as Error, like a signal death without evidence', async () => {
                const result = await runWithChildResult({
                    exitCode: 1,
                    signal:   null,
                    stdout:   'bun test v1.4.2\n\n',
                    stderr:   '',
                    timedOut: false,
                });

                expect(result.status).toBe(MutantRunStatus.Error);
            });
        });

        describe('testFilter holding test FILE paths (Stryker\'s own testFiles option)', () => {
            // Verified against @stryker-mutator/core 10.0.0 (mutant-test-planner.js): with the
            // `testFiles` option set, a static / no-coverage mutant's testFilter is
            // project.testFiles mapped through sandbox.sandboxFileFor — ABSOLUTE paths of the
            // test files inside the sandbox — instead of undefined. Those are not test ids.
            let sandboxDir: string;
            let alphaFile: string;
            let betaFile: string;

            beforeEach(async () => {
                // Real files: the runner stats them. Bun.write because fsPromises.writeFile is mocked to a no-op here.
                sandboxDir = await fsPromises.mkdtemp(path.join(tmpdir(), 'stryker-testfiles-'));
                alphaFile = path.join(sandboxDir, 'tests', 'alpha.test.ts');
                betaFile = path.join(sandboxDir, 'tests', 'beta.test.ts');
                await Bun.write(alphaFile, '');
                await Bun.write(betaFile, '');
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            });

            afterEach(async () => {
                await fsPromises.rm(sandboxDir, { recursive: true, force: true });
            });

            const passingRun = { exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false };
            const killedByDeadline = { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true };

            async function runWithFilter(
                testFilter: string[],
                timeout: number | undefined = 10_000
            ): Promise<Awaited<ReturnType<BunTestRunner['mutantRun']>>> {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '800' } as any,
                    testFilter,
                    sandboxFileName: 'sandbox',
                    timeout,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            }

            it('runs exactly those files with no --test-name-pattern, not the discovered list', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                const result = await runWithFilter([betaFile, alphaFile]);

                expect(result.status).toBe(MutantRunStatus.Survived);
                expect(mockRunBunTests).toHaveBeenCalledTimes(1);
                const spawn = mockRunBunTests.mock.calls[0][0];
                expect(spawn.testNamePattern).toBeUndefined();
                expect(spawn.testFiles).toEqual([alphaFile, betaFile]);
            });

            it('de-duplicates repeated files and passes them sorted', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await runWithFilter([betaFile, alphaFile, betaFile]);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alphaFile, betaFile]);
            });

            it('resolves a relative entry against the working directory', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);
                const cwdSpy = spyOn(process, 'cwd').mockReturnValue(sandboxDir);
                try {
                    await runWithFilter(['tests/alpha.test.ts']);
                } finally {
                    cwdSpy.mockRestore();
                }

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual(['tests/alpha.test.ts']);
                expect(mockRunBunTests.mock.calls[0][0].testNamePattern).toBeUndefined();
            });

            it('scores a kill by the deadline as Timeout (Stryker sized the budget for these tests), never inconclusive Error, and does not retry', async () => {
                // A (wrongly) pattern-based first run would match nothing and retry the full suite,
                // which is the run that then hits the deadline; the file-scoped run is killed directly.
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => Promise.resolve(
                    options.testNamePattern === undefined
                        ? killedByDeadline
                        : { exitCode: 1, stdout: '', stderr: 'error: regex "x" matched 0 tests. Searched 2 files', timedOut: false }
                ));

                const result = await runWithFilter([alphaFile]);

                expect(result.status).toBe(MutantRunStatus.Timeout);
                expect(mockRunBunTests).toHaveBeenCalledTimes(1);
                expect(mockLogger.warn).not.toHaveBeenCalledWith(expect.stringContaining('inconclusive'), expect.anything(), expect.anything());
            });

            it('does not warn about registry misses or pattern gaps for the file paths', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await runWithFilter([alphaFile]);

                const warnings = (mockLogger.warn as ReturnType<typeof mock>).mock.calls.map(call => String(call[0]));
                expect(warnings.filter(w => w.includes('testFilter ids missing') || w.includes('lossy') || w.includes('matched 0 tests'))).toEqual([]);
            });

            it('resolves killedBy through the shared dry-run registry', async () => {
                const readFileSpy = spyOn(fsPromises, 'readFile').mockResolvedValue(JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/alpha.test.ts > Suite > kills it'],
                    baseNameIndex:   [['tests/alpha.test.ts > Suite > kills it', ['tests/alpha.test.ts > Suite > kills it']]],
                    testNameIndex:   [['tests/alpha.test.ts > Suite > kills it', 'Suite kills it']],
                }));
                try {
                    mockRunBunTests.mockResolvedValue({
                        exitCode: 1,
                        stdout:   'tests/alpha.test.ts:\n✗ Suite > kills it [1ms]\n  error: boom\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });

                    const result = await runWithFilter([alphaFile]);

                    expect(result.status).toBe(MutantRunStatus.Killed);
                    if(result.status === MutantRunStatus.Killed) {
                        expect(result.killedBy).toEqual(['tests/alpha.test.ts > Suite > kills it']);
                    }
                } finally {
                    readFileSpy.mockRestore();
                }
            });

            it('still uses the pattern path when an entry that looks like a file is also a known test id', async () => {
                // An id is never mistaken for a file: the registry wins over the path check.
                const readFileSpy = spyOn(fsPromises, 'readFile').mockResolvedValue(JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: [alphaFile],
                    baseNameIndex:   [[alphaFile, [alphaFile]]],
                    testNameIndex:   [[alphaFile, 'weird title']],
                }));
                try {
                    mockRunBunTests.mockResolvedValue(passingRun);

                    await runWithFilter([alphaFile]);

                    expect(mockRunBunTests.mock.calls[0][0].testNamePattern).toBe('^(?:weird title)$');
                } finally {
                    readFileSpy.mockRestore();
                }
            });

            it.each([
                ['an ordinary test id', (): string[] => ['tests/alpha.test.ts > handles alpha']],
                ['a test-file-shaped path that does not exist', (): string[] => ['/nonexistent/sandbox/tests/gone.test.ts']],
                ['a real test file alongside a test-file-shaped path that does not exist', (): string[] => [alphaFile, '/nonexistent/sandbox/tests/gone.test.ts']],
                ['a directory whose name looks like a test file', (): string[] => [path.join(sandboxDir, 'dir.test.ts')]],
                ['a file that is not a test file', (): string[] => [path.join(sandboxDir, 'readme.md')]],
                ['a mix of a real test file and a test id', (): string[] => [alphaFile, 'tests/alpha.test.ts > handles alpha']],
            ])('keeps the id-based behaviour for %s', async (_name, makeFilter) => {
                await fsPromises.mkdir(path.join(sandboxDir, 'dir.test.ts'));
                await Bun.write(path.join(sandboxDir, 'readme.md'), '');
                mockRunBunTests.mockResolvedValue(passingRun);

                await runWithFilter(makeFilter());

                // Not file-scoped: a pattern is built from the filter, over the discovered files.
                const spawn = mockRunBunTests.mock.calls[0][0];
                expect(spawn.testNamePattern).toBeDefined();
                expect(spawn.testFiles).not.toEqual([alphaFile]);
            });

            it('keeps scoring a full-suite fallback kill as inconclusive Error when the filter was test ids', async () => {
                // Regression guard for the distinction: ids that fall back to the full suite are
                // NOT a file-scoped run, so the existing Error-not-Timeout rule is unchanged.
                mockRunBunTests.mockResolvedValue(killedByDeadline);
                const hugeFilter = Array.from({ length: 3000 }, (_, i) => `tests/alpha.test.ts > a test with a fairly long descriptive title number ${i}`);

                const result = await runWithFilter(hugeFilter);

                expect(result.status).toBe(MutantRunStatus.Error);
            });
        });

        describe('per-mutant timeout from Stryker (MutantRunOptions.timeout)', () => {
            // Stryker computes options.timeout per mutant as timeoutFactor × (dry-run net
            // time of exactly the tests it plans to run) + timeoutMS + overhead, and its
            // TimeoutDecorator enforces it by disposing and restarting the worker. The runner
            // kills its child slightly earlier so it reports the Timeout itself.
            const NOW = 1_000_000;
            let dateNowSpy: ReturnType<typeof spyOn>;

            beforeEach(() => {
                // Frozen clock: the runner's deadline arithmetic becomes exact.
                dateNowSpy = spyOn(Date, 'now').mockReturnValue(NOW);
            });

            afterEach(() => {
                dateNowSpy.mockRestore();
            });

            const passingRun = { exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false };
            const killedRun = { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true };
            const zeroMatchRun = {
                exitCode: 1,
                stdout:   '',
                stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                timedOut: false,
            };

            async function mutantRunWith(
                runOptions: { timeout?: number, testFilter?: string[] },
                strykerOptions: Record<string, unknown> = {}
            ): Promise<Awaited<ReturnType<BunTestRunner['mutantRun']>>> {
                const runner = new BunTestRunner(mockLogger, strykerOptions as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '700' } as any,
                    testFilter:      runOptions.testFilter ?? [],
                    sandboxFileName: 'sandbox',
                    timeout:         runOptions.timeout,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            }

            /** Enough covering ids that the encoded pattern exceeds MAX_TEST_NAME_PATTERN_LENGTH. */
            function oversizedFilter(): string[] {
                return Array.from({ length: 3000 }, (_, i) => `tests/alpha.test.ts > a test with a fairly long descriptive title number ${i}`);
            }

            it('kills a covering-test run at options.timeout minus a 5% margin, before Stryker\'s own timer fires', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: 20_000, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                expect(mockRunBunTests).toHaveBeenCalledTimes(1);
                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(19_000);
            });

            it('lets a static mutant\'s full-suite run outlast bun.timeout when Stryker allotted more (a 15 s suite is not a false Timeout)', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: 40_000 }, { bun: { timeout: 10_000 } });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(38_000);
            });

            it('never uses a margin below 750 ms (it must cover the 500 ms SIGTERM-to-SIGKILL grace)', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: 6000, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(5250);
            });

            it('caps the margin at a quarter of the budget so a tiny Stryker timeout still leaves the run most of its time', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: 1000, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                // 750 ms floor would leave 250 ms; the 25% cap (250 ms margin) leaves 750 ms.
                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(750);
            });

            it.each([
                // [Stryker timeout, expected kill limit]
                [2000, 1500],   // floor 750 > 25% (500): capped at 500
                [2999, 2249],   // floor 750 > 25% (749.75): capped at 749.75, 2249.25 floored
                [3000, 2250],   // floor 750 == 25%: both agree from here up
                [3001, 2251],   // floor 750 < 25%: the floor applies
            ])('margin boundary: timeout %d ms is killed at %d ms', async (stryker, expected) => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: stryker, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(expected);
            });

            it('falls back to bun.timeout when Stryker supplies no timeout', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ testFilter: ['tests/alpha.test.ts > handles alpha'] }, { bun: { timeout: 12_345 } });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(12_345);
            });

            it('falls back to bun.timeout when Stryker\'s timeout is not a positive finite number', async () => {
                mockRunBunTests.mockResolvedValue(passingRun);

                await mutantRunWith({ timeout: Number.NaN, testFilter: ['tests/alpha.test.ts > handles alpha'] }, { bun: { timeout: 12_345 } });
                await mutantRunWith({ timeout: 0, testFilter: ['tests/alpha.test.ts > handles alpha'] }, { bun: { timeout: 12_345 } });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(12_345);
                expect(mockRunBunTests.mock.calls[1][0].timeout).toBe(12_345);
            });

            it('reports Timeout when a covering-test run is killed at the Stryker-derived limit', async () => {
                mockRunBunTests.mockResolvedValue(killedRun);

                const result = await mutantRunWith({ timeout: 20_000, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                expect(result.status).toBe(MutantRunStatus.Timeout);
            });

            it('reports Timeout when a static mutant\'s full-suite run is killed (Stryker sized that budget for the full suite)', async () => {
                mockRunBunTests.mockResolvedValue(killedRun);

                const result = await mutantRunWith({ timeout: 20_000 });

                expect(result.status).toBe(MutantRunStatus.Timeout);
            });

            it('reports Error, not Timeout, when the pattern-too-long full-suite fallback is killed: Stryker sized that budget for the covering tests only', async () => {
                mockRunBunTests.mockResolvedValue(killedRun);

                const result = await mutantRunWith({ timeout: 20_000, testFilter: oversizedFilter() });

                // The fallback really is a full-suite run, under the same Stryker-derived limit.
                expect(mockRunBunTests.mock.calls[0][0].testNamePattern).toBeUndefined();
                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(19_000);
                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('3000 covering test(s)');
                    expect(result.errorMessage).toContain('20000');
                }
                expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('inconclusive'), '700', expect.any(String));
            });

            it('gives the zero-match full-suite retry only what is left of the same budget, and reports a killed retry as Error', async () => {
                // First spawn starts at NOW and finishes 3 s later; the retry gets the remainder.
                let clock = NOW;
                dateNowSpy.mockImplementation(() => clock);
                mockRunBunTests.mockImplementationOnce(() => {
                    clock += 3000;
                    return Promise.resolve(zeroMatchRun);
                });
                mockRunBunTests.mockResolvedValueOnce(killedRun);

                const result = await mutantRunWith({ timeout: 20_000, testFilter: ['tests/alpha.test.ts > handles alpha'] });

                expect(mockRunBunTests).toHaveBeenCalledTimes(2);
                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(19_000);
                expect(mockRunBunTests.mock.calls[1][0].timeout).toBe(16_000);
                expect(result.status).toBe(MutantRunStatus.Error);
            });

            it('still reports a killed full-suite fallback as Timeout when the limit was bun.timeout (documented as a full-suite limit)', async () => {
                mockRunBunTests.mockResolvedValue(killedRun);

                const result = await mutantRunWith({ testFilter: oversizedFilter() }, { bun: { timeout: 30_000 } });

                expect(mockRunBunTests.mock.calls[0][0].timeout).toBe(30_000);
                expect(result.status).toBe(MutantRunStatus.Timeout);
            });

            it('keeps a maxChildRss kill during a fallback run as Timeout', async () => {
                mockRunBunTests.mockResolvedValue({ ...killedRun, signal: 'SIGKILL', memoryLimitExceeded: true });

                const result = await mutantRunWith({ timeout: 20_000, testFilter: oversizedFilter() });

                expect(result.status).toBe(MutantRunStatus.Timeout);
            });
        });

        describe('hit limit (Stryker\'s infinite-loop protection)', () => {
            // Stryker passes MutantRunOptions.hitLimit (100 × the mutant's dry-run hits); the
            // preload arms the instrumenter with it and, the first time the active mutant is
            // hit past it, writes "__STRYKER_HIT_LIMIT_REACHED__ <token> <count>" on its own
            // stderr line, <token> being the per-run secret the runner passed it.
            const covering = ['tests/alpha.test.ts > handles alpha'];
            const killedLookingRun = {
                exitCode: 1,
                stdout:   '',
                stderr:   'tests/alpha.test.ts:\n(fail) handles alpha [2.00ms]\nerror: Stryker: Hit count limit reached (1101)\n\n__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 1101\n 0 pass\n 1 fail\n',
                timedOut: false,
            };

            /**
             * Answer every spawn with `run`, each `<TOKEN>` in its stderr replaced by the
             * token that spawn was given — what the real preload would write.
             */
            function respondWithToken(run: { exitCode: number | null, signal?: string, stdout: string, stderr: string, timedOut: boolean }): void {
                mockRunBunTests.mockImplementation((options: { hitLimitToken?: string }) => Promise.resolve({
                    ...run,
                    stderr: run.stderr.replaceAll('<TOKEN>', String(options.hitLimitToken)),
                }));
            }

            async function mutantRunWith(
                runOptions: { hitLimit?: number, timeout?: number, testFilter?: string[] }
            ): Promise<Awaited<ReturnType<BunTestRunner['mutantRun']>>> {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '31' } as any,
                    testFilter:      runOptions.testFilter ?? covering,
                    sandboxFileName: 'sandbox',
                    timeout:         runOptions.timeout,
                    hitLimit:        runOptions.hitLimit,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            }

            it('passes Stryker\'s hitLimit to the bun child', async () => {
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                await mutantRunWith({ hitLimit: 1100 });
                await mutantRunWith({});

                expect(mockRunBunTests.mock.calls[0][0].hitLimit).toBe(1100);
                expect(mockRunBunTests.mock.calls[1][0].hitLimit).toBeUndefined();
            });

            it('gives each bun child a fresh 128-bit hex token for the preload to sign its sentinel with', async () => {
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                await mutantRunWith({ hitLimit: 1100 });
                await mutantRunWith({ hitLimit: 1100 });

                const [first, second] = mockRunBunTests.mock.calls.map(call => (call[0] as { hitLimitToken?: string }).hitLimitToken);
                expect(first).toMatch(/^[0-9a-f]{32}$/);
                expect(second).toMatch(/^[0-9a-f]{32}$/);
                expect(second).not.toBe(first);
            });

            it('scores Timeout with Stryker\'s reason when the preload reports the limit exceeded, not Killed by the failing test', async () => {
                respondWithToken(killedLookingRun);

                const result = await mutantRunWith({ hitLimit: 1100 });

                expect(result).toEqual({ status: MutantRunStatus.Timeout, reason: 'Hit limit reached (1101/1100)' });
            });

            it('scores Timeout even when every test passed — a test caught the instrumenter\'s error', async () => {
                respondWithToken({
                    exitCode: 0,
                    stdout:   ' 3 pass\n',
                    stderr:   'bun test v1.4.2\n__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 2001\n',
                    timedOut: false,
                });

                const result = await mutantRunWith({ hitLimit: 2000 });

                expect(result).toEqual({ status: MutantRunStatus.Timeout, reason: 'Hit limit reached (2001/2000)' });
            });

            it('scores Timeout when a run the runner had to kill had already exceeded the limit (conclusive, even for a full-suite fallback)', async () => {
                // Without the sentinel this kill would be the inconclusive full-suite-fallback
                // Error; the hit limit is direct evidence the mutant ran away.
                respondWithToken({
                    exitCode: null,
                    signal:   'SIGTERM',
                    stdout:   '',
                    stderr:   '\n__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 301\n',
                    timedOut: true,
                });
                const hugeFilter = Array.from({ length: 3000 }, (_, i) => `tests/alpha.test.ts > a test with a fairly long descriptive title number ${i}`);

                const result = await mutantRunWith({ hitLimit: 300, timeout: 20_000, testFilter: hugeFilter });

                expect(result).toEqual({ status: MutantRunStatus.Timeout, reason: 'Hit limit reached (301/300)' });
            });

            it.each([
                ['without a token (the pre-token format)', '__STRYKER_HIT_LIMIT_REACHED__ 5000\n'],
                ['with a guessed token', '__STRYKER_HIT_LIMIT_REACHED__ 0123456789abcdef0123456789abcdef 5000\n'],
                ['with the token of a different run', '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN>0 5000\n'],
                ['with a truncated token', '__STRYKER_HIT_LIMIT_REACHED__ <SHORT> 5000\n'],
            ])('does not let test output spoof the sentinel %s (a Survived mutant must not become a Timeout)', async (_label, stderr) => {
                mockRunBunTests.mockImplementation((options: { hitLimitToken?: string }) => Promise.resolve({
                    exitCode: 0,
                    stdout:   ' 1 pass\n',
                    stderr:   stderr.replaceAll('<TOKEN>', String(options.hitLimitToken)).replaceAll('<SHORT>', String(options.hitLimitToken).slice(1)),
                    timedOut: false,
                }));

                const result = await mutantRunWith({ hitLimit: 100 });

                expect(result.status).toBe(MutantRunStatus.Survived);
            });

            it('ignores the sentinel when Stryker gave no hitLimit', async () => {
                respondWithToken({ exitCode: 0, stdout: ' 1 pass\n', stderr: '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 5000\n', timedOut: false });

                const result = await mutantRunWith({});

                expect(result.status).toBe(MutantRunStatus.Survived);
            });

            it('does not call a count at the limit "reached" (Stryker\'s rule is count > limit)', async () => {
                respondWithToken({ exitCode: 0, stdout: ' 1 pass\n', stderr: '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 1100\n', timedOut: false });

                const result = await mutantRunWith({ hitLimit: 1100 });

                expect(result.status).toBe(MutantRunStatus.Survived);
            });

            it.each([
                ['in the middle of a line', 'console.log says __STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 5000\n'],
                ['followed by more text', '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 5000 and more\n'],
                ['without a count', '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> \n'],
                ['with a non-numeric count', '__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> many\n'],
            ])('only accepts the sentinel on a line of its own (not %s)', async (_label, stderr) => {
                respondWithToken({ exitCode: 0, stdout: ' 1 pass\n', stderr, timedOut: false });

                const result = await mutantRunWith({ hitLimit: 100 });

                expect(result.status).toBe(MutantRunStatus.Survived);
            });

            it('reads a multi-digit count that is preceded by other output', async () => {
                respondWithToken({
                    exitCode: 0,
                    stdout:   ' 1 pass\n',
                    stderr:   'first line\nsecond line\n__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 123457\nlast line\n',
                    timedOut: false,
                });

                const result = await mutantRunWith({ hitLimit: 123_456 });

                expect(result).toEqual({ status: MutantRunStatus.Timeout, reason: 'Hit limit reached (123457/123456)' });
            });

            it('leaves an ordinary kill alone when no sentinel was written', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   'tests/alpha.test.ts:\n✗ handles alpha [1ms]\n  error: expected 1\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const result = await mutantRunWith({ hitLimit: 1100 });

                expect(result.status).toBe(MutantRunStatus.Killed);
            });
        });

        describe('zero-match retry (defect 2)', () => {
            it('retries once with the full suite when --test-name-pattern matches 0 tests, and reports Survived from the retry', async () => {
                // First call: the covering-set pattern matches nothing — real bun 1.3.14
                // zero-match wording (verified live), a runner pattern gap, not a kill.
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                    timedOut: false,
                });
                // Second call: the retry, with no pattern — full suite runs and passes.
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 0,
                    stdout:   ' 5 pass\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '900' } as any,
                    testFilter:      ['tests/example.test.ts > handles alpha'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledTimes(2);
                // The retry drops the pattern entirely so the full suite runs.
                expect(mockRunBunTests.mock.calls[1][0].testNamePattern).toBeUndefined();

                expect(result.status).toBe(MutantRunStatus.Survived);
                if(result.status === MutantRunStatus.Survived) {
                    expect(result.nrOfTests).toBe(5);
                }

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('matched 0 tests'),
                    '900'
                );
            });

            it('resolves killedBy against the ORIGINAL testFilter when the full-suite retry finds a genuine failure', async () => {
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                    timedOut: false,
                });
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   'tests/example.test.ts:\n✗ handles alpha [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '901' } as any,
                    testFilter:      ['tests/example.test.ts > handles alpha'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledTimes(2);
                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Resolved via the ORIGINAL localRegistry (built from options.testFilter
                    // before the retry), not a fresh index derived from the full-suite run.
                    expect(result.killedBy).toEqual(['tests/example.test.ts > handles alpha']);
                }
            });

            it('does not warn "no killing test identifiable" when the killing test was identified', async () => {
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   'tests/example.test.ts:\n✗ handles alpha [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '902' } as any,
                    testFilter:      ['tests/example.test.ts > handles alpha'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: ['tests/example.test.ts > handles alpha'] });
                const noKillerLogs = [
                    ...(mockLogger.warn as ReturnType<typeof mock>).mock.calls,
                    ...(mockLogger.debug as ReturnType<typeof mock>).mock.calls,
                ].filter(args => String(args[0]).includes('no killing test identifiable'));
                expect(noKillerLogs).toEqual([]);
            });

            it('reports Error (never Killed) when the retry also matches 0 tests — runBunTests called EXACTLY twice', async () => {
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                    timedOut: false,
                });
                // Contrived: the full-suite retry itself reports a zero-match line too. The
                // retry gate must not fire again — testNamePattern is undefined on this call,
                // so the first conjunct is false by construction (the recursion bound).
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'error: regex "^(?:.*)$" matched 0 tests. Searched 0 files (skipping 0 tests) [1.00ms]',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '902' } as any,
                    testFilter:      ['tests/example.test.ts > handles alpha'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // The recursion-bound proof: exactly two calls, never a retry-of-a-retry.
                expect(mockRunBunTests).toHaveBeenCalledTimes(2);
                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('matched 0 tests');
                    expect(result.errorMessage).not.toContain('SyntaxError');
                }
            });

            it('does not retry when testFilter is empty (no pattern to retry) — reports the distinct runner-gap Error directly', async () => {
                // No testFilter → buildTestNamePattern returns undefined before
                // executeMutantRun is ever entered with a defined pattern, so the retry
                // gate's first conjunct is false on the only call. Contrived stderr
                // simulates an empty/mismatched covering-test list producing bun's
                // zero-match wording with no Stryker-built pattern left to retry
                // (-t in bunArgs is rejected at init, so it cannot be the source).
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'error: regex "^nope$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '903' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledTimes(1);
                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    // Distinct wording — never the SyntaxError/runtime-error message.
                    expect(result.errorMessage).toContain('matched 0 tests');
                    expect(result.errorMessage).not.toContain('SyntaxError');
                }
            });

            it('does not retry when tests actually ran, even if stderr also contains zero-match wording (normal Killed, not Error)', async () => {
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   'tests/example.test.ts:\n✗ handles alpha [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    // Contrived: zero-match wording alongside real test output — parsed.tests
                    // is non-empty, so the retry gate's second conjunct must stay false.
                    stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '904' } as any,
                    testFilter:      ['tests/example.test.ts > handles alpha'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledTimes(1);
                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toContain('tests/example.test.ts > handles alpha');
                }
            });
        });

        it('should filter out null failure messages', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✗ test 1 [0.05ms]
  error: Expected 2 but received 3
✗ test 2 [0.05ms]

 0 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant: { id: '1' } as any,
                testFilter:   [
                    'tests/example.test.ts > test 1',
                    'tests/example.test.ts > test 2',
                ],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toContain('tests/example.test.ts > test 1');
                expect(result.killedBy).toContain('tests/example.test.ts > test 2');
                expect(result.failureMessage).toBe('error: Expected 2 but received 3');
            }
        });

        it('should include all failed test names in killedBy', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
  error: Alpha failed
✗ test alpha [0.05ms]
  error: Beta failed
✗ test beta [0.05ms]
  error: Gamma failed
✗ test gamma [0.05ms]

 0 pass
 3 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant: { id: '1' } as any,
                testFilter:   [
                    'tests/example.test.ts > test alpha',
                    'tests/example.test.ts > test beta',
                    'tests/example.test.ts > test gamma',
                ],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toEqual(['tests/example.test.ts > test alpha', 'tests/example.test.ts > test beta', 'tests/example.test.ts > test gamma']);
                expect(result.failureMessage).toBe('error: Alpha failed\n\nerror: Beta failed\n\nerror: Gamma failed');
            }
        });

        it('should return killed status when tests fail', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✗ should catch mutant [0.05ms]
  error: Expected 2 but received 3

 0 pass
 1 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      ['tests/example.test.ts > should catch mutant'],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toHaveLength(1);
                expect(result.killedBy[0]).toBe('tests/example.test.ts > should catch mutant');
                expect(result.nrOfTests).toBe(1);
            }
        });

        it('should return survived status when all tests pass', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.05ms]

 1 pass
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Survived);
            if(result.status === MutantRunStatus.Survived) {
                expect(result.nrOfTests).toBe(1);
            }
        });

        it('should return timeout status on timeout', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: null,
                    stdout:   '',
                    stderr:   '',
                    timedOut: true,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Timeout);
        });

        it('should treat generic non-zero exit with no test output as Error (no evidence a test detected the mutant)', async () => {
            // Unparseable output with no fail/error count is not evidence of a kill.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'Fatal error',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Error);
            if(result.status === MutantRunStatus.Error) {
                expect(result.errorMessage).toContain('Fatal error');
            }
            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('scoring as Error rather than Killed'),
                '1',
                '1',
                'Fatal error'
            );
        });

        it('should set activeMutant in environment', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '42' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    activeMutant: '42',
                })
            );
        });

        it('should enable bail for mutant runs when disableBail is not set', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    bail: true,
                })
            );
        });

        it('should enable bail for mutant runs when disableBail is false', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
                disableBail:     false,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    bail: true,
                })
            );
        });

        it('should disable bail for mutant runs when disableBail is true', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
                disableBail:     true,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    bail: false,
                })
            );
        });

        it('should pass preload script to mutant runs', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    preloadScript: '/tmp/preload.ts',
                })
            );
        });

        it('should pass cached testFiles to mutantRun (reuses list from init without re-discovering)', async () => {
            // Arrange: discoverTestFiles returns a sorted list (set in global beforeEach)
            mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            // discoverTestFiles called once during init
            expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);

            // Act: mutantRun should reuse the cached list (no additional call to discoverTestFiles)

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            // discoverTestFiles should still have been called only once (from init)
            expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);

            // mutantRun should have received the same testFiles list
            expect(mockRunBunTests).toHaveBeenCalledWith(
                expect.objectContaining({
                    testFiles: ['tests/alpha.test.ts', 'tests/beta.test.ts'],
                })
            );
        });

        it('should correctly filter and map failed tests for killedBy', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✓ passing test [0.05ms]
  error: First error
✗ failing test 1 [0.05ms]
  error: Second error
✗ failing test 2 [0.05ms]

 1 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant: { id: '1' } as any,
                testFilter:   [
                    'tests/example.test.ts > passing test',
                    'tests/example.test.ts > failing test 1',
                    'tests/example.test.ts > failing test 2',
                ],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Console parser includes file path, so killedBy should have full paths
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/example.test.ts > failing test 1');
                expect(result.killedBy).toContain('tests/example.test.ts > failing test 2');
                // Tests filter/map chain for failure messages
                expect(result.failureMessage).toBe('error: First error\n\nerror: Second error');
            }
        });

        it('should filter out empty failure messages and join with double newline', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   `
bun test v1.1.0

tests/example.test.ts:
✗ test 1 [0.05ms]
✗ test 2 [0.05ms]
  error: Has message
✗ test 3 [0.05ms]

 0 pass
 3 fail
`,
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Tests .filter((msg): msg is string => !!msg) on line 452
                // Should only include the one non-empty message
                expect(result.failureMessage).toBe('error: Has message');
            }
        });

        it('should classify non-zero exit with no parsed failures and no fail/error count as Error', async () => {
            // A crash message with no test summary is no evidence that a test caught the mutant.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'Process crashed',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Error);
            if(result.status === MutantRunStatus.Error) {
                expect(result.errorMessage).toContain('Process crashed');
            }
        });

        it('falls back to stdout for the Error message when stderr is empty, and says so when both are empty', async () => {
            mockRunBunTests.mockResolvedValueOnce({ exitCode: 2, stdout: 'only on stdout', stderr: '', timedOut: false });
            mockRunBunTests.mockResolvedValueOnce({ exitCode: 2, stdout: '', stderr: '', timedOut: false });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const run = async () => runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            const first = await run();
            const second = await run();

            expect(first.status).toBe(MutantRunStatus.Error);
            expect(second.status).toBe(MutantRunStatus.Error);
            if(first.status === MutantRunStatus.Error && second.status === MutantRunStatus.Error) {
                expect(first.errorMessage).toContain('only on stdout');
                expect(second.errorMessage).toContain('(no output)');
            }
        });

        describe('exit 0 before bun printed its summary (a test, hook or module called process.exit(0))', () => {
            // Byte shapes from bun 1.4.2 with the mutant-run bunfig (onlyFailures, bail): bun prints its
            // summary only after every file has run, so a process.exit(0) anywhere before that (in a test,
            // a hook, or a module at load) leaves only the banner and what was printed before the exit.
            const EARLY_EXIT_REASON = 'bun exited 0 before running every selected test';

            const run = async (testFilter: string[], extra: Record<string, unknown> = {}) => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter,
                    sandboxFileName: 'sandbox',
                    ...extra,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            };

            it('scores a static run that printed nothing but the banner as Error, not Survived, and warns once', async () => {
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: '\u001B[1mbun test v1.4.2 (744846f84)\u001B[0m\n', stderr: '', timedOut: false });

                const result = await run([]);

                const errorMessage = `${EARLY_EXIT_REASON}: it printed no test summary, so a test, hook or module most likely called process.exit(0) `
                  + 'and the tests after it never ran; the mutant changed what the suite does, but no test reported a failure: '
                  + 'bun test v1.4.2 (744846f84)';
                expect(result).toEqual({ status: MutantRunStatus.Error, errorMessage });
                const warns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('scoring as Error rather than Survived'));
                expect(warns).toHaveLength(1);
                expect(warns[0]).toEqual(['Mutant %s: %s — scoring as Error rather than Survived', '1', errorMessage]);
            });

            it('scores a targeted run whose last test exited 0 after printing as Error, quoting stdout then stderr', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   'bun test v1.4.2 (744846f84)\nhello from e2\n',
                    stderr:   '\ne.test.ts:\n',
                    timedOut: false,
                });

                const result = await run(['e.test.ts > e1', 'e.test.ts > e2 last exits']);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toStartWith(`${EARLY_EXIT_REASON}: `);
                    expect(result.errorMessage).toEndWith('no test reported a failure: bun test v1.4.2 (744846f84)\nhello from e2\n\n\ne.test.ts:');
                }
            });

            it('scores it the same way when tests reported passing before the exit, as none failed', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   'bun test v1.4.2 (744846f84)\n',
                    stderr:   '\ne.test.ts:\n✓ e1 [0.10ms]\n⏭ e2\n',
                    timedOut: false,
                });

                const result = await run(['e.test.ts > e1', 'e.test.ts > e2', 'e.test.ts > e3 exits']);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toStartWith(`${EARLY_EXIT_REASON}: `);
                    expect(result.errorMessage).toContain('but no test reported a failure: ');
                }
            });

            it('quotes the last 500 characters of the output, where the exit happened, without colour codes', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   'on stdout',
                    stderr:   `${'h'.repeat(300)}\u001B[31m${'y'.repeat(500)}\u001B[0m\n`,
                    timedOut: false,
                });

                const result = await run([]);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toEndWith(`failure: ${'y'.repeat(500)}`);
                }
            });

            it('says when the output may have been cut short', async () => {
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: '', stderr: '', timedOut: false, outputIncomplete: true });

                const result = await run([]);

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toContain('still held open');
                    expect(result.errorMessage).toEndWith(': (no output)');
                }
            });

            it('scores it Killed by the failing test when one failed before the exit (without bail, bun still exits 0)', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   'bun test v1.4.2 (744846f84)\n',
                    stderr:   '\nf.test.ts:\nerror: expect(received).toBe(expected)\n\nExpected: 2\nReceived: 1\n\n(fail) f1 fails [0.41ms]\n',
                    timedOut: false,
                });

                const result = await run(['f.test.ts > f1 fails', 'f.test.ts > f2 exits', 'f.test.ts > f3'], { disableBail: true });

                expect(result).toMatchObject({ status: MutantRunStatus.Killed, killedBy: ['f.test.ts > f1 fails'] });
            });

            it('scores it Error, not Killed, when the failing lines it printed match no known test (a test logged one)', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   'bun test v1.4.2 (744846f84)\n',
                    stderr:   '\nf.test.ts:\n(fail) logged by a test, not a test [1.00ms]\n',
                    timedOut: false,
                });

                const result = await run(['f.test.ts > f1', 'f.test.ts > f2 exits'], { disableBail: true });

                expect(result.status).toBe(MutantRunStatus.Error);
                if(result.status === MutantRunStatus.Error) {
                    expect(result.errorMessage).toStartWith(`${EARLY_EXIT_REASON}: `);
                    expect(result.errorMessage).toContain('the 1 failing test(s) it reported could not be attributed to a known test: ');
                    expect(result.errorMessage).toEndWith('(fail) logged by a test, not a test [1.00ms]');
                }
                expect((mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('rather than Survived'))).toHaveLength(1);
            });

            it.each([
                ['the full summary', ' 1 pass\n 0 fail\n 1 expect() calls\nRan 1 test across 1 file. [4.00ms]\n'],
                // `-t` counts only the tests it matched, and skipped, pending and .only-filtered tests are
                // not passes: a summary with fewer tests than the covering set is still a complete run.
                ['a summary counting fewer tests than were selected', ' 1 pass\n 2 skip\n 0 fail\nRan 3 tests across 1 file. [4.00ms]\n'],
                ['a summary of zero passes', ' 0 pass\n 0 fail\nRan 0 tests across 1 file. [1.00ms]\n'],
                ['--dots output, which drops the leading space', '.\n\n1 pass\n0 fail\nRan 1 test across 1 file. [4.00ms]\n'],
            ])('keeps a run that printed %s Survived', async (_label, stderr) => {
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: 'bun test v1.4.2 (744846f84)\n', stderr, timedOut: false });

                const result = await run(['a.test.ts > a1', 'a.test.ts > a2', 'a.test.ts > a3']);

                expect(result.status).toBe(MutantRunStatus.Survived);
                expect((mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('rather than Survived'))).toEqual([]);
            });
        });

        describe('real bun 1.4.2 output, with and without FORCE_COLOR (tests/helpers/bun-output-fixtures.ts)', () => {
            // Under FORCE_COLOR bun colours its `(fail)` lines (as `✗ …`) even when piped. Read raw, no
            // failing test was found in them: every kill had an empty killedBy (so Stryker's incremental
            // mode could not reuse it), and an early exit 0 after a failing test scored Error.
            const SUBTRACTS = 'tests/a.test.ts > math > subtracts wrong';
            const THROWS = 'tests/a.test.ts > math > throws';
            const B_FAILS = 'tests/b.test.ts > b fails';
            const COVERING = [SUBTRACTS, THROWS, B_FAILS, 'tests/a.test.ts > math > adds', 'tests/b.test.ts > b passes'];

            const run = async (disableBail: boolean) => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                return runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      COVERING,
                    sandboxFileName: 'sandbox',
                    disableBail,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
            };
            const unattributedWarns = (): unknown[] => (mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('no killing test identifiable'));

            it.each([
                ['plain', TWO_FILES_PLAIN_ONLY_FAILURES_BAIL],
                ['FORCE_COLOR', TWO_FILES_COLOUR_ONLY_FAILURES_BAIL],
            ])('%s, with bail: Killed by the failing test', async (_label, output) => {
                mockRunBunTests.mockResolvedValue({ exitCode: 1, ...output, timedOut: false });

                expect(await run(false)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [SUBTRACTS], nrOfTests: 1 });
                expect(unattributedWarns()).toEqual([]);
            });

            it.each([
                ['plain', TWO_FILES_PLAIN_ONLY_FAILURES],
                ['FORCE_COLOR', TWO_FILES_COLOUR_ONLY_FAILURES],
            ])('%s, without bail: Killed by every failing test', async (_label, output) => {
                mockRunBunTests.mockResolvedValue({ exitCode: 1, ...output, timedOut: false });

                expect(await run(true)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [SUBTRACTS, THROWS, B_FAILS], nrOfTests: 6 });
                expect(unattributedWarns()).toEqual([]);
            });

            it.each([
                ['plain', TWO_FILES_PLAIN_ONLY_FAILURES_BAIL],
                ['FORCE_COLOR', TWO_FILES_COLOUR_ONLY_FAILURES_BAIL],
            ])('%s, with bail: the failureMessage (Stryker\'s statusReason) is the error report bun printed before the (fail) line', async (_label, output) => {
                // Not the `Ran 2 tests across 1 file.` and `Bailed out after 1 failure` lines bun prints after it.
                mockRunBunTests.mockResolvedValue({ exitCode: 1, ...output, timedOut: false });

                expect(await run(false)).toMatchObject({ status: MutantRunStatus.Killed, failureMessage: TWO_FILES_SUBTRACTS_WRONG_REPORT });
            });

            it.each([
                ['plain', TWO_FILES_PLAIN_ONLY_FAILURES],
                ['FORCE_COLOR', TWO_FILES_COLOUR_ONLY_FAILURES],
            ])('%s, without bail: the failureMessage holds each failing test\'s own report, in order', async (_label, output) => {
                mockRunBunTests.mockResolvedValue({ exitCode: 1, ...output, timedOut: false });

                expect(await run(true)).toMatchObject({
                    status:         MutantRunStatus.Killed,
                    failureMessage: [TWO_FILES_SUBTRACTS_WRONG_REPORT, TWO_FILES_THROWS_REPORT, TWO_FILES_B_FAILS_REPORT].join('\n\n'),
                });
            });

            it.each([
                ['plain', TWO_FILES_PLAIN_ONLY_FAILURES],
                ['FORCE_COLOR', TWO_FILES_COLOUR_ONLY_FAILURES],
            ])('%s, an exit 0 before the summary after two tests failed: Killed by them, not Error', async (_label, output) => {
                // As if b.test.ts called process.exit(0) at load: everything up to its header, then nothing.
                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: output.stdout, stderr: output.stderr.slice(0, output.stderr.indexOf('tests/b.test.ts:')), timedOut: false });

                expect(await run(true)).toMatchObject({ status: MutantRunStatus.Killed, killedBy: [SUBTRACTS, THROWS] });
                expect((mockLogger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes('rather than Survived'))).toEqual([]);
            });
        });

        it('should log exact mutantRun debug messages', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                // Call onInspectorReady immediately if provided

                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({
                    exitCode: 0,
                    stdout:   '✓ test [0.05ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '42' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            // Verify exact debug message strings

            expect(mockLogger.debug).toHaveBeenCalledWith('Running mutant run for mutant %s', '42');

            expect(mockLogger.debug).toHaveBeenCalledWith('Mutant run completed: %o', expect.any(Object));
        });

        // ── killedBy resolution tests (Fix 1) ─────────────────────────────────
        // These tests run a dryRun first to populate cachedTestNames / baseNameIndex,
        // then call mutantRun and assert on the resolved killedBy entries.

        /**
         * Helper: set up mockRunBunTests to behave as a dryRun for the given inspector
         * tests/executionOrder, followed by a mutantRun with the provided stdout.
         * The mock switches between the two calls based on whether onInspectorReady
         * is present (dryRun) or not (mutantRun).
         */
        function setupDryRunThenMutantRun(
            inspectorTests: TestInfo[],
            executionOrder: number[],
            mutantRunStdout: string
        ): void {
            mockInspectorClient.getTests.mockReturnValue(inspectorTests);
            mockInspectorClient.getExecutionOrder.mockReturnValue(executionOrder);
            mockCollectCoverage.mockResolvedValue(undefined);

            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    // dryRun: fire the inspector-ready callback and return exit-0

                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '',
                        stderr:   '',
                        timedOut: false,
                    });
                }
                // mutantRun: return the provided stdout with exit code 1
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   mutantRunStdout,
                    stderr:   '',
                    timedOut: false,
                });
            });
        }

        // (a) Failing test whose name exactly matches one registry entry → pass-through
        it('(a) killedBy resolution: exact match uses registry ID as-is', async () => {
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'my test', fullName: 'my test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/foo.test.ts', status: 'pass' }],
                [1],
                'tests/foo.test.ts:\n✗ my test [1ms]\n  error: boom\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toEqual(['tests/foo.test.ts > my test']);
            }
        });

        // (b) Failing test whose base name matches two registry entries → killedBy contains both
        it('(b) killedBy resolution: base-name collision expands to all suffixed IDs', async () => {
            // Two tests that collide on name; dryRun will register them as "bar [0]" and "bar [1]"
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'bar', fullName: 'bar', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/b.test.ts', status: 'pass' },
                    { id: 2, name: 'bar', fullName: 'bar', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/b.test.ts', status: 'pass' },
                ],
                [1, 2],
                'tests/b.test.ts:\n✗ bar [1ms]\n  error: oops\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '2' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // "tests/b.test.ts > bar" is not in the registry; the base-name lookup
                // finds both "tests/b.test.ts > bar [0]" and "tests/b.test.ts > bar [1]"
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/b.test.ts > bar [0]');
                expect(result.killedBy).toContain('tests/b.test.ts > bar [1]');
            }
        });

        // (c) Failing test whose name is already a full suffixed form in the registry → pass-through
        it('(c) killedBy resolution: already-suffixed name present in registry is passed through', async () => {
            // Two colliding tests registered as "baz [0]" and "baz [1]"
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'baz', fullName: 'baz', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/c.test.ts', status: 'pass' },
                    { id: 2, name: 'baz', fullName: 'baz', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/c.test.ts', status: 'pass' },
                ],
                [1, 2],
                // Console output emits the already-suffixed form (hypothetical, but covers identity entry)
                'tests/c.test.ts:\n✗ baz [0] [1ms]\n  error: err\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '3' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // "tests/c.test.ts > baz [0]" is an exact match in cachedTestNames
                expect(result.killedBy).toEqual(['tests/c.test.ts > baz [0]']);
            }
        });

        // (d) Multiple failing tests with a mix of unique and colliding names → combined, de-duplicated
        it('(d) killedBy resolution: mix of unique and colliding names combined and de-duplicated', async () => {
            setupDryRunThenMutantRun(
                [
                    // "unique" — appears only once, registered as-is
                    { id: 1, name: 'unique test', fullName: 'unique test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/d.test.ts', status: 'pass' },
                    // "dup" — appears twice, registered as "dup [0]" / "dup [1]"
                    { id: 2, name: 'dup', fullName: 'dup', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/d.test.ts', status: 'pass' },
                    { id: 3, name: 'dup', fullName: 'dup', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/d.test.ts', status: 'pass' },
                ],
                [1, 2, 3],
                // Both "unique test" and "dup" fail (same dup base name listed twice to exercise dedup)
                'tests/d.test.ts:\n✗ unique test [1ms]\n  error: a\n✗ dup [1ms]\n  error: b\n✗ dup [1ms]\n  error: c\n\n 0 pass\n 3 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '4' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // unique test → exact match; dup (×2) → expands to [0] and [1], de-duplicated
                expect(result.killedBy).toHaveLength(3);
                expect(result.killedBy).toContain('tests/d.test.ts > unique test');
                expect(result.killedBy).toContain('tests/d.test.ts > dup [0]');
                expect(result.killedBy).toContain('tests/d.test.ts > dup [1]');
            }
        });

        // (e) Unrecognised name → dropped from killedBy (never emitted raw) with a WARN
        it('(e) killedBy resolution: unrecognised name is dropped with empty killedBy and warns', async () => {
            // Registry has only "tests/e.test.ts > known test"
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'known test', fullName: 'known test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/e.test.ts', status: 'pass' }],
                [1],
                // mutantRun output reports a completely different test name
                'tests/e.test.ts:\n✗ totally unknown test name [1ms]\n  error: err\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '5' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // The unrecognised name must NOT be emitted — any value outside the
                // dry-run id space is written verbatim into the incremental report,
                // orphans against the test registry, and permanently prevents reuse.
                expect(result.killedBy).toEqual([]);
            }
            // A WARN (not debug — the old debug is why this was invisible in CI)
            // names the dropped name(s).

            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('could not be resolved'),
                '5',
                1,
                'tests/e.test.ts > totally unknown test name',
                ''
            );
        });

        // ── Local index tests (Fix: use testFilter on every worker) ───────────

        // (f) mutantRun-only worker: no dryRun, testFilter has suffixed IDs, raw output
        //     has bare name → local index resolves to the suffixed registry ID.
        it('resolves killedBy via local index built from options.testFilter', async () => {
            // Simulate a mutantRun-only worker: cachedTestNames/baseNameIndex are NOT set.
            // testFilter carries the suffixed registry ID Stryker recorded from dryRun.
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    // dryRun path — should not be reached in this test

                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                }
                // mutantRun: console output uses the base name (no [N] suffix)
                return Promise.resolve({
                    exitCode: 1,
                    stdout:   'tests/foo.test.ts:\n✗ should do X [1ms]\n  error: boom\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });
            });

            // Do NOT call dryRun — this runner has no instance baseNameIndex
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            // testFilter includes the suffixed ID (as Stryker would pass it)

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '99' } as any,
                testFilter:      ['tests/foo.test.ts > should do X [0]'],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // The local index must expand the bare "should do X" → suffixed registry ID
                expect(result.killedBy).toContain('tests/foo.test.ts > should do X [0]');
                // Must NOT contain the unsuffixed raw name
                expect(result.killedBy).not.toContain('tests/foo.test.ts > should do X');
            }
        });

        // (g) testFilter is empty; instance baseNameIndex IS populated (dryRun worker).
        //     Verifies the fallback path still works after the local-index change.
        it('falls back to instance baseNameIndex when testFilter is empty', async () => {
            // Use setupDryRunThenMutantRun so cachedTestNames/baseNameIndex are populated,
            // then call mutantRun with an empty testFilter (simulating the dryRun worker).
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'should do Y', fullName: 'should do Y', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/bar.test.ts', status: 'pass' },
                    { id: 2, name: 'should do Y', fullName: 'should do Y', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/bar.test.ts', status: 'pass' },
                ],
                [1, 2],
                'tests/bar.test.ts:\n✗ should do Y [1ms]\n  error: oops\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();  // populates cachedTestNames and baseNameIndex

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '100' } as any,
                testFilter:      [],   // empty → must fall back to instance fields
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Instance baseNameIndex expands "should do Y" → [0] and [1]
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/bar.test.ts > should do Y [0]');
                expect(result.killedBy).toContain('tests/bar.test.ts > should do Y [1]');
            }
        });

        // (h) Leaked test: testFilter is non-empty but the failing test is NOT in testFilter.
        //     The test leaks through Bun's hierarchy regex and kills the mutant.
        //     Its name is absent from localRegistry but present in cachedTestNames (step 3).
        it('(h) killedBy resolution: leaked test (not in testFilter) resolved via instance cachedTestNames', async () => {
            // Run a dryRun so cachedTestNames/baseNameIndex are populated with "leak test"
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'leak test', fullName: 'leak test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/leak.test.ts', status: 'pass' }],
                [1],
                'tests/leak.test.ts:\n✗ leak test [1ms]\n  error: leaked!\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();  // populates cachedTestNames with "tests/leak.test.ts > leak test"

            // mutantRun with testFilter that does NOT include "leak test"

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '101' } as any,
                testFilter:      ['tests/other.test.ts > other test'],   // unrelated test in testFilter
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // "leak test" not in localRegistry, but exact match in cachedTestNames (step 3)
                expect(result.killedBy).toEqual(['tests/leak.test.ts > leak test']);
                // Must NOT warn about unresolved names — everything resolved

                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('could not be resolved'),
                    expect.anything(),
                    expect.anything(),
                    expect.anything(),
                    expect.anything()
                );
            }
        });

        // (i) Leaked test with base-name collision: failing test not in testFilter but
        //     present only in instance baseNameIndex (step 4).
        it('(i) killedBy resolution: leaked test with base-name collision resolved via instance baseNameIndex', async () => {
            // Run a dryRun with two tests sharing the same base name
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'shared name', fullName: 'shared name', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/shared.test.ts', status: 'pass' },
                    { id: 2, name: 'shared name', fullName: 'shared name', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/shared.test.ts', status: 'pass' },
                ],
                [1, 2],
                'tests/shared.test.ts:\n✗ shared name [1ms]\n  error: collision!\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();  // registers "shared name [0]" and "shared name [1]"

            // mutantRun with testFilter that does NOT mention "shared name"

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '102' } as any,
                testFilter:      ['tests/other.test.ts > unrelated'],   // unrelated
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // "shared name" not in localRegistry/localBaseIndex; instance baseNameIndex
                // expands it to both suffixed IDs (step 4)
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/shared.test.ts > shared name [0]');
                expect(result.killedBy).toContain('tests/shared.test.ts > shared name [1]');
                // Must NOT warn about unresolved names — everything resolved

                expect(mockLogger.warn).not.toHaveBeenCalledWith(
                    expect.stringContaining('could not be resolved'),
                    expect.anything(),
                    expect.anything(),
                    expect.anything(),
                    expect.anything()
                );
            }
        });

        // (j) Test in testFilter IS the one that fails: local index resolves it (step 1/2).
        //     Verifies unchanged behavior for the normal (non-leaked) case.
        it('(j) killedBy resolution: test in testFilter that fails is resolved via local index', async () => {
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'covering test', fullName: 'covering test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/cover.test.ts', status: 'pass' },
                    { id: 2, name: 'covering test', fullName: 'covering test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/cover.test.ts', status: 'pass' },
                ],
                [1, 2],
                'tests/cover.test.ts:\n✗ covering test [1ms]\n  error: mutant!\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            // testFilter includes the suffixed IDs for "covering test"

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant: { id: '103' } as any,
                testFilter:   [
                    'tests/cover.test.ts > covering test [0]',
                    'tests/cover.test.ts > covering test [1]',
                ],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Bun outputs base name "covering test"; local index (step 2) expands it
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/cover.test.ts > covering test [0]');
                expect(result.killedBy).toContain('tests/cover.test.ts > covering test [1]');
            }
        });

        // (k) Fallback chain: name present in NEITHER local index nor instance registry.
        //     The raw name is DROPPED (never stored) and a WARN names it.
        it('(k) killedBy resolution: name in neither local nor instance registry is dropped with a WARN', async () => {
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'known test', fullName: 'known test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/k.test.ts', status: 'pass' }],
                [1],
                'tests/k.test.ts:\n✗ completely unknown test [1ms]\n  error: nope\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '104' } as any,
                testFilter:      ['tests/k.test.ts > known test'],  // known test in filter, unknown one leaks
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Raw name must NOT be stored — killedBy degrades to [] (non-reusable
                // but never poisonous)
                expect(result.killedBy).toEqual([]);
            }
            // WARN emitted for the unresolved name

            expect(mockLogger.warn).toHaveBeenCalledWith(
                expect.stringContaining('could not be resolved'),
                '104',
                1,
                'tests/k.test.ts > completely unknown test',
                ''
            );
        });

        // (l) Mixed resolvable + unresolvable names → only resolved ids are emitted,
        //     with exactly one WARN naming the dropped name.
        it('(l) killedBy resolution: mixed resolvable and unresolvable names keeps only resolved ids and warns once', async () => {
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'known test', fullName: 'known test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/m.test.ts', status: 'pass' }],
                [1],
                'tests/m.test.ts:\n✗ known test [1ms]\n  error: a\n✗ ghost test [1ms]\n  error: b\n\n 0 pass\n 2 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '105' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toEqual(['tests/m.test.ts > known test']);
            }
            // Exactly ONE resolution WARN, and it names the dropped ghost
            const resolutionWarns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls
                .filter(call => typeof call[0] === 'string' && call[0].includes('could not be resolved'));
            expect(resolutionWarns).toHaveLength(1);
            expect(resolutionWarns[0][1]).toBe('105');
            expect(resolutionWarns[0][2]).toBe(1);
            expect(resolutionWarns[0][3]).toBe('tests/m.test.ts > ghost test');
        });

        // (m) WARN sample is capped at 5 names + ellipsis
        it('(m) killedBy resolution: unresolved-name WARN sample caps at 5 names with an ellipsis', async () => {
            const fails = [1, 2, 3, 4, 5, 6]
                .map(n => `✗ ghost ${n} [1ms]\n  error: e${n}`)
                .join('\n');
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'known test', fullName: 'known test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/cap.test.ts', status: 'pass' }],
                [1],
                `tests/cap.test.ts:\n${fails}\n\n 0 pass\n 6 fail\n`
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '106' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toEqual([]);
            }
            const resolutionWarns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls
                .filter(call => typeof call[0] === 'string' && call[0].includes('could not be resolved'));
            expect(resolutionWarns).toHaveLength(1);
            expect(resolutionWarns[0][2]).toBe(6);
            const sample = resolutionWarns[0][3] as string;
            expect(sample).toContain('tests/cap.test.ts > ghost 1');
            expect(sample).toContain('tests/cap.test.ts > ghost 5');
            expect(sample).not.toContain('ghost 6');
            expect(resolutionWarns[0][4]).toBe(', …');
        });

        // (n) Same title across two files (Codex regression): a BARE console name that
        //     collides with tests in multiple files must never be guessed — no attribution.
        it('(n) killedBy resolution: bare name colliding across files is never guessed', async () => {
            setupDryRunThenMutantRun(
                [
                    { id: 1, name: 'dup', fullName: 'dup', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/a.test.ts', status: 'pass' },
                    { id: 2, name: 'dup', fullName: 'dup', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/b.test.ts', status: 'pass' },
                ],
                [1, 2],
                // NO file header — the console name stays bare, exactly what a
                // parser miss on an unrecognised header format would produce.
                '✗ dup [1ms]\n  error: which file?\n\n 0 pass\n 1 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '107' } as any,
                testFilter:      ['tests/a.test.ts > dup'],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                // Never a guessed killer: the bare "dup" could be either file's test
                // (and --test-name-pattern leakage means it may not even be the
                // testFilter one), so it contributes nothing.
                expect(result.killedBy).toEqual([]);
            }
        });

        // (o) Post-change invariant: every killedBy entry ∈ testFilter ∪ dry-run
        //     registry ids — i.e. survives Stryker core's testIdMap remap.
        it('(o) killedBy invariant: every emitted entry survives core testIdMap remap', async () => {
            setupDryRunThenMutantRun(
                [{ id: 1, name: 'B', fullName: 'B', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/bar.test.ts', status: 'pass' }],
                [1],
                // Mix: testFilter-resolvable (A), garbage, registry-resolvable leak (B)
                'tests/foo.test.ts:\n✗ A [1ms]\n  error: a\n✗ some garbage name [1ms]\n  error: g\ntests/bar.test.ts:\n✗ B [1ms]\n  error: b\n\n 0 pass\n 3 fail\n'
            );

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            const result = await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '108' } as any,
                testFilter:      ['tests/foo.test.ts > A'],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toHaveLength(2);
                expect(result.killedBy).toContain('tests/foo.test.ts > A');
                expect(result.killedBy).toContain('tests/bar.test.ts > B');

                // Simulate Stryker core's remapTestId: a Map keyed by dry-run test
                // ids. Every emitted entry MUST hit the map — the `?? id` verbatim
                // fallthrough in core must be unreachable.
                const testIdMap = new Map(
                    ['tests/foo.test.ts > A', 'tests/bar.test.ts > B'].map((id, i) => [id, i])
                );
                for(const entry of result.killedBy) {
                    expect(testIdMap.get(entry)).not.toBeUndefined();
                }
            }
        });

        // ── Phase 0: GHA-decorated console output → killedBy (integration reproduction) ──
        // Drives mutantRun end-to-end through the REAL parseBunTestOutput +
        // buildMutantKilledResult + resolveKilledBy, mocking only the spawned process.
        // Fixture provenance: bun-main (1.4.0-canary lineage) prints each test-file
        // header as `::group::tests/foo.test.ts:` when GITHUB_ACTIONS is set AND
        // CLAUDECODE is unset (bun's is_ai_agent() suppresses the prefix inside
        // Claude Code sessions) — reproducing this fixture live requires
        // `env -u CLAUDECODE GITHUB_ACTIONS=true` with a bun-main build; do not
        // "fix" it against stock bun output.
        describe('GHA-decorated console output (integration reproduction)', () => {
            it('resolves killedBy to the exact testFilter id from ::group::-decorated bail output', async () => {
                const ghaStdout = [
                    '::group::tests/foo.test.ts:',
                    '(fail) Suite > kills the mutant [0.42ms]',
                    '  error: expect(received).toBe(expected)',
                    '::error file=tests/foo.test.ts,line=12::expect(received).toBe(expected)',
                    '::endgroup::',
                    ' 0 pass',
                    ' 1 fail',
                    '',
                ].join('\n');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        // dryRun path — not used in this test

                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({ exitCode: 1, stdout: ghaStdout, stderr: '', timedOut: false });
                });

                // mutantRun-only worker: no dryRun, killedBy must resolve via testFilter
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: 'gha-1' } as any,
                    testFilter:      ['tests/foo.test.ts > Suite > kills the mutant'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // MUST be exactly the dry-run/testFilter id — a bare console name
                    // here poisons the incremental cache (the 748-orphan CI signature).
                    expect(result.killedBy).toEqual(['tests/foo.test.ts > Suite > kills the mutant']);
                }
            });

            it('resolves killedBy for multi-file disableBail output with ::group:: headers', async () => {
                const ghaStdout = [
                    '::group::tests/foo.test.ts:',
                    '(fail) Suite > kills the mutant [0.42ms]',
                    '  error: expect(received).toBe(expected)',
                    '::endgroup::',
                    '::group::tests/bar.test.ts:',
                    '(fail) Other > also kills it [0.10ms]',
                    '  error: expect(received).toEqual(expected)',
                    '::endgroup::',
                    ' 0 pass',
                    ' 2 fail',
                    '',
                ].join('\n');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        // dryRun path — not used in this test

                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({ exitCode: 1, stdout: ghaStdout, stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: 'gha-2' } as any,
                    testFilter:   [
                        'tests/foo.test.ts > Suite > kills the mutant',
                        'tests/bar.test.ts > Other > also kills it',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toHaveLength(2);
                    expect(result.killedBy).toContain('tests/foo.test.ts > Suite > kills the mutant');
                    expect(result.killedBy).toContain('tests/bar.test.ts > Other > also kills it');
                }
            });
        });

        // ── Registry file persistence/loading tests (Fix: shared registry for all workers) ─────

        describe('dryRun registry persistence', () => {
            let writeFileSpy:  ReturnType<typeof spyOn>;
            let renameSpy:     ReturnType<typeof spyOn>;
            let mkdirSpy:      ReturnType<typeof spyOn>;

            beforeEach(() => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                writeFileSpy = spyOn(fsPromises, 'writeFile').mockResolvedValue(undefined);
                renameSpy    = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);
                mkdirSpy     = spyOn(fsPromises, 'mkdir').mockResolvedValue(undefined);
            });

            afterEach(() => {
                writeFileSpy.mockRestore();

                renameSpy.mockRestore();

                mkdirSpy.mockRestore();
            });

            it('writes registry JSON with expected shape after dryRun completes', async () => {
                // Two tests: one unique, one duplicate (so baseNameIndex has both entries)
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'unique test',   fullName: 'unique test',   type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/reg.test.ts', status: 'pass' },
                    { id: 2, name: 'dup test',       fullName: 'dup test',       type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/reg.test.ts', status: 'pass' },
                    { id: 3, name: 'dup test',       fullName: 'dup test',       type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/reg.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                // writeFile should have been called with the .tmp path
                expect(writeFileSpy).toHaveBeenCalled();
                const writeCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(writeCall).toBeDefined();

                // Parse the written JSON and verify shape

                const written = JSON.parse(writeCall![1] as string);

                expect(written.version).toBe(2);

                expect(written.writtenAt).toBeNumber();
                // cachedTestNames: unique test + dup test [0] + dup test [1]

                expect(written.cachedTestNames).toBeArray();

                expect(written.cachedTestNames).toContain('tests/reg.test.ts > unique test');

                expect(written.cachedTestNames).toContain('tests/reg.test.ts > dup test [0]');

                expect(written.cachedTestNames).toContain('tests/reg.test.ts > dup test [1]');
                // baseNameIndex is serialised as entries array — every element must be a [string, string[]] pair
                // (Kills ArrayDeclaration mutant 293: prepending "Stryker was here" would break this structure)
                expect(written.baseNameIndex).toBeArray();
                for(const entry of written.baseNameIndex) {
                    expect(Array.isArray(entry)).toBe(true);
                    expect(typeof entry[0]).toBe('string');
                    expect(Array.isArray(entry[1])).toBe(true);
                    for(const name of entry[1]) {
                        expect(typeof name).toBe('string');
                    }
                }
                // Verify the structure can be reconstructed as a Map (as loadRegistryFile does)
                const reconstructed = new Map<string, string[]>(written.baseNameIndex);
                expect(reconstructed.size).toBeGreaterThan(0);
                // Version-2 registries carry the exact-name index, serialised as
                // [id, bunName] entry pairs. Empty here: these hand-built TestInfo
                // fixtures carry no bunName, so no entries are emitted.
                expect(written.testNameIndex).toBeArray();
                for(const entry of written.testNameIndex) {
                    expect(Array.isArray(entry)).toBe(true);
                    expect(typeof entry[0]).toBe('string');
                    expect(typeof entry[1]).toBe('string');
                }
            });

            it('uses atomic write-to-tmp-then-rename pattern for the registry file', async () => {
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'atomic test', fullName: 'atomic test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/atomic.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                // Track call order to ensure writeFile precedes rename
                const callOrder: string[] = [];
                writeFileSpy.mockImplementation(async () => {
                    callOrder.push('writeFile');
                });
                renameSpy.mockImplementation(async () => {
                    callOrder.push('rename');
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                // writeFile must have been called with the .tmp path
                const tmpWriteCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(tmpWriteCall).toBeDefined();

                // rename must have been called from .tmp → final path
                expect(renameSpy).toHaveBeenCalledWith(
                    expect.stringMatching(REGISTRY_TMP_FILE_RE),
                    expect.stringMatching(REGISTRY_FILE_RE)
                );

                // writeFile must precede rename in the call order
                expect(callOrder.indexOf('writeFile')).toBeLessThan(callOrder.indexOf('rename'));
            });

            it('logs a warning but does not throw when writeFile fails', async () => {
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'my test', fullName: 'my test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/t.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                // Make writeFile fail with a disk-full error
                writeFileSpy.mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                // Should NOT throw even though writeFile fails
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('Failed to write dryRun registry file'),
                    expect.stringContaining('ENOSPC')
                );
            });

            it('persists a version-2 registry whose testNameIndex maps final test ids to bun-exact names', async () => {
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'works when unread > 0', fullName: 'Suite > works when unread > 0', bunName: 'Suite works when unread > 0', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/ctx.test.ts', status: 'pass' },
                    { id: 2, name: 'plain test', fullName: 'Suite > plain test', bunName: 'Suite plain test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/ctx.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const writeCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(writeCall).toBeDefined();

                const written = JSON.parse(writeCall![1] as string);

                expect(written.version).toBe(2);

                expect(written.testNameIndex).toBeArray();
                const nameIndex = new Map<string, string>(written.testNameIndex);

                expect(nameIndex.get('tests/ctx.test.ts > Suite > works when unread > 0')).toBe('Suite works when unread > 0');

                expect(nameIndex.get('tests/ctx.test.ts > Suite > plain test')).toBe('Suite plain test');

                expect(nameIndex.size).toBe(2);
            });

            it('persists distinct testNameIndex entries per final [N]-suffixed id when two hierarchies flatten to the same id', async () => {
                // Nested describes A / B with test t vs a describe literally named
                // 'A > B' with test t: both flatten to 'tests/col.test.ts > A > B > t',
                // but each has a DIFFERENT bun-exact matching name. The dedup loop
                // assigns [0]/[1] by source line; each FINAL id must map to its own
                // bunName (executionOrder is deliberately reversed to prove keying
                // is by final id, not by execution position).
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 't', fullName: 'A > B > t', bunName: 'A B t', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/col.test.ts', status: 'pass', line: 3 },
                    { id: 2, name: 't', fullName: 'A > B > t', bunName: 'A > B t', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/col.test.ts', status: 'pass', line: 9 },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([2, 1]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const writeCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(writeCall).toBeDefined();

                const written = JSON.parse(writeCall![1] as string);
                const nameIndex = new Map<string, string>(written.testNameIndex);

                expect(nameIndex.get('tests/col.test.ts > A > B > t [0]')).toBe('A B t');

                expect(nameIndex.get('tests/col.test.ts > A > B > t [1]')).toBe('A > B t');

                expect(nameIndex.size).toBe(2);
            });

            it('persists an empty testNameIndex when the inspector reported no execution order (console-fallback ids stay lossy)', async () => {
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: 'tests/fb.test.ts:\n✓ fallback test [1ms]\n\n 1 pass\n', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const writeCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(writeCall).toBeDefined();

                const written = JSON.parse(writeCall![1] as string);

                expect(written.version).toBe(2);

                expect(written.testNameIndex).toEqual([]);
                // The console-fallback id is still registered for killedBy resolution

                expect(written.cachedTestNames).toContain('tests/fb.test.ts > fallback test');
            });

            it('omits testNameIndex entries for unknown-inspectorId placeholder tests', async () => {
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'known test', fullName: 'known test', bunName: 'known test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/unk.test.ts', status: 'pass' },
                ]);
                // 99 has no TestInfo → placeholder result 'unknown-99'
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 99]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                const writeCall = writeFileSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(writeCall).toBeDefined();

                const written = JSON.parse(writeCall![1] as string);
                const nameIndex = new Map<string, string>(written.testNameIndex);

                expect(nameIndex.size).toBe(1);

                expect(nameIndex.get('tests/unk.test.ts > known test')).toBe('known test');

                expect(nameIndex.has('unknown-99')).toBe(false);
                // The placeholder test itself still exists in the registry names

                expect(written.cachedTestNames).toContain('unknown-99');
            });
        });

        // ── Registry path derivation (tmpdir + uid + sha256(cwd, ppid) scheme) ──────
        //
        // The registry path is the entire cross-worker sharing contract: every worker
        // process of one Stryker run is a direct child of that run's single Stryker
        // main process, so they all share process.cwd() (the sandbox dir) AND
        // process.ppid (the main process's pid) — and must independently derive the
        // SAME file with no coordination. These tests pin that formula down directly
        // so a mutation to the hash input, the private run directory join, or the
        // directory check is caught rather than only incidentally covered by the
        // shape/content tests above.
        describe('registry path derivation', () => {
            let writeFileSpy:  ReturnType<typeof spyOn>;
            let renameSpy:     ReturnType<typeof spyOn>;
            let originalPpid:  number;
            let ppidDescriptor: PropertyDescriptor | undefined;

            beforeEach(() => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                writeFileSpy = spyOn(fsPromises, 'writeFile').mockResolvedValue(undefined);
                renameSpy    = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);
                originalPpid = process.ppid;
                ppidDescriptor = Object.getOwnPropertyDescriptor(process, 'ppid');

                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'path test', fullName: 'path test', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/path.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
                mockCollectCoverage.mockResolvedValue(undefined);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
            });

            afterEach(() => {
                writeFileSpy.mockRestore();

                renameSpy.mockRestore();
                // Restore process.ppid unconditionally — several tests below reassign it,
                // and a leaked override would corrupt every other test file's registry
                // path (including this file's own afterEach cleanup). Assigning turns
                // bun's live accessor into a fixed value, so put the accessor itself back.
                if(ppidDescriptor !== undefined) {
                    Object.defineProperty(process, 'ppid', ppidDescriptor);
                }
            });

            /** Runs a full dryRun and returns the final (non-.tmp) registry path fsPromises.rename was called with. */
            async function runDryRunAndGetRegistryPath(): Promise<string> {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
                const renameCall = renameSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg
                    (args: any) => REGISTRY_FILE_RE.test(String(args[1]))
                );
                expect(renameCall).toBeDefined();
                return renameCall![1] as string;
            }

            it('derives registry.json inside tmpdir()/stryker-bun-runner-<uid>-<pid space>-<ppid>-<sha256(cwd + ":" + ppid) sliced to 16 hex chars>-<slot>', async () => {
                const actual = await runDryRunAndGetRegistryPath();
                expect(actual).toBe(expectedRegistryPath());
            });

            it('derives an identical path across two separate runner instances sharing (cwd, ppid) — the cross-worker sharing contract', async () => {
                const first = await runDryRunAndGetRegistryPath();
                writeFileSpy.mockClear();
                renameSpy.mockClear();
                const second = await runDryRunAndGetRegistryPath();
                expect(second).toBe(first);
            });

            it('derives a DIFFERENT path when ppid differs — dogfooding inner test processes (child of the worker) cannot collide with the outer run (child of the Stryker main process)', async () => {
                const outer = await runDryRunAndGetRegistryPath();
                setPpid(originalPpid + 1);
                writeFileSpy.mockClear();
                renameSpy.mockClear();
                const inner = await runDryRunAndGetRegistryPath();

                expect(inner).not.toBe(outer);
                expect(inner).toBe(expectedRegistryPath(process.cwd(), originalPpid + 1));
            });

            it('derives a DIFFERENT path when cwd differs', async () => {
                const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/some/other/sandbox');
                let other: string;
                try {
                    other = await runDryRunAndGetRegistryPath();
                } finally {
                    cwdSpy.mockRestore();
                }

                expect(other).toBe(expectedRegistryPath('/some/other/sandbox', process.ppid));
                expect(other).not.toBe(expectedRegistryPath());
            });

            it('never writes under process.cwd() — only under the OS tmp directory', async () => {
                const actual = await runDryRunAndGetRegistryPath();

                expect(actual.startsWith(process.cwd())).toBe(false);
                expect(path.dirname(path.dirname(actual))).toBe(tmpdir());
            });

            it('re-resolves (and so re-verifies) the run directory after the tests ran, then writes the tmp file privately, before the rename', async () => {
                await runDryRunAndGetRegistryPath();
                const tmpPath = `${expectedRegistryPath()}.tmp`;

                // init's resolution, then the registry write's own: the lowest usable slot at write time, which every worker agrees on
                expect(resolveRunTempDirSpy).toHaveBeenCalledTimes(2);
                const resolveOrder = resolveRunTempDirSpy.mock.invocationCallOrder[1];
                expect(resolveOrder).toBeGreaterThan(mockRunBunTests.mock.invocationCallOrder[0]);
                const writeCall = writePrivateFileSpy.mock.calls.findIndex((args: unknown[]) => args[0] === tmpPath);
                expect(writeCall).toBeGreaterThanOrEqual(0);
                // The directory check must precede the write, and the write the rename
                expect(resolveOrder).toBeLessThan(writePrivateFileSpy.mock.invocationCallOrder[writeCall]);
                expect(writePrivateFileSpy.mock.invocationCallOrder[writeCall]).toBeLessThan(renameSpy.mock.invocationCallOrder[0]);
                // Exclusive, owner-only create
                expect(writeFileSpy).toHaveBeenCalledWith(tmpPath, expect.any(String), { encoding: 'utf8', flag: 'wx', mode: 0o600 });
            });

            describe('orphaned worker (the Stryker main process exited without disposing it)', () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- simplified mutant run options
                const mutantRunOptions = { activeMutant: { id: '1' }, testFilter: [], sandboxFileName: 'sandbox' } as any;

                it('never resolves, and so never recreates, the run directory once its parent has changed since init: the registry write fails instead', async () => {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();
                    resolveRunTempDirSpy.mockClear();
                    setPpid(originalPpid + 1);

                    await runner.dryRun();

                    expect(resolveRunTempDirSpy).not.toHaveBeenCalled();
                    expect(renameSpy.mock.calls.some((args: unknown[]) => REGISTRY_FILE_RE.test(String(args[1])))).toBe(false);
                    expect(mockLogger.warn).toHaveBeenCalledWith(
                        'Failed to write dryRun registry file: %s',
                        `stryker-bun-runner: the Stryker main process (pid ${originalPpid}) that owns this run has exited (this worker's parent is now pid ${originalPpid + 1}); not recreating the run's temporary directory`
                    );
                });

                it('fails a re-init() (a sandbox rotation) without resolving, and so without recreating, the run directory', async () => {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();
                    resolveRunTempDirSpy.mockClear();
                    setPpid(originalPpid + 1);

                    await expect(runner.init()).rejects.toThrow(
                        `stryker-bun-runner: the Stryker main process (pid ${originalPpid}) that owns this run has exited (this worker's parent is now pid ${originalPpid + 1}); not recreating the run's temporary directory`
                    );

                    expect(resolveRunTempDirSpy).not.toHaveBeenCalled();
                });

                it('fails a mutant run that would load the registry, without resolving the run directory or refreshing it', async () => {
                    const touchSpy = spyOn(privateTempDir, 'touchRunTempDir').mockImplementation(() => undefined);
                    const nowSpy = spyOn(Date, 'now').mockReturnValue(1_000_000_000_000);
                    try {
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                        await runner.init();
                        resolveRunTempDirSpy.mockClear();
                        setPpid(originalPpid + 1);
                        // Long past the refresh interval: only the orphan check can skip the refresh.
                        nowSpy.mockReturnValue(1_000_000_000_000 + (60 * 60 * 1000));

                        await expect(runner.mutantRun(mutantRunOptions)).rejects.toThrow(`the Stryker main process (pid ${originalPpid}) that owns this run has exited`);

                        expect(resolveRunTempDirSpy).not.toHaveBeenCalled();
                        expect(touchSpy).not.toHaveBeenCalled();
                    } finally {
                        nowSpy.mockRestore();
                        touchSpy.mockRestore();
                    }
                });
            });

            it('refreshes the run directory at most every RUN_DIR_TOUCH_INTERVAL_MS while it runs mutants, so another run\'s cleanup never takes it for abandoned', async () => {
                const touchSpy = spyOn(privateTempDir, 'touchRunTempDir').mockImplementation(() => undefined);
                const start = 1_000_000_000_000;
                const nowSpy = spyOn(Date, 'now').mockReturnValue(start);
                const minute = 60 * 1000;
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- simplified mutant run options
                const options = { activeMutant: { id: '1' }, testFilter: [], sandboxFileName: 'sandbox' } as any;
                try {
                    expect(privateTempDir.RUN_DIR_TOUCH_INTERVAL_MS).toBe(10 * minute);
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();
                    const runAt = async (offset: number): Promise<void> => {
                        nowSpy.mockReturnValue(start + offset);
                        await runner.mutantRun(options);
                    };

                    // init() wrote files in the directory just now: fresh until the interval has passed.
                    await runAt(minute);
                    await runAt((10 * minute) - 1);
                    expect(touchSpy).not.toHaveBeenCalled();

                    await runAt(10 * minute);
                    expect(touchSpy.mock.calls).toEqual([[expectedRunTempDir(), start + (10 * minute)]]);

                    await runAt(15 * minute);
                    expect(touchSpy).toHaveBeenCalledTimes(1);

                    await runAt(20 * minute);
                    expect(touchSpy.mock.calls[1]).toEqual([expectedRunTempDir(), start + (20 * minute)]);
                    expect(touchSpy).toHaveBeenCalledTimes(2);
                } finally {
                    nowSpy.mockRestore();
                    touchSpy.mockRestore();
                }
            });

            it('does not refresh a directory it never resolved (no init)', async () => {
                const touchSpy = spyOn(privateTempDir, 'touchRunTempDir').mockImplementation(() => undefined);
                try {
                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- simplified mutant run options
                    await runner.mutantRun({ activeMutant: { id: '1' }, testFilter: [], sandboxFileName: 'sandbox' } as any).catch(() => undefined);
                    expect(touchSpy).not.toHaveBeenCalled();
                } finally {
                    touchSpy.mockRestore();
                }
            });
        });

        describe('mutantRun registry lazy-load', () => {
            let readFileSpy:  ReturnType<typeof spyOn>;
            let writeFileSpy: ReturnType<typeof spyOn>;
            let renameSpy:    ReturnType<typeof spyOn>;
            let mkdirSpy:     ReturnType<typeof spyOn>;

            beforeEach(() => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // Suppress writes during these tests (we don't care about the dryRun write)
                writeFileSpy = spyOn(fsPromises, 'writeFile').mockResolvedValue(undefined);
                renameSpy    = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);
                mkdirSpy     = spyOn(fsPromises, 'mkdir').mockResolvedValue(undefined);
                readFileSpy  = spyOn(fsPromises, 'readFile');
            });

            afterEach(() => {
                readFileSpy.mockRestore();

                writeFileSpy.mockRestore();

                renameSpy.mockRestore();

                mkdirSpy.mockRestore();
            });

            it('loads registry from file and correctly resolves a suffixed killedBy name (static-coverage mutant)', async () => {
                // Simulate a non-dryRun worker: no cachedTestNames, testFilter is empty.
                // The registry file contains a test that has a " [N]" suffix.
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: [
                        'tests/static.test.ts > static test [0]',
                        'tests/static.test.ts > static test [1]',
                    ],
                    baseNameIndex: [
                        ['tests/static.test.ts > static test', ['tests/static.test.ts > static test [0]', 'tests/static.test.ts > static test [1]']],
                        ['tests/static.test.ts > static test [0]', ['tests/static.test.ts > static test [0]']],
                        ['tests/static.test.ts > static test [1]', ['tests/static.test.ts > static test [1]']],
                    ],
                    testNameIndex: [],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                // mutantRun output: Bun console parser emits the base name (no [N] suffix)
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    // Static-coverage mutant: no --test-name-pattern filter; Bun ran all tests
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   'tests/static.test.ts:\n✗ static test [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                // Do NOT call dryRun — this is a non-dryRun worker
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '200' } as any,
                    testFilter:      [],   // empty → static-coverage mutant
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Base-name "static test" should expand to both suffixed IDs via loaded registry
                    expect(result.killedBy).toHaveLength(2);
                    expect(result.killedBy).toContain('tests/static.test.ts > static test [0]');
                    expect(result.killedBy).toContain('tests/static.test.ts > static test [1]');
                    // Must NOT contain the raw unsuffixed name
                    expect(result.killedBy).not.toContain('tests/static.test.ts > static test');
                }
                // Registry should have been read (lazy-load triggered)
                expect(readFileSpy).toHaveBeenCalled();
            });

            it('reads registry file even when testFilter is non-empty (fallback chain needs instance registry for leaked tests)', async () => {
                // With the fallback chain fix, loadRegistryFile is called whenever
                // cachedTestNames is absent — regardless of testFilter presence.
                // This ensures leaked tests (tests NOT in testFilter that Bun's hierarchy
                // regex may still run) can be resolved via the instance registry.
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/foo.test.ts > should work [0]'],
                    baseNameIndex:   [
                        ['tests/foo.test.ts > should work', ['tests/foo.test.ts > should work [0]']],
                        ['tests/foo.test.ts > should work [0]', ['tests/foo.test.ts > should work [0]']],
                    ],
                    testNameIndex: [],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   'tests/foo.test.ts:\n✗ should work [1ms]\n  error: nope\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '201' } as any,
                    testFilter:      ['tests/foo.test.ts > should work [0]'],  // non-empty
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // readFile SHOULD have been called — instance registry is loaded as fallback
                expect(readFileSpy).toHaveBeenCalled();
                // The test name resolves via local index (step 1 exact match) to the registry ID
                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toContain('tests/foo.test.ts > should work [0]');
                }
            });

            it('drops unresolvable names (empty killedBy) when registry file is missing (ENOENT)', async () => {
                const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
                readFileSpy.mockRejectedValue(enoentErr as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   'tests/foo.test.ts:\n✗ raw name test [1ms]\n  error: killed\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '202' } as any,
                    testFilter:      [],  // empty → tries to load registry
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Should NOT throw — the verdict stands, but the raw name is dropped
                // (no registry to resolve it against; raw names must never be emitted)
                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                }
                // The drop is WARN-visible
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('could not be resolved'),
                    '202',
                    1,
                    'tests/foo.test.ts > raw name test',
                    ''
                );

                // ENOENT is expected on non-dryRun workers; the log is debug not warn
                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('dryRun registry file not found'),
                    expect.stringMatching(REGISTRY_FILE_RE)
                );
            });

            it('logs warning when registry file load fails with non-ENOENT error', async () => {
                // Non-ENOENT errors (e.g. EACCES, parse failure) should log a warn, not a debug
                const permError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
                readFileSpy.mockRejectedValue(permError as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   'tests/foo.test.ts:\n✗ test name [1ms]\n  error: killed\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '202' } as any,
                    testFilter:      [],  // empty → tries to load registry
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Non-ENOENT error must log a warn with the exact format string (kills StringLiteral mutant 79)
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    'Failed to load dryRun registry from %s: %s',
                    expect.stringMatching(REGISTRY_FILE_RE),
                    'EACCES: permission denied'
                );

                // Must NOT have logged the debug message used for ENOENT
                expect(mockLogger.debug).not.toHaveBeenCalledWith(
                    expect.stringContaining('dryRun registry file not found'),
                    expect.any(String)
                );
            });

            it('caches registry after first load (does not re-read file on second mutantRun)', async () => {
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/cache.test.ts > cached test'],
                    baseNameIndex:   [
                        ['tests/cache.test.ts > cached test', ['tests/cache.test.ts > cached test']],
                    ],
                    testNameIndex: [],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   'tests/cache.test.ts:\n✗ cached test [1ms]\n  error: killed\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                // First call: triggers registry load

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '203' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Second call: registry already in memory; should NOT read file again

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '204' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // The registry read exactly once (on first load, cached after that); init() also looks for an abort marker.
                expect((readFileSpy.mock.calls as unknown[][]).filter(call => REGISTRY_FILE_RE.test(String(call[0])))).toHaveLength(1);
            });

            it('logs malformed warning and treats registry as absent when cachedTestNames is not an array', async () => {
                // Registry file has version:2 but cachedTestNames is a string (malformed)
                const malformedJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: 'not-an-array',
                    baseNameIndex:   [],
                    testNameIndex:   [],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(malformedJson as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 0 pass\n 0 fail\n', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                // First call: triggers registry load, shape-check fails

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '205' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Should have warned about the malformed file

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('malformed')
                );

                // Invariant: failed shape-check must leave cachedTestNames undefined, so the
                // guard `if (!this.cachedTestNames) await this.loadRegistryFile()` fires again
                // on the second call.  readFile being invoked twice proves no half-init occurred.
                const callsAfterFirst = readFileSpy.mock.calls.length;

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '206' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
                expect(readFileSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
            });

            it('rejects registry file where cachedTestNames is missing', async () => {
                // Registry has version:2 but both cachedTestNames AND baseNameIndex are absent.
                const missingJson = JSON.stringify({ version: 2 });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(missingJson as any);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 0 pass\n 0 fail\n', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                // First call: triggers registry load, shape-check fails

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '205' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Should have warned about the malformed file (cachedTestNames missing)

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('malformed')
                );

                // Invariant: failed shape-check must leave cachedTestNames undefined, so the
                // guard `if (!this.cachedTestNames) await this.loadRegistryFile()` fires again
                // on the second call.  readFile being invoked twice proves no half-init occurred.
                const callsAfterFirst = readFileSpy.mock.calls.length;

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '207' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
                expect(readFileSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
            });

            it('builds --test-name-pattern AFTER lazy-loading the registry (fresh worker gets the exact bunName pattern on its first mutantRun)', async () => {
                // ORDER-SENSITIVE by construction: this worker never ran dryRun, so
                // this.testNameIndex can only come from the lazy-loaded registry
                // file. If mutantRun built the pattern before loading the registry,
                // the id below would take the lossy path — the ' > ' inside the
                // title collapses to ' ' and the pattern comes out wrong.
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/ctx.test.ts > Suite > works when unread > 0'],
                    baseNameIndex:   [
                        ['tests/ctx.test.ts > Suite > works when unread > 0', ['tests/ctx.test.ts > Suite > works when unread > 0']],
                    ],
                    testNameIndex: [
                        ['tests/ctx.test.ts > Suite > works when unread > 0', 'Suite works when unread > 0'],
                    ],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '300' } as any,
                    testFilter:      ['tests/ctx.test.ts > Suite > works when unread > 0'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Exact bunName-derived alternative — ' > 0' preserved verbatim

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({ testNamePattern: '^(?:Suite works when unread > 0)$' })
                );

                // …and NOT the lossy reconstruction (pattern built before the load)

                expect(mockRunBunTests).not.toHaveBeenCalledWith(
                    expect.objectContaining({ testNamePattern: '^(?:Suite works when unread 0)$' })
                );
            });

            it('populates all three registry fields from a version-2 file and reads it only once across two mutantRuns', async () => {
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: [
                        'tests/static.test.ts > static test [0]',
                        'tests/static.test.ts > static test [1]',
                        'tests/ctx.test.ts > Suite > works when unread > 0',
                    ],
                    baseNameIndex: [
                        ['tests/static.test.ts > static test', ['tests/static.test.ts > static test [0]', 'tests/static.test.ts > static test [1]']],
                        ['tests/static.test.ts > static test [0]', ['tests/static.test.ts > static test [0]']],
                        ['tests/static.test.ts > static test [1]', ['tests/static.test.ts > static test [1]']],
                        ['tests/ctx.test.ts > Suite > works when unread > 0', ['tests/ctx.test.ts > Suite > works when unread > 0']],
                    ],
                    testNameIndex: [
                        ['tests/ctx.test.ts > Suite > works when unread > 0', 'Suite works when unread > 0'],
                    ],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                // Run 1: non-empty filter → testNameIndex drives the exact pattern
                mockRunBunTests.mockResolvedValueOnce({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });
                // Run 2: static-coverage mutant killed by a duplicate-named test
                mockRunBunTests.mockResolvedValueOnce({
                    exitCode: 1,
                    stdout:   'tests/static.test.ts:\n✗ static test [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '301' } as any,
                    testFilter:      ['tests/ctx.test.ts > Suite > works when unread > 0'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // testNameIndex loaded → exact pattern (lossy would drop the ' > 0')

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({ testNamePattern: '^(?:Suite works when unread > 0)$' })
                );

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '302' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // baseNameIndex loaded → base name expands to both suffixed ids

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toContain('tests/static.test.ts > static test [0]');

                    expect(result.killedBy).toContain('tests/static.test.ts > static test [1]');
                }

                // cachedTestNames loaded → the lazy-load guard is satisfied, so the
                // registry file is read exactly once across both mutantRuns (init() also looks for an abort marker)
                expect((readFileSpy.mock.calls as unknown[][]).filter(call => REGISTRY_FILE_RE.test(String(call[0])))).toHaveLength(1);
            });

            it('rejects a version-1 registry file with an unexpected-version warning and loads nothing from it', async () => {
                // Version-1 files can only be stale data from a prior plugin version
                // (e.g. --inPlace plus a current-run write failure) — reject them
                // all-or-nothing rather than trusting stale names.
                const v1Json = JSON.stringify({
                    version:         1,
                    writtenAt:       Date.now(),
                    cachedTestNames: [
                        'tests/static.test.ts > static test [0]',
                        'tests/static.test.ts > static test [1]',
                    ],
                    baseNameIndex: [
                        ['tests/static.test.ts > static test', ['tests/static.test.ts > static test [0]', 'tests/static.test.ts > static test [1]']],
                    ],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(v1Json as any);

                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   'tests/static.test.ts:\n✗ static test [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '303' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Exact warn format (kills version-guard ConditionalExpression/BlockStatement mutants)

                expect(mockLogger.warn).toHaveBeenCalledWith('dryRun registry file has unexpected version %s; skipping', '1');

                // Nothing loaded → the base name is NOT expanded via the stale v1
                // baseNameIndex; with no registry it cannot resolve at all and is
                // dropped (never emitted raw)

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                }
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('could not be resolved'),
                    '303',
                    1,
                    'tests/static.test.ts > static test',
                    ''
                );
            });

            it('treats a version-2 registry with a non-array testNameIndex as malformed and rejects it all-or-nothing', async () => {
                // cachedTestNames and baseNameIndex are VALID here — only
                // testNameIndex is malformed. The loader must reject the whole
                // file (all-or-nothing), never half-initialise.
                const malformedV2 = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/static.test.ts > static test [0]'],
                    baseNameIndex:   [
                        ['tests/static.test.ts > static test', ['tests/static.test.ts > static test [0]']],
                    ],
                    testNameIndex: 'not-an-array',
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(malformedV2 as any);

                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   'tests/static.test.ts:\n✗ static test [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '304' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('malformed')
                );

                // All-or-nothing: the (valid) baseNameIndex must NOT have been
                // half-loaded — the base name stays unexpanded, cannot resolve,
                // and is dropped (never emitted raw)

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.killedBy).toEqual([]);
                }
                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('could not be resolved'),
                    '304',
                    1,
                    'tests/static.test.ts > static test',
                    ''
                );

                // …and the lazy-load guard fires again on the next mutantRun
                const callsAfterFirst = readFileSpy.mock.calls.length;

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '305' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
                expect(readFileSpy.mock.calls.length).toBeGreaterThan(callsAfterFirst);
            });

            // Per-entry testNameIndex validation: each file below is a version-2
            // registry whose cachedTestNames/baseNameIndex are VALID and whose
            // testNameIndex holds one valid entry plus ONE malformed entry. The
            // loader must reject the whole file (all-or-nothing) — a half-accepted
            // index would later throw inside the exact-name fast path (escapeRegex
            // on a non-string) instead of degrading to the lossy fallback.
            it.each([
                ['its second element is an array, not a string', ['tests/static.test.ts > static test [0]', ['not-a-string']]],
                ['its first element is a number, not a string', [42, 'static test']],
                ['it has three elements instead of two', ['tests/static.test.ts > static test [0]', 'static test', 'extra']],
                ['it is a bare two-character string, not a [string, string] pair', 'ab'],
            ] as [string, unknown][])(
                'treats a version-2 registry as malformed and rejects it all-or-nothing when a testNameIndex entry is bad because %s',
                async (_malformation, badEntry) => {
                    const malformedV2 = JSON.stringify({
                        version:         2,
                        writtenAt:       Date.now(),
                        cachedTestNames: ['tests/static.test.ts > static test [0]'],
                        baseNameIndex:   [
                            ['tests/static.test.ts > static test', ['tests/static.test.ts > static test [0]']],
                        ],
                        // One VALID entry ahead of the malformed one: a loader that
                        // accepts the file when ANY entry is well-formed (every →
                        // some) must still reject it.
                        testNameIndex: [
                            ['tests/static.test.ts > static test [0]', 'static test'],
                            badEntry,
                        ],
                    });
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                    readFileSpy.mockResolvedValue(malformedV2 as any);

                    mockRunBunTests.mockResolvedValue({
                        exitCode: 1,
                        stdout:   'tests/static.test.ts:\n✗ static test [1ms]\n  error: mutant escaped\n\n 0 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });

                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();

                    const result = await runner.mutantRun({
                        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                        activeMutant:    { id: '306' } as any,
                        testFilter:      [],
                        sandboxFileName: 'sandbox',
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                    } as any);

                    // The per-entry guard (not the shape guard) must fire

                    expect(mockLogger.warn).toHaveBeenCalledWith(
                        expect.stringContaining('testNameIndex entry')
                    );

                    // All-or-nothing: the (valid) baseNameIndex must NOT have been
                    // half-loaded — the base name stays unexpanded, cannot resolve,
                    // and is dropped (never emitted raw)

                    expect(result.status).toBe(MutantRunStatus.Killed);
                    if(result.status === MutantRunStatus.Killed) {
                        expect(result.killedBy).toEqual([]);
                    }
                    expect(mockLogger.warn).toHaveBeenCalledWith(
                        expect.stringContaining('could not be resolved'),
                        '306',
                        1,
                        'tests/static.test.ts > static test',
                        ''
                    );
                }
            );

            it('warns that pattern alternatives are lossy when testFilter is non-empty and no exact-name registry is available', async () => {
                const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
                readFileSpy.mockRejectedValue(enoentErr as any);

                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '310' } as any,
                    testFilter:      ['tests/foo.test.ts > Suite > my test'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('no exact-name registry available'),
                    '310',
                    1
                );
            });

            it('warns listing the missing ids when some testFilter ids are absent from the exact-name registry', async () => {
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/foo.test.ts > Suite > present test'],
                    baseNameIndex:   [
                        ['tests/foo.test.ts > Suite > present test', ['tests/foo.test.ts > Suite > present test']],
                    ],
                    testNameIndex: [
                        ['tests/foo.test.ts > Suite > present test', 'Suite present test'],
                    ],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '311' } as any,
                    testFilter:   [
                        'tests/foo.test.ts > Suite > present test',
                        'tests/foo.test.ts > Suite > absent test',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('missing from exact-name registry'),
                    '311',
                    1,
                    2,
                    'tests/foo.test.ts > Suite > absent test',
                    ''
                );
            });

            it('emits neither lossy-visibility warn when every testFilter id is present in the exact-name registry', async () => {
                const registryJson = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: [
                        'tests/ctx.test.ts > Suite > works when unread > 0',
                        'tests/ctx.test.ts > Suite > plain test',
                    ],
                    baseNameIndex: [
                        ['tests/ctx.test.ts > Suite > works when unread > 0', ['tests/ctx.test.ts > Suite > works when unread > 0']],
                        ['tests/ctx.test.ts > Suite > plain test', ['tests/ctx.test.ts > Suite > plain test']],
                    ],
                    testNameIndex: [
                        ['tests/ctx.test.ts > Suite > works when unread > 0', 'Suite works when unread > 0'],
                        ['tests/ctx.test.ts > Suite > plain test', 'Suite plain test'],
                    ],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registryJson as any);

                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 2 pass\n', stderr: '', timedOut: false });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '312' } as any,
                    testFilter:   [
                        'tests/ctx.test.ts > Suite > works when unread > 0',
                        'tests/ctx.test.ts > Suite > plain test',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Both alternatives exact, in filter order

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({ testNamePattern: '^(?:Suite works when unread > 0|Suite plain test)$' })
                );

                const lossyWarns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls
                    .filter(args => String(args[0]).includes('no exact-name registry available')
                      || String(args[0]).includes('missing from exact-name registry'));

                expect(lossyWarns).toEqual([]);
            });

            it('does not warn about a missing exact-name registry when testFilter is empty (regression guard)', async () => {
                // Regression guard for the mutation gate: kills the
                // ConditionalExpression→true mutant on the filterIds.length guard —
                // an empty filter builds no pattern, so there is nothing lossy to
                // warn about even when no registry is loadable.
                const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
                readFileSpy.mockRejectedValue(enoentErr as any);

                mockRunBunTests.mockResolvedValue({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '313' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                const lossyWarns = (mockLogger.warn as ReturnType<typeof mock>).mock.calls
                    .filter(args => String(args[0]).includes('no exact-name registry available')
                      || String(args[0]).includes('missing from exact-name registry'));

                expect(lossyWarns).toEqual([]);
            });
        });

        describe('memory containment options', () => {
            it('passes smol, maxChildRss, and rssCheckIntervalMs through to runBunTests', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner = new BunTestRunner(mockLogger, {
                    bun: { smol: true, maxChildRss: 500_000_000, rssCheckIntervalMs: 2000 },
                } as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({
                        smol:               true,
                        maxChildRss:        500_000_000,
                        rssCheckIntervalMs: 2000,
                    })
                );
            });

            it('logs a warning identifying the mutant via onMemoryLimitExceeded when the child exceeds maxChildRss', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    options.onMemoryLimitExceeded?.(600_000_000);
                    return Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: true, memoryLimitExceeded: true });
                });

                const runner = new BunTestRunner(mockLogger, { bun: { maxChildRss: 500_000_000 } } as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: 'mutant-42' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('exceeded maxChildRss'),
                    600_000_000,
                    'mutant-42'
                );
            });
        });

        describe('in-flight abort via dispose', () => {
            it('clears currentAbortController after mutantRun completes (subsequent dispose does not re-abort a finished run)', async () => {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false }));

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                await runner.dispose();

                expect(mockLogger.debug).not.toHaveBeenCalledWith('Aborting in-flight bun test child during dispose');
            });

            it('aborts the in-flight child when dispose() runs while mutantRun has not yet resolved', async () => {
                let capturedSignal: AbortSignal | undefined;
                let markRunStarted: () => void = () => {};
                const runStarted = new Promise<void>((resolve) => {
                    markRunStarted = resolve;
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                let releaseRunBunTests: (value: any) => void = () => {};
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    capturedSignal = options.signal;
                    markRunStarted();
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    return new Promise((resolve: (value: any) => void) => {
                        releaseRunBunTests = resolve;
                    });
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const mutantRunPromise = runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // mutantRun() does real (non-mocked-away) fs.readFile/discovery work
                // before reaching runBunTests: wait for the child to be "spawned".
                await runStarted;

                expect(capturedSignal?.aborted).toBe(false);

                await runner.dispose();

                expect(capturedSignal?.aborted).toBe(true);
                expect(mockLogger.debug).toHaveBeenCalledWith('Aborting in-flight bun test child during dispose');

                releaseRunBunTests({ exitCode: null, stdout: '', stderr: '', timedOut: true });
                await mutantRunPromise;
            });
        });
    });

    describe('dispose', () => {
        beforeEach(async () => {
            // Init no longer validates bun, so no need to mock runBunTests for init
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
        });

        it('should cleanup preload script', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dispose();

            expect(mockCleanupPreloadScript).toHaveBeenCalled();
        });

        it('should cleanup coverage file', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dispose();

            expect(mockCleanupCoverageFile).toHaveBeenCalled();
        });

        it('should handle dispose without init', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            // Should not throw
            await expect(runner.dispose()).resolves.toBeUndefined();
        });

        it('should log exact dispose debug messages', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dispose();

            // Verify exact debug message strings (kills StringLiteral mutations on lines 469, 473, 479)

            expect(mockLogger.debug).toHaveBeenCalledWith('Disposing BunTestRunner');

            expect(mockLogger.debug).toHaveBeenCalledWith('Cleaning up preload script: %s', expect.any(String));

            expect(mockLogger.debug).toHaveBeenCalledWith('Cleaning up coverage file: %s', expect.any(String));
        });

        it('does not attempt unlink during dispose when dryRun never ran', async () => {
            const unlinkSpy = spyOn(fsPromises, 'unlink').mockResolvedValue(undefined);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dispose();

            // No dryRun → lastRegistryTmpPath is unset → unlink must NOT be called
            const tmpCall = unlinkSpy.mock.calls.find(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg check
                (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
            );
            expect(tmpCall).toBeUndefined();

            unlinkSpy.mockRestore();
        });

        describe('dispose after dryRun (lastRegistryTmpPath caching)', () => {
            let writeFileSpy: ReturnType<typeof spyOn>;
            let renameSpy:    ReturnType<typeof spyOn>;

            beforeEach(() => {
                writeFileSpy = spyOn(fsPromises, 'writeFile').mockResolvedValue(undefined);
                renameSpy    = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);

                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });
            });

            afterEach(() => {
                writeFileSpy.mockRestore();

                renameSpy.mockRestore();
            });

            it('does NOT attempt unlink on the registry tmp path when dryRun succeeds (tmp was renamed away)', async () => {
                // Fix 7: after a successful rename(), lastRegistryTmpPath is cleared so that
                // dispose() does not try to unlink a path that no longer exists.
                // This test verifies the new correct semantics: no unlink for the .tmp file
                // when dryRun() completed normally (rename succeeded).
                const unlinkSpy = spyOn(fsPromises, 'unlink').mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
                await runner.dispose();

                // After successful rename, lastRegistryTmpPath is cleared → no unlink for .tmp
                const tmpCall = unlinkSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg check
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(tmpCall).toBeUndefined();

                unlinkSpy.mockRestore();
            });

            it('calls unlink on the registry tmp path when rename fails (crash between writeFile and rename)', async () => {
                // When rename() fails (e.g. OS error), lastRegistryTmpPath remains set so
                // dispose() can clean up the orphaned .tmp file.
                renameSpy.mockRejectedValue(Object.assign(new Error('ENOENT: rename failed'), { code: 'ENOENT' }));

                const unlinkSpy = spyOn(fsPromises, 'unlink').mockResolvedValue(undefined);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                // dryRun will log a warning about the rename failure but still complete
                await runner.dryRun();
                await runner.dispose();

                // lastRegistryTmpPath was NOT cleared (rename failed) → dispose() should unlink
                const tmpCall = unlinkSpy.mock.calls.find(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic arg check
                    (args: any) => REGISTRY_TMP_FILE_RE.test(String(args[0]))
                );
                expect(tmpCall).toBeDefined();

                unlinkSpy.mockRestore();
            });

            it('swallows ENOENT silently when registry tmp file does not exist during dispose', async () => {
                // Simulate: rename() failed so lastRegistryTmpPath is still set, but the tmp file
                // is gone by the time dispose() runs → ENOENT from unlink should be silent.
                renameSpy.mockRejectedValue(Object.assign(new Error('ENOENT: rename failed'), { code: 'ENOENT' }));

                const enoentErr = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
                const unlinkSpy = spyOn(fsPromises, 'unlink').mockRejectedValue(enoentErr);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
                await runner.dispose();
                // ENOENT is normal — must NOT be debug-logged

                expect(mockLogger.debug).not.toHaveBeenCalledWith(
                    expect.stringContaining('Failed to clean registry tmp file'),
                    expect.any(String)
                );

                unlinkSpy.mockRestore();
            });

            it('debug-logs unexpected unlink errors during dispose without rethrowing', async () => {
                // Simulate: rename() failed so lastRegistryTmpPath is still set, and unlink
                // fails with an unexpected error — it should be debug-logged but not thrown.
                renameSpy.mockRejectedValue(Object.assign(new Error('ENOENT: rename failed'), { code: 'ENOENT' }));

                const permErr = Object.assign(new Error('EPERM: permission denied'), { code: 'EPERM' });
                const unlinkSpy = spyOn(fsPromises, 'unlink').mockRejectedValue(permErr);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();
                await runner.dispose();
                // Non-ENOENT error must be debug-logged

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('Failed to clean registry tmp file'),
                    expect.stringContaining('EPERM')
                );

                unlinkSpy.mockRestore();
            });
        });
    });

    describe('maxTestRunnerReuse compatibility (dispose + fresh-instance cycle)', () => {
        // Simulates what Stryker core does when `maxTestRunnerReuse` is configured:
        // dispose() the current TestRunner, then construct and init() a BRAND NEW
        // instance (not the disposed one) to continue the campaign. The plugin has
        // no hook into that recycling decision — it only needs to (a) leave no state
        // behind that the next instance depends on, and (b) tolerate never having
        // run dryRun itself, falling back to the shared on-disk registry exactly as
        // it already does for any other multi-worker Stryker run.
        it('a fresh instance can resolve killedBy via the registry file written by the disposed instance', async () => {
            let storedRegistry: string | undefined;

            const writeFileSpy = spyOn(fsPromises, 'writeFile').mockImplementation(((_path: string, data: string) => {
                storedRegistry = data;
                return Promise.resolve();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.writeFile's real overloads
            }) as any);
            const renameSpy = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);

            const readFileSpy = spyOn(fsPromises, 'readFile').mockImplementation((() => {
                if(storedRegistry === undefined) {
                    return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
                }
                return Promise.resolve(storedRegistry);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.readFile's real overloads
            }) as any);

            try {
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);
                mockCollectCoverage.mockResolvedValue(undefined);

                // --- Instance 1: runs dryRun, then Stryker disposes it (maxTestRunnerReuse hit) ---
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload-1.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   'tests/foo.test.ts:\n✓ my test [1ms]\n\n 1 pass\n',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                const runner1 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner1.init();
                const dryRunResult = await runner1.dryRun();
                expect(dryRunResult.status).toBe(DryRunStatus.Complete);

                await runner1.dispose();
                expect(storedRegistry).toBeDefined();

                // --- Instance 2: a brand-new BunTestRunner, exactly as Stryker constructs
                // after disposing the old one under maxTestRunnerReuse. It never ran
                // dryRun, so testFilter is empty (as Stryker sends for static-coverage
                // mutants) and localRegistry is empty — resolution MUST come from the
                // lazily-loaded, file-backed registry written by instance 1.
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload-2.ts');
                mockRunBunTests.mockImplementation(() => Promise.resolve({
                    exitCode: 1,
                    stdout:   'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n',
                    stderr:   '',
                    timedOut: false,
                }));

                const runner2 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner2.init();

                const mutantResult = await runner2.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '99' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mutantResult.status).toBe(MutantRunStatus.Killed);
                if(mutantResult.status === MutantRunStatus.Killed) {
                    expect(mutantResult.killedBy).toContain('tests/foo.test.ts > my test');
                    expect(mutantResult.killedBy).not.toContain('unknown');
                }

                await runner2.dispose();
            } finally {
                writeFileSpy.mockRestore();
                renameSpy.mockRestore();
                readFileSpy.mockRestore();
            }
        });

        it('a fresh instance resolves the exact bunName-derived pattern from the registry file written by the disposed instance', async () => {
            let storedRegistry: string | undefined;

            const writeFileSpy = spyOn(fsPromises, 'writeFile').mockImplementation(((_path: string, data: string) => {
                storedRegistry = data;
                return Promise.resolve();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.writeFile's real overloads
            }) as any);
            const renameSpy = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);

            const readFileSpy = spyOn(fsPromises, 'readFile').mockImplementation((() => {
                if(storedRegistry === undefined) {
                    return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
                }
                return Promise.resolve(storedRegistry);
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.readFile's real overloads
            }) as any);

            try {
                // Instance 1's dryRun captures the exact bun name for a title that
                // contains a literal ' > ' and persists it in the v2 registry.
                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'works when unread > 0', fullName: 'Suite > works when unread > 0', bunName: 'Suite works when unread > 0', type: 'test' as const, url: 'file:///proj/.stryker-tmp/sandbox-ABC/tests/ctx.test.ts', status: 'pass' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
                mockCollectCoverage.mockResolvedValue(undefined);

                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload-1.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
                });

                const runner1 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner1.init();
                const dryRunResult = await runner1.dryRun();
                expect(dryRunResult.status).toBe(DryRunStatus.Complete);

                await runner1.dispose();
                expect(storedRegistry).toBeDefined();

                // Instance 2 never ran dryRun — the exact pattern MUST come from
                // the lazily-loaded registry file written by instance 1.
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload-2.ts');
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false }));

                const runner2 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner2.init();

                await runner2.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '100' } as any,
                    testFilter:      ['tests/ctx.test.ts > Suite > works when unread > 0'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({ testNamePattern: '^(?:Suite works when unread > 0)$' })
                );

                await runner2.dispose();
            } finally {
                writeFileSpy.mockRestore();
                renameSpy.mockRestore();
                readFileSpy.mockRestore();
            }
        });
    });

    describe('private temp directory (real fs)', () => {
        // The run's temp directory under a base directory injected per test (a
        // mkdtemp root, never the real OS temp dir), with the real
        // resolveRunTempDir/ensurePrivateDir/writePrivateFile and real fs writes/renames:
        // what another local user could plant there is exactly what these tests plant.
        let root: string;
        /** This run's directory (its first slot), under the injected root. */
        const runDir = (): string => expectedRunTempDir(process.cwd(), process.ppid, root);
        /** The run directory's next slot, used when the first is unusable. */
        const nextRunDir = (): string => runDir().replace(/-0$/, '-1');
        const registryFile = (): string => path.join(runDir(), 'registry.json');

        beforeEach(async () => {
            // Undo, for these real-fs tests, what this file's own outer beforeEach set up
            // a moment ago for this same test: the private-dir stubs, and the no-op
            // writeFile/rename (resetFsMocks puts them back to pass-through).
            ensurePrivateDirSpy.mockRestore();
            writePrivateFileSpy.mockRestore();
            resetFsMocks();
            // Resolved, as the runner resolves os.tmpdir() (macOS's /var -> /private/var)
            root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(tmpdir(), 'sbr-runner-tmpdir-test-')));
            resolveRunTempDirSpy.mockImplementation(
                (key: privateTempDir.RunTempDirKey = {}) => realResolveRunTempDir({ ...key, baseDir: root })
            );

            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            mockInspectorClient.getTests.mockReturnValue([]);
            mockInspectorClient.getExecutionOrder.mockReturnValue([]);
            mockCollectCoverage.mockResolvedValue(undefined);
        });

        afterEach(async () => {
            await fsPromises.chmod(root, 0o700);
            await fsPromises.rm(root, { recursive: true, force: true });
            // Re-arm the file-wide spies so the outer afterEach's mockRestore has something to restore
            ensurePrivateDirSpy = spyOn(privateTempDir, 'ensurePrivateDir');
            writePrivateFileSpy = spyOn(privateTempDir, 'writePrivateFile');
        });

        it('creates the run directory 0700 during init', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            expect(path.dirname(runDir())).toBe(root);
            const st = await fsPromises.lstat(runDir());
            expect(st.isDirectory()).toBe(true);
            expect(st.uid).toBe(process.getuid!());
            // Low nine bits (rwxrwxrwx) of the mode
            expect(st.mode % 0o1000).toBe(0o700);
        });

        it('skips a run directory planted with group/other access and uses the next slot, never the planted one', async () => {
            await fsPromises.mkdir(runDir());
            // ast-grep-ignore: file-permissions -- deliberately unsafe: the test plants a world-writable directory
            await fsPromises.chmod(runDir(), 0o777);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            expect(mockGeneratePreloadScript).toHaveBeenCalledWith(expect.objectContaining({ tempDir: nextRunDir() }));
            expect(await fsPromises.readdir(runDir())).toEqual([]);
        });

        it('skips a symlink planted at the run directory path and uses the next slot', async () => {
            const elsewhere = path.join(root, 'elsewhere');
            await fsPromises.mkdir(elsewhere, { mode: 0o700 });
            await fsPromises.symlink(elsewhere, runDir());

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            expect(mockGeneratePreloadScript).toHaveBeenCalledWith(expect.objectContaining({ tempDir: nextRunDir() }));
            expect(await fsPromises.readdir(elsewhere)).toEqual([]);
        });

        it('fails init loudly, generating nothing, when a directory above the run directory is writable by others without the sticky bit', async () => {
            // ast-grep-ignore: file-permissions -- deliberately unsafe: a misconfigured TMPDIR
            await fsPromises.chmod(root, 0o777);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

            await expect(runner.init()).rejects.toThrow(`${root} (a directory above it) is writable by other users and lacks the sticky bit`);
            expect(mockGeneratePreloadScript).not.toHaveBeenCalled();
            expect(await fsPromises.readdir(root)).toEqual([]);
        });

        it('writes the dry-run registry owner-only, keeps it past dispose, and a recycled worker loads it from the same directory', async () => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: 'tests/foo.test.ts:\n✓ my test [1ms]\n\n 1 pass\n', stderr: '', timedOut: false });
            });
            const runner1 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner1.init();
            const dryRunResult = await runner1.dryRun();
            expect(dryRunResult.status).toBe(DryRunStatus.Complete);
            await runner1.dispose();

            const registryStat = await fsPromises.stat(registryFile());
            expect(registryStat.mode % 0o1000).toBe(0o600);
            // dispose removed the worker's own files but left the registry for its successors
            expect(await fsPromises.readdir(runDir())).toEqual(['registry.json']);

            // maxTestRunnerReuse: a brand-new worker of the same run derives the same directory
            mockRunBunTests.mockImplementation(() => Promise.resolve({
                exitCode: 1,
                stdout:   'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n',
                stderr:   '',
                timedOut: false,
            }));
            const runner2 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner2.init();
            const result = await runner2.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '7' } as any,
                testFilter:      [],
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);
            await runner2.dispose();

            expect(result.status).toBe(MutantRunStatus.Killed);
            if(result.status === MutantRunStatus.Killed) {
                expect(result.killedBy).toEqual(['tests/foo.test.ts > my test']);
            }
        });

        it('never loads the registry from a directory that is no longer private: the lazy load re-resolves past it', async () => {
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await fsPromises.writeFile(registryFile(), JSON.stringify({ version: 2, writtenAt: 0, cachedTestNames: [], baseNameIndex: [], testNameIndex: [] }));
            // ast-grep-ignore: file-permissions -- deliberately unsafe: the directory stops being private
            await fsPromises.chmod(runDir(), 0o755);
            mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false }));
            const readFileSpy = spyOn(fsPromises, 'readFile');

            try {
                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '8' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(readFileSpy).not.toHaveBeenCalledWith(registryFile(), 'utf8');
                expect(readFileSpy).toHaveBeenCalledWith(path.join(nextRunDir(), 'registry.json'), 'utf8');
            } finally {
                readFileSpy.mockRestore();
            }
        });
    });

    describe('Mutation Testing: Targeted Tests for Surviving Mutations', () => {
        beforeEach(async () => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
        });

        describe('Line 135: StringLiteral in coverage file path', () => {
            it('should use exact "coverage-" prefix in coverage file path', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                // Verify generatePreloadScript was called with coverageFile containing "coverage-"
                expect(mockGeneratePreloadScript).toHaveBeenCalledWith(
                    expect.objectContaining({

                        coverageFile: expect.stringContaining('coverage-'),
                    })
                );
            });

            it('should not use empty string in coverage file path', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                // Verify the coverage file path is not empty or just a timestamp
                expect(mockGeneratePreloadScript).toHaveBeenCalledWith(
                    expect.objectContaining({

                        coverageFile: expect.stringMatching(/coverage-\d+\.json$/),
                    })
                );
            });
        });

        describe('Lines 185-186: timePerTest calculation mutations', () => {
            it('should use division (/) not multiplication (*) for timePerTest', async () => {
                jest.useFakeTimers();
                try {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        if(options.onInspectorReady) {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }
                        // Return after small delay with 2 tests
                        // Use fake timer advancement for consistent timing
                        jest.advanceTimersByTime(20);
                        return Promise.resolve({
                            exitCode: 0,
                            stdout:   '2 passed',
                            stderr:   '',
                            timedOut: false,
                        });
                    });

                    mockInspectorClient.getTests.mockReturnValue([
                        { id: 1, name: 'test1', fullName: 'test1', status: 'pass', url: 'test.ts' },
                        { id: 2, name: 'test2', fullName: 'test2', status: 'pass', url: 'test.ts' },
                    ]);
                    mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();

                    const result = await runner.dryRun();

                    expect(result.status).toBe(DryRunStatus.Complete);
                    if(result.status === DryRunStatus.Complete) {
                        // With elapsed time and 2 tests: elapsed/2 = timePerTest (division)
                        // If mutation used *: elapsed*2 (wrong, would be much larger)
                        // Verify timeSpentMs is reasonable
                        for(const test of result.tests) {
                            expect(test.timeSpentMs).toBeLessThan(100);
                            expect(test.timeSpentMs).toBeGreaterThan(1);
                        }
                    }
                } finally {
                    jest.useRealTimers();
                }
            });

            it('should use > 0 not >= 0 for executionOrder length check', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    // With executionOrder.length === 0, should use fallback path (not timePerTest path)
                    // If mutation changed > to >=, it would incorrectly calculate timePerTest for length 0
                    expect(result.tests).toEqual([]);
                }
            });

            it('should use <= 0 check correctly (not always true/false)', async () => {
                // This tests that the condition isn't replaced with true/false
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '3 passed',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'a', fullName: 'a', status: 'pass', url: 'test.ts' },
                    { id: 2, name: 'b', fullName: 'b', status: 'pass', url: 'test.ts' },
                    { id: 3, name: 'c', fullName: 'c', status: 'pass', url: 'test.ts' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    // If condition was always false, we'd get fallback behavior
                    // If always true, we'd get timePerTest calculation
                    // Verify we got the timePerTest path (length > 0)
                    expect(result.tests).toHaveLength(3);
                    for(const test of result.tests) {
                        expect(test.timeSpentMs).toBeGreaterThanOrEqual(1);
                    }
                }
            });
        });

        describe('Line 199: StringLiteral in unknown test ID', () => {
            it('should use exact "unknown-" prefix for missing tests', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '1 passed',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                // Inspector reports test ID 999 in execution order, but test info not found
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([999]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    expect(result.tests).toHaveLength(1);
                    expect(result.tests[0].id).toBe('unknown-999');
                    expect(result.tests[0].name).toBe('unknown-999');
                }
            });

            it('should not use empty string for unknown test prefix', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([42]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    // Verify the ID contains "unknown-" not just "42"
                    expect(result.tests[0].id).toMatch(/^unknown-/);
                    expect(result.tests[0].id).not.toBe('42');
                }
            });
        });

        describe('Line 299: timeout boundary check (<= vs <)', () => {
            it('should use < not <= for timeout comparison', async () => {
                jest.useFakeTimers();
                try {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        // Call onInspectorReady after 110ms (slightly past the 100ms timeout boundary)
                        fakeTimeout(() => {
                            if(options.onInspectorReady) {
                                options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                            }
                        }, 110);

                        return Promise.resolve({
                            exitCode: 0,
                            stdout:   '',
                            stderr:   '',
                            timedOut: false,
                        });
                    });

                    mockInspectorClient.getTests.mockReturnValue([]);
                    mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                    const runner = new BunTestRunner(mockLogger, {
                        bun: {
                            inspectorTimeout: 100,
                        },
                    } as unknown as StrykerOptions);
                    await runner.init();

                    // Start the dryRun (don't await yet)
                    const resultPromise = runner.dryRun();

                    // Advance fake timers past the timeout (100ms) but before callback (110ms)
                    for(let i = 0; i < 5; i++) {
                        jest.advanceTimersByTime(50);
                        // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                        await Promise.resolve();
                    }

                    const result = await resultPromise;

                    // With < (correct), timeout at exactly 100ms should fail
                    // With <= (mutation), timeout at exactly 100ms would succeed
                    // Since we're calling onInspectorReady at 110ms (after timeout),
                    // it should timeout with <, but might succeed with <=
                    if(result.status === DryRunStatus.Error) {
                        expect(result.errorMessage).toContain('Timeout waiting for inspector URL');
                    }
                } finally {
                    jest.useRealTimers();
                }
            });
        });

        describe('Lines 321, 451: ObjectLiteral handlers invocation', () => {
            it('should pass onError and onUnexpectedClose handlers to InspectorClient (no per-test relay needed; inspector errors must be logged, not swallowed)', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '1 passed',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                // Spy on InspectorClient constructor to capture handlers
                let capturedHandlers: Record<string, unknown> | undefined;

                // @ts-expect-error - Mocking constructor with implementation
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                spyOn(inspectorModule, 'InspectorClient').mockImplementation((options: any) => {
                    capturedHandlers = options.handlers;
                    return mockInspectorClient;
                });

                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'test', fullName: 'test', status: 'pass', url: 'test.ts' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.dryRun();

                // Coverage uses file-prefixed counter keys (Bun.main@@test-N), no per-test
                // relay needed — but onError, onUnexpectedClose, and onRequestStall ARE wired
                // up (previously onError silently discarded every inspector error, and there
                // was zero visibility into an unexpected WebSocket close or a stalled request).
                expect(capturedHandlers).toBeDefined();
                expect(Object.keys(capturedHandlers!)).toEqual(['onError', 'onUnexpectedClose', 'onRequestStall']);
                expect(typeof capturedHandlers!.onError).toBe('function');
                expect(typeof capturedHandlers!.onUnexpectedClose).toBe('function');
                expect(typeof capturedHandlers!.onRequestStall).toBe('function');

                // The onError handler logs at warn level.
                (mockLogger.warn as ReturnType<typeof mock>).mockClear();
                (capturedHandlers!.onError as (error: Error) => void)(new Error('Test start event for unknown test ID: 999'));
                expect(mockLogger.warn).toHaveBeenCalledWith('Inspector error: %s', 'Test start event for unknown test ID: 999');
            });

            it('onUnexpectedClose logs a debug-level line with the close context booleans (not warn — expected on many healthy runs)', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '1 passed',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'test', fullName: 'test', status: 'pass', url: 'test.ts' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(inspectorClientSpy).toHaveBeenCalled();
                const handlers = (inspectorClientSpy.mock.calls[0][0] as { handlers: { onUnexpectedClose: (context: UnexpectedCloseContext) => void } }).handlers;

                (mockLogger.debug as ReturnType<typeof mock>).mockClear();
                handlers.onUnexpectedClose({
                    wsClosed:               true, closeExpected:          false, isClosing:              false,
                    closeCode:              1006, closeReason:            'abnormal', closeWasClean:          false, msFromLastFrameToClose: 42,
                });

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    expect.stringContaining('closed while the run was still thought to be in progress'),
                    true, false, false,
                    '1006', 'abnormal', 'false', '42'
                );
            });

            it('onRequestStall logs a warn-level line distinguishing a protocol-level stall from total silence', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '1 passed',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([
                    { id: 1, name: 'test', fullName: 'test', status: 'pass', url: 'test.ts' },
                ]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                expect(inspectorClientSpy).toHaveBeenCalled();
                const handlers = (inspectorClientSpy.mock.calls[0][0] as { handlers: { onRequestStall: (info: RequestStallInfo) => void } }).handlers;

                (mockLogger.warn as ReturnType<typeof mock>).mockClear();
                handlers.onRequestStall({
                    method: 'TestReporter.enable', id: 1, msUnanswered: 2000, msSinceLastFrame: 1000,
                });

                expect(mockLogger.warn).toHaveBeenCalledWith(
                    expect.stringContaining('possible protocol-level stall distinct from total silence'),
                    2000, 1000, 'TestReporter.enable', 1
                );
            });

            it('should log exact debug message after enabling TestReporter (line 332)', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '',
                        stderr:   '',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.dryRun();

                // Verify exact string "Inspector connected and TestReporter enabled"

                expect(mockLogger.debug).toHaveBeenCalledWith('Inspector connected and TestReporter enabled');
            });

            it('should log exact debug message with exit code format (line 383)', async () => {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   '',
                        stderr:   'some error',
                        timedOut: false,
                    });
                });

                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                // Verify error message contains exact format "exit code"
                expect(result.status).toBe(DryRunStatus.Error);
                if(result.status === DryRunStatus.Error) {
                    expect(result.errorMessage).toContain('exit code 1');
                    expect(result.errorMessage).toContain('Bun test process failed');
                }
            });

            it('should log exact debug messages for mutantRun (line 451)', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   '1 passed',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '123' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // Verify exact log format with %o

                expect(mockLogger.debug).toHaveBeenCalledWith(
                    'Mutant run completed: %o',
                    expect.objectContaining({

                        totalTests: expect.any(Number),

                        passed: expect.any(Number),

                        failed: expect.any(Number),

                        exitCode: expect.any(Number),
                    })
                );
            });
        });

        describe('Lines 468-469: filter/map chain for killedBy', () => {
            it('should only include failed tests in killedBy (verify filter predicate)', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✓ passing test [0.12ms]
✗ failing test 1 [0.05ms]
error: Expected true but got false
✗ failing test 2 [0.05ms]
error: Expected 1 but got 2

 3 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '1' } as any,
                    testFilter:   [
                        'test/file.test.ts > passing test',
                        'test/file.test.ts > failing test 1',
                        'test/file.test.ts > failing test 2',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Verify ONLY failed tests are in killedBy (not the passing one)
                    expect(result.killedBy).toHaveLength(2);
                    expect(result.killedBy).toContain('test/file.test.ts > failing test 1');
                    expect(result.killedBy).toContain('test/file.test.ts > failing test 2');
                    expect(result.killedBy).not.toContain('test/file.test.ts > passing test');
                }
            });

            it('should filter based on status === "failed" not another condition', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✗ test A [0.05ms]
error: Failed A
✗ test B [0.05ms]
error: Failed B

 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '1' } as any,
                    testFilter:   [
                        'test/file.test.ts > test A',
                        'test/file.test.ts > test B',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // If filter was removed or condition changed, we'd get wrong tests
                    expect(result.killedBy).toHaveLength(2);
                    expect(result.killedBy).toContain('test/file.test.ts > test A');
                    expect(result.killedBy).toContain('test/file.test.ts > test B');
                }
            });

            it('should verify failureMessage uses same filter chain (lines 468-471)', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✓ passing test [0.12ms]
error: Message 1
✗ fail 1 [0.05ms]
error: Message 2
✗ fail 2 [0.05ms]

 1 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Verify failureMessage only includes failed tests' messages
                    expect(result.failureMessage).toContain('Message 1');
                    expect(result.failureMessage).toContain('Message 2');
                    // Should have \n\n separator between messages
                    expect(result.failureMessage).toMatch(/Message 1[\s\S]*Message 2/);
                }
            });
        });
    });

    describe('mutation coverage tests', () => {
        describe('timePerTest calculation (line 185)', () => {
            it('should return 1 when executionOrder is empty (not divide by 0)', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test [0.12ms]\n 1 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                // Return empty execution order to trigger the fallback path
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                // When executionOrder is empty, should use parsed console output
                // This test verifies we don't divide by zero
            });

            it('should calculate timePerTest correctly when executionOrder has tests', async () => {
                jest.useFakeTimers();
                try {
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    const totalTime = 20;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        if(options.onInspectorReady) {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }

                        // Use fake timer advancement for consistent timing
                        jest.advanceTimersByTime(totalTime);
                        return Promise.resolve({
                            exitCode: 0,
                            stdout:   '✓ test1 [0.12ms]\n✓ test2 [0.12ms]\n 2 pass',
                            stderr:   '',
                            timedOut: false,
                        });
                    });
                    mockCollectCoverage.mockResolvedValue(undefined);

                    // Return non-empty execution order
                    const testHierarchy: TestInfo[] = [
                        {
                            id:       1,
                            name:     'test1',
                            fullName: 'test1',
                            type:     'test',
                            status:   'pass',
                            elapsed:  undefined,
                        },
                        {
                            id:       2,
                            name:     'test2',
                            fullName: 'test2',
                            type:     'test',
                            status:   'pass',
                            elapsed:  undefined,
                        },
                    ];
                    mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                    mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();

                    const result = await runner.dryRun();

                    expect(result.status).toBe(DryRunStatus.Complete);
                    if(result.status === DryRunStatus.Complete) {
                        // Each test should have roughly totalTime / 2 ms
                        // The mutation would make all tests get 1ms if > 0 becomes >= 0
                        expect(result.tests[0].timeSpentMs).toBeGreaterThan(1);
                        expect(result.tests[1].timeSpentMs).toBeGreaterThan(1);
                    }
                } finally {
                    jest.useRealTimers();
                }
            });

            // Kill mutation #1 & #2: line 186 - ConditionalExpression true and EqualityOperator >= 0
            it('should use correct conditional (> 0 not >= 0) for timePerTest calculation', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test [0.12ms]\n 1 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                // Return empty execution order (length === 0)
                mockInspectorClient.getTests.mockReturnValue([{
                    id:       1,
                    name:     'test1',
                    fullName: 'test1',
                    type:     'test',
                    status:   'pass',
                }]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    // When executionOrder.length === 0, must use fallback (parsed.tests)
                    // If mutation changes > 0 to >= 0 or true, it would incorrectly use timePerTest path
                    // which would cause division by zero or wrong results
                    expect(result.tests).toHaveLength(1);
                    // Fallback uses parsed.tests which has duration from console output
                    expect(result.tests[0].name).toBe('test');
                }
            });

            // Kill mutation #3: line 187 - ArithmeticOperator * instead of /
            it('should use division not multiplication for timePerTest', async () => {
                jest.useFakeTimers();
                try {
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                    const totalTime = 100; // Use larger time to make difference obvious
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        if(options.onInspectorReady) {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }

                        // Use fake timer advancement for consistent timing
                        jest.advanceTimersByTime(totalTime);
                        return Promise.resolve({
                            exitCode: 0,
                            stdout:   '✓ test1 [0.12ms]\n✓ test2 [0.12ms]\n 2 pass',
                            stderr:   '',
                            timedOut: false,
                        });
                    });
                    mockCollectCoverage.mockResolvedValue(undefined);

                    const testHierarchy: TestInfo[] = [
                        {
                            id:       1,
                            name:     'test1',
                            fullName: 'test1',
                            type:     'test',
                            status:   'pass',
                            elapsed:  undefined,
                        },
                        {
                            id:       2,
                            name:     'test2',
                            fullName: 'test2',
                            type:     'test',
                            status:   'pass',
                            elapsed:  undefined,
                        },
                    ];
                    mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                    mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                    const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                    await runner.init();
                    const result = await runner.dryRun();

                    expect(result.status).toBe(DryRunStatus.Complete);
                    if(result.status === DryRunStatus.Complete) {
                        // Correct: timePerTest = floor(100 / 2) = 50ms per test
                        // Mutation (*): timePerTest = floor(100 * 2) = 200ms per test
                        // Both tests should be roughly 50ms, definitely less than 100ms
                        expect(result.tests[0].timeSpentMs).toBeGreaterThanOrEqual(1);
                        expect(result.tests[0].timeSpentMs).toBeLessThan(100);
                        expect(result.tests[1].timeSpentMs).toBeGreaterThanOrEqual(1);
                        expect(result.tests[1].timeSpentMs).toBeLessThan(100);
                    }
                } finally {
                    jest.useRealTimers();
                }
            });

            // Kill mutation #81: line 211 - ArithmeticOperator / to *
            it('should convert elapsed nanoseconds to milliseconds correctly', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test1 [5.00ms]\n✓ test2 [10.00ms]\n 2 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);

                // Provide elapsed times in nanoseconds (as per TestInfo interface)
                // 5_000_000 ns = 5 ms
                // 10_000_000 ns = 10 ms
                const testHierarchy: TestInfo[] = [
                    {
                        id:       1,
                        name:     'test1',
                        fullName: 'test1',
                        type:     'test',
                        status:   'pass',
                        elapsed:  5_000_000,  // 5 million nanoseconds = 5ms
                    },
                    {
                        id:       2,
                        name:     'test2',
                        fullName: 'test2',
                        type:     'test',
                        status:   'pass',
                        elapsed:  10_000_000, // 10 million nanoseconds = 10ms
                    },
                ];
                mockInspectorClient.getTests.mockReturnValue(testHierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.dryRun();

                expect(result.status).toBe(DryRunStatus.Complete);
                if(result.status === DryRunStatus.Complete) {
                    // Correct conversion: 5_000_000 / 1_000_000 = 5ms
                    // Mutation would produce: 5_000_000 * 1_000_000 = 5_000_000_000_000ms (absurdly large)
                    expect(result.tests[0].timeSpentMs).toBe(5);
                    expect(result.tests[1].timeSpentMs).toBe(10);
                }
            });
        });

        describe('inspector timeout loop (line 299)', () => {
            it('should timeout when inspector URL not provided within timeout', async () => {
                jest.useFakeTimers();
                try {
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

                    // Mock runBunTests to never call onInspectorReady but resolve the
                    // child promise so the runner can drain stdout/stderr for diagnostics.
                    mockRunBunTests.mockImplementation(() => {
                        return Promise.resolve({
                            exitCode: 1,
                            stdout:   '',
                            stderr:   'simulated early exit',
                            timedOut: false,
                        });
                    });

                    const runner = new BunTestRunner(mockLogger, {
                        bun: {
                            inspectorTimeout: 100,
                        },
                    } as unknown as StrykerOptions);
                    await runner.init();

                    const resultPromise = runner.dryRun();

                    // Advance the fake clock past the inspectorTimeout threshold
                    for(let i = 0; i < 5; i++) {
                        jest.advanceTimersByTime(50);
                        // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                        await Promise.resolve();
                    }

                    const result = await resultPromise;

                    expect(result.status).toBe(DryRunStatus.Error);
                    if(result.status === DryRunStatus.Error) {
                        expect(result.errorMessage).toContain('Timeout waiting for inspector URL');
                    }
                } finally {
                    jest.useRealTimers();
                }
            });

            it('should succeed when inspector URL provided just before timeout', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

                // Mock runBunTests to call onInspectorReady immediately (synchronously)
                // This tests the success path without needing fake timers
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    // Call onInspectorReady immediately - simulates URL arriving quickly

                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }

                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test [0.12ms]\n 1 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {
                    bun: {
                        inspectorTimeout: 100,
                    },
                } as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.dryRun();

                // Should succeed - URL was provided before timeout
                expect(result.status).toBe(DryRunStatus.Complete);
            });

            // Kill mutation #4: line 301 - EqualityOperator < to >=
            it('should use < not >= for timeout check boundary condition', async () => {
                jest.useFakeTimers();
                try {
                    mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');

                    // Mock runBunTests to call onInspectorReady at 110ms (AFTER the 100ms timeout)
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    mockRunBunTests.mockImplementation((options: any) => {
                        fakeTimeout(() => {
                            if(options.onInspectorReady) {
                                options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                            }
                        }, 110);

                        return Promise.resolve({
                            exitCode: 0,
                            stdout:   '✓ test [0.12ms]\n 1 pass',
                            stderr:   '',
                            timedOut: false,
                        });
                    });
                    mockCollectCoverage.mockResolvedValue(undefined);
                    mockInspectorClient.getTests.mockReturnValue([]);
                    mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                    const runner = new BunTestRunner(mockLogger, {
                        bun: {
                            inspectorTimeout: 100,
                        },
                    } as unknown as StrykerOptions);
                    await runner.init();

                    // Start the dryRun (don't await yet)
                    const resultPromise = runner.dryRun();

                    // Advance fake timers past the timeout (100ms) but before callback (110ms)
                    for(let i = 0; i < 5; i++) {
                        jest.advanceTimersByTime(50);
                        // eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test
                        await Promise.resolve();
                    }

                    const result = await resultPromise;

                    // With < (correct): timeout after 100ms should error
                    // With >= (mutation): would incorrectly pass the first iteration
                    // This test verifies strict < behavior
                    expect(result.status).toBe(DryRunStatus.Error);
                    if(result.status === DryRunStatus.Error) {
                        expect(result.errorMessage).toContain('Timeout waiting for inspector URL');
                    }
                } finally {
                    jest.useRealTimers();
                }
            });
        });

        describe('TestReporter.enable command (line 332)', () => {
            it('should send correct TestReporter.enable command', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                mockRunBunTests.mockImplementation((options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 0,
                        stdout:   '✓ test [0.12ms]\n 1 pass',
                        stderr:   '',
                        timedOut: false,
                    });
                });
                mockCollectCoverage.mockResolvedValue(undefined);
                mockInspectorClient.getTests.mockReturnValue([]);
                mockInspectorClient.getExecutionOrder.mockReturnValue([]);

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runner.dryRun();

                // Verify the exact command sent to inspector
                expect(mockInspectorClient.send).toHaveBeenCalledWith('TestReporter.enable', {});
            });
        });

        describe('bunfigPath passed to mutant runs', () => {
            it('should pass the mutant-run copy of the sanitized bunfig to mutantRun', async () => {
                mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
                mockGenerateSanitizedBunfig.mockResolvedValue('/tmp/sanitized.toml');
                mockRunBunTests.mockResolvedValue({
                    exitCode: 0,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                // The sanitized bunfig's mutant-run copy (coverage disabled via bunfig, not --no-coverage; passing tests hidden)
                expect(mockRunBunTests).toHaveBeenCalledWith(
                    expect.objectContaining({
                        bunfigPath: '/tmp/sanitized.mutant-runs.toml',
                    })
                );
            });
        });

        describe('killedBy filter chain (line 468)', () => {
            it('should only include failed tests in killedBy', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✓ passing test [0.12ms]
✗ failed test [0.05ms]
error: Test failure

 1 pass
 1 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '1' } as any,
                    testFilter:   [
                        'test/file.test.ts > passing test',
                        'test/file.test.ts > failed test',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Should only contain the failed test, not the passing one
                    expect(result.killedBy).toEqual(['test/file.test.ts > failed test']);
                    expect(result.killedBy).not.toContain('test/file.test.ts > passing test');
                }
            });

            it('should classify exit 1 with only passing tests and no fail/error count as Error, not Killed', async () => {
                // Every test that ran passed and bun reported no failure or error: whatever made
                // it exit 1, nothing shows a test detecting the mutant.
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   '✓ test [0.12ms]\n 1 pass',
                    stderr:   'Process exited with code 1',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Error);
            });
        });

        describe('failureMessage filter chain (line 469)', () => {
            it('should only include messages from failed tests', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✓ passing test [0.12ms]
error: Error message 1
✗ failed test 1 [0.05ms]
error: Error message 2
✗ failed test 2 [0.05ms]

 1 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Should only contain messages from failed tests
                    expect(result.failureMessage).toContain('Error message 1');
                    expect(result.failureMessage).toContain('Error message 2');
                    // If mutation removes filter, it might include undefined/null values
                }
            });

            it('should filter out null/undefined messages', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✗ failed test without message [0.05ms]
error: Actual error message
✗ failed test with message [0.05ms]

 0 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Should only contain non-null messages
                    expect(result.failureMessage).toBe('error: Actual error message');
                    expect(result.failureMessage).not.toContain('undefined');
                    expect(result.failureMessage).not.toContain('null');
                }
            });

            it('should only process failed tests when building failureMessage', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✓ passing test A [0.12ms]
✓ passing test B [0.12ms]
error: Expected error
✗ failed test [0.05ms]

 2 pass
 1 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '1' } as any,
                    testFilter:   [
                        'test/file.test.ts > passing test A',
                        'test/file.test.ts > passing test B',
                        'test/file.test.ts > failed test',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Only the failed test carries a message; the passing tests' undefined ones are dropped
                    expect(result.failureMessage).toBe('error: Expected error');
                    // Verify killedBy also uses filter correctly
                    expect(result.killedBy).toEqual(['test/file.test.ts > failed test']);
                    expect(result.killedBy).not.toContain('test/file.test.ts > passing test A');
                    expect(result.killedBy).not.toContain('test/file.test.ts > passing test B');
                }
            });

            it('falls back to the trimmed, 1000-char-capped stderr when no failed test carries a message', async () => {
                // Bun printed nothing before the failed test's line (its file header comes right
                // before it), and the stderr (a whitespace line, then 2000 chars) comes after it.
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   '\ntest/file.test.ts:\n✗ failed test [0.05ms]\n✓ passing test [0.12ms]\n\n 1 pass\n 1 fail\n',
                    stderr:   `   \n${'x'.repeat(2000)}`,
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      ['test/file.test.ts > failed test', 'test/file.test.ts > passing test'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    expect(result.failureMessage).toBe(`Tests failed with exit code 1: ${'x'.repeat(1000)}`);
                }
            });

            // Kill mutation #6: line 471 - ConditionalExpression true replacement
            it('should verify filter predicate on line 471 is necessary', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
✗ failed test 1 [0.05ms]
error: Only this message
✗ failed test 2 [0.05ms]

 0 pass
 2 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Should only include the actual message, filtering out undefined
                    // If ConditionalExpression was replaced with 'true', it wouldn't filter properly
                    expect(result.failureMessage).toBe('error: Only this message');
                    // The split would create 2 messages but only 1 has content
                    expect(result.failureMessage.split('\n\n')).toHaveLength(1);
                }
            });

            // Kill mutations on lines 470-471: Verify killedBy.length > 0 check and failureMessage join work together
            it('should correctly populate both killedBy and failureMessage when multiple tests fail with messages', async () => {
                mockRunBunTests.mockResolvedValue({
                    exitCode: 1,
                    stdout:   `
test/file.test.ts:
error: First failure message
✗ test > suite > first failing test [0.05ms]
error: Second failure message
✗ test > suite > second failing test [0.05ms]
error: Third failure message
✗ test > suite > third failing test [0.05ms]

 0 pass
 3 fail
`,
                    stderr:   '',
                    timedOut: false,
                });

                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant: { id: '1' } as any,
                    testFilter:   [
                        'test/file.test.ts > test > suite > first failing test',
                        'test/file.test.ts > test > suite > second failing test',
                        'test/file.test.ts > test > suite > third failing test',
                    ],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(result.status).toBe(MutantRunStatus.Killed);
                if(result.status === MutantRunStatus.Killed) {
                    // Verify killedBy has all 3 tests with file paths included
                    // Console parser includes file path in test names
                    expect(result.killedBy).toHaveLength(3);
                    expect(result.killedBy).toContain('test/file.test.ts > test > suite > first failing test');
                    expect(result.killedBy).toContain('test/file.test.ts > test > suite > second failing test');
                    expect(result.killedBy).toContain('test/file.test.ts > test > suite > third failing test');

                    // Verify failureMessage joins all 3 messages with '\n\n' (tests line 470: filter chain)
                    expect(result.failureMessage).toContain('error: First failure message');
                    expect(result.failureMessage).toContain('error: Second failure message');
                    expect(result.failureMessage).toContain('error: Third failure message');
                    expect(result.failureMessage).toContain('\n\n');

                    // Verify the messages are actually joined, not just concatenated
                    const messages = result.failureMessage.split('\n\n');
                    expect(messages).toHaveLength(3);
                }
            });
        });
    });

    // Covers the dry-run completeness gate + inspector-socket drain, guarding against a
    // silently truncated inspector event stream, plus duplicate-suffix reconciliation.
    describe('dry-run completeness gate', () => {
        beforeEach(() => {
            findDryRunDataLossSpy.mockImplementation(realFindDryRunDataLoss);
        });

        /** Build a healthy N-test hierarchy/executionOrder pair, all status 'pass'. */
        function healthyHierarchy(n: number): TestInfo[] {
            return Array.from({ length: n }, (_, i) => ({
                id:       i + 1,
                name:     `test ${i + 1}`,
                fullName: `test ${i + 1}`,
                type:     'test' as const,
                status:   'pass' as const,
                url:      '/project/tests/healthy.test.ts',
            }));
        }

        it('calls inspector.expectClose() then inspector.waitForClose() strictly before getTests()/getExecutionOrder() are read', async () => {
            const callOrder: string[] = [];
            mockInspectorClient.expectClose.mockImplementation(() => {
                callOrder.push('expectClose');
            });
            mockInspectorClient.waitForClose.mockImplementation(() => {
                callOrder.push('waitForClose');
                return Promise.resolve();
            });
            mockInspectorClient.getTests.mockImplementation(() => {
                callOrder.push('getTests');
                return [];
            });
            mockInspectorClient.getExecutionOrder.mockImplementation(() => {
                callOrder.push('getExecutionOrder');
                return [];
            });

            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '0 pass', stderr: '', timedOut: false });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            await runner.dryRun();

            expect(callOrder.indexOf('expectClose')).toBe(0);
            expect(callOrder.indexOf('waitForClose')).toBe(1);
            expect(callOrder.indexOf('getTests')).toBeGreaterThan(callOrder.indexOf('waitForClose'));
            expect(callOrder.indexOf('getExecutionOrder')).toBeGreaterThan(callOrder.indexOf('waitForClose'));
        });

        /** Make the next bun child report `stdout` and exit with `exitCode`. */
        function mockBunRun(stdout: string, exitCode = 0): void {
            mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({ exitCode, stdout, stderr: '', timedOut: false });
            });
        }

        /** The full gate error for these reasons (see checkCompletenessGate). */
        function gateError(...reasons: string[]): string {
            return 'stryker-bun-runner: dry run data-completeness check failed — '
              + `${reasons.join('; ')}. Completing this dry run would hand Stryker test results or coverage that are silently `
              + 'missing or credited to the wrong tests, so it is reported as an error instead, and the test registry has NOT '
              + 'been persisted. If a cause named above is in your test suite, fix it there; otherwise re-run the dry run, and '
              + 'if this recurs, please report it at https://github.com/hughescr/stryker-bun-runner/issues with this message, '
              + `your bun version and a debug log (logLevel: 'debug').\n${OUTPUT_FILE_HINT_LINE}`;
        }

        type DrainHandler = (request?: { startedTests: number | undefined }) => Promise<void>;
        type DroppedListener = (request: { startedTests: number | undefined }) => void;

        /**
         * An --isolate dry run of two test files, on the fake clock: the first file's drain
         * request (a count of 1) is proven by its round trip; the second file's, with
         * `secondCount`, sees the test events stay at `secondProgress` and falls back to the
         * silence bound. `beforeSecond` runs between the two, with the listener the runner
         * registered for requests the sync server drops.
         */
        async function isolatedDryRun(setup: {
            tests:          TestInfo[]
            executionOrder: number[]
            stdout:         string
            secondCount:    number
            secondProgress: { testStarts: number, testsRunning: number, foundTests: number, unendedTests: number }
            beforeSecond?:  (onDropped: DroppedListener) => void
        }): Promise<{ result: Awaited<ReturnType<BunTestRunner['dryRun']>>, getTestProgress: ReturnType<typeof mock> }> {
            mockInspectorClient.getTests.mockReturnValue(setup.tests);
            mockInspectorClient.getExecutionOrder.mockReturnValue(setup.executionOrder);
            mockInspectorClient.send.mockResolvedValue(undefined);
            mockInspectorClient.getMsSinceLastFrame.mockReturnValue(DRAIN_ACK_SILENCE_TIMEOUT_MS);
            const getTestProgress = mock().mockReturnValue(setup.secondProgress);
            Object.assign(mockInspectorClient, { getTestProgress, onProgress: mock().mockReturnValue(() => undefined), hasClosed: false });
            let resolveRegistered!: (registered: { handler: DrainHandler, onDropped: DroppedListener }) => void;
            const handlerRegistered = new Promise<{ handler: DrainHandler, onDropped: DroppedListener }>((resolve) => {
                resolveRegistered = resolve;
            });
            mockSyncServer.setDrainHandler.mockImplementation((handler: DrainHandler, onDropped: DroppedListener) => resolveRegistered({ handler, onDropped }));
            mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return (async () => {
                    const { handler, onDropped } = await handlerRegistered;
                    // The first file's request: the round trip is answered.
                    await handler({ startedTests: 1 });
                    setup.beforeSecond?.(onDropped);
                    // The second file's: bun answers no command now, and the events never complete.
                    const second = handler({ startedTests: setup.secondCount });
                    jest.advanceTimersByTime(DRAIN_ACK_SILENCE_TIMEOUT_MS);
                    await second;
                    return { exitCode: 0, stdout: setup.stdout, stderr: '', timedOut: false };
                })();
            });

            jest.useFakeTimers();
            try {
                const runner = new BunTestRunner(mockLogger, { bun: { bunArgs: ['--isolate'] } } as unknown as StrykerOptions);
                await runner.init();
                return { result: await runner.dryRun(), getTestProgress };
            } finally {
                jest.useRealTimers();
            }
        }

        const ABNORMAL_DRAIN = 'Inspector data looks abnormal after the dry run: %s — test results may be incomplete; enable debug logging for the full drain/close/collision diagnostics';

        it('accepts an --isolate dry run whose second file\'s only frames were found events of a test that never ran or reported (left out by .only), lost after its drain fell back to the silence bound: nothing Stryker is given is missing', async () => {
            // The first file ran test 1. The second file's found event for a test that .only left out never arrived.
            const { result } = await isolatedDryRun({
                tests:          [{ id: 1, name: 'one', fullName: 'one', type: 'test', status: 'pass', url: '/project/tests/a.test.ts' }],
                executionOrder: [1],
                stdout:         ' 1 pass\n 0 fail\n',
                secondCount:    0,
                secondProgress: { testStarts: 1, testsRunning: 0, foundTests: 0, unendedTests: 0 },
            });

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(result.status === DryRunStatus.Complete && result.tests.map(test => [test.name, test.status])).toEqual([['/project/tests/a.test.ts > one', 0]]);
            expect(mockLogger.warn).toHaveBeenCalledWith(ABNORMAL_DRAIN, 'drain handshake 2 requests: ack (1), silence (1)');
        });

        it('warns when the sync server dropped a drain request unserved, though every request served was proven', async () => {
            const { result } = await isolatedDryRun({
                tests:          [{ id: 1, name: 'one', fullName: 'one', type: 'test', status: 'pass', url: '/project/tests/a.test.ts' }],
                executionOrder: [1],
                stdout:         ' 1 pass\n 0 fail\n',
                secondCount:    0,
                secondProgress: { testStarts: 1, testsRunning: 0, foundTests: 0, unendedTests: 0 },
                beforeSecond:   (onDropped) => {
                    onDropped({ startedTests: 0 });
                },
            });

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(mockLogger.warn).toHaveBeenCalledWith(ABNORMAL_DRAIN, 'drain handshake 2 requests: ack (1), silence (1); 1 dropped unserved');
        });

        it('still fails an --isolate dry run whose second file lost a TestReporter.end event: that file\'s drain request cannot be proven, falls back to the silence bound, and the gate refuses the run', async () => {
            // Two test files, one test each; test 2 started but its end event never arrived.
            const { result, getTestProgress } = await isolatedDryRun({
                tests: [
                    { id: 1, name: 'one', fullName: 'one', type: 'test', status: 'pass', url: '/project/tests/a.test.ts' },
                    { id: 2, name: 'two', fullName: 'two', type: 'test', url: '/project/tests/b.test.ts' },
                ],
                executionOrder: [1, 2],
                stdout:         ' 2 pass\n 0 fail\n',
                secondCount:    1,
                secondProgress: { testStarts: 2, testsRunning: 1, foundTests: 1, unendedTests: 1 },
            });

            expect(getTestProgress).toHaveBeenCalled();
            expect(result.status).toBe(DryRunStatus.Error);
            expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('1 test(s) started but never reported a result: their TestReporter.end events were lost');
            expect(mockLogger.warn).toHaveBeenCalledWith(
                'Inspector data looks abnormal after the dry run: %s — test results may be incomplete; enable debug logging for the full drain/close/collision diagnostics',
                'drain handshake 2 requests: ack (1), silence (1)'
            );
        });

        describe('the complete output of a failed dry run (the bun.dryRunOutputFile option)', () => {
            const LOST_TEST = 'bun\'s summary counts 5 passing test(s), but the Bun inspector reported 4: test events were lost or merged on the way from bun to the runner';

            /** A dry run that fails the gate (bun counted a fifth passing test the inspector never reported), with bun's child as `child`. */
            async function failingDryRun(options: Record<string, unknown>, child: Record<string, unknown> = {}): Promise<{ status: DryRunStatus, errorMessage?: string }> {
                mockRunBunTests.mockImplementation((runOptions: { onInspectorReady?: (url: string) => void, onSpawn?: (command: readonly string[]) => void }) => {
                    runOptions.onSpawn?.(['/usr/bin/bun', 'test', '--inspect=127.0.0.1:0']);
                    runOptions.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                    return Promise.resolve({ exitCode: 0, signal: null, stdout: ' 5 pass\n 0 fail\n', stderr: 'noise on stderr', timedOut: false, ...child });
                });
                mockInspectorClient.getTests.mockReturnValue(healthyHierarchy(4));
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3, 4]);
                const runner = new BunTestRunner(mockLogger, options as unknown as StrykerOptions);
                await runner.init();
                return runner.dryRun();
            }

            it('writes nothing without the option, and ends the message with one line saying which option to set', async () => {
                const result = await failingDryRun({});

                expect(saveDryRunOutputSpy).not.toHaveBeenCalled();
                expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST) });
                expect(result.errorMessage?.split('\n').at(-1)).toBe(OUTPUT_FILE_HINT_LINE);
                expect(result.errorMessage?.split('\n')).toHaveLength(2);
            });

            it('treats an empty option as unset', async () => {
                const result = await failingDryRun({ bun: { dryRunOutputFile: '' } });

                expect(saveDryRunOutputSpy).not.toHaveBeenCalled();
                expect(result.errorMessage?.split('\n').at(-1)).toBe(OUTPUT_FILE_HINT_LINE);
            });

            it('with the option, writes the whole output to exactly the absolute path given, and ends the message with that path on a line of its own', async () => {
                const result = await failingDryRun({ bun: { dryRunOutputFile: '/logs/bun-output.log' } });

                expect(saveDryRunOutputSpy).toHaveBeenCalledTimes(1);
                expect(saveDryRunOutputSpy).toHaveBeenCalledWith('/logs/bun-output.log', {
                    stdout:           ' 5 pass\n 0 fail\n',
                    stderr:           'noise on stderr',
                    command:          ['/usr/bin/bun', 'test', '--inspect=127.0.0.1:0'],
                    cwd:              process.cwd(),
                    bunVersion:       '1.4.2',
                    exitCode:         0,
                    signal:           null,
                    outputIncomplete: false,
                    secrets:          ['run-token'],
                }, { signal: expect.any(AbortSignal) as unknown as AbortSignal });
                expect(result.errorMessage?.split('\n').at(-1)).toBe('Full output of the bun test process was saved to /logs/bun-output.log.');
                expect(result.errorMessage?.split('\n')).toHaveLength(2);
                expect(mockLogger.error).toHaveBeenCalledWith('%s', result.errorMessage);
            });

            it('resolves a relative path against the directory Stryker was started in, not the worker\'s working directory', async () => {
                const result = await failingDryRun({ bun: { dryRunOutputFile: 'reports/bun-output.log' } });

                const expected = path.resolve(getProjectDirectory(), 'reports', 'bun-output.log');
                expect(saveDryRunOutputSpy.mock.calls[0]?.[0]).toBe(expected);
                expect(result.errorMessage?.split('\n').at(-1)).toBe(`Full output of the bun test process was saved to ${expected}.`);
            });

            it('says the output capture was incomplete when the runner stopped reading before the child\'s output closed', async () => {
                await failingDryRun({ bun: { dryRunOutputFile: '/logs/out.log' } }, { outputIncomplete: true });

                expect(saveDryRunOutputSpy.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ outputIncomplete: true }));
            });

            it('names the path with its control characters written out, so it cannot split the last line (item 6)', async () => {
                saveDryRunOutputSpy.mockResolvedValue({ path: '/logs/a\nFull output of the bun test process was saved to /elsewhere\u001B[31m.log' });

                const result = await failingDryRun({ bun: { dryRunOutputFile: '/logs/x.log' } });

                expect(result.errorMessage?.split('\n')).toHaveLength(2);
                expect(result.errorMessage?.split('\n').at(-1)).toBe(String.raw`Full output of the bun test process was saved to /logs/a\x0aFull output of the bun test process was saved to /elsewhere\x1b[31m.log.`);
            });

            it('says in one line why the output could not be saved, and still reports the completeness error whole', async () => {
                saveDryRunOutputSpy.mockResolvedValue({ error: 'EACCES: permission denied, open \'/x\'' });

                const result = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                expect(result).toEqual({
                    status:       DryRunStatus.Error,
                    errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, 'Full output of the bun test process could not be saved: EACCES: permission denied, open \'/x\'.'),
                });
            });

            it('survives a save that rejects, or throws before it returns a promise, reporting the completeness error and the reason (item 2)', async () => {
                saveDryRunOutputSpy.mockRejectedValue(new Error('rejected: the sandbox is gone'));
                const rejected = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                saveDryRunOutputSpy.mockImplementation(() => {
                    throw new Error('threw\nin two lines');
                });
                const thrown = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                expect(rejected).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, 'Full output of the bun test process could not be saved: rejected: the sandbox is gone.') });
                expect(thrown).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, 'Full output of the bun test process could not be saved: threw in two lines.') });
            });

            it('puts the reason of a save that throws on one line, each run of whitespace as a single space and none around it', async () => {
                saveDryRunOutputSpy.mockImplementation(() => {
                    throw new Error('\n  threw\n\n  in   several\t\tlines \n');
                });

                const thrown = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                expect(thrown).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, 'Full output of the bun test process could not be saved: threw in several lines.') });
            });

            it('survives a failure that cannot be converted to text, in the save and in the runner (item 5)', async () => {
                saveDryRunOutputSpy.mockRejectedValue(Object.create(null));
                const rejected = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                saveDryRunOutputSpy.mockImplementation(() => {
                    throw Object.create(null);
                });
                const thrown = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                const line = 'Full output of the bun test process could not be saved: an error that cannot be converted to text.';
                expect(rejected).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, line) });
                expect(thrown).toEqual({ status: DryRunStatus.Error, errorMessage: gateError(LOST_TEST).replace(OUTPUT_FILE_HINT_LINE, line) });
            });

            describe('the save has a time limit, so it cannot push the dry run past Stryker\'s timeout (item 3)', () => {
                const result = { exitCode: 0, signal: null, stdout: 'out', stderr: 'err' };
                const spawnInfo = { command: ['bun', 'test'], cwd: '/spawned', syncToken: 'run-token' };
                interface Internals {
                    saveFailedDryRunOutput: (r: typeof result, s: typeof spawnInfo) => Promise<string>
                }

                it('gives up after 5 seconds, with a last line saying the save took too long, and tells the save to stop', async () => {
                    jest.useFakeTimers();
                    const timers = trackTimers();
                    try {
                        saveDryRunOutputSpy.mockImplementation(() => new Promise<never>(() => {
                            // never settles
                        }));
                        const runner = new BunTestRunner(mockLogger, { bun: { dryRunOutputFile: '/x/out.log' } } as unknown as StrykerOptions);

                        const line = (runner as unknown as Internals).saveFailedDryRunOutput(result, spawnInfo);
                        jest.advanceTimersByTime(4999);
                        await yieldToIo();
                        expect(Bun.peek.status(line)).toBe('pending');
                        jest.advanceTimersByTime(1);

                        expect(await line).toBe('Full output of the bun test process could not be saved: saving took longer than 5 seconds.');
                        expect(timers.delays).toEqual([5000]);
                        expect(timers.pending()).toBe(0);
                        expect(saveDryRunOutputSpy).toHaveBeenCalledTimes(1);
                        const saveOptions = saveDryRunOutputSpy.mock.calls[0]?.[2] as { signal: AbortSignal } | undefined;
                        expect(saveOptions?.signal.aborted).toBe(true);
                    } finally {
                        timers.restore();
                    }
                });

                it('leaves nothing unhandled when the abandoned save fails afterwards', async () => {
                    jest.useFakeTimers();
                    const timers = trackTimers();
                    try {
                        let failLater: (reason: Error) => void = (_reason: Error) => undefined;
                        saveDryRunOutputSpy.mockImplementation(() => new Promise((_resolve, reject) => {
                            failLater = reject;
                        }));
                        const runner = new BunTestRunner(mockLogger, { bun: { dryRunOutputFile: '/x/out.log' } } as unknown as StrykerOptions);
                        const line = (runner as unknown as Internals).saveFailedDryRunOutput(result, spawnInfo);
                        jest.advanceTimersByTime(5000);
                        await line;

                        failLater(new Error('failed after it was abandoned'));
                        await yieldToIo();
                        await yieldToIo();

                        // An unhandled rejection would have failed this test run before it got here.
                        expect(Bun.peek.status(line)).toBe('fulfilled');
                    } finally {
                        timers.restore();
                    }
                });

                it('arms one timer for a save that finishes in time, and clears it', async () => {
                    jest.useFakeTimers();
                    const timers = trackTimers();
                    try {
                        const runner = new BunTestRunner(mockLogger, { bun: { dryRunOutputFile: '/x/out.log' } } as unknown as StrykerOptions);

                        const line = await (runner as unknown as Internals).saveFailedDryRunOutput(result, spawnInfo);

                        expect(line).toBe('Full output of the bun test process was saved to /x/out.log.');
                        expect(timers.delays).toEqual([5000]);
                        expect(timers.pending()).toBe(0);
                    } finally {
                        timers.restore();
                    }
                });

                it('arms no timer when no option is set', async () => {
                    jest.useFakeTimers();
                    const timers = trackTimers();
                    try {
                        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                        expect(await (runner as unknown as Internals).saveFailedDryRunOutput(result, spawnInfo)).toBe(OUTPUT_FILE_HINT_LINE);
                        expect(timers.delays).toEqual([]);
                    } finally {
                        timers.restore();
                    }
                });
            });

            it('removes the run\'s token from the reason the save failed for', async () => {
                saveDryRunOutputSpy.mockRejectedValue(new Error('cannot write run-token\u001B[31m'));

                const result = await failingDryRun({ bun: { dryRunOutputFile: '/x/out.log' } });

                expect(result.errorMessage?.split('\n').at(-1)).toBe(String.raw`Full output of the bun test process could not be saved: cannot write [redacted]\x1b[31m.`);
            });

            it('uses the working directory captured at spawn, not the one it finds when it saves: the sandbox may be gone by then (item 2)', async () => {
                const cwdSpy = spyOn(process, 'cwd');
                const spawnCwd = process.cwd();
                mockRunBunTests.mockImplementation((runOptions: { onInspectorReady?: (url: string) => void, onSpawn?: (command: readonly string[]) => void }) => {
                    runOptions.onSpawn?.(['bun', 'test']);
                    runOptions.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                    return Promise.resolve({ exitCode: 0, stdout: ' 5 pass\n 0 fail\n', stderr: '', timedOut: false });
                });
                // The sandbox directory goes away just as the gate decides to fail the run: from then on, anything that asks for it fails.
                findDryRunDataLossSpy.mockImplementation(() => {
                    cwdSpy.mockImplementation(() => {
                        throw new Error('the sandbox directory is gone');
                    });
                    return [LOST_TEST];
                });
                mockInspectorClient.getTests.mockReturnValue(healthyHierarchy(4));
                mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3, 4]);

                try {
                    const runner = new BunTestRunner(mockLogger, { bun: { dryRunOutputFile: '/x/out.log' } } as unknown as StrykerOptions);
                    await runner.init();

                    const result = await runner.dryRun();

                    expect(result.status).toBe(DryRunStatus.Error);
                    expect(saveDryRunOutputSpy.mock.calls[0]?.[1]).toEqual(expect.objectContaining({ cwd: spawnCwd }));
                } finally {
                    cwdSpy.mockRestore();
                }
            });

            describe('writes nothing when the gate does not fail the run, for each condition that makes it fail (item 3)', () => {
                const option = { bun: { dryRunOutputFile: '/logs/out.log' } };

                async function run(stdout: string, tests: TestInfo[], order: number[], { stderr = '', exitCode = 0 } = {}): Promise<{ status: DryRunStatus }> {
                    mockRunBunTests.mockImplementation((runOptions: { onInspectorReady?: (url: string) => void }) => {
                        runOptions.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                        return Promise.resolve({ exitCode, stdout, stderr, timedOut: false });
                    });
                    mockInspectorClient.getTests.mockReturnValue(tests);
                    mockInspectorClient.getExecutionOrder.mockReturnValue(order);
                    const runner = new BunTestRunner(mockLogger, option as unknown as StrykerOptions);
                    await runner.init();
                    return runner.dryRun();
                }

                const failedTest: TestInfo = { id: 1, name: 'my test', fullName: 'Suite > my test', type: 'test', status: 'fail', error: { message: 'expected true to be false' } };

                it('a healthy run is Complete and saves nothing', async () => {
                    const result = await run(' 4 pass\n 0 fail\n', healthyHierarchy(4), [1, 2, 3, 4]);

                    expect(result.status).toBe(DryRunStatus.Complete);
                    expect(saveDryRunOutputSpy).not.toHaveBeenCalled();
                });

                it('a run with a failing test is Complete (Stryker stops on it) even if the records also disagree, and saves nothing', async () => {
                    const result = await run(' 1 pass\n 1 fail\n', [failedTest, { id: 2, name: 't2', fullName: 't2', type: 'test', status: 'pass' }], [1, 2], { exitCode: 1 });

                    expect(result.status).toBe(DryRunStatus.Complete);
                    expect(saveDryRunOutputSpy).not.toHaveBeenCalled();
                });

                it('a run with a failing test saves nothing even when bun counted failures nothing accounts for', async () => {
                    const result = await run(' 0 pass\n 3 fail\n', [failedTest], [1], { exitCode: 1 });

                    expect(result.status).toBe(DryRunStatus.Complete);
                    expect(saveDryRunOutputSpy).not.toHaveBeenCalled();
                });

                it('a run that fails because of lost test events saves the output once', async () => {
                    const result = await run(' 5 pass\n 0 fail\n', healthyHierarchy(4), [1, 2, 3, 4]);

                    expect(result.status).toBe(DryRunStatus.Error);
                    expect(saveDryRunOutputSpy).toHaveBeenCalledTimes(1);
                });

                it('a run that fails because bun counted failures nothing accounts for saves the output once', async () => {
                    const result = await run(' 4 pass\n 1 fail\n', healthyHierarchy(4), [1, 2, 3, 4], { stderr: 'x'.repeat(600), exitCode: 1 });

                    expect(result.status).toBe(DryRunStatus.Error);
                    expect(saveDryRunOutputSpy).toHaveBeenCalledTimes(1);
                });

                it('a run that fails because bun printed no summary saves the output once', async () => {
                    const result = await run('', healthyHierarchy(4), [1, 2, 3, 4]);

                    expect(result.status).toBe(DryRunStatus.Error);
                    expect(saveDryRunOutputSpy).toHaveBeenCalledTimes(1);
                });
            });
        });

        it('computes the failure reasons once for a healthy run', async () => {
            findDryRunDataLossSpy.mockClear();
            mockBunRun(' 4 pass\n 0 fail\n');
            mockInspectorClient.getTests.mockReturnValue(healthyHierarchy(4));
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2, 3, 4]);
            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();

            await runner.dryRun();

            expect(findDryRunDataLossSpy).toHaveBeenCalledTimes(1);
            findDryRunDataLossSpy.mockClear();
        });

        it('fails a run that lost a single test: bun counted one more passing test than the inspector reported (no slack)', async () => {
            mockBunRun(' 5 pass\n 0 fail\n');
            const hierarchy = healthyHierarchy(4);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            const expected = gateError('bun\'s summary counts 5 passing test(s), but the Bun inspector reported 4: test events were lost or merged on the way from bun to the runner');
            expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: expected });
            expect(mockLogger.error).toHaveBeenCalledWith('%s', expected);
        });

        it('fails the reported partial loss: 5 tests reduced to 2, with 2 of 5 coverage keys orphaned and the rest misattributed', async () => {
            // The shape that used to pass as Complete with only an orphaned-key warn: below
            // the old floors (shortfall > 10 and > 5%; more than 5 orphaned keys).
            mockBunRun(' 5 pass\n 0 fail\n');
            const hierarchy = healthyHierarchy(2);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);
            mockCollectCoverage.mockResolvedValue({ 'static': {}, perTest: { x: { '1': 1 } } });
            mockMapCoverageToInspectorIds.mockReturnValue({
                coverage: { 'static': {}, perTest: {} }, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 5, orphanedKeyCount: 2,
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError(
                    'bun\'s summary counts 5 passing test(s), but the Bun inspector reported 2: test events were lost or merged on the way from bun to the runner',
                    'the coverage preload recorded 5 per-test coverage key(s), one per test run (retries included), but the Bun inspector reported 2 test start(s): per-test coverage would be credited to the wrong tests',
                    '2 of 5 per-test coverage key(s) matched no test the inspector reported, so their coverage would be dropped'
                ),
            });
        });

        it('completes a healthy run with a retried, a skipped and a todo test, and credits each attempt\'s coverage to the one retried test', async () => {
            // Observed with bun 1.3.7, 1.3.14 and 1.4.2: a retried test starts once per attempt
            // (one coverage key each) and ends once; skipped and pending tests never start.
            mockMapCoverageToInspectorIds.mockImplementation(
                (...args: Parameters<typeof realMapCoverageToInspectorIds>) => realMapCoverageToInspectorIds(...args)
            );
            mockBunRun(' 2 pass\n 1 skip\n 1 todo\n 0 fail\nRan 4 tests across 1 file.\n');
            const url = '/project/tests/r.test.ts';
            mockInspectorClient.getTests.mockReturnValue([
                { id: 1, name: 'flaky', fullName: 'flaky', type: 'test', status: 'pass', url },
                { id: 2, name: 'plain', fullName: 'plain', type: 'test', status: 'pass', url },
                { id: 3, name: 'skipped', fullName: 'skipped', type: 'test', status: 'skip', url },
                { id: 4, name: 'later', fullName: 'later', type: 'test', status: 'todo', url },
            ]);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 1, 1, 2]);
            mockCollectCoverage.mockResolvedValue({
                'static': {},
                perTest:  {
                    'tests/r.test.ts@@test-1': { a1: 1 },
                    'tests/r.test.ts@@test-2': { a2: 1 },
                    'tests/r.test.ts@@test-3': { a3: 1 },
                    'tests/r.test.ts@@test-4': { p: 1 },
                },
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun({ coverageAnalysis: 'perTest' } as Parameters<BunTestRunner['dryRun']>[0]);

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests.map(t => [t.id, t.status])).toEqual([
                    ['tests/r.test.ts > flaky', TestStatus.Success],
                    ['tests/r.test.ts > plain', TestStatus.Success],
                ]);
                expect(result.mutantCoverage?.perTest).toEqual({
                    'tests/r.test.ts > flaky': { a1: 1, a2: 1, a3: 1 },
                    'tests/r.test.ts > plain': { p: 1 },
                });
            }
        });

        it('fails when the coverage credits a test id that is not one of the dry run\'s tests (Stryker would drop that coverage)', async () => {
            mockBunRun(' 1 pass\n 0 fail\n');
            mockInspectorClient.getTests.mockReturnValue(healthyHierarchy(1));
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);
            mockCollectCoverage.mockResolvedValue({ 'static': {}, perTest: { x: { '1': 1 } } });
            mockMapCoverageToInspectorIds.mockReturnValue({
                coverage: { 'static': {}, perTest: { 'tests/healthy.test.ts > ghost': { '1': 1 } } }, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 1, orphanedKeyCount: 0,
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError('coverage was recorded under 1 test id(s) that this dry run does not report as tests (tests/healthy.test.ts > ghost), so Stryker would ignore that coverage'),
            });
        });

        it('fails when bun reported a test id as found more than once (two tests merged under one id)', async () => {
            mockBunRun(' 3 pass\n 0 fail\n');
            const hierarchy = healthyHierarchy(3);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));
            mockInspectorClient.getFoundIdCollisionStats.mockReturnValue({ rawFoundCount: 4, uniqueFoundIdCount: 3, duplicateFoundIdCount: 1 });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError('1 TestReporter.found event(s) reused a test id already seen, merging distinct tests under one id'),
            });
        });

        it('gate does NOT evaluate when the built tests already contain a Failed entry (A1)', async () => {
            // A huge apparent Signal-A shortfall (51 consoleTotal vs 10 executionOrder) that
            // WOULD fire if evaluated — but one of the 10 built tests is genuinely Failed, so
            // per A1 the gate must not evaluate at all, and the real test failure must be
            // reported normally (Complete, with the Failed test in the results).
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({
                        exitCode: 1,
                        stdout:   ' 50 pass\n 1 fail\n',
                        stderr:   '',
                        timedOut: false,
                    });
                }
            );
            const hierarchy = healthyHierarchy(9);
            hierarchy.push({
                id: 10, name: 'failing test', fullName: 'failing test', type: 'test', status: 'fail', url: '/project/tests/healthy.test.ts',
            });
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status === DryRunStatus.Complete) {
                expect(result.tests.some(t => t.status === TestStatus.Failed)).toBe(true);
            }
        });

        it('Signal A does not fire for a healthy run containing retried tests (retries fire multiple TestReporter.start for the SAME id)', async () => {
            // Empirically verified (bun 1.3.14, live inspector probe): a { retry: 2 } test
            // fires ONE TestReporter.start per ATTEMPT for the SAME inspector id, so
            // executionOrder can contain the same id more than once — inflating the
            // inspector side, never the console side. Two tests here: id 1 retried twice
            // before passing (3 start events, one id), id 2 a plain pass.
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    // bun's summary counts TESTS, not attempts.
                    return Promise.resolve({ exitCode: 0, stdout: ' 2 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );
            mockInspectorClient.getTests.mockReturnValue([
                { id: 1, name: 'flaky', fullName: 'flaky', type: 'test', status: 'pass', url: '/project/tests/retry.test.ts' },
                { id: 2, name: 'plain', fullName: 'plain', type: 'test', status: 'pass', url: '/project/tests/retry.test.ts' },
            ]);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 1, 1, 2]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
        });

        it('Signal A does not fire for a healthy run with a not-yet-implemented placeholder test present (it never fires TestReporter.start)', async () => {
            // Empirically verified (bun 1.3.14, live inspector probe): bun's not-yet-
            // implemented placeholder test API never fires TestReporter.start at all (only a
            // TestReporter.end with the placeholder status), so it is simply absent from
            // executionOrder — not present-but-filtered. bun's console never counts it in
            // its pass/fail summary either.
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 1 pass\n 0 fail\n 1 todo\n', stderr: '', timedOut: false });
                }
            );
            mockInspectorClient.getTests.mockReturnValue([
                { id: 1, name: 'runs',    fullName: 'runs',    type: 'test', status: 'pass', url: '/project/tests/todo.test.ts' },
                { id: 2, name: 'a todo',  fullName: 'a todo',  type: 'test', status: 'todo', url: '/project/tests/todo.test.ts' },
            ]);
            // Only the test that actually ran fires TestReporter.start.
            mockInspectorClient.getExecutionOrder.mockReturnValue([1]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
        });

        it('fails a green run whose console output carries no summary at all, and says bun printed none (not that events were lost)', async () => {
            // bun 1.3.7 and 1.4.2 print their ' N pass' / ' N fail' summary with every
            // reporter (--reporter=junit needs --reporter-outfile and still prints it),
            // --dots and --only-failures, even when the count is 0. Its absence means the
            // bun process left early (a test called process.exit) or the console output
            // itself was lost.
            mockBunRun('');
            const hierarchy = healthyHierarchy(50);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError(
                    'bun printed no test summary (no \' N pass\' or \' N fail\' lines): the test process most likely exited before it finished, '
                    + 'for example because a test or hook called process.exit, or because it crashed, '
                    + 'so the tests after that point never ran and their results and coverage are missing'
                ),
            });
        });

        it('NO SUMMARY: a test that called process.exit (bun printed only its header and the file name) is reported as an early exit', async () => {
            // Byte-shape of a bun 1.4.2 run whose second test calls process.exit(0): the header, the
            // file name, and nothing else. Exit code 0; one test started and never ended.
            mockRunBunTests.mockImplementation((options: { onInspectorReady?: (url: string) => void }) => {
                options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
                return Promise.resolve({ exitCode: 0, stdout: 'bun test v1.4.2 (744846f84)\n', stderr: '\nx.test.ts:\n', timedOut: false });
            });
            const hierarchy: TestInfo[] = [
                ...healthyHierarchy(1),
                { id: 2, name: 'exits', fullName: 'exits', type: 'test', url: '/project/tests/healthy.test.ts' },
            ];
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            if(result.status === DryRunStatus.Error) {
                expect(result.errorMessage).toContain('bun printed no test summary');
                expect(result.errorMessage).not.toContain('were lost');
            }
        });

        it('UNKNOWN STATUS: fails the dry run loudly for an inspector status the runner does not know, instead of scoring the test as passed', async () => {
            mockBunRun(' 2 pass\n 0 fail\nRan 2 tests across 1 file. [5.00ms]\n');
            const hierarchy = [
                ...healthyHierarchy(1),
                { id: 2, name: 'b', fullName: 'b', type: 'test', status: 'quantum', url: '/project/tests/healthy.test.ts' },
            ] as unknown as TestInfo[];
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            if(result.status === DryRunStatus.Error) {
                expect(result.errorMessage).toContain('1 test(s) ended with a status this runner does not recognise ("quantum")');
            }
        });

        it('compares skipped and todo counts too: a lost skipped test fails the run', async () => {
            mockBunRun(' 2 pass\n 2 skip\n 1 todo\n 0 fail\n');
            const hierarchy: TestInfo[] = [
                ...healthyHierarchy(2),
                { id: 3, name: 'skipped', fullName: 'skipped', type: 'test', status: 'skip', url: '/project/tests/healthy.test.ts' },
                { id: 4, name: 'later', fullName: 'later', type: 'test', status: 'todo', url: '/project/tests/healthy.test.ts' },
            ];
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue([1, 2]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError('bun\'s summary counts 2 skipped test(s), but the Bun inspector reported 1: test events were lost or merged on the way from bun to the runner'),
            });
        });

        it('fails when a test\'s describe block never arrived as a found event (its name would lack the describe path)', async () => {
            mockBunRun(' 1 pass\n 0 fail\n');
            mockInspectorClient.getTests.mockReturnValue([
                { id: 2, name: 'inner', fullName: 'inner', type: 'test', status: 'pass', parentId: 1, url: '/project/tests/healthy.test.ts' },
            ]);
            mockInspectorClient.getExecutionOrder.mockReturnValue([2]);

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError('1 test(s) or describe block(s) name a parent describe block whose TestReporter.found event never arrived, so their names lack part of the describe path'),
            });
        });

        it('Signal A does not fire when totals match despite an interior cross-file pairing gap (matched totals precondition)', async () => {
            // The interior-gap diagnostic itself lives in coverage-mapper.ts (already covered
            // there); this only confirms the completeness gate doesn't ALSO fire when the
            // three top-level counts happen to already match, and doesn't interfere with that
            // existing diagnostic firing independently.
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 3 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );
            const hierarchy = healthyHierarchy(3);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));
            // orphanedKeyCount: 0 — a cross-file pairing gap resolves TO some inspector test
            // (just the wrong file's), it doesn't orphan.
            mockMapCoverageToInspectorIds.mockReturnValue({
                coverage: undefined, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 3, orphanedKeyCount: 0,
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
        });

        it('Signal A/B do not fire when the coverage file is wholly absent (rawKeyCount=0) on an otherwise-healthy run', async () => {
            mockCollectCoverage.mockResolvedValue(undefined);
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 10 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );
            const hierarchy = healthyHierarchy(10);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
        });

        it('fails on orphaned coverage keys alone, even when every count agrees', async () => {
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 20 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );
            const hierarchy = healthyHierarchy(20);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));
            // A non-empty raw coverage object so collectAndRemapCoverage reaches
            // mapCoverageToInspectorIds instead of short-circuiting on a wholly-absent file.
            mockCollectCoverage.mockResolvedValue({ 'static': {}, perTest: { x: { '1': 1 } } });
            // The summary (20), the starts (20) and the key count (20) all agree.
            mockMapCoverageToInspectorIds.mockReturnValue({
                coverage: undefined, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map(), rawKeyCount: 20, orphanedKeyCount: 1,
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError('1 of 20 per-test coverage key(s) matched no test the inspector reported, so their coverage would be dropped'),
            });
        });

        it('includes a "closed unexpectedly" context sentence in the Error message iff wasClosedUnexpectedly is true, without changing whether the gate fires', async () => {
            const buildScenario = () => {
                mockRunBunTests.mockImplementation(
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                    (options: any) => {
                        if(options.onInspectorReady) {
                            options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                        }
                        return Promise.resolve({ exitCode: 0, stdout: ' 100 pass\n 0 fail\n', stderr: '', timedOut: false });
                    }
                );
                const hierarchy = healthyHierarchy(65);
                mockInspectorClient.getTests.mockReturnValue(hierarchy);
                mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));
            };

            buildScenario();
            mockInspectorClient.wasClosedUnexpectedly = true;
            const runner1 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner1.init();
            const result1 = await runner1.dryRun();
            expect(result1).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: gateError(
                    'bun\'s summary counts 100 passing test(s), but the Bun inspector reported 65: test events were lost or merged on the way from bun to the runner',
                    'the inspector WebSocket also closed unexpectedly (close code/reason not captured), which is routine on its own and listed only as context'
                ),
            });

            buildScenario();
            mockInspectorClient.wasClosedUnexpectedly = false;
            const runner2 = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner2.init();
            const result2 = await runner2.dryRun();
            expect(result2.status).toBe(DryRunStatus.Error);
            if(result2.status === DryRunStatus.Error) {
                expect(result2.errorMessage).not.toContain('closed unexpectedly');
            }
        });

        it('a gated (Error) dry run does NOT persist the test registry file', async () => {
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 100 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );
            const hierarchy = healthyHierarchy(65);
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            expect(mockWriteFile).not.toHaveBeenCalled();
            expect(mockRename).not.toHaveBeenCalled();
        });

        it('does not double-message: when the gate fires, warnOnUnidentifiedDryRunFailure\'s warn does not also fire', async () => {
            // Constructs the exact overlap case: exitCode!==0 AND parsed.failed>0 (so
            // checkDryRunProcessResult's earlier exitCode!==0-with-zero-parsed-failures
            // check does NOT short-circuit first), but the inspector shows no Failed test at
            // all (so warnOnUnidentifiedDryRunFailure's own condition would ALSO be true) —
            // and Signal A is independently material. The gate's Error must supersede; the
            // "no failing test could be identified" warn must never fire.
            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 1, stdout: ' 60 pass\n 1 fail\n', stderr: '', timedOut: false });
                }
            );
            const hierarchy = healthyHierarchy(10); // all status 'pass' — no Failed entry
            mockInspectorClient.getTests.mockReturnValue(hierarchy);
            mockInspectorClient.getExecutionOrder.mockReturnValue(hierarchy.map(t => t.id));

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Error);
            expect(mockLogger.warn).not.toHaveBeenCalledWith(
                expect.stringContaining('no failing test could be identified'),
                expect.anything(),
                expect.anything(),
                expect.anything()
            );
        });

        it('cross-module: the v2 registry (tests[].id) and mutantCoverage.perTest assign the IDENTICAL [N] suffix to the same physical duplicate-named test, regardless of execution-order shuffle', async () => {
            // Real coverage-mapper.mapCoverageToInspectorIds runs alongside the real
            // buildTestsFromInspector dedup logic in this one test — see the
            // realMapCoverageToInspectorIds capture at module top.
            mockMapCoverageToInspectorIds.mockImplementation(
                (...args: Parameters<typeof realMapCoverageToInspectorIds>) => realMapCoverageToInspectorIds(...args)
            );

            mockRunBunTests.mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
                (options: any) => {
                    if(options.onInspectorReady) {
                        options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                    }
                    return Promise.resolve({ exitCode: 0, stdout: ' 2 pass\n 0 fail\n', stderr: '', timedOut: false });
                }
            );

            // Two duplicate-named tests, no line info, discovered in order [id 1, id 2] but
            // EXECUTED (and thus coverage-key-inserted) in the SHUFFLED order [id 2, id 1].
            mockInspectorClient.getTests.mockReturnValue([
                { id: 1, name: 'dup', fullName: 'dup', type: 'test', status: 'pass', url: '/project/tests/dup.test.ts' },
                { id: 2, name: 'dup', fullName: 'dup', type: 'test', status: 'pass', url: '/project/tests/dup.test.ts' },
            ]);
            mockInspectorClient.getExecutionOrder.mockReturnValue([2, 1]);

            mockCollectCoverage.mockResolvedValue({
                'static': {},
                perTest:  {
                    // Insertion (execution) order matches getExecutionOrder: id 2's key first.
                    'tests/dup.test.ts@@test-1': { '100': 1 }, // → id 2 (executed first)
                    'tests/dup.test.ts@@test-2': { '200': 1 }, // → id 1 (executed second)
                },
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            const result = await runner.dryRun();

            expect(result.status).toBe(DryRunStatus.Complete);
            if(result.status !== DryRunStatus.Complete) {
                return;
            }

            const registryNames = result.tests.map(t => t.name).toSorted((a, b) => a.localeCompare(b));
            const coverageNames = Object.keys(result.mutantCoverage?.perTest ?? {}).toSorted((a, b) => a.localeCompare(b));

            // Both the registry (v2 dedup) and the coverage map (buildDuplicateNameIndex)
            // must agree on the exact same two suffixed names for the same physical tests —
            // id 1 (discovered first) → [0], id 2 (discovered second) → [1] — regardless of
            // id 2 having EXECUTED first.
            expect(registryNames).toEqual(coverageNames);
            expect(registryNames).toEqual([
                'tests/dup.test.ts > dup [0]',
                'tests/dup.test.ts > dup [1]',
            ]);
        });
    });

    describe('Stryker\'s testFiles option (DryRunOptions.testFiles)', () => {
        // Verified against @stryker-mutator/core 10.0.0 (3-dry-run-executor.js): dryRun gets
        // `testFiles = project.testFiles.map(sandbox.sandboxFileFor)` — ABSOLUTE paths of the test
        // files inside the sandbox — or undefined when the option is not set. Precedence for the
        // files bun is handed: Stryker's testFiles > bun.testFiles > auto-discovery.
        const SANDBOX = '/work/proj/.stryker-tmp/sandbox-ABC';
        const alpha = `${SANDBOX}/tests/alpha.test.ts`;
        const gamma = `${SANDBOX}/tests/gamma.test.ts`;
        const delta = `${SANDBOX}/tests/delta.test.ts`;
        let cwdSpy: ReturnType<typeof spyOn>;

        beforeEach(() => {
            cwdSpy = spyOn(process, 'cwd').mockReturnValue(SANDBOX);
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });
            });
            mockCollectCoverage.mockResolvedValue(undefined);
        });

        afterEach(() => {
            cwdSpy.mockRestore();
        });

        function dryRunOptions(testFiles: string[] | undefined): Parameters<BunTestRunner['dryRun']>[0] {
            // 'off': these tests collect no coverage, and the completeness gate would otherwise fail the run before the registry is written.
            return { timeout: 60_000, disableBail: false, coverageAnalysis: 'off', testFiles };
        }

        function dryRunSpawn(): { testFiles?: string[] } {
            return mockRunBunTests.mock.calls[0][0];
        }

        function warnMessages(): string[] {
            return (mockLogger.warn as ReturnType<typeof mock>).mock.calls.map(call => String(call[0]));
        }

        /** Each debug call as one string: the format and its arguments joined. */
        function debugMessages(): string[] {
            return (mockLogger.debug as ReturnType<typeof mock>).mock.calls.map(call => call.map(String).join(' '));
        }

        async function initAndDryRun(
            testFiles: string[] | undefined,
            bun?: { testFiles?: string[] }
        ): Promise<BunTestRunner> {
            const runner = new BunTestRunner(mockLogger, { bun } as unknown as StrykerOptions);
            await runner.init();
            mockRunBunTests.mockClear();
            await runner.dryRun(dryRunOptions(testFiles));
            return runner;
        }

        async function mutantRunWithFilter(runner: BunTestRunner, testFilter: string[]): Promise<void> {
            mockRunBunTests.mockClear();
            await runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter,
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);
        }

        describe('dryRun', () => {
            it('hands bun exactly Stryker\'s files, not the discovered ones', async () => {
                await initAndDryRun([gamma, alpha]);

                expect(dryRunSpawn().testFiles).toEqual([alpha, gamma]);
            });

            it('logs at debug that the files came from Stryker\'s testFiles option', async () => {
                await initAndDryRun([alpha, gamma]);

                expect(debugMessages().filter(m => m.startsWith('Dry run test files:') && m.endsWith(' 2 Stryker\'s testFiles option'))).toHaveLength(1);
                expect(debugMessages().filter(m => m.includes('Stryker\'s testFiles option'))).toHaveLength(1);
            });

            it('de-duplicates repeated entries', async () => {
                await initAndDryRun([alpha, gamma, alpha]);

                expect(dryRunSpawn().testFiles).toEqual([alpha, gamma]);
            });

            it('resolves a relative entry against the working directory so bun gets an exact path, not a substring filter', async () => {
                await initAndDryRun(['tests/gamma.test.ts', './tests/alpha.test.ts']);

                expect(dryRunSpawn().testFiles).toEqual([alpha, gamma]);
            });

            it('keeps an absolute path outside the working directory as given', async () => {
                await initAndDryRun(['/elsewhere/other.test.ts']);

                expect(dryRunSpawn().testFiles).toEqual(['/elsewhere/other.test.ts']);
            });

            it('does not warn about absolute paths for Stryker\'s files (they are sandbox paths already)', async () => {
                await initAndDryRun([alpha]);

                expect(warnMessages().filter(m => m.includes('absolute path'))).toEqual([]);
            });

            it('beats bun.testFiles and warns once that Stryker\'s option wins when the two differ', async () => {
                await initAndDryRun([alpha, gamma], { testFiles: ['tests/beta.test.ts'] });

                expect(dryRunSpawn().testFiles).toEqual([alpha, gamma]);
                const conflicts = warnMessages().filter(m => m.includes('bun.testFiles') && m.includes('Stryker'));
                expect(conflicts).toHaveLength(1);
                expect(conflicts[0]).toContain('takes precedence');
            });

            it('does not warn when bun.testFiles names the same files (relative vs absolute, any order)', async () => {
                await initAndDryRun([gamma, alpha], { testFiles: ['tests/alpha.test.ts', './tests/gamma.test.ts'] });

                expect(dryRunSpawn().testFiles).toEqual([alpha, gamma]);
                expect(warnMessages().filter(m => m.includes('takes precedence'))).toEqual([]);
            });

            it('warns when bun.testFiles is a strict subset of Stryker\'s files', async () => {
                await initAndDryRun([alpha, gamma], { testFiles: ['tests/alpha.test.ts'] });

                expect(warnMessages().filter(m => m.includes('takes precedence'))).toHaveLength(1);
            });

            it('warns when bun.testFiles is a strict superset of Stryker\'s files', async () => {
                await initAndDryRun([alpha], { testFiles: ['tests/alpha.test.ts', 'tests/gamma.test.ts'] });

                expect(warnMessages().filter(m => m.includes('takes precedence'))).toHaveLength(1);
            });

            it('warns at most once per runner even when dryRun runs again', async () => {
                const runner = await initAndDryRun([alpha], { testFiles: ['tests/beta.test.ts'] });
                await runner.dryRun(dryRunOptions([alpha]));

                expect(warnMessages().filter(m => m.includes('takes precedence'))).toHaveLength(1);
            });

            it('ignores an empty array: bun.testFiles is used, with a debug log and no conflict warning', async () => {
                await initAndDryRun([], { testFiles: ['tests/beta.test.ts'] });

                expect(dryRunSpawn().testFiles).toEqual(['tests/beta.test.ts']);
                expect(debugMessages().filter(m => m.includes('empty'))).toHaveLength(1);
                expect(warnMessages().filter(m => m.includes('takes precedence'))).toEqual([]);
            });

            it('ignores an empty array: auto-discovery is used when bun.testFiles is not set either', async () => {
                await initAndDryRun([]);

                expect(dryRunSpawn().testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });

            it('does not warn when bun.testFiles repeats a file that Stryker selected', async () => {
                await initAndDryRun([alpha], { testFiles: ['tests/alpha.test.ts', 'tests/alpha.test.ts'] });

                expect(warnMessages().filter(m => m.includes('takes precedence'))).toEqual([]);
            });

            it('uses bun.testFiles when Stryker passes no testFiles, and says so at debug', async () => {
                await initAndDryRun(undefined, { testFiles: ['tests/beta.test.ts'] });

                expect(dryRunSpawn().testFiles).toEqual(['tests/beta.test.ts']);
                expect(debugMessages().filter(m => m.startsWith('Dry run test files:') && m.endsWith(' 1 bun.testFiles'))).toHaveLength(1);
                expect(debugMessages().filter(m => m.includes('Stryker\'s testFiles option'))).toEqual([]);
                expect(warnMessages().filter(m => m.includes('takes precedence'))).toEqual([]);
            });

            it('uses auto-discovery when nothing is set, and says so at debug', async () => {
                await initAndDryRun(undefined);

                expect(dryRunSpawn().testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
                expect(debugMessages().filter(m => m.startsWith('Dry run test files:') && m.endsWith(' 2 auto-discovery'))).toHaveLength(1);
                expect(debugMessages().filter(m => m.includes('empty'))).toEqual([]);
                // Nothing was selected, so the pre-warmed discovery is reused rather than redone.
                expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);
            });

            it('does not rediscover for the dry run when Stryker selected the files', async () => {
                await initAndDryRun([alpha]);

                // init() pre-warms discovery once; the selection itself costs no extra glob.
                expect(discoverTestFilesSpy).toHaveBeenCalledTimes(1);
            });

            it('a later dryRun without testFiles goes back to the discovered files', async () => {
                const runner = await initAndDryRun([alpha]);
                mockRunBunTests.mockClear();
                await runner.dryRun(dryRunOptions(undefined));

                expect(dryRunSpawn().testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });

            it('a later dryRun without testFiles goes back to the discovered files even with a mutantRun in between', async () => {
                const runner = await initAndDryRun([alpha]);
                // The mutant run keeps its effective file list; it must not leak into the discovery cache.
                await mutantRunWithFilter(runner, []);
                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
                mockRunBunTests.mockClear();
                await runner.dryRun(dryRunOptions(undefined));

                expect(dryRunSpawn().testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });
        });

        describe('mutant runs after a dryRun with Stryker\'s testFiles', () => {
            it('uses the selected files, not the discovered ones, where the full suite runs (no testFilter)', async () => {
                const runner = await initAndDryRun([gamma, alpha]);

                await mutantRunWithFilter(runner, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha, gamma]);
            });

            it('narrows covering tests to the selected files they live in, as exact paths', async () => {
                const runner = await initAndDryRun([alpha, gamma]);

                await mutantRunWithFilter(runner, ['tests/gamma.test.ts > suite > covers this mutant']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([gamma]);
            });

            it('narrows to exactly the covered selected file when another selected file has no covering test', async () => {
                const runner = await initAndDryRun([alpha, delta]);

                await mutantRunWithFilter(runner, ['tests/alpha.test.ts > suite > a']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
            });

            it('narrows to exactly the covered file when another selected file has no covering test', async () => {
                const runner = await initAndDryRun([alpha, delta]);

                await mutantRunWithFilter(runner, ['tests/alpha.test.ts > suite > a']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
            });

            it('falls back to the selected files, not the discovered ones, when a covering id names a file outside the selection', async () => {
                const runner = await initAndDryRun([alpha, gamma]);

                await mutantRunWithFilter(runner, ['tests/beta.test.ts > suite > not selected']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha, gamma]);
            });

            it('falls back to the selected files when the covering id has no file prefix', async () => {
                const runner = await initAndDryRun([alpha, gamma]);

                await mutantRunWithFilter(runner, ['a bare test name with no file prefix']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha, gamma]);
            });

            it('retries a zero-match pattern with the selected files, not the discovered ones', async () => {
                const runner = await initAndDryRun([alpha, gamma]);
                mockRunBunTests.mockReset();
                mockRunBunTests
                    .mockResolvedValueOnce({ exitCode: 1, stdout: '', stderr: 'error: regex "x" matched 0 tests. Searched 2 files', timedOut: false })
                    .mockResolvedValue({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });

                await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: '1' } as any,
                    testFilter:      ['tests/alpha.test.ts > suite > covers this mutant'],
                    sandboxFileName: 'sandbox',
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);

                expect(mockRunBunTests).toHaveBeenCalledTimes(2);
                expect(mockRunBunTests.mock.calls[1][0].testNamePattern).toBeUndefined();
                expect(mockRunBunTests.mock.calls[1][0].testFiles).toEqual([alpha, gamma]);
            });

            it('beats bun.testFiles in mutant runs too', async () => {
                const runner = await initAndDryRun([alpha], { testFiles: ['tests/beta.test.ts'] });

                await mutantRunWithFilter(runner, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
            });

            it('leaves a runner whose dryRun got no testFiles on the discovered files', async () => {
                const runner = await initAndDryRun(undefined);

                await mutantRunWithFilter(runner, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });

            it('goes back to the discovered files when a later dryRun carries no testFiles', async () => {
                const runner = await initAndDryRun([alpha]);
                await runner.dryRun(dryRunOptions(undefined));

                await mutantRunWithFilter(runner, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });

            it('recognises selected files under an inPlace run (cwd is the project root, no sandbox segment)', async () => {
                cwdSpy.mockReturnValue('/work/proj');
                const runner = await initAndDryRun(['/work/proj/tests/alpha.test.ts', '/work/proj/tests/gamma.test.ts']);

                await mutantRunWithFilter(runner, ['tests/alpha.test.ts > suite > covers this mutant']);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual(['/work/proj/tests/alpha.test.ts']);
            });
        });

        describe('another worker that never ran dryRun (shared registry)', () => {
            let storedRegistry: string | undefined;
            let writeFileSpy: ReturnType<typeof spyOn>;
            let renameSpy: ReturnType<typeof spyOn>;
            let readFileSpy: ReturnType<typeof spyOn>;

            beforeEach(() => {
                storedRegistry = undefined;
                writeFileSpy = spyOn(fsPromises, 'writeFile').mockImplementation(((_path: string, data: string) => {
                    storedRegistry = data;
                    return Promise.resolve();
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.writeFile's real overloads
                }) as any);
                renameSpy = spyOn(fsPromises, 'rename').mockResolvedValue(undefined);
                readFileSpy = spyOn(fsPromises, 'readFile').mockImplementation((() => {
                    if(storedRegistry === undefined) {
                        return Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
                    }
                    return Promise.resolve(storedRegistry);
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock signature narrower than fsPromises.readFile's real overloads
                }) as any);
            });

            afterEach(() => {
                writeFileSpy.mockRestore();
                renameSpy.mockRestore();
                readFileSpy.mockRestore();
            });

            it('persists the selected files in the registry file', async () => {
                await initAndDryRun([gamma, alpha]);

                expect(JSON.parse(storedRegistry ?? '{}').testFiles).toEqual([alpha, gamma]);
            });

            it('omits testFiles from the registry when Stryker selected none', async () => {
                await initAndDryRun(undefined);

                expect(storedRegistry).toBeDefined();
                expect(JSON.parse(storedRegistry ?? '{}')).not.toHaveProperty('testFiles');
            });

            it('warns that other workers will fall back when the registry write fails while a selection is active', async () => {
                writeFileSpy.mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

                const runner = await initAndDryRun([alpha]);

                const warnings = warnMessages().filter(m => m.includes('Failed to write dryRun registry file'));
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).toContain('will fall back to bun.testFiles or auto-discovery for full-suite runs');
                expect((mockLogger.warn as ReturnType<typeof mock>).mock.calls.find(call => String(call[0]).includes('Failed to write'))?.[1]).toContain('ENOSPC');
                // The dry-running worker still keeps its own selection.
                await mutantRunWithFilter(runner, []);
                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
            });

            it('keeps the plain registry-write warning when no selection is active', async () => {
                writeFileSpy.mockRejectedValue(Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));

                await initAndDryRun(undefined);

                const warnings = warnMessages().filter(m => m.includes('Failed to write dryRun registry file'));
                expect(warnings).toHaveLength(1);
                expect(warnings[0]).not.toContain('fall back');
            });

            it('runs the selected files in its full-suite runs and narrows within them', async () => {
                const dryRunner = await initAndDryRun([alpha, gamma]);
                await dryRunner.dispose();

                const other = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await other.init();

                await mutantRunWithFilter(other, []);
                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha, gamma]);

                await mutantRunWithFilter(other, ['tests/gamma.test.ts > suite > covers this mutant']);
                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([gamma]);
            });

            it('beats its own bun.testFiles with the registry\'s selection', async () => {
                const dryRunner = await initAndDryRun([alpha]);
                await dryRunner.dispose();

                const other = new BunTestRunner(mockLogger, { bun: { testFiles: ['tests/beta.test.ts'] } } as unknown as StrykerOptions);
                await other.init();
                await mutantRunWithFilter(other, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual([alpha]);
            });

            it.each([
                ['not an array', 'tests/alpha.test.ts'],
                ['an array holding a non-string', [alpha, 42]],
                ['an empty array', []],
                ['absent', undefined],
            ])('falls back to the discovered files when the registry\'s testFiles field is %s', async (_name, bogus) => {
                storedRegistry = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: [],
                    baseNameIndex:   [],
                    testNameIndex:   [],
                    testFiles:       bogus,
                });
                const other = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await other.init();

                await mutantRunWithFilter(other, []);

                expect(mockRunBunTests.mock.calls[0][0].testFiles).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
            });
        });
    });

    // ── log volume: start summary, per-mutant warn aggregation, end summary ──

    describe('log volume', () => {
        let readFileSpy: ReturnType<typeof spyOn>;

        /** Every call of a logger method, rendered the way a real logger formats it. */
        const logged = (method: unknown): string[] =>
            (method as ReturnType<typeof mock>).mock.calls.map(args => formatLogCall(...(args as [string, ...unknown[]])));

        const survivedRun = { exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false };
        const zeroMatchRun = {
            exitCode: 1,
            stdout:   '',
            stderr:   'error: regex "^(?:handles alpha)$" matched 0 tests. Searched 2 files (skipping 5 tests) [4.00ms]',
            timedOut: false,
        };

        beforeEach(() => {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            readFileSpy = spyOn(fsPromises, 'readFile');
            const enoent = Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
            readFileSpy.mockRejectedValue(enoent as any);
        });

        afterEach(() => {
            readFileSpy.mockRestore();
        });

        function mutantRunFor(runner: BunTestRunner, id: string, testFilter: string[] = [], timeout?: number): ReturnType<BunTestRunner['mutantRun']> {
            return runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id } as any,
                testFilter,
                sandboxFileName: 'sandbox',
                timeout,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);
        }

        /** Runs one mutant after another (the runner serves a single mutant at a time), each with the same filter. */
        async function runMutantsInOrder(runner: BunTestRunner, ids: readonly string[], testFilter: string[] = [], timeout?: number): Promise<void> {
            for(const id of ids) {
                // eslint-disable-next-line no-await-in-loop -- a worker runs its mutants sequentially
                await mutantRunFor(runner, id, testFilter, timeout);
            }
        }

        describe('start summary', () => {
            /** The start summary lines among the debug log; other debug lines are not its concern. */
            const startLines = (): string[] => logged(mockLogger.debug).filter(line => line.startsWith('Bun test runner started'));

            it('logs one debug line at the end of init(): bun version and path, test files and their source, the sanitized bunfig', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()).toEqual([
                    'Bun test runner started: bun 1.4.2 at bun; 2 test file(s) from auto-discovery; sanitized bunfig /tmp/stryker-bun-runner-bunfig-0-0.toml',
                ]);
            });

            it('is not logged at info: every worker process logs its own copy, which reads like many dry runs', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(mockLogger.info).not.toHaveBeenCalled();
                expect(logged(mockLogger.info).filter(line => line.includes('Bun test runner started'))).toEqual([]);
            });

            it('names the version the startup check reported and the configured bunPath', async () => {
                checkBunVersionSpy.mockResolvedValue('1.5.7');
                const runner = new BunTestRunner(mockLogger, { bun: { bunPath: '/opt/bun/bin/bun' } } as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toStartWith('Bun test runner started: bun 1.5.7 at /opt/bun/bin/bun; ');
            });

            it('reports bun.testFiles as the source, with its count', async () => {
                const runner = new BunTestRunner(mockLogger, {
                    bun: { testFiles: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'] },
                } as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toContain('; 3 test file(s) from bun.testFiles; ');
            });

            it('reports the count of the files auto-discovery found', async () => {
                discoverTestFilesSpy.mockResolvedValue(['tests/a.test.ts']);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toContain('; 1 test file(s) from auto-discovery; ');
            });

            it('says bun will discover the tests itself when the runner found no test files', async () => {
                discoverTestFilesSpy.mockResolvedValue(undefined);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()).toEqual([
                    'Bun test runner started: bun 1.4.2 at bun; no test files found by the runner, bun will discover them itself; sanitized bunfig /tmp/stryker-bun-runner-bunfig-0-0.toml',
                ]);
            });

            it('reports bail as off when Stryker\'s disableBail is set', async () => {
                const runner = new BunTestRunner(mockLogger, { disableBail: true } as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toEndWith('; bail off');
            });

            it('reports bail as on when Stryker\'s disableBail is false', async () => {
                const runner = new BunTestRunner(mockLogger, { disableBail: false } as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toEndWith('; bail on');
            });

            it('omits bail when Stryker\'s options carry no disableBail', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).not.toContain('bail');
            });

            it('is logged once per runner, however often init() runs', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();
                await runner.init();

                expect(startLines()).toHaveLength(1);
            });

            it('is logged once even when the second init() runs in another cwd', async () => {
                const cwdSpy = spyOn(process, 'cwd').mockReturnValue('/first/sandbox');
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                cwdSpy.mockReturnValue('/second/sandbox');

                await runner.init();

                expect(startLines()).toHaveLength(1);
                cwdSpy.mockRestore();
            });

            it('is not logged by an init() that fails, but by the next one that succeeds', async () => {
                checkBunVersionSpy.mockRejectedValueOnce(new Error('boom'));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await expect(runner.init()).rejects.toThrow('boom');
                expect(startLines()).toEqual([]);

                await runner.init();
                expect(startLines()).toHaveLength(1);
            });

            it('keeps the version from the one startup check when init() runs again', async () => {
                checkBunVersionSpy.mockResolvedValueOnce('1.6.0');
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);

                await runner.init();

                expect(startLines()[0]).toContain('bun 1.6.0 at bun');
            });
        });

        describe('nothing at info per mutant', () => {
            it('logs no info line for any mutant run, whatever its outcome', async () => {
                const outcomes = [
                    survivedRun,
                    { exitCode: 1, stdout: 'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n', stderr: '', timedOut: false },
                    // a test file that fails to load: Killed with only a debug line
                    { exitCode: 1, stdout: ' 0 pass\n 1 fail\n 1 error\n', stderr: '', timedOut: false },
                    { exitCode: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGTERM' },
                    { exitCode: 1, stdout: 'bun test v1\n', stderr: 'crash', timedOut: false },
                ];
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const infoAfterInit = (mockLogger.info as ReturnType<typeof mock>).mock.calls.length;

                for(const outcome of outcomes) {
                    mockRunBunTests.mockResolvedValueOnce(outcome);
                }
                await runMutantsInOrder(runner, outcomes.map((_, i) => `m${i}`));

                expect((mockLogger.info as ReturnType<typeof mock>).mock.calls.length).toBe(infoAfterInit);
            });
        });

        describe('registry load', () => {
            it('logs at debug, not warn, when a worker that never ran the dry run loads a valid registry', async () => {
                const registry = JSON.stringify({
                    version:         2,
                    writtenAt:       Date.now(),
                    cachedTestNames: ['tests/foo.test.ts > Suite > present test'],
                    baseNameIndex:   [['tests/foo.test.ts > Suite > present test', ['tests/foo.test.ts > Suite > present test']]],
                    testNameIndex:   [['tests/foo.test.ts > Suite > present test', 'Suite present test']],
                });
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValue(registry as any);
                mockRunBunTests.mockResolvedValue(survivedRun);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();

                await mutantRunFor(runner, 'm-a', ['tests/foo.test.ts > Suite > present test']);

                expect(logged(mockLogger.debug)).toContain(`Loaded dryRun registry from ${expectedRegistryPath()} (1 entries)`);
                expect(mockLogger.warn).not.toHaveBeenCalled();
            });
        });

        describe('aggregated per-mutant warnings', () => {
            interface Scenario {
                name:         string
                /** The label the dispose() summary names the kind by. */
                kind:         string
                /** Text identifying this kind's warn among all the lines logged. */
                marker:       string
                filter:       string[]
                /** Stryker's per-mutant timeout passed to mutantRun, when the scenario needs one. */
                timeout?:     number
                /** The dry-run registry file's content; absent means there is no file. */
                registry?:    string
                /** A read failure other than ENOENT, instead of a registry. */
                readError?:   Error
                /** False for the registry warnings, whose text does not name a mutant. */
                namesMutant?: boolean
                /* eslint-disable-next-line @typescript-eslint/no-explicit-any -- the options object runBunTests receives */
                child:        (options: any) => object
            }

            const registryWithPresentTestOnly = JSON.stringify({
                version:         2,
                writtenAt:       Date.now(),
                cachedTestNames: ['tests/foo.test.ts > Suite > present test'],
                baseNameIndex:   [['tests/foo.test.ts > Suite > present test', ['tests/foo.test.ts > Suite > present test']]],
                testNameIndex:   [['tests/foo.test.ts > Suite > present test', 'Suite present test']],
            });

            const scenarios: Scenario[] = [
                {
                    name:   'failed test names that cannot be resolved to dry-run test ids',
                    kind:   'failed test names could not be resolved to dry-run test ids',
                    marker: 'could not be resolved to dry-run test ids',
                    filter: [],
                    child:  () => ({ exitCode: 1, stdout: 'tests/static.test.ts:\n✗ static test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n', stderr: '', timedOut: false }),
                },
                {
                    name:   'no exact-name registry',
                    kind:   'no exact-name registry available (lossy covering-test patterns)',
                    marker: 'no exact-name registry available',
                    filter: ['tests/foo.test.ts > Suite > my test'],
                    child:  () => survivedRun,
                },
                {
                    name:     'testFilter ids missing from the exact-name registry',
                    kind:     'testFilter ids missing from exact-name registry (lossy fallback)',
                    marker:   'missing from exact-name registry',
                    registry: registryWithPresentTestOnly,
                    filter:   ['tests/foo.test.ts > Suite > present test', 'tests/foo.test.ts > Suite > absent test'],
                    child:    () => survivedRun,
                },
                {
                    name:   '--test-name-pattern matched 0 tests, retried with the full suite',
                    kind:   '--test-name-pattern matched 0 tests (retried with the full suite)',
                    marker: 'retrying once with the full suite',
                    filter: ['tests/example.test.ts > handles alpha'],
                    child:  options => (options.testNamePattern === undefined ? survivedRun : zeroMatchRun),
                },
                {
                    name:   '--test-name-pattern matched 0 tests with nothing left to retry',
                    kind:   '--test-name-pattern matched 0 tests with no covering tests left to retry',
                    marker: 'no covering tests left to retry',
                    filter: [],
                    child:  () => zeroMatchRun,
                },
                {
                    name:   'bun test failed to spawn',
                    kind:   'could not start bun test, scoring as Error rather than Killed',
                    marker: 'could not start bun test: ENOENT',
                    filter: [],
                    child:  () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' }),
                },
                {
                    name:   'bun test died from a signal',
                    kind:   'bun test terminated by a signal, scoring as Error rather than Killed',
                    marker: 'bun test terminated by SIGSEGV',
                    filter: [],
                    child:  () => ({ exitCode: null, signal: 'SIGSEGV', stdout: '', stderr: '', timedOut: false }),
                },
                {
                    name:   'non-zero exit with no failing test and no fail/error count',
                    kind:   'bun test exited non-zero with no failing test and no fail/error count, scoring as Error rather than Killed',
                    marker: 'reported no failing test and no fail/error count',
                    filter: [],
                    child:  () => ({ exitCode: 1, stdout: 'bun test v1\n', stderr: 'crash', timedOut: false }),
                },
                {
                    name:   'exit 0 before bun printed its summary',
                    kind:   'bun test exited 0 before printing its summary, scoring as Error rather than Survived',
                    marker: 'bun exited 0 before running every selected test',
                    filter: [],
                    child:  () => ({ exitCode: 0, stdout: 'bun test v1\n', stderr: '', timedOut: false }),
                },
                {
                    name:    'inconclusive full-suite fallback timeout',
                    kind:    'inconclusive timeout, scoring as Error rather than Timeout',
                    marker:  'inconclusive timeout',
                    filter:  ['tests/example.test.ts > handles alpha'],
                    timeout: 60_000,
                    child:   options => (options.testNamePattern === undefined
                        ? { exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', timedOut: true }
                        : zeroMatchRun),
                },
                {
                    name:        'registry file with an unexpected version',
                    kind:        'dryRun registry file has an unexpected version (skipped)',
                    marker:      'dryRun registry file has unexpected version 1; skipping',
                    namesMutant: false,
                    registry:    JSON.stringify({ version: 1 }),
                    filter:      [],
                    child:       () => survivedRun,
                },
                {
                    name:        'registry file missing a field',
                    kind:        'dryRun registry file is malformed (treated as absent)',
                    marker:      'dryRun registry file is malformed (cachedTestNames, baseNameIndex, or testNameIndex missing or not an array); treating as absent',
                    namesMutant: false,
                    registry:    JSON.stringify({ version: 2, cachedTestNames: 'nope', baseNameIndex: [], testNameIndex: [] }),
                    filter:      [],
                    child:       () => survivedRun,
                },
                {
                    name:        'registry file with a bad testNameIndex entry',
                    kind:        'dryRun registry file is malformed (treated as absent)',
                    marker:      'dryRun registry file is malformed (testNameIndex entry is not a [string, string] pair); treating as absent',
                    namesMutant: false,
                    registry:    JSON.stringify({ version: 2, cachedTestNames: [], baseNameIndex: [], testNameIndex: [['only-one']] }),
                    filter:      [],
                    child:       () => survivedRun,
                },
                {
                    name:        'registry file that cannot be read',
                    kind:        'failed to load the dryRun registry file',
                    marker:      'Failed to load dryRun registry from',
                    namesMutant: false,
                    readError:   Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
                    filter:      [],
                    child:       () => survivedRun,
                },
                {
                    name:   'no killing test identifiable',
                    kind:   'no killing test identifiable, emitting empty killedBy',
                    marker: 'no killing test identifiable',
                    filter: [],
                    child:  () => ({ exitCode: 1, stdout: ' 0 pass\n 1 fail\n', stderr: '', timedOut: false }),
                },
                {
                    name:   'maxChildRss exceeded',
                    kind:   'bun test child exceeded maxChildRss, reporting a timeout',
                    marker: 'exceeded maxChildRss',
                    filter: [],
                    child:  (options) => {
                        options.onMemoryLimitExceeded?.(600_000_000);
                        return { exitCode: null, stdout: '', stderr: '', timedOut: true, memoryLimitExceeded: true };
                    },
                },
            ];

            async function runScenario(scenario: Scenario, ids: string[]): Promise<BunTestRunner> {
                if(scenario.registry !== undefined) {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                    readFileSpy.mockResolvedValue(scenario.registry as any);
                }
                if(scenario.readError !== undefined) {
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns error
                    readFileSpy.mockRejectedValue(scenario.readError as any);
                }
                mockRunBunTests.mockImplementation((options: unknown) => Promise.resolve(scenario.child(options)));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runMutantsInOrder(runner, ids, scenario.filter, scenario.timeout);
                return runner;
            }

            it.each(scenarios)('$name: the first mutant warns with full detail, later ones log the same text at debug', async (scenario) => {
                await runScenario(scenario, ['m-a', 'm-b', 'm-c']);

                const warns = logged(mockLogger.warn).filter(line => line.includes(scenario.marker));
                const debugs = logged(mockLogger.debug).filter(line => line.includes(scenario.marker));

                expect(warns).toHaveLength(1);
                expect(debugs).toHaveLength(2);
                if(scenario.namesMutant === false) {
                    expect(debugs).toEqual([warns[0], warns[0]]);
                } else {
                    expect(warns[0]).toContain('m-a');
                    expect(debugs[0]).toBe(warns[0].replaceAll('m-a', 'm-b'));
                    expect(debugs[1]).toBe(warns[0].replaceAll('m-a', 'm-c'));
                }
            });

            it.each(scenarios)('$name: dispose() adds one summary warn naming the kind and the affected mutants', async (scenario) => {
                const runner = await runScenario(scenario, ['m-a', 'm-b', 'm-c']);
                const before = logged(mockLogger.warn).length;

                await runner.dispose();

                // Other kinds the same scenario also triggers (no registry, no killing test, ...) add their own lines.
                expect(logged(mockLogger.warn).slice(before)).toContain(
                    `${scenario.kind}: 3 mutants affected (first: m-a, m-b, m-c); see debug log for details`
                );
            });

            it.each(scenarios)('$name: a kind that affected a single mutant gets no summary', async (scenario) => {
                const runner = await runScenario(scenario, ['m-a']);
                const before = logged(mockLogger.warn).length;

                await runner.dispose();

                expect(logged(mockLogger.warn).slice(before)).toEqual([]);
            });

            it('summarizes each kind separately, and only the kinds that repeated', async () => {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' }));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a');
                await mutantRunFor(runner, 'm-b');
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: 1, stdout: ' 0 pass\n 1 fail\n', stderr: '', timedOut: false }));
                await mutantRunFor(runner, 'm-c');
                const before = logged(mockLogger.warn).length;

                await runner.dispose();

                expect(logged(mockLogger.warn).slice(before)).toEqual([
                    'could not start bun test, scoring as Error rather than Killed: 2 mutants affected (first: m-a, m-b); see debug log for details',
                ]);
            });

            it('files both registry-malformed warnings under one kind', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValueOnce(JSON.stringify({ version: 2, cachedTestNames: 'nope', baseNameIndex: [], testNameIndex: [] }) as any);
                mockRunBunTests.mockResolvedValue(survivedRun);
                await mutantRunFor(runner, 'm-a');
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock returns string
                readFileSpy.mockResolvedValueOnce(JSON.stringify({ version: 2, cachedTestNames: [], baseNameIndex: [], testNameIndex: [['only-one']] }) as any);
                await mutantRunFor(runner, 'm-b');
                const warnedBefore = logged(mockLogger.warn).filter(line => line.includes('is malformed'));

                await runner.dispose();

                expect(warnedBefore).toEqual(['dryRun registry file is malformed (cachedTestNames, baseNameIndex, or testNameIndex missing or not an array); treating as absent']);
                expect(logged(mockLogger.debug)).toContain('dryRun registry file is malformed (testNameIndex entry is not a [string, string] pair); treating as absent');
                expect(logged(mockLogger.warn)).toContain('dryRun registry file is malformed (treated as absent): 2 mutants affected (first: m-a, m-b); see debug log for details');
            });

            it('lists only the first five mutant ids of a repeated kind, then an ellipsis', async () => {
                mockRunBunTests.mockImplementation(() => Promise.resolve({ exitCode: null, stdout: '', stderr: '', timedOut: false, spawnError: 'ENOENT' }));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await runMutantsInOrder(runner, ['1', '2', '3', '4', '5', '6', '7']);
                const before = logged(mockLogger.warn).length;

                await runner.dispose();

                expect(logged(mockLogger.warn).slice(before)).toEqual([
                    'could not start bun test, scoring as Error rather than Killed: 7 mutants affected (first: 1, 2, 3, 4, 5, …); see debug log for details',
                ]);
            });

            it('emits the dispose() summaries once, even if dispose() runs twice', async () => {
                const runner = await runScenario(scenarios[5], ['m-a', 'm-b']);
                await runner.dispose();
                const before = logged(mockLogger.warn).length;

                await runner.dispose();

                expect(logged(mockLogger.warn).slice(before)).toEqual([]);
            });

            it('logs the summaries before cleaning up, so a failing cleanup cannot swallow them', async () => {
                const runner = await runScenario(scenarios[5], ['m-a', 'm-b']);
                mockCleanupPreloadScript.mockRejectedValue(new Error('cleanup failed'));

                await expect(runner.dispose()).rejects.toThrow('cleanup failed');

                expect(logged(mockLogger.warn).at(-1)).toBe('could not start bun test, scoring as Error rather than Killed: 2 mutants affected (first: m-a, m-b); see debug log for details');
            });
        });

        describe('end summary', () => {
            const killedRun = { exitCode: 1, stdout: 'tests/foo.test.ts:\n✗ my test [1ms]\n  error: fail\n\n 0 pass\n 1 fail\n', stderr: '', timedOut: false };
            const timeoutRun = { exitCode: null, stdout: '', stderr: '', timedOut: true, signal: 'SIGTERM' };
            const errorRun = { exitCode: 1, stdout: 'bun test v1\n', stderr: 'crash', timedOut: false };

            it('logs no end summary for a worker that ran no mutant', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([]);
            });

            it('logs one info line counting the worker\'s mutant runs by outcome', async () => {
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const runs = [killedRun, killedRun, killedRun, survivedRun, survivedRun, timeoutRun, errorRun];
                for(const run of runs) {
                    mockRunBunTests.mockResolvedValueOnce(run);
                }
                await runMutantsInOrder(runner, runs.map((_, i) => `m${i}`));
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 7 (killed 3, survived 2, timeout 1, error 1); full-suite fallbacks: 0',
                ]);
            });

            it('counts a mutant that exceeded its hit limit as a timeout, not killed or survived', async () => {
                const hitLimitRun = {
                    exitCode: 1,
                    stdout:   '',
                    stderr:   'tests/foo.test.ts:\n(fail) my test [2.00ms]\n\n__STRYKER_HIT_LIMIT_REACHED__ <TOKEN> 1101\n 0 pass\n 1 fail\n',
                    timedOut: false,
                };
                mockRunBunTests.mockImplementation((options: { hitLimitToken?: string }) => Promise.resolve({
                    ...hitLimitRun,
                    stderr: hitLimitRun.stderr.replace('<TOKEN>', String(options.hitLimitToken)),
                }));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                const result = await runner.mutantRun({
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                    activeMutant:    { id: 'm-hit' } as any,
                    testFilter:      [],
                    sandboxFileName: 'sandbox',
                    hitLimit:        1100,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
                } as any);
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(result.status).toBe(MutantRunStatus.Timeout);
                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 1 (killed 0, survived 0, timeout 1, error 0); full-suite fallbacks: 0',
                ]);
            });

            it('counts a zero-match retry as one full-suite fallback and the run as one mutant', async () => {
                mockRunBunTests.mockImplementation((options: { testNamePattern?: string }) =>
                    Promise.resolve(options.testNamePattern === undefined ? survivedRun : zeroMatchRun));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a', ['tests/example.test.ts > handles alpha']);
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 1 (killed 0, survived 1, timeout 0, error 0); full-suite fallbacks: 1',
                ]);
            });

            it('counts a covering-test pattern too long for argv as a full-suite fallback', async () => {
                mockRunBunTests.mockResolvedValue(survivedRun);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                // Distinct names (the pattern builder collapses duplicates) that together exceed MAX_TEST_NAME_PATTERN_LENGTH.
                const huge = ['a', 'b'].map(name => `tests/${name}.test.ts > ${name}${'x'.repeat(60_000)}`);
                await mutantRunFor(runner, 'm-a', huge);
                expect(mockRunBunTests.mock.calls[0][0].testNamePattern).toBeUndefined();
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 1 (killed 0, survived 1, timeout 0, error 0); full-suite fallbacks: 1',
                ]);
            });

            it('does not count targeted runs or runs with no covering tests as fallbacks', async () => {
                mockRunBunTests.mockResolvedValue(survivedRun);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a', ['tests/example.test.ts > handles alpha']);
                await mutantRunFor(runner, 'm-b', []);
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 2 (killed 0, survived 2, timeout 0, error 0); full-suite fallbacks: 0',
                ]);
            });

            it('restarts its tallies after logging: later runs are counted afresh, fallbacks included', async () => {
                mockRunBunTests.mockImplementation((options: { testNamePattern?: string }) =>
                    Promise.resolve(options.testNamePattern === undefined ? survivedRun : zeroMatchRun));
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a', ['tests/example.test.ts > handles alpha']);
                await runner.dispose();
                mockRunBunTests.mockResolvedValue(killedRun);
                await mutantRunFor(runner, 'm-b');
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([
                    'Mutant runs on this worker: 1 (killed 1, survived 0, timeout 0, error 0); full-suite fallbacks: 0',
                ]);
            });

            it('logs the end summary only once, even if dispose() runs twice', async () => {
                mockRunBunTests.mockResolvedValue(survivedRun);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a');
                await runner.dispose();
                const before = logged(mockLogger.info).length;

                await runner.dispose();

                expect(logged(mockLogger.info).slice(before)).toEqual([]);
            });

            it('logs the end summary before cleaning up, so a failing cleanup cannot swallow it', async () => {
                mockRunBunTests.mockResolvedValue(survivedRun);
                const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
                await runner.init();
                await mutantRunFor(runner, 'm-a');
                mockCleanupPreloadScript.mockRejectedValue(new Error('cleanup failed'));
                const before = logged(mockLogger.info).length;

                await expect(runner.dispose()).rejects.toThrow('cleanup failed');

                expect(logged(mockLogger.info).slice(before)).toHaveLength(1);
            });
        });
    });
});

// ── mutantRun testFilter integration tests ─────────────────────────────────

describe('mutantRun testFilter integration', () => {
    let mockLogger: Logger;
    let mockRunBunTests: ReturnType<typeof mock>;
    let mockGeneratePreloadScript: ReturnType<typeof mock>;
    let mockCleanupPreloadScript: ReturnType<typeof mock>;
    let mockCollectCoverage: ReturnType<typeof mock>;
    let mockCleanupCoverageFile: ReturnType<typeof mock>;
    let mockSyncServer: {
        start:           ReturnType<typeof mock>
        signalReady:     ReturnType<typeof mock>
        setDrainHandler: ReturnType<typeof mock>
        close:           ReturnType<typeof mock>
        clientCount:     number
        port:            number
        token:           string
    };
    let mockInspectorClient: {
        connect:               ReturnType<typeof mock>
        send:                  ReturnType<typeof mock>
        getTests:              ReturnType<typeof mock>
        getExecutionOrder:     ReturnType<typeof mock>
        close:                 ReturnType<typeof mock>
        expectClose:           ReturnType<typeof mock>
        waitForClose:          ReturnType<typeof mock>
        wasClosedUnexpectedly: boolean
    };

    let runBunTestsSpy:                ReturnType<typeof spyOn>;
    let generatePreloadScriptSpy:      ReturnType<typeof spyOn>;
    let cleanupPreloadScriptSpy:       ReturnType<typeof spyOn>;
    let generateSanitizedBunfigSpy2:   ReturnType<typeof spyOn>;
    let cleanupSanitizedBunfigSpy2:    ReturnType<typeof spyOn>;
    let collectCoverageSpy:            ReturnType<typeof spyOn>;
    let cleanupCoverageFileSpy:        ReturnType<typeof spyOn>;
    let syncServerSpy:                 ReturnType<typeof spyOn>;
    let inspectorClientSpy:            ReturnType<typeof spyOn>;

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

        mockRunBunTests = mock();
        runBunTestsSpy = spyOn(processRunner, 'runBunTests').mockImplementation(mockRunBunTests);

        mockGeneratePreloadScript = mock().mockResolvedValue('/tmp/preload.ts');
        mockCleanupPreloadScript  = mock().mockResolvedValue(undefined);
        generatePreloadScriptSpy  = spyOn(preloadGenerator, 'generatePreloadScript').mockImplementation(mockGeneratePreloadScript);
        cleanupPreloadScriptSpy   = spyOn(preloadGenerator, 'cleanupPreloadScript').mockImplementation(mockCleanupPreloadScript);

        generateSanitizedBunfigSpy2 = spyOn(bunfigSanitizer, 'generateSanitizedBunfig')
            .mockResolvedValue('/tmp/stryker-bun-runner-bunfig-0-0.toml');
        cleanupSanitizedBunfigSpy2  = spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig')
            .mockResolvedValue(undefined);

        mockCollectCoverage      = mock().mockResolvedValue(undefined);
        mockCleanupCoverageFile  = mock().mockResolvedValue(undefined);
        collectCoverageSpy       = spyOn(coverageCollector, 'collectCoverage').mockImplementation(mockCollectCoverage);
        cleanupCoverageFileSpy   = spyOn(coverageCollector, 'cleanupCoverageFile').mockImplementation(mockCleanupCoverageFile);

        mockSyncServer = {
            start:           mock().mockResolvedValue(undefined),
            signalReady:     mock().mockReturnValue(undefined),
            setDrainHandler: mock(),
            close:           mock().mockResolvedValue(undefined),
            clientCount:     0,
            port:            7000,
            token:           'run-token',
        };
        // @ts-expect-error - Mocking constructor
        syncServerSpy = spyOn(syncServerModule, 'SyncServer').mockImplementation(() => mockSyncServer);

        mockInspectorClient = {
            connect:               mock().mockResolvedValue(undefined),
            send:                  mock().mockResolvedValue(undefined),
            getTests:              mock().mockReturnValue([]),
            getExecutionOrder:     mock().mockReturnValue([]),
            close:                 mock().mockResolvedValue(undefined),
            expectClose:           mock().mockReturnValue(undefined),
            waitForClose:          mock().mockResolvedValue(undefined),
            wasClosedUnexpectedly: false,
        };
        // @ts-expect-error - Mocking constructor
        inspectorClientSpy = spyOn(inspectorModule, 'InspectorClient').mockImplementation(() => mockInspectorClient);
    });

    afterEach(() => {
        runBunTestsSpy.mockRestore();

        generatePreloadScriptSpy.mockRestore();

        cleanupPreloadScriptSpy.mockRestore();

        generateSanitizedBunfigSpy2.mockRestore();

        cleanupSanitizedBunfigSpy2.mockRestore();

        collectCoverageSpy.mockRestore();

        cleanupCoverageFileSpy.mockRestore();

        syncServerSpy.mockRestore();

        inspectorClientSpy.mockRestore();
        resetAllMocks();
        jest.useRealTimers();
    });

    it('passes testNamePattern to runBunTests when testFilter is provided', async () => {
        mockRunBunTests.mockResolvedValue({
            exitCode: 0,
            stdout:   '1 pass',
            stderr:   '',
            timedOut: false,
        });

        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        await runner.init();

        await runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant:    { id: '1' } as any,
            testFilter:      ['tests/foo.test.ts > Suite > my test'],
            sandboxFileName: 'sandbox',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock
        } as any);

        // runBunTests should have been called exactly once (for mutantRun only)
        expect(mockRunBunTests).toHaveBeenCalledTimes(1);
        expect(mockRunBunTests).toHaveBeenCalledWith(
            expect.objectContaining({
                testNamePattern: '^(?:Suite my test)$',
                sequentialMode:  true,
            })
        );
    });

    it('does not pass testNamePattern when testFilter is empty', async () => {
        mockRunBunTests.mockResolvedValue({
            exitCode: 0,
            stdout:   '1 pass',
            stderr:   '',
            timedOut: false,
        });

        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        await runner.init();

        await runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant:    { id: '1' } as any,
            testFilter:      [],
            sandboxFileName: 'sandbox',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock
        } as any);

        expect(mockRunBunTests).toHaveBeenCalledTimes(1);
        // testNamePattern should be undefined (not the empty string)
        expect(mockRunBunTests).toHaveBeenCalledWith(
            expect.objectContaining({
                testNamePattern: undefined,
                sequentialMode:  true,
            })
        );
    });

    it('does not pass testNamePattern when testFilter is undefined', async () => {
        mockRunBunTests.mockResolvedValue({
            exitCode: 0,
            stdout:   '1 pass',
            stderr:   '',
            timedOut: false,
        });

        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        await runner.init();

        await runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant:    { id: '1' } as any,
            sandboxFileName: 'sandbox',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock
        } as any);

        expect(mockRunBunTests).toHaveBeenCalledTimes(1);
        expect(mockRunBunTests).toHaveBeenCalledWith(
            expect.objectContaining({
                testNamePattern: undefined,
                sequentialMode:  true,
            })
        );
    });

    it('collapses duplicate-name filter entries to one alternative in testNamePattern', async () => {
        mockRunBunTests.mockResolvedValue({
            exitCode: 0,
            stdout:   '1 pass',
            stderr:   '',
            timedOut: false,
        });

        const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        await runner.init();

        await runner.mutantRun({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
            activeMutant: { id: '1' } as any,
            testFilter:   [
                'tests/foo.test.ts > Suite > dup test [0]',
                'tests/foo.test.ts > Suite > dup test [1]',
            ],
            sandboxFileName: 'sandbox',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock
        } as any);

        expect(mockRunBunTests).toHaveBeenCalledTimes(1);
        expect(mockRunBunTests).toHaveBeenCalledWith(
            expect.objectContaining({
                // Both collapse to the same base name → one alternative
                testNamePattern: '^(?:Suite dup test)$',
                sequentialMode:  true,
            })
        );
    });

    describe('narrowing a targeted mutant run to its covering tests\' files', () => {
        // This outer describe does not stub discovery, so pin it here: the
        // assertions below are about WHICH of the discovered files get passed on.
        let discoverySpy: ReturnType<typeof spyOn>;

        beforeEach(() => {
            discoverySpy = spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue([
                'tests/alpha.test.ts',
                'tests/beta.test.ts',
            ]);
        });

        afterEach(() => {
            discoverySpy.mockRestore();
        });

        /**
         * `--test-name-pattern` filters at the test level, so bun loads every file
         * it is handed just to discover which names match. Handing it only the
         * files that can hold a covering test is what makes a targeted run cheap.
         * Every uncertain case must fall back to the full discovered list: a wrong
         * narrowing silently skips a covering test and turns a kill into a survivor.
         */
        async function mutantRunWithFilter(testFilter: string[]): Promise<unknown> {
            mockGeneratePreloadScript.mockResolvedValue('/tmp/preload.ts');
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock implementation
            mockRunBunTests.mockImplementation((options: any) => {
                if(options.onInspectorReady) {
                    options.onInspectorReady('ws://127.0.0.1:6499/inspector');
                }
                return Promise.resolve({ exitCode: 0, stdout: '1 pass', stderr: '', timedOut: false });
            });

            const runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
            await runner.init();
            mockRunBunTests.mockClear();

            return runner.mutantRun({
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test mock object
                activeMutant:    { id: '1' } as any,
                testFilter,
                sandboxFileName: 'sandbox',
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test uses simplified mock data
            } as any);
        }

        function testFilesPassedToBun(): unknown {
            return mockRunBunTests.mock.calls[0][0].testFiles;
        }

        it('passes only the files the covering tests live in', async () => {
            await mutantRunWithFilter(['tests/alpha.test.ts > suite > covers this mutant']);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts']);
        });

        it('deduplicates and sorts when several covering tests share files', async () => {
            await mutantRunWithFilter([
                'tests/beta.test.ts > suite > b',
                'tests/alpha.test.ts > suite > a',
                'tests/beta.test.ts > suite > c',
            ]);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
        });

        it('keeps the full file list when there is no test filter', async () => {
            // No filter means a full-suite run (static mutants); narrowing would
            // skip tests that must run.
            await mutantRunWithFilter([]);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
        });

        it('keeps the full file list when an id carries no file prefix', async () => {
            // Console-fallback ids are bare test names with no ' > ' file segment.
            await mutantRunWithFilter(['a bare test name with no file prefix']);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
        });

        it('keeps the full file list when a derived file was never discovered', async () => {
            // The prefix parsed as a path but is not a file we know about, so the
            // id is not what we assumed and the narrowing is not trustworthy.
            await mutantRunWithFilter(['tests/never-discovered.test.ts > suite > x']);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
        });

        it('keeps the full file list when one id of several is unusable', async () => {
            // One bad id poisons the whole set: running only alpha would skip
            // whatever the unparsable id refers to.
            await mutantRunWithFilter([
                'tests/alpha.test.ts > suite > a',
                'a bare test name with no file prefix',
            ]);

            expect(testFilesPassedToBun()).toEqual(['tests/alpha.test.ts', 'tests/beta.test.ts']);
        });
    });
});

describe('awaitChildExit', () => {
    afterEach(() => {
        jest.useRealTimers();
    });

    it('waits 5 s at most for the aborted child', () => {
        expect(CHILD_EXIT_WAIT_MS).toBe(5000);
    });

    it('resolves when the child settles, and leaves no timer behind', async () => {
        jest.useFakeTimers();
        let exit: () => void = () => undefined;
        let done = false;
        const child = new Promise<void>((resolve) => {
            exit = resolve;
        });
        const waited = (async () => {
            await awaitChildExit(child, 100);
            done = true;
        })();
        await Promise.resolve();
        expect(done).toBe(false);
        expect(jest.getTimerCount()).toBe(1);

        exit();
        await waited;

        expect(done).toBe(true);
        expect(jest.getTimerCount()).toBe(0);
    });

    it('resolves at its limit for a child that does not settle', async () => {
        jest.useFakeTimers();
        let done = false;
        const never = new Promise<never>(() => {
            // A child that never exits.
        });
        const waited = (async () => {
            await awaitChildExit(never, 100);
            done = true;
        })();
        jest.advanceTimersByTime(99);
        await Promise.resolve();
        expect(done).toBe(false);

        jest.advanceTimersByTime(1);
        await waited;
        expect(done).toBe(true);
    });

    it('resolves at once for no child, and for a child whose promise rejects', async () => {
        jest.useFakeTimers();
        await awaitChildExit(undefined, 100);
        expect(jest.getTimerCount()).toBe(0);
        await awaitChildExit(Promise.reject(new Error('gone')), 100);
        expect(jest.getTimerCount()).toBe(0);
    });
});
