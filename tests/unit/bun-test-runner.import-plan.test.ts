/**
 * The dry run's import plan through BunTestRunner, with every child stubbed:
 * each path of the procedure (the legacy shortcut, `full`, `static`, `dynamic`,
 * the discarded runs of steps 3b and 3c), each rule of the published run and
 * its precedence, every message, the registry never written on an Error, the
 * timeout correction stored and applied (also by a worker that did not run the
 * dry run), M-budget, the campaign generation and the abort marker, and the
 * mutant-run witness's priority over the child's own verdict.
 *
 * The mock setup is a trimmed copy of bun-test-runner.profile.test.ts's. A run
 * of the tests is scripted as a {@link Launch}: the stubbed `runBunTests` takes
 * the next one, checks it is the kind the runner started (an inspected
 * published run, or a plain discovery run), and leaves the record the plan
 * asked for where the stubbed record reader finds it.
 */

import { createHash } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, MutantRunStatus, TestStatus, type DryRunResult } from '@stryker-mutator/api/test-runner';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import * as coverageCollector from '../../src/coverage/collector.js';
import * as coverageMapper from '../../src/coverage/coverage-mapper.js';
import * as dryRunFiles from '../../src/coverage/dry-run-files.js';
import type { CandidateObservation, DryRunPlan, HandedFile, ImportScanInput, ImportScanResult } from '../../src/coverage/dry-run-plan.js';
import * as handedCoverage from '../../src/coverage/handed-coverage.js';
import * as importScanRunner from '../../src/coverage/import-scan-runner.js';
import * as preloadGenerator from '../../src/coverage/preload-generator.js';
import { formatWatchListProblem, formatWitnessLine } from '../../src/coverage/preload-logic.js';
import * as dryRunCompleteness from '../../src/dry-run-completeness.js';
import * as inspectorModule from '../../src/inspector/inspector-client.js';
import type { TestInfo } from '../../src/inspector/types.js';
import * as processRunner from '../../src/process-runner.js';
import * as bunVersion from '../../src/utils/bun-version.js';
import * as bunfigSanitizer from '../../src/utils/bunfig-sanitizer.js';
import * as dryRunOutputLog from '../../src/utils/dry-run-output-log.js';
import * as privateTempDir from '../../src/utils/private-temp-dir.js';
import * as syncServerModule from '../../src/utils/sync-server.js';
import * as testFileDiscovery from '../../src/utils/test-file-discovery.js';
import { mockReadFile, mockRename, mockWriteFile, resetAllMocks } from '../test-preload.js';

const CWD = process.cwd();
const RUN_DIR_HASH = createHash('sha256').update(`${CWD}:${process.ppid}`).digest('hex').slice(0, 16);
const RUN_DIR = path.join(tmpdir(), `stryker-bun-runner-${process.getuid!()}-${privateTempDir.pidSpace().tag}-${process.ppid}-${RUN_DIR_HASH}-0`);
const REGISTRY = path.join(RUN_DIR, 'registry.json');
/** Each launch's plan: a fresh file beside the preload (/tmp/preload.ts here). */
const PLAN_FILE_RE = new RegExp(String.raw`^/tmp/dry-run-plan-${process.pid}-[0-9a-f]{16}\.json$`);
const PLAN_FILE = expect.stringMatching(PLAN_FILE_RE);
/** The nonce a plan with a record carries. */
const NONCE = expect.stringMatching(/^[0-9a-f]{32}$/);

const ALPHA = 'tests/alpha.test.ts';
const BETA = 'tests/beta.test.ts';
/** E: three mutated files, in E's order. */
const A = path.join(CWD, 'fx/a.ts');
const B = path.join(CWD, 'fx/b.ts');
const C = path.join(CWD, 'fx/c.ts');
const E = [A, B, C];

const ADVICE = ' Results saved before the change are reused: run once with --force over the whole mutate scope, not only the files named here.';
const SEEN = 'If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.';
/** M1's advice when it concerns hand-offs: what does cover a file only a worker or a child runs. */
const WORKER_CHILD = 'A file that only a worker or a child process runs is not covered by that: it needs the call that starts it written in a form '
  + 'the runner reads (the file\'s path written out in the call), or coverageAnalysis: \'off\'.';
/** M1's advice when the import scan did not answer, so that no hand-off was read. */
const UNREAD = `If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport. ${WORKER_CHILD}`;

/** A sighting the preload reports. */
const seen = (file: string, time: CandidateObservation['time'], testKey: string | null = null): CandidateObservation => ({ file, time, sensor: 'header', testKey });

/** One scripted run of the tests. */
interface Launch {
    readonly kind:                 'inspected' | 'discovery'
    readonly exitCode?:            number | null
    readonly signal?:              string
    readonly timedOut?:            boolean
    readonly memoryLimitExceeded?: boolean
    readonly spawnError?:          string
    readonly stdout?:              string
    readonly stderr?:              string
    /** The record the preload leaves: fields over the defaults, or 'none' for no record. */
    readonly record?:              Record<string, unknown> | 'none'
    /** Raw coverage (inspected runs). */
    readonly coverage?:            { 'static': Record<string, number>, perTest: Record<string, Record<string, number>> }
    /** The inspected run leaves no coverage file. */
    readonly noCoverage?:          true
    /** Inspector tests (inspected runs); two passing tests by default. */
    readonly tests?:               TestInfo[]
    /** Fake ms the launch takes (see the clock). */
    readonly ms?:                  number
}

/** What the stubbed runBunTests receives. */
interface SpawnOptions {
    inspect?:               boolean
    onInspectorReady?:      (url: string) => void
    activeMutant?:          string
    hitLimitToken?:         string
    watchList?:             string
    dryRunPlan?:            string
    coverageFile?:          string
    coverageKeysOnly?:      boolean
    timeout?:               number
    testFiles?:             string[]
    bunArgs?:               string[]
    testNamePattern?:       string
    sequentialMode?:        boolean
    onSpawn?:               (command: readonly string[]) => void
    onMemoryLimitExceeded?: (rssBytes: number) => void
}

const passingTests = (): TestInfo[] => [
    { id: 1, name: 'alpha', fullName: 'alpha', bunName: 'alpha', type: 'test', status: 'pass', url: path.join(CWD, ALPHA), elapsed: 5_000_000 },
    { id: 2, name: 'beta', fullName: 'beta', bunName: 'beta', type: 'test', status: 'pass', url: path.join(CWD, BETA), elapsed: 7_000_000 },
];
const failingTests = (): TestInfo[] => [
    { id: 1, name: 'alpha', fullName: 'alpha', bunName: 'alpha', type: 'test', status: 'fail', url: path.join(CWD, ALPHA), elapsed: 5_000_000, error: { message: 'boom' } },
];
const GREEN_OUT = ' 2 pass\n 0 fail\nRan 2 tests across 2 files.\n';
/** A published run's output with one failing test, as the console parser counts it. */
const FAIL_OUT = ' 1 pass\n 1 fail\n';
const COVERAGE = { 'static': { '1': 1 }, perTest: { [`${ALPHA}@@test-1`]: { '2': 1 }, [`${BETA}@@test-1`]: { '3': 1 } } };

/** A scan result. */
const scanResult = (answer: ImportScanResult['answer'], mandatory: string[], named: string[] = [], reasons: string[] = [], handed: HandedFile[] = []): ImportScanResult => ({
    answer, mandatory, named, handed, reasons, notes: [], scannedFiles: 4, elapsedMs: 2,
});
/** The helpers an instrumented file's header declares (their bodies do not matter here), before its mutant switches. */
const HELPERS = 'function stryCov_9fa48() {}\nfunction stryMutAct_9fa48(id) {}\n';

/** Check that the runner started the kind of launch the test scripted next: an inspected run or a discovery run. */
function expectLaunchKind(options: SpawnOptions, launch: Launch): void {
    expect(options.inspect === true ? 'inspected' : 'discovery').toBe(launch.kind);
}

describe('BunTestRunner: the dry run\'s import plan', () => {
    let logger: Logger;
    let launches: Launch[];
    let plans: DryRunPlan[];
    let records: Map<string, string>;
    let written: Map<string, string>;
    let clock: number;
    let coverageNow: Launch['coverage'];
    let runBunTests: ReturnType<typeof mock>;
    let scanSpy: ReturnType<typeof spyOn>;
    let expandSpy: ReturnType<typeof spyOn>;
    let preloadsSpy: ReturnType<typeof spyOn>;
    let eagerSpy: ReturnType<typeof spyOn>;
    let discoverSpy: ReturnType<typeof spyOn>;
    let mutantRunResult: (options: SpawnOptions) => Record<string, unknown>;
    let inspector: { getTests: ReturnType<typeof mock>, getExecutionOrder: ReturnType<typeof mock> } & Record<string, unknown>;

    beforeEach(() => {
        logger = {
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
        launches = [];
        plans = [];
        records = new Map();
        written = new Map();
        clock = 1000;
        coverageNow = undefined;
        spyOn(performance, 'now').mockImplementation(() => clock);
        spyOn(Date, 'now').mockImplementation(() => 1_700_000_000_000);
        mutantRunResult = () => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: '', timedOut: false });

        inspector = {
            connect:                  mock().mockResolvedValue(undefined),
            send:                     mock().mockResolvedValue(undefined),
            getTests:                 mock().mockReturnValue(passingTests()),
            getExecutionOrder:        mock().mockReturnValue([1, 2]),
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
        spyOn(inspectorModule, 'InspectorClient').mockImplementation(() => inspector);

        /** Leave the record the last plan asked for, as the preload would. */
        const leaveRecord = (launch: Launch): void => {
            const plan = plans.at(-1);
            if(!plan?.recordFile || launch.record === 'none') {
                return;
            }
            const base = plan.mode === 'discover'
                ? { nonce: plan.nonce, complete: true, observed: [], problems: [], eagerFailures: [], sensorMs: 0, startedTests: 2, reached: [] }
                : { nonce: plan.nonce, complete: true, observed: [], problems: [], eagerFailures: [], sensorMs: 0 };
            records.set(plan.recordFile, JSON.stringify({ ...base, ...launch.record }));
        };
        /** What the inspector and the coverage file show for this launch. */
        const stage = (launch: Launch): void => {
            const tests = launch.tests ?? passingTests();
            coverageNow = launch.noCoverage === true ? undefined : (launch.coverage ?? COVERAGE);
            inspector.getTests.mockReturnValue(tests);
            inspector.getExecutionOrder.mockReturnValue(tests.map(test => test.id));
        };
        runBunTests = mock((options: SpawnOptions) => {
            if(options.activeMutant !== undefined) {
                return Promise.resolve(mutantRunResult(options));
            }
            const launch = launches.shift();
            if(launch === undefined) {
                throw new Error('no launch scripted');
            }
            expectLaunchKind(options, launch);
            leaveRecord(launch);
            stage(launch);
            clock += launch.ms ?? 0;
            options.onSpawn?.(['bun', 'test', launch.kind]);
            if(launch.memoryLimitExceeded === true) {
                options.onMemoryLimitExceeded?.(123_456);
            }
            options.onInspectorReady?.('ws://127.0.0.1:6499/inspector');
            return Promise.resolve({ exitCode: 0, signal: null, stdout: GREEN_OUT, stderr: '', timedOut: false, ...launch });
        });
        spyOn(processRunner, 'runBunTests').mockImplementation(runBunTests);

        spyOn(coverageCollector, 'collectCoverage').mockImplementation(() => Promise.resolve(coverageNow));
        spyOn(coverageCollector, 'collectLateHits').mockResolvedValue([]);
        spyOn(coverageCollector, 'cleanupCoverageFile').mockResolvedValue(undefined);
        spyOn(coverageMapper, 'mapCoverageToInspectorIds').mockImplementation(
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional pass-through mock
            (coverage: any) => ({ coverage, inspectorIdToProjectFile: new Map(), counterKeyToTestName: new Map([[`${ALPHA}@@test-1`, 'tests/alpha.test.ts > alpha']]), rawKeyCount: 0, orphanedKeyCount: 0 })
        );
        spyOn(dryRunCompleteness, 'findDryRunDataLoss').mockReturnValue([]);
        spyOn(preloadGenerator, 'generatePreloadScript').mockResolvedValue('/tmp/preload.ts');
        spyOn(preloadGenerator, 'cleanupPreloadScript').mockResolvedValue(undefined);
        spyOn(preloadGenerator, 'writeDryRunPlan').mockImplementation((_file: string, plan: DryRunPlan) => {
            plans.push(plan);
            return Promise.resolve();
        });
        eagerSpy = spyOn(preloadGenerator, 'resolveEagerModulesFromGlobs').mockResolvedValue(E);
        spyOn(dryRunFiles, 'readRecordFile').mockImplementation((file: string) => Promise.resolve(records.has(file) ? { text: records.get(file)! } : { problem: 'was not written' }));
        spyOn(bunfigSanitizer, 'generateSanitizedBunfig').mockResolvedValue('/tmp/stryker-bun-runner-bunfig-0-0.toml');
        spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig').mockResolvedValue(undefined);
        preloadsSpy = spyOn(bunfigSanitizer, 'readBunfigForScan').mockResolvedValue({ preloads: [], problem: undefined });
        const syncServer = {
            start:           mock().mockResolvedValue(undefined),
            signalReady:     mock(),
            setDrainHandler: mock(),
            close:           mock().mockResolvedValue(undefined),
            clientCount:     0,
            port:            6500,
            token:           'run-token',
        };
        // @ts-expect-error - Mocking constructor, type system doesn't understand this pattern
        spyOn(syncServerModule, 'SyncServer').mockImplementation(() => syncServer);
        discoverSpy = spyOn(testFileDiscovery, 'discoverTestFiles').mockResolvedValue([ALPHA, BETA]);
        expandSpy = spyOn(testFileDiscovery, 'expandTestFileEntries').mockResolvedValue({ files: [path.join(CWD, ALPHA), path.join(CWD, BETA)] });
        scanSpy = spyOn(importScanRunner, 'runImportScan').mockImplementation(() => {
            clock += 30;
            return Promise.resolve({ result: scanResult('static', [A]), failure: null, wallMs: 30, answerMs: 30 });
        });
        spyOn(bunVersion, 'checkBunVersion').mockResolvedValue('1.4.2');
        spyOn(privateTempDir, 'ensurePrivateDir').mockImplementation((dir: string) => Promise.resolve(dir));
        spyOn(privateTempDir, 'resolveRunTempDir').mockImplementation(() => Promise.resolve(RUN_DIR));
        spyOn(privateTempDir, 'writePrivateFile').mockImplementation((file: string, data: string) => {
            written.set(file, data);
            return Promise.resolve();
        });
        mockWriteFile.mockResolvedValue(undefined);
        mockRename.mockResolvedValue(undefined);
    });

    afterEach(() => {
        jest.restoreAllMocks();
        resetAllMocks();
    });

    /** The runner, initialised. */
    async function runner(options: Record<string, unknown> = {}): Promise<BunTestRunner> {
        const created = new BunTestRunner(logger, { mutate: ['fx/**/*.ts'], coverageAnalysis: 'perTest', ...options } as unknown as StrykerOptions);
        await created.init();
        return created;
    }

    /** A dry run with `options` (Stryker's DryRunOptions; its timeout is dryRunTimeoutMinutes in ms). */
    async function dryRun(created: BunTestRunner, timeout = 300_000): Promise<DryRunResult> {
        return created.dryRun({ coverageAnalysis: 'perTest', timeout } as Parameters<BunTestRunner['dryRun']>[0]);
    }

    const scanReturns = (result: ImportScanResult): void => {
        scanSpy.mockImplementation(() => {
            clock += 30;
            return Promise.resolve({ result, failure: null, wallMs: 30, answerMs: 30 });
        });
    };
    const logged = (level: 'debug' | 'info' | 'warn' | 'error'): string[] => (logger[level] as ReturnType<typeof mock>).mock.calls.map(call => (call[0] === '%s' ? String(call[1]) : String(call[0])));
    /** The dry run's M1 line. */
    const m1 = (): string | undefined => logged('info').find(line => line.startsWith('Dry run: of the '));
    const registry = (): Record<string, unknown> | undefined => {
        const data = written.get(`${REGISTRY}.tmp`);
        return data === undefined ? undefined : JSON.parse(data) as Record<string, unknown>;
    };
    const spawned = (): SpawnOptions[] => (runBunTests.mock.calls as [SpawnOptions][]).map(([options]) => options);

    describe('the legacy shortcut', () => {
        it('runs earlier versions\' one run with no scan when mutate matches nothing, and writes no plan', async () => {
            eagerSpy.mockResolvedValue([]);
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(scanSpy).not.toHaveBeenCalled();
            expect(plans).toEqual([]);
            expect(spawned()[0].dryRunPlan).toBeUndefined();
            expect(logger.debug).toHaveBeenCalledWith('Dry run: %s, so the runner imports all of them before the tests, with no import scan', 'mutate matches no file');
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 0, campaign: { watchList: [], fingerprint: null } });
        });

        it('imports every file first, with no sensors, when bun.alwaysImport keeps them all, and reports the imports that threw (M-eager)', async () => {
            launches.push({ kind: 'inspected', record: { eagerFailures: [{ file: B, error: 'TypeError: boom' }] } });

            const result = await dryRun(await runner({ bun: { alwaysImport: 'all' } }));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(scanSpy).not.toHaveBeenCalled();
            expect(plans).toEqual([{ mode: 'publish', eager: E, candidates: null, recordFile: expect.stringContaining(path.join(RUN_DIR, 'dry-run-record-')), nonce: NONCE }]);
            expect(spawned()[0].dryRunPlan).toEqual(PLAN_FILE);
            expect(logger.debug).toHaveBeenCalledWith('Dry run: %s, so the runner imports all of them before the tests, with no import scan', 'bun.alwaysImport keeps every file mutate matches');
            expect(logged('warn')).toContain('Importing fx/b.ts before the tests failed: TypeError: boom. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.');
            expect(logged('info')).toEqual([]);
        });

        it('lists the first ten imports that threw and puts the rest at debug', async () => {
            const many = Array.from({ length: 12 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue(many);
            launches.push({ kind: 'inspected', record: { eagerFailures: many.map(file => ({ file, error: 'E' })) } });

            await dryRun(await runner({ bun: { alwaysImport: 'all' } }));

            const warnings = logged('warn').filter(line => line.startsWith('Importing '));
            expect(warnings).toHaveLength(10);
            expect(warnings[9]).toStartWith('Importing fx/m09.ts before');
            expect(logger.warn).toHaveBeenCalledWith('%d more imports before the tests failed (listed at debug)', 2);
            expect(logger.debug).toHaveBeenCalledWith('The other imports before the tests that failed: %s', 'fx/m10.ts: E; fx/m11.ts: E');
        });

        it('warns about an alwaysImport pattern that keeps no file', async () => {
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ bun: { alwaysImport: ['fx/a.ts', 'nothing/**'] } }));

            expect(logger.warn).toHaveBeenCalledWith('bun.alwaysImport pattern %s matches none of the %d files matched by mutate', '"nothing/**"', 3);
        });

        it('warns about each ignoreUnreadableLaunches entry that names no file: a mistyped path, a directory or a glob, but not a file', async () => {
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ bun: { alwaysImport: 'all', ignoreUnreadableLaunches: ['package.json', 'no-such-dir/preload.ts', 'src', 'src/*.ts'] } }));

            const warning = 'bun.ignoreUnreadableLaunches entry %s names no file, so it has no effect. Each entry is the path of one file, relative to the project directory';
            expect((logger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).startsWith('bun.ignoreUnreadableLaunches'))).toEqual([
                [warning, '"no-such-dir/preload.ts"'],
                [warning, '"src"'],
                [warning, '"src/*.ts"'],
            ]);
        });
    });

    describe('a file matched by mutate that the dry run runs as a test', () => {
        const TAKEN_OUT = 'Dry run: %d file(s) matched by mutate are test files the dry run runs, so they are never imported before the tests: %s';
        /** The two test files the scripted inspected runs report, absolute. */
        const RUN = [path.join(CWD, ALPHA), path.join(CWD, BETA)];
        const alwaysWarnings = (): unknown[][] => (logger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).startsWith('bun.alwaysImport'));

        it('bun.testFiles: is taken out of E before the scan, the list, the messages, the watch list; the fingerprint still covers every matched file', async () => {
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('f'.repeat(64));
            expandSpy.mockResolvedValue({ files: [B, ...RUN] });
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner({ inPlace: true, bun: { testFiles: ['fx/b.ts', ALPHA, BETA] } }));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(expandSpy).toHaveBeenCalledTimes(1);
            expect(expandSpy).toHaveBeenCalledWith(['fx/b.ts', ALPHA, BETA], CWD, logger);
            expect(logger.debug).toHaveBeenCalledWith(TAKEN_OUT, 1, 'fx/b.ts');
            const [input] = scanSpy.mock.calls[0] as [ImportScanInput];
            expect(input).toMatchObject({ eager: [A, C], roots: [B, ...RUN] });
            expect(plans).toEqual([{ mode: 'publish', eager: [A], candidates: [C], recordFile: expect.any(String), nonce: NONCE }]);
            expect(logged('info')).toContain(`Dry run: of the 2 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. It does not import the other 1 itself: fx/c.ts. ${SEEN}`);
            expect(registry()!.campaign).toMatchObject({ watchList: [C], fingerprint: 'f'.repeat(64) });
            expect(fingerprintSpy).toHaveBeenCalledWith(E);
        });

        it('Stryker\'s testFiles: the files it selects are taken out the same way', async () => {
            expandSpy.mockResolvedValue({ files: [B, C, ...RUN] });
            scanReturns(scanResult('full', [A]));
            launches.push({ kind: 'inspected' });
            const created = await runner();

            const result = await created.dryRun({ coverageAnalysis: 'perTest', timeout: 300_000, testFiles: [B, C, ...RUN] } as Parameters<BunTestRunner['dryRun']>[0]);

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(expandSpy).toHaveBeenCalledWith([B, C, ...RUN], CWD, logger);
            expect(logger.debug).toHaveBeenCalledWith(TAKEN_OUT, 2, 'fx/b.ts, fx/c.ts');
            expect(plans).toEqual([{ mode: 'publish', eager: [A], candidates: null, recordFile: expect.any(String), nonce: NONCE }]);
        });

        it('an entry that cannot be expanded: the entries themselves are taken out, and the scan is not started', async () => {
            expandSpy.mockResolvedValue({ problem: 'the test file entry missing is neither an existing file nor an existing directory' });
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            const result = await dryRun(await runner({ bun: { testFiles: ['fx/b.ts', 'missing', ALPHA, BETA] } }));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(scanSpy).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith(TAKEN_OUT, 1, 'fx/b.ts');
            expect(plans.map(plan => [plan.mode, plan.eager, plan.candidates])).toEqual([['discover', [], [A, C]], ['publish', [A], [C]]]);
        });

        it('says nothing when no file of E is a selected test file, nor when bun finds the test files itself', async () => {
            launches.push({ kind: 'inspected' });
            await dryRun(await runner());
            discoverSpy.mockResolvedValue(undefined);
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });
            await dryRun(await runner());

            expect((logger.debug as ReturnType<typeof mock>).mock.calls.filter(call => call[0] === TAKEN_OUT)).toEqual([]);
            expect(plans.filter(plan => plan.mode === 'discover').map(plan => plan.candidates)).toEqual([E]);
        });

        it('bun.alwaysImport naming one: it is still not imported, and the pattern is warned about as naming only test files', async () => {
            expandSpy.mockResolvedValue({ files: [B, ...RUN] });
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ bun: { testFiles: ['fx/b.ts', ALPHA, BETA], alwaysImport: ['fx/b.ts', 'nothing/**', 'fx/a.ts'] } }));

            expect(alwaysWarnings()).toEqual([
                ['bun.alwaysImport pattern %s matches only test files the dry run runs (%s), and a test file is never imported before the tests', '"fx/b.ts"', 'fx/b.ts'],
                ['bun.alwaysImport pattern %s matches none of the %d files matched by mutate', '"nothing/**"', 2],
            ]);
            expect((scanSpy.mock.calls[0] as [ImportScanInput])[0].always).toEqual([A]);
            expect(plans[0].eager).toEqual([A]);
        });

        it('bun.alwaysImport \'all\': every file of E but the test file, in the legacy run', async () => {
            expandSpy.mockResolvedValue({ files: [B, ...RUN] });
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ bun: { testFiles: ['fx/b.ts', ALPHA, BETA], alwaysImport: 'all' } }));

            expect(scanSpy).not.toHaveBeenCalled();
            expect(logger.debug).toHaveBeenCalledWith('Dry run: %s, so the runner imports all of them before the tests, with no import scan', 'bun.alwaysImport keeps every file mutate matches');
            expect(plans).toEqual([{ mode: 'publish', eager: [A, C], candidates: null, recordFile: expect.any(String), nonce: NONCE }]);
            expect(alwaysWarnings()).toEqual([]);
        });
    });

    describe('the import scan', () => {
        it('scans E with the real roots: the test files bun runs, the bunfig preloads and the --preload of bun.bunArgs', async () => {
            preloadsSpy.mockResolvedValue({ preloads: [path.join(CWD, 'setup.ts'), path.join(CWD, ALPHA)], problem: undefined });
            scanReturns(scanResult('full', [A, B, C]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ bun: { bunArgs: ['--preload', './p.ts', '--smol'], alwaysImport: ['fx/c.ts'] } }));

            expect(expandSpy).toHaveBeenCalledWith([ALPHA, BETA], CWD, logger);
            expect(scanSpy).toHaveBeenCalledTimes(1);
            const [input, launch] = scanSpy.mock.calls[0] as [ImportScanInput, { bunPath: string, workDir: string }];
            expect(input).toEqual({
                eager:         E,
                roots:         [path.join(CWD, ALPHA), path.join(CWD, BETA), path.join(CWD, 'setup.ts'), path.join(CWD, 'p.ts')],
                // A test file that is also a preload runs for every test file: a root, not one of the tests.
                tests:         [path.join(CWD, BETA)],
                always:        [C],
                tsconfig:      path.join(CWD, 'tsconfig.json'),
                projectDir:    CWD,
                // The hand-off budget, apart from the answer's (see import-scan-runner.ts).
                handOffBudget: { wallMs: 5000, files: 1000, ids: 100_000 },
            });
            expect(launch).toEqual({ bunPath: 'bun', workDir: RUN_DIR });
        });

        it('takes the jsconfig.json without a tsconfig.json, and neither when the project has neither', async () => {
            const statSpy = spyOn(fsPromises, 'stat').mockImplementation(((file: string) => (file.endsWith('jsconfig.json') ? Promise.resolve({ isFile: () => true }) : Promise.reject(new Error('ENOENT')))) as never);
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' }, { kind: 'inspected' });
            const created = await runner();

            await dryRun(created);
            statSpy.mockImplementation((() => Promise.resolve({ isFile: () => false })) as never);
            await dryRun(created);

            expect((scanSpy.mock.calls[0] as [ImportScanInput])[0].tsconfig).toBe(path.join(CWD, 'jsconfig.json'));
            expect((scanSpy.mock.calls[1] as [ImportScanInput])[0].tsconfig).toBeNull();
        });

        it.each([
            ['bun finds the test files itself', () => discoverSpy.mockResolvedValue(undefined), {}, 'the dry run hands bun no list of test files (bun finds them itself), so the runner cannot name the test files to scan'],
            ['an argument changes resolution', () => undefined, { bun: { bunArgs: ['--conditions=dev'] } }, 'bun.bunArgs contains "--conditions=dev", which can change what the tests load or how their imports resolve, and the import scan cannot account for it'],
            ['a test file entry is missing', () => expandSpy.mockResolvedValue({ problem: 'the test file entry x is neither an existing file nor an existing directory' }), {}, 'the test file entry x is neither an existing file nor an existing directory'],
            ['the bunfig cannot be read', () => preloadsSpy.mockRejectedValue(new Error('Failed to read bunfig.toml')), {}, 'the bunfig\'s [test].preload cannot be read (Failed to read bunfig.toml)'],
            ['the bunfig has a setting the scan does not model', () => preloadsSpy.mockResolvedValue({ preloads: [], problem: 'the bunfig\'s [loader] maps file extensions to loaders, which the import scan does not model' }), {}, 'the bunfig\'s [loader] maps file extensions to loaders, which the import scan does not model'],
            ['bun.bunArgs ignores test paths', () => undefined, { bun: { bunArgs: ['--path-ignore-patterns', 'tests/b*'] } }, 'bun.bunArgs contains "--path-ignore-patterns", which can change what the tests load or how their imports resolve, and the import scan cannot account for it'],
        ])('does not start the scan when %s, says so at debug, and observes a plain run first', async (_case, arrange, options, reason) => {
            arrange();
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            const result = await dryRun(await runner(options));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(scanSpy).not.toHaveBeenCalled();
            expect(logged('debug')).toContain(`The import scan was not started: ${reason}. A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.`);
            expect(spawned().map(options_ => options_.inspect === true)).toEqual([false, true]);
            // No hand-off was read, so M1 points bun.alwaysImport at a package's loads only.
            expect(m1()).toEndWith(UNREAD);
        });

        it('does not start the scan for a preload given through BUN_OPTIONS in bun.env', async () => {
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner({ bun: { env: { BUN_OPTIONS: '--preload ./x.ts' } } }));

            expect(scanSpy).not.toHaveBeenCalled();
            expect(logged('debug')).toContain('The import scan was not started: the BUN_OPTIONS environment variable adds a preload, which the import scan cannot account for. A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.');
        });

        it('says at info when the scan gave no usable answer, and observes a plain run first', async () => {
            scanSpy.mockResolvedValue({ result: importScanRunner.failedScanResult('the scan helper exited with code 1'), failure: 'the scan helper exited with code 1', wallMs: 5 });
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('info')).toContain('The import scan gave no usable answer: the scan helper exited with code 1. A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.');
            // What only a worker or a child runs has a warning of its own.
            expect(m1()).toEndWith(' If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport.');
            expect(logged('warn').filter(line => line.startsWith('The import scan could not fully read'))).toHaveLength(1);
        });

        it('logs the scan\'s answer, sets and reasons at debug (M-scan)', async () => {
            scanReturns(scanResult('dynamic', [A], [B], ['a computed import() in fx/a.ts']));
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('debug')).toContain(
                'Import scan: dynamic in 30 ms over 4 files; of the 3 files matched by mutate, 1 imported statically [fx/a.ts], 1 named in import() or require() [fx/b.ts], 0 kept by bun.alwaysImport []; '
                + 'reasons: a computed import() in fx/a.ts. A plain run of the tests is observed first, then the run that publishes results.'
            );
            // The scan answered, so M1's advice is that of earlier versions.
            expect(m1()).toEndWith(SEEN);
        });

        it('says why a static answer still goes to discovery under bun.importDiscovery \'run\'', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            await dryRun(await runner({ bun: { importDiscovery: 'run' } }));

            expect(logged('debug').find(line => line.startsWith('Import scan: static'))).toContain('reasons: bun.importDiscovery is \'run\'. A plain run of the tests is observed first');
            expect(spawned().map(options => options.inspect === true)).toEqual([false, true]);
        });
    });

    describe('full: what the tests import covers E', () => {
        it('runs once with E imported first and no sensors, and says nothing at info', async () => {
            scanReturns(scanResult('full', [A, B], [C]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans).toEqual([{ mode: 'publish', eager: E, candidates: null, recordFile: expect.any(String), nonce: NONCE }]);
            expect(logged('info')).toEqual([]);
            expect(registry()).toMatchObject({ campaign: { watchList: [], fingerprint: null } });
            expect(logged('debug').find(line => line.startsWith('Import scan: full'))).toEndWith('One run of the tests, with every file matched by mutate imported first.');
        });

        it('returns a failing run as earlier versions did when no file was named', async () => {
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(runBunTests).toHaveBeenCalledTimes(1);
        });

        it('goes to discovery after a failing run with named files (step 3c), and says what the plain run did not load (M-named)', async () => {
            scanReturns(scanResult('full', [A, B], [C]));
            launches.push(
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), ms: 100 },
                { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(B, 'later')] }, ms: 200 },
                { kind: 'inspected', ms: 400 }
            );

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans.map(plan => plan.mode)).toEqual(['publish', 'discover', 'publish']);
            expect(plans[2]).toMatchObject({ eager: [A, B], candidates: [C] });
            expect(logged('warn')).toContain(
                'The first run of the dry run failed while the runner imported first, among others, 1 file that test files or preloads reach only through a literal import() or require(). '
                + 'A plain run of the tests then passed without loading 1 of them, the likely cause: fx/c.ts. The runner no longer imports it. '
                + 'This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to \'run\'.'
            );
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests of the third run: the 2 that a second run of the tests was seen to load. '
                + `It does not import the other 1 itself: fx/c.ts. ${SEEN}`
            );
            // d: the scan (30), the failed first run (100) and the plain run (200); the published run is not counted.
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 330 });
            expect(logger.debug).toHaveBeenCalledWith('Mutant runs take %d ms off Stryker\'s per-mutant timeout for the dry run\'s extra work', 330);
        });

        it('counts a first run as failed when one of its tests failed and another passed', async () => {
            scanReturns(scanResult('full', [A, B], [C]));
            const mixed = [failingTests()[0], passingTests()[1]];
            launches.push(
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: mixed },
                { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(B, 'later')] } },
                { kind: 'inspected' }
            );

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(spawned().map(options => options.inspect === true)).toEqual([true, false, true]);
            expect(plans.map(plan => plan.mode)).toEqual(['publish', 'discover', 'publish']);
        });

        it('returns the failed first run\'s own result when the plain run is not accepted either', async () => {
            scanReturns(scanResult('full', [A, B], [C]));
            launches.push(
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() },
                { kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n 1 fail\n' }
            );

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(result.status === DryRunStatus.Complete && result.tests.map(test => test.status)).toEqual([TestStatus.Failed]);
            expect(logged('warn')).toContain(
                'The second run of the dry run (a plain run of the tests, with no mutated file imported first, made because the first run failed) did not complete cleanly either: '
                + 'bun exited with code 1; 1 failing test(s). The first run\'s result is returned.'
            );
        });
    });

    describe('static: something is left out and nothing could load it', () => {
        it('runs once with the shortened list, the rest watched, and publishes with M1 and the watch list', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push({ kind: 'inspected', ms: 500 });

            const result = await dryRun(await runner({ incremental: true }));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(runBunTests).toHaveBeenCalledTimes(1);
            expect(plans).toEqual([{ mode: 'publish', eager: [A, B], candidates: [C], recordFile: expect.any(String), nonce: NONCE }]);
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests: 1 that the test files or preloads import statically and 1 that they reach only through a literal import() or require(). '
                + `It does not import the other 1 itself: fx/c.ts. ${SEEN}${ADVICE}`
            );
            const stored = registry()!;
            const { generation } = stored.campaign as { generation: string };
            // Not in place: the run directory is the campaign's own, so no fingerprint.
            expect(stored.campaign).toEqual({ generation: expect.stringMatching(/^[0-9a-f]{32}$/), watchList: [C], watchListFile: `watch-list-${generation}.json`, handed: [], fingerprint: null });
            expect(JSON.parse(written.get(path.join(RUN_DIR, `watch-list-${generation}.json`))!)).toEqual([{ file: C, realpath: C }]);
            // d is the scan alone: 30 ms.
            expect(stored.timeoutCorrectionMs).toBe(30);
        });

        it('discards the run when a candidate outside the list loaded (M-miss), and goes to discovery: three runs', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push(
                { kind: 'inspected', record: { observed: [seen(C, 'later', `${ALPHA}@@test-1`)] }, ms: 100 },
                { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(C, 'later')] }, ms: 100 },
                { kind: 'inspected', ms: 100 }
            );

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logged('warn')).toContain(
                'fx/c.ts was loaded during the dry run, but the scan of the test files\' imports found no route to it. '
                + 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results. '
                + 'To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to \'run\'.'
            );
            expect(plans[2]).toMatchObject({ eager: [A, C], candidates: [B] });
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 230, campaign: { watchList: [B] } });
        });

        it('treats a test file the scan did not read as a miss', async () => {
            scanReturns(scanResult('static', [A]));
            expandSpy.mockResolvedValue({ files: [path.join(CWD, ALPHA)] });
            launches.push({ kind: 'inspected' }, { kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('warn')).toContain(
                'tests/beta.test.ts ran tests but was not among the test files the runner scanned. '
                + 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results. '
                + 'To avoid that, set bun.importDiscovery to \'run\'.'
            );
        });

        it('lists, at debug, the rest of both lists M-miss shortens, each its own', async () => {
            const many = Array.from({ length: 12 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('static', [A]));
            const testFiles = Array.from({ length: 11 }, (_, index) => `tests/t${String(index).padStart(2, '0')}.test.ts`);
            const tests = testFiles.map((file, index): TestInfo => ({ id: index + 1, name: `t${index}`, fullName: `t${index}`, bunName: `t${index}`, type: 'test', status: 'pass', url: path.join(CWD, file), elapsed: 1 }));
            expandSpy.mockResolvedValue({ files: [] });
            launches.push({ kind: 'inspected', tests, record: { observed: many.map(file => seen(file, 'later')) } }, { kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the files loaded outside the list', 'fx/m10.ts, fx/m11.ts');
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the test files the runner did not scan', 'tests/t10.test.ts');
        });

        it('treats a run that fails and shows a missed file as the missed file', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { observed: [seen(B, 'by-eager-end')] } }, { kind: 'discovery' }, { kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logged('warn').some(line => line.startsWith('fx/b.ts was loaded during the dry run'))).toBe(true);
            expect(runBunTests).toHaveBeenCalledTimes(3);
        });

        it('refuses the dry run when the sensors cannot be trusted (M-refuse), before anything else, and writes no registry', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { problems: ['globalThis.__stryker__ was redefined during the run'], observed: [seen(C, 'later')] } });

            const result = await dryRun(await runner());

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'stryker-bun-runner: cannot tell which mutated files the tests load: globalThis.__stryker__ was redefined during the run. '
                  + 'Set bun.alwaysImport to \'all\' to import every mutated file first, as earlier versions did. No mutant was scored.',
            });
            expect(logger.error).toHaveBeenCalledWith('%s', (result as { errorMessage: string }).errorMessage);
            expect(registry()).toBeUndefined();
        });

        it('refuses a green run that left no record', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected', record: 'none' });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith('stryker-bun-runner: cannot tell which mutated files the tests load: the published run\'s observation record was not written. ');
            expect(registry()).toBeUndefined();
        });

        it('returns a failing run as it is without named files', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(runBunTests).toHaveBeenCalledTimes(1);
            expect(logged('info')).toEqual([]);
        });

        it('goes to discovery after a failing run with named files (step 3c)', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() }, { kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logged('warn').find(line => line.startsWith('The first run of the dry run failed'))).toContain('the likely cause: fx/b.ts. The runner no longer imports it.');
        });

        it('counts as not loaded a named file the plain run did not load, even when bun.alwaysImport keeps it (M-named)', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() }, { kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            await dryRun(await runner({ bun: { alwaysImport: ['fx/b.ts'] } }));

            expect(logged('warn').find(line => line.startsWith('The first run of the dry run failed'))).toContain(
                'A plain run of the tests then passed without loading 1 of them, the likely cause: fx/b.ts. bun.alwaysImport keeps it, so the runner still imports it first. '
            );
        });
    });

    describe('dynamic: a plain run of the tests first', () => {
        it('observes a plain run, then imports what it loaded with K, and publishes with M1 and M-G3a', async () => {
            scanReturns(scanResult('dynamic', [], [], ['a computed import()']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 1000 },
                { kind: 'inspected', record: { observed: [seen(B, 'by-eager-end')] }, ms: 1500 }
            );

            const result = await dryRun(await runner({ bun: { alwaysImport: ['fx/c.ts'] } }));

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans[0]).toEqual({ mode: 'discover', eager: [], candidates: E, recordFile: expect.stringContaining('dry-run-record-'), nonce: expect.stringMatching(/^[0-9a-f]{32}$/) });
            expect(plans[1]).toEqual({ mode: 'publish', eager: [A, C], candidates: [B], recordFile: expect.any(String), nonce: NONCE });
            expect(plans[1].nonce).not.toBe(plans[0].nonce);
            expect(spawned()[0]).toMatchObject({ dryRunPlan: PLAN_FILE, timeout: 10_000, testFiles: [ALPHA, BETA] });
            expect(spawned()[0].inspect).toBeUndefined();
            expect(logged('warn')).toContain(
                'fx/b.ts was not loaded in the plain run of the tests, but in the run that publishes it was loaded before the tests, while the runner imported its list first '
                + '(a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this). It ran before the tests, as in earlier versions.'
            );
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests of the second run: 1 that a first run of the tests was seen to load and 1 kept by bun.alwaysImport. '
                + `It does not import the other 1 itself: fx/b.ts. ${SEEN}`
            );
            // The file seen loading is not watched.
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 1030, campaign: { watchList: [] } });
        });

        it('says nothing at info when the plain run loaded every file', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: E.map(file => seen(file, 'later')) } }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(plans[1]).toMatchObject({ eager: E, candidates: null });
            expect(logged('info')).toEqual([]);
        });

        it('is an Error with bun\'s own output when the plain run is not accepted (M-P1), and writes no registry', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n 1 fail\n', stderr: 'something went wrong', record: 'none' });

            const result = await dryRun(await runner());

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: '
                  + 'bun exited with code 1; 1 failing test(s); no completion record of this run (the record was not written). The second run was not made.\n'
                  + 'Last 500 chars of its output:\n1 pass\n 1 fail\n\nsomething went wrong\n'
                  + 'To save the full output of the bun test process when this happens, set the bun.dryRunOutputFile option to a file path in your Stryker configuration and run again.',
            });
            expect(runBunTests).toHaveBeenCalledTimes(1);
            expect(registry()).toBeUndefined();
        });

        it.each([
            ['killed by a signal', { exitCode: null, signal: 'SIGKILL' }, 'it was terminated by signal SIGKILL'],
            ['killed at bun.timeout', { exitCode: null, signal: 'SIGTERM', timedOut: true }, 'the runner killed it at bun.timeout'],
            ['killed for its memory', { exitCode: null, signal: 'SIGTERM', timedOut: true, memoryLimitExceeded: true }, 'the runner killed it for exceeding bun.maxChildRss'],
            ['not startable', { exitCode: null, spawnError: 'spawn bun ENOENT' }, 'bun test could not be started (spawn bun ENOENT)'],
        ])('says why a plain run %s was not accepted', async (_case, end, reason) => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: 'none', stdout: '', ...end });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
                `stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: ${reason}; bun printed no summary; `
            );
        });

        it('warns when the plain run is killed for its memory', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: null, timedOut: true, memoryLimitExceeded: true });

            await dryRun(await runner());

            expect(logger.warn).toHaveBeenCalledWith('bun test child exceeded maxChildRss (%d bytes observed) during the dry run\'s plain run of the tests — killing it', 123_456);
        });

        it('saves bun\'s whole output, with the command it was started with, when bun.dryRunOutputFile is set', async () => {
            const saveSpy = spyOn(dryRunOutputLog, 'saveDryRunOutput').mockImplementation((file: string) => Promise.resolve({ path: file }));
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n 1 fail\n' });

            const result = await dryRun(await runner({ bun: { dryRunOutputFile: '/tmp/out.log' } }));

            expect(saveSpy).toHaveBeenCalledWith('/tmp/out.log', expect.objectContaining({ command: ['bun', 'test', 'discovery'], cwd: CWD, exitCode: 1, secrets: [''] }), expect.anything());
            expect(result.status === DryRunStatus.Error && result.errorMessage).toEndWith('\nFull output of the bun test process was saved to /tmp/out.log.');
        });

        it('publishes a run with nothing imported first when the plain run loaded no mutated file, watching all of E', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans[1]).toEqual({ mode: 'publish', eager: [], candidates: E, recordFile: expect.any(String), nonce: NONCE });
            expect(spawned()[1].dryRunPlan).toEqual(PLAN_FILE);
            expect(spawned()[1].dryRunPlan).not.toBe(spawned()[0].dryRunPlan);
            expect(logged('info')).toContain(`Dry run: of the 3 files matched by mutate, the runner imports none before the tests of the second run. It does not import any of them itself: fx/a.ts, fx/b.ts, fx/c.ts. ${SEEN}`);
        });

        it('gives each launch its own plan and record, and removes both, and the record\'s temporary file, once it is done', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            await dryRun(await runner());

            const planFiles = spawned().map(options => options.dryRunPlan!);
            expect(new Set(planFiles).size).toBe(2);
            expect(plans[0].recordFile).not.toBe(plans[1].recordFile);
            for(const [index, plan] of plans.entries()) {
                expect(removeSpy).toHaveBeenCalledWith(planFiles[index]);
                expect(removeSpy).toHaveBeenCalledWith(plan.recordFile);
                expect(removeSpy).toHaveBeenCalledWith(`${plan.recordFile}.tmp`);
            }
        });

        it('removes a launch\'s files when its child fails before its record is read', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            scanReturns(scanResult('static', [A]));
            runBunTests.mockImplementationOnce(() => Promise.reject(new Error('spawn exploded')));

            await expect(dryRun(await runner())).rejects.toThrow('spawn exploded');

            expect(removeSpy).toHaveBeenCalledWith(spawned()[0].dryRunPlan);
            expect(removeSpy).toHaveBeenCalledWith(plans[0].recordFile);
            expect(removeSpy).toHaveBeenCalledWith(`${plans[0].recordFile}.tmp`);
        });

        it('refuses a published record that carries another launch\'s nonce', async () => {
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected', record: { nonce: 'f'.repeat(32) } });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
                'stryker-bun-runner: cannot tell which mutated files the tests load: the published run\'s observation record carries another launch\'s nonce. '
            );
            expect(registry()).toBeUndefined();
        });

        it('lists the first ten files loaded late, and the rest at debug with where each loaded', async () => {
            const many = Array.from({ length: 12 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', record: { observed: many.map((file, index) => (index === 11 ? { file, time: 'later', sensor: 'cache', testKey: null } : seen(file, 'later'))) } }
            );

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('fx/m09.ts (after the imports, outside a test) and 2 more. Add them to bun.alwaysImport.');
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the files loaded late', 'fx/m10.ts (after the imports, outside a test), fx/m11.ts (after the imports)');
        });

        it('lists the first ten files it does not import, and the rest at debug', async () => {
            const many = Array.from({ length: 13 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue(many);
            scanReturns(scanResult('static', [many[0]]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('info')[0]).toContain('It does not import the other 12 itself: fx/m01.ts, fx/m02.ts, fx/m03.ts, fx/m04.ts, fx/m05.ts, fx/m06.ts, fx/m07.ts, fx/m08.ts, fx/m09.ts, fx/m10.ts and 2 more.');
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the files the runner does not import', 'fx/m11.ts, fx/m12.ts');
        });

        it('shows bun\'s unhandled-error blocks in place of the tail', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            const rule = '-------------------------------';
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n', stderr: ['# Unhandled error between tests', rule, 'error: boom', rule].join('\n') });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('bun\'s stderr holds 1 "Unhandled error between tests" block(s)');
            expect(result.status === DryRunStatus.Error && result.errorMessage).not.toContain('Last 500 chars');
        });

        it('refuses when the plain run\'s sensors cannot be trusted', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { problems: ['the load sensors failed: x'] } });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith('stryker-bun-runner: cannot tell which mutated files the tests load: the load sensors failed: x. ');
        });

        it('is an Error when a candidate the plain run did not load loads late in the published run (M-G3b), with the test it loaded in', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { observed: [seen(B, 'later', `${ALPHA}@@test-1`)] } }
            );

            const result = await dryRun(await runner({ incremental: true }));

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'stryker-bun-runner: fx/b.ts was loaded during the second run of the dry run (inside test "tests/alpha.test.ts > alpha") but not during the first, '
                  + `so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.${ADVICE}`,
            });
            expect(registry()).toBeUndefined();
        });

        it('names a late load outside a test, and a test key it cannot name as it is', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', record: { observed: [seen(B, 'later'), seen(C, 'later', 'x.test.ts@@test-9')] } }
            );

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('fx/b.ts (after the imports, outside a test), fx/c.ts (inside test "x.test.ts@@test-9")');
        });

        it('does not say outside a test for a late file only the module-cache lookup found', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', record: { observed: [{ file: B, time: 'later', sensor: 'cache', testKey: null }] } }
            );

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith('stryker-bun-runner: fx/b.ts was loaded during the second run of the dry run (after the imports) but not during the first');
        });

        it('refuses mutant ids the plain run reached and the published run did not (M-lost), naming their files', async () => {
            const instrumented = `${HELPERS}if(stryMutAct_9fa48("9")) {} else if(stryMutAct_9fa48("42")) {}`;
            const readSpy = spyOn(fsPromises, 'readFile').mockImplementation(((file: string) => (file === C ? Promise.resolve(instrumented) : Promise.reject(new Error('ENOENT')))) as never);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ['1', '2', '42', '9'] } }, { kind: 'inspected' });

            const result = await dryRun(await runner());
            readSpy.mockRestore();

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'stryker-bun-runner: 2 mutants in fx/c.ts (ids 42, 9) were reached when the tests ran on their own, and not reached when the 1 file the tests load was imported first, in the second run. '
                  + '2 files matched by mutate were left out of that import because the run of the tests on their own did not load them: fx/b.ts, fx/c.ts. '
                  + 'Either module-level code depends on one of the files left out (add it to bun.alwaysImport), or the tests do not execute the same code on every run '
                  + '(a random order without a seed can do this). bun.alwaysImport: \'all\' imports every mutated file first, in one run, as earlier versions did. No mutant was scored.',
            });
            expect(registry()).toBeUndefined();
        });

        it('counts apart, in M-lost, the files only bun.alwaysImport kept', async () => {
            const D = path.join(CWD, 'fx/d.ts');
            eagerSpy.mockResolvedValue([A, B, C, D]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later'), seen(C, 'later')], reached: ['1', '42'] } }, { kind: 'inspected' });

            const result = await dryRun(await runner({ bun: { alwaysImport: ['fx/b.ts'] } }));

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
                'stryker-bun-runner: 1 mutant (ids 42) was reached when the tests ran on their own, and not reached when 2 files the tests load and 1 file kept by bun.alwaysImport were imported first, in the second run. '
                + '1 file matched by mutate was left out of that import because the run of the tests on their own did not load it: fx/d.ts. '
            );
        });

        it.each([
            ['perTest', 'stryker-bun-runner: the dry run produced no mutant coverage data'],
            ['all', 'stryker-bun-runner: the dry run produced no mutant coverage data'],
            [undefined, 'stryker-bun-runner: cannot tell which mutated files the tests load: the run that publishes left no coverage data, so the runner cannot check that it reached every mutant the plain run of the tests reached. '],
        ] as const)('does not publish a shortened list unchecked when the published run left no coverage, with coverageAnalysis %s', async (mode, start) => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ['1'] } }, { kind: 'inspected', noCoverage: true });
            const created = await runner({ coverageAnalysis: mode });

            const result = await created.dryRun({ coverageAnalysis: mode, timeout: 300_000 } as Parameters<BunTestRunner['dryRun']>[0]);

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(start);
            expect(registry()).toBeUndefined();
        });

        it('compares no ids when the published run imports all of E', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: E.map(file => seen(file, 'later')), reached: ['77'] } }, { kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
        });

        it('returns the published run\'s own failure with M-P2 when the plain run passed', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { eagerFailures: [{ file: A, error: 'Error: no' }] }, coverage: { 'static': {}, perTest: {} } }
            );

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logged('error')).toContain(
                'The second run of the dry run failed although the first, a plain run of the same tests, passed. '
                + 'The second run imports the 1 mutated file the plain run loaded before the tests, so that their module-level code is not credited to whichever test loads them first; '
                + 'one of those imports probably broke the tests: fx/a.ts. Imports that threw: fx/a.ts: Error: no. Make that file importable before the tests, or remove it from mutate.'
            );
            expect(logged('warn')).toContain('Importing fx/a.ts before the tests failed: Error: no. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.');
        });

        it('says which imported files only bun.alwaysImport keeps (M-P2), and lists the rest of the imports that threw at debug', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            const many = Array.from({ length: 11 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue([A, ...many]);
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { eagerFailures: many.map(file => ({ file, error: 'E' })) }, coverage: { 'static': {}, perTest: {} } }
            );

            await dryRun(await runner({ bun: { alwaysImport: ['fx/m*.ts'] } }));

            expect(logged('error')[0]).toContain('The second run imports 1 mutated file the plain run loaded and 11 files kept by bun.alwaysImport before the tests, ');
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the imports that threw', 'fx/m10.ts: E');
        });

        it('refuses a green published run that left no record', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', record: 'none' });

            const result = await dryRun(await runner());

            expect(result.status === DryRunStatus.Error && result.errorMessage).toContain('the published run\'s observation record was not written');
        });
    });

    describe('handed files: what the tests hand to a worker or a child process (H)', () => {
        /** B as the scan helper reports it: mutants 17 and 18, and 3, which the default coverage measures already. */
        const HANDED_B: HandedFile = { file: B, ids: ['17', '18', '3'] };
        const coverageOf = (result: DryRunResult): unknown => result.status === DryRunStatus.Complete && result.mutantCoverage;
        const MESSAGE_TAIL = 'The tests hand 1 of them to a worker or a child process (fx/b.ts), so its mutants are reported as covered by every test. ';
        /** B's mutants credited to one test: the hit each test that ran gets when B is credited to every test. */
        const B_HITS = { '17': 1, '18': 1, '3': 1 };
        const SEEN_OTHERS = `If the tests do load one of the others in a way the runner cannot see (through a package), add it to bun.alwaysImport. ${WORKER_CHILD}`;
        const HANDED_ADVICE = ' Results for these files that an earlier run saved are reused: run once with --force after upgrading, and again whenever the tests that drive the worker or the child change.';
        const NONE_COVERED = 'shows no mutant covered by any test';
        const noneCoveredWarnings = (): unknown[] => (logger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).includes(NONE_COVERED));

        /** The ids of the stubbed inspector's two passing tests, one in each test file. */
        const ALPHA_TEST = `${ALPHA} > alpha`;
        const BETA_TEST = `${BETA} > beta`;
        /** B as the scan helper reports it when only the second test file can start it. */
        const STARTED_B: HandedFile = { ...HANDED_B, launchers: [path.join(CWD, BETA)] };

        it('static: a handed file left out that every test may start is not imported, and its mutants are reported as static with one hit, beside the measured coverage', async () => {
            const read = spyOn(fsPromises, 'readFile');
            scanReturns(scanResult('static', [A], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(runBunTests).toHaveBeenCalledTimes(1);
            expect(plans).toEqual([{ mode: 'publish', eager: [A], candidates: [B, C], recordFile: expect.any(String), nonce: NONCE }]);
            // 3, measured in a test, is static too, so that Stryker runs every test for it. Without ignoreStatic, no test's entry gets them.
            expect(coverageOf(result)).toEqual({ ...COVERAGE, 'static': { '1': 1, '17': 1, '18': 1, '3': 1 } });
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. '
                + `It does not import the other 2 itself: fx/b.ts, fx/c.ts. ${MESSAGE_TAIL}${SEEN_OTHERS}`
            );
            expect(logged('debug')).toContain(
                'Import scan: static in 30 ms over 4 files; of the 3 files matched by mutate, 1 imported statically [fx/a.ts], 0 named in import() or require() [], '
                + '1 handed to a worker or a child process [fx/b.ts], 0 kept by bun.alwaysImport []. One run of the tests, with those files imported first and the rest watched.'
            );
            expect(logged('debug')).toContain(
                'Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 0 credited to the tests of the test files that start them and 3 reported as static (run against every test)'
            );
            // The watch list holds the handed file, as without the hand-off; the campaign names it as credited for being handed.
            expect(registry()).toMatchObject({ campaign: { watchList: [B, C], handed: [B] } });
            // The ids come with H: no file is read for them.
            expect(read.mock.calls.filter(call => call[0] === B)).toEqual([]);
            read.mockRestore();
        });

        it('static, with ignoreStatic: the mutants of a handed file that every test may start get one hit in each test that ran too, so that Stryker runs every test for them', async () => {
            scanReturns(scanResult('static', [A], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner({ ignoreStatic: true }));

            expect(coverageOf(result)).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: B_HITS, [BETA_TEST]: B_HITS } });
            expect(logged('debug')).toContain(
                'Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 0 credited to the tests of the test files that start them and 3 reported as static (run against every test), '
                + 'and 3 credited to each of the 2 tests that ran'
            );
            expect(logged('warn').filter(line => line.startsWith('Dry run: '))).toEqual([]);
        });

        it('static, with ignoreStatic, past the entry limit: the every-test mutants are reported as static only, and one warning names them and the remedy', async () => {
            const real = handedCoverage.creditHandedCoverage;
            // 3 ids × 2 tests is 6 entries: a limit of 5 stands for EVERY_TEST_ENTRY_LIMIT, which a stubbed run cannot reach cheaply.
            const credit = spyOn(handedCoverage, 'creditHandedCoverage').mockImplementation((result, credits, display, perTestForEvery) => real(result, credits, display, perTestForEvery, 5));
            scanReturns(scanResult('static', [A], [], [], [{ ...STARTED_B, every: true }]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner({ ignoreStatic: true }));

            expect(credit).toHaveBeenCalledTimes(1);
            // The launcher's tests keep their credit.
            expect(coverageOf(result)).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [BETA_TEST]: B_HITS } });
            expect(logged('warn').filter(line => line.startsWith('Dry run: '))).toEqual([
                'Dry run: 3 mutants of files the tests hand to a worker or a child process are covered by every test, but crediting each of the 2 tests that ran with them would take 6 per-test entries, '
                + 'more than the runner adds (5), so they are reported as static only. With ignoreStatic, Stryker ignores them, or runs only the tests known to start their file or seen to reach them. '
                + 'To test them, run without ignoreStatic, or write the path of the worker\'s or the child\'s file literally in the test file that starts it, so that the runner can tell which tests start it.',
            ]);
        });

        it('static: a handed file left out that one test file starts is credited to that file\'s tests, beside their measured coverage', async () => {
            scanReturns(scanResult('static', [A], [], [], [STARTED_B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ ...COVERAGE, perTest: { ...COVERAGE.perTest, [BETA_TEST]: { '17': 1, '18': 1, '3': 1 } } });
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. It does not import the other 2 itself: '
                + `fx/b.ts, fx/c.ts. The tests hand 1 of them to a worker or a child process (fx/b.ts), so its mutants are reported as covered by the tests in 1 test file that start it. ${SEEN_OTHERS}`
            );
            expect(logged('debug')).toContain(
                'Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 3 credited to the tests of the test files that start them and 0 reported as static (run against every test)'
            );
            expect(registry()).toMatchObject({ campaign: { watchList: [B, C], handed: [B] } });
        });

        it('static: a handed file left out that two test files start is credited to the tests of both, and M1 counts the two test files', async () => {
            scanReturns(scanResult('static', [A], [], [], [{ ...HANDED_B, launchers: [path.join(CWD, ALPHA), path.join(CWD, BETA)] }]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ ...COVERAGE, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: { '17': 1, '18': 1, '3': 1 }, [BETA_TEST]: { '17': 1, '18': 1, '3': 1 } } });
            expect(logged('info').join('\n')).toContain('The tests hand 1 of them to a worker or a child process (fx/b.ts), so its mutants are reported as covered by the tests in 2 test files that start it.');
        });

        it('static: a handed file left out that a preload can start too is credited to its launcher\'s tests and as static, and, with ignoreStatic, to each test that ran', async () => {
            scanReturns(scanResult('static', [A], [], [], [{ ...STARTED_B, every: true }]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [BETA_TEST]: B_HITS } });
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. It does not import the other 2 itself: '
                + `fx/b.ts, fx/c.ts. The tests hand 1 of them to a worker or a child process (fx/b.ts), so its mutants are reported as covered by every test. ${SEEN_OTHERS}`
            );
            expect(logged('debug')).toContain(
                'Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 3 credited to the tests of the test files that start them and 3 reported as static (run against every test)'
            );

            scanReturns(scanResult('static', [A], [], [], [{ ...STARTED_B, every: true }]));
            launches.push({ kind: 'inspected' });
            const ignoring = await dryRun(await runner({ ignoreStatic: true }));
            expect(coverageOf(ignoring)).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: B_HITS, [BETA_TEST]: B_HITS } });
            expect(logged('debug')).toContain(
                'Dry run: of the mutants of 1 files the tests hand to a worker or a child process, 3 credited to the tests of the test files that start them and 3 reported as static (run against every test), '
                + 'and 3 credited to each of the 2 tests that ran'
            );
        });

        it('credits to every test a handed file whose test files cannot all be told, beside the launchers\' tests it can tell: with coverageAnalysis \'all\', a test file the scan did not read, or a launcher with no test', async () => {
            scanReturns(scanResult('static', [A], [], [], [STARTED_B]));
            launches.push({ kind: 'inspected' });
            // ignoreStatic (which Stryker rejects with 'all') gives no test an entry there either.
            const allRunner = await runner({ coverageAnalysis: 'all', ignoreStatic: true });
            const all = await allRunner.dryRun({ coverageAnalysis: 'all', timeout: 300_000 } as Parameters<BunTestRunner['dryRun']>[0]);
            expect(coverageOf(all)).toEqual({ 'static': { '1': 1, '2': 1, '3': 1, '17': 1, '18': 1 }, perTest: {} });

            // The scan read only the first test file, and bun ran both: the first file's tests, its launcher, are credited too.
            expandSpy.mockResolvedValue({ files: [path.join(CWD, ALPHA)] });
            scanReturns(scanResult('full', [A, B, C], [], [], [{ ...HANDED_B, launchers: [path.join(CWD, ALPHA)] }]));
            launches.push({ kind: 'inspected' });
            expect(coverageOf(await dryRun(await runner()))).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: B_HITS } });

            // The launcher ran no test: no launcher's test is known, so every test alone; with ignoreStatic, each test that ran, here only the first.
            expandSpy.mockResolvedValue({ files: [path.join(CWD, ALPHA), path.join(CWD, BETA)] });
            scanReturns(scanResult('full', [A, B, C], [], [], [STARTED_B]));
            launches.push({ kind: 'inspected', tests: passingTests().slice(0, 1), stdout: ' 1 pass\n 0 fail\nRan 1 test across 1 file.\n' });
            expect(coverageOf(await dryRun(await runner()))).toEqual({ ...COVERAGE, 'static': { '1': 1, '17': 1, '18': 1, '3': 1 } });
            scanReturns(scanResult('full', [A, B, C], [], [], [STARTED_B]));
            launches.push({ kind: 'inspected', tests: passingTests().slice(0, 1), stdout: ' 1 pass\n 0 fail\nRan 1 test across 1 file.\n' });
            expect(coverageOf(await dryRun(await runner({ ignoreStatic: true })))).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1 }, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: B_HITS } });
        });

        it('full: a handed file the tests also import is credited to the tests that start it beside what they measured (the mixed file)', async () => {
            scanReturns(scanResult('full', [A, B, C], [], [], [{ ...HANDED_B, launchers: [path.join(CWD, ALPHA)] }]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ ...COVERAGE, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: { '17': 1, '18': 1, '3': 1 } } });
            // Nothing is watched; the campaign still names the handed file, whose mutants' runs have neither the witness nor a hit limit.
            expect(registry()).toMatchObject({ campaign: { watchList: [], handed: [B] } });
        });

        it('names the scan\'s time up to its answer, without the hand-off work after it, and still counts the whole launch towards the timeout correction', async () => {
            scanSpy.mockImplementation(() => {
                clock += 30;
                return Promise.resolve({ result: scanResult('static', [A], [], [], [HANDED_B]), failure: null, wallMs: 30, answerMs: 12 });
            });
            launches.push({ kind: 'inspected', ms: 500 });

            await dryRun(await runner());

            expect(logged('debug').some(line => line.startsWith('Import scan: static in 12 ms over 4 files;'))).toBe(true);
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 30 });
        });

        it('with every file left out handed, gives no bun.alwaysImport advice; with incremental, says that results saved earlier for them are reused', async () => {
            scanReturns(scanResult('static', [A, C], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ incremental: true }));

            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests: 2 that the test files or preloads import statically. '
                + `It does not import the other 1 itself: fx/b.ts. ${MESSAGE_TAIL.trimEnd()}${HANDED_ADVICE}${ADVICE}`
            );
        });

        it('does not name as handed a file of H that holds no mutant id', async () => {
            scanReturns(scanResult('static', [A], [], [], [{ file: B, ids: [] }]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual(COVERAGE);
            expect(logged('info')).toContain(
                'Dry run: of the 3 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. '
                + `It does not import the other 2 itself: fx/b.ts, fx/c.ts. ${SEEN}`
            );
            expect(logged('debug')).toContain('Dry run: fx/b.ts, which the tests hand to a worker or a child process, holds no mutant id; none of its mutants is credited');
            expect(registry()).toMatchObject({ campaign: { watchList: [B, C], handed: [] } });
        });

        it('does not warn that no mutant is covered when a handed file holds ids: publication credits them', async () => {
            const nothing = { 'static': {}, perTest: {} };
            scanReturns(scanResult('static', [A], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected', coverage: nothing });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ 'static': { '17': 1, '18': 1, '3': 1 }, perTest: {} });
            expect(noneCoveredWarnings()).toEqual([]);
        });

        it('warns that no mutant is covered when the handed files hold no id, as without a hand-off', async () => {
            const nothing = { 'static': {}, perTest: {} };
            scanReturns(scanResult('static', [A], [], [], [{ file: B, ids: [] }]));
            launches.push({ kind: 'inspected', coverage: nothing });

            await dryRun(await runner());

            expect(noneCoveredWarnings()).toHaveLength(1);
        });

        it('does not warn at the launch when a handed file holds ids, even one the launch imports (bun.alwaysImport), nor when the dry run then fails', async () => {
            const nothing = { 'static': {}, perTest: {} };
            scanReturns(scanResult('dynamic', [], [], ['r'], [HANDED_B]));
            // The plain run reached a mutant that the published run does not: M-lost, an Error, and no publication.
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ['1'] } }, { kind: 'inspected', coverage: nothing });

            const result = await dryRun(await runner({ bun: { alwaysImport: ['fx/b.ts'] } }));

            expect(plans[1]).toMatchObject({ eager: [A, B] });
            expect(result.status).toBe(DryRunStatus.Error);
            expect(noneCoveredWarnings()).toEqual([]);
        });

        it('credits a handed file seen loading before the tests too, so that some mutant is covered and nothing is warned', async () => {
            const nothing = { 'static': {}, perTest: {} };
            scanReturns(scanResult('dynamic', [], [], ['r'], [HANDED_B]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', coverage: nothing, record: { observed: [seen(B, 'by-eager-end')] } });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ 'static': { '17': 1, '18': 1, '3': 1 }, perTest: {} });
            expect(noneCoveredWarnings()).toEqual([]);
        });

        it('launches, plans, watches and corrects the timeout exactly as without the hand-off, for every shape and fallback', async () => {
            /** Each case: its name, the scan's answer and sets but H, and the runs of the tests. */
            const cases: [string, (handed: HandedFile[]) => ImportScanResult, Launch[]][] = [
                ['static', handed => scanResult('static', [A], [], [], handed), [{ kind: 'inspected' }]],
                ['static miss', handed => scanResult('static', [A], [], [], handed), [
                    { kind: 'inspected', record: { observed: [seen(C, 'by-eager-end')] } },
                    { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(C, 'later')] } },
                    { kind: 'inspected' },
                ]],
                ['dynamic', handed => scanResult('dynamic', [], [], ['r'], handed), [{ kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 200 }, { kind: 'inspected', ms: 400 }]],
                ['dynamic run failing', handed => scanResult('dynamic', [], [], ['r'], handed), [
                    { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                    { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), coverage: { 'static': {}, perTest: {} } },
                ]],
                ['named failing', handed => scanResult('static', [], [A], [], handed), [
                    { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() },
                    { kind: 'discovery', record: { observed: [seen(A, 'later')] } },
                    { kind: 'inspected' },
                ]],
                ['lost', handed => scanResult('dynamic', [], [], ['r'], handed), [{ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ['1', '42'] } }, { kind: 'inspected' }]],
            ];
            const outcome = async ([name, scan, runs]: (typeof cases)[number], handed: HandedFile[]): Promise<unknown> => {
                launches.length = 0;
                plans.length = 0;
                written.clear();
                runBunTests.mockClear();
                scanReturns(scan(handed));
                launches.push(...runs);
                const result = await dryRun(await runner());
                const { campaign, timeoutCorrectionMs } = (registry() ?? {}) as { campaign?: { watchList?: unknown }, timeoutCorrectionMs?: unknown };
                // Without the random parts: a campaign's generation, a plan's nonce and record file.
                const planned = plans.map(({ mode, eager, candidates }) => ({ mode, eager, candidates }));
                const errorMessage = result.status === DryRunStatus.Error ? result.errorMessage : undefined;
                return { name, status: result.status, errorMessage, launches: runBunTests.mock.calls.length, planned, watchList: campaign?.watchList, timeoutCorrectionMs };
            };
            for(const testCase of cases) {
                // eslint-disable-next-line no-await-in-loop -- one dry run after the other, on the shared stubs
                const without = await outcome(testCase, []);
                // eslint-disable-next-line no-await-in-loop -- as above
                expect(await outcome(testCase, [HANDED_B, { file: C, ids: ['40', '41'] }])).toEqual(without);
            }
        });

        it('full: every file of E is imported, and a handed file that every test may start is credited to every test all the same', async () => {
            scanReturns(scanResult('full', [A, B, C], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(coverageOf(result)).toEqual({ ...COVERAGE, 'static': { '1': 1, '17': 1, '18': 1, '3': 1 } });
            expect(registry()).toMatchObject({ campaign: { watchList: [], handed: [B] } });
        });

        it('dynamic: credits the mutants of every handed file, whether the plain run loaded it, the published run imports it, or it loaded before the tests', async () => {
            const D = path.join(CWD, 'fx/d.ts');
            eagerSpy.mockResolvedValue([A, B, C, D]);
            scanReturns(scanResult('dynamic', [], [], ['r'], [{ file: A, ids: ['50'] }, HANDED_B, { file: C, ids: ['60'], launchers: [path.join(CWD, ALPHA)] }]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', record: { observed: [seen(C, 'by-eager-end')] } });

            const result = await dryRun(await runner());

            expect(plans[1]).toMatchObject({ eager: [A], candidates: [B, C, D] });
            expect(coverageOf(result)).toEqual({ 'static': { '1': 1, '17': 1, '18': 1, '3': 1, '50': 1 }, perTest: { ...COVERAGE.perTest, [ALPHA_TEST]: { '60': 1 } } });
            expect(logged('info')).toContain(
                'Dry run: of the 4 files matched by mutate, the runner imports 1 before the tests of the second run: the 1 that a first run of the tests was seen to load. '
                + 'It does not import the other 3 itself: fx/b.ts, fx/c.ts, fx/d.ts. The tests hand 2 of them to a worker or a child process: the mutants of 1 (fx/c.ts) are reported as covered '
                + `by the tests in 1 test file that start it, and those of 1 (fx/b.ts) as covered by every test. ${SEEN_OTHERS}`
            );
            expect(registry()).toMatchObject({ campaign: { watchList: [B, D], handed: [A, B, C] } });
        });

        it('dynamic: a handed file bun.alwaysImport keeps is imported, and credited all the same', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r'], [STARTED_B]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            const result = await dryRun(await runner({ bun: { alwaysImport: ['fx/b.ts'] } }));

            expect(plans[1]).toMatchObject({ eager: [A, B], candidates: [C] });
            expect(coverageOf(result)).toEqual({ ...COVERAGE, perTest: { ...COVERAGE.perTest, [BETA_TEST]: { '17': 1, '18': 1, '3': 1 } } });
        });

        describe('when the scan could not read them (issue #18)', () => {
            const PROBLEM = 'reading them took more than 5000 ms';
            const WARNING = `The import scan could not fully read which mutated files the tests run in a worker or a child process: ${PROBLEM}. `;
            const unreadWarnings = (): string[] => logged('warn').filter(line => line.startsWith('The import scan could not'));
            let read: ReturnType<typeof spyOn>;

            /** A and B hold a mutant each (2, which a test reaches, and 17); C cannot be read. */
            beforeEach(() => {
                const switchOf = (id: string): string => `${HELPERS}x = stryMutAct_9fa48("${id}") ? 0 : (stryCov_9fa48("${id}"), 1);`;
                const codes = new Map([[A, switchOf('2')], [B, switchOf('17')]]);
                read = spyOn(fsPromises, 'readFile').mockImplementation(((file: string) => (codes.has(file)
                    ? Promise.resolve(codes.get(file))
                    : Promise.reject(Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })))) as never);
            });
            afterEach(() => {
                read.mockRestore();
            });

            it('one run: the mutants of the files it does not import are covered by every test, not by none, and one warning says why', async () => {
                scanReturns({ ...scanResult('static', [A]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                const result = await dryRun(await runner());

                // A, which the tests import, keeps what was measured of it.
                expect(coverageOf(result)).toEqual({ ...COVERAGE, 'static': { '1': 1, '17': 1 } });
                expect(unreadWarnings()).toHaveLength(1);
                expect(unreadWarnings()[0]).not.toContain('--force');
                expect(logger.debug).toHaveBeenCalledWith('Could not read %s for its mutant ids (%s); its mutants are not credited to any test', C, expect.stringContaining('ENOENT'));
                expect(unreadWarnings()[0]).toStartWith(`${WARNING}No test was seen to load 1 of the 3 files matched by mutate (fx/b.ts), and`);
                expect(m1()).not.toContain('The tests hand');
                // Their mutant runs have neither the witness nor a hit limit, as for a file known to be handed on.
                expect(registry()).toMatchObject({ campaign: { handed: [B] } });
            });

            it('keeps the files the scan did find before it stopped, imported or not, and warns about the others only; with incremental, it says that saved results are reused', async () => {
                scanReturns({ ...scanResult('static', [A], [], [], [{ file: A, ids: ['2'] }]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                const result = await dryRun(await runner({ incremental: true }));

                expect(coverageOf(result)).toEqual({ ...COVERAGE, 'static': { '1': 1, '2': 1, '17': 1 } });
                expect(unreadWarnings()).toEqual([expect.stringContaining('No test was seen to load 1 of the 3 files matched by mutate (fx/b.ts), and')]);
                expect(unreadWarnings()[0]).toContain('--force');
                expect(registry()).toMatchObject({ campaign: { handed: [A, B] } });
            });

            it('with ignoreStatic: each test is credited with them too, so that Stryker does not ignore them', async () => {
                scanReturns({ ...scanResult('static', [A]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                const result = await dryRun(await runner({ ignoreStatic: true }));

                expect(coverageOf(result)).toMatchObject({ perTest: { [ALPHA_TEST]: { '17': 1 }, [BETA_TEST]: { '17': 1 } } });
            });

            it('takes a file the scan did find, and that no run imports, once, and does not warn about it', async () => {
                scanReturns({ ...scanResult('static', [A], [], [], [{ file: B, ids: ['17'] }]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                await dryRun(await runner());

                expect(registry()).toMatchObject({ campaign: { handed: [B] } });
                expect(unreadWarnings()[0]).toStartWith(`${WARNING}A mutant of a file that the tests load, and`);
            });

            it('three runs: a file that stood in for an unread one in the discarded run, and that the next run imports, is no longer credited; a found file that no run imports stays', async () => {
                scanReturns({ ...scanResult('static', [A], [], [], [{ file: C, ids: ['18'] }]), handOffProblem: PROBLEM });
                launches.push(
                    { kind: 'inspected', record: { observed: [seen(B, 'later', `${ALPHA}@@test-1`)] } },
                    { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(B, 'later')] } },
                    { kind: 'inspected' }
                );

                const result = await dryRun(await runner());

                expect(plans[2]).toMatchObject({ eager: [A, B] });
                expect(coverageOf(result)).toEqual({ ...COVERAGE, 'static': { '1': 1, '18': 1 } });
                expect(registry()).toMatchObject({ campaign: { handed: [C] } });
            });

            it('reads many files a bounded number at a time, credits all of them, and lists those past the first ten at debug', async () => {
                const many = Array.from({ length: 130 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(3, '0')}.ts`));
                eagerSpy.mockResolvedValue(many);
                let open = 0;
                let most = 0;
                read.mockImplementation(async (file: string) => {
                    most = Math.max(most, ++open);
                    await Promise.resolve();
                    open--;
                    return `${HELPERS}x = stryMutAct_9fa48("${1000 + many.indexOf(file)}") ? 0 : 1;`;
                });
                scanReturns({ ...scanResult('static', [many[0]]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                await dryRun(await runner());

                expect(most).toBe(64);
                expect(registry()).toMatchObject({ campaign: { handed: many.slice(1) } });
                expect(unreadWarnings()[0]).toContain('No test was seen to load 129 of the 130 files');
                expect(unreadWarnings()[0]).toContain('Stryker runs the whole suite for each');
                expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the files whose mutants every test is credited with', many.slice(11).map(file => path.relative(CWD, file)).join(', '));
            });

            it('leaves what Stryker does with the mutants to the other warning when they are too many to credit to each test', async () => {
                const credit = handedCoverage.creditHandedCoverage;
                const spy = spyOn(handedCoverage, 'creditHandedCoverage').mockImplementation((result, credits, display, ignoreStatic) => credit(result, credits, display, ignoreStatic, 1));
                scanReturns({ ...scanResult('static', [A]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                await dryRun(await runner({ ignoreStatic: true }));
                spy.mockRestore();

                expect(logged('warn').filter(line => line.includes('run without ignoreStatic'))).toHaveLength(1);
                expect(unreadWarnings()[0]).toContain('are reported as covered by every test. A mutant of a file');
            });

            it('two runs, after a scan without an answer: only the files the plain run did not load are credited, and nothing warns that no mutant is covered', async () => {
                scanSpy.mockResolvedValue({ result: importScanRunner.failedScanResult('it hung'), failure: 'it hung', wallMs: 5 });
                launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', coverage: { 'static': {}, perTest: {} } });

                const result = await dryRun(await runner());

                expect(coverageOf(result)).toEqual({ 'static': { '17': 1 }, perTest: {} });
                expect(noneCoveredWarnings()).toEqual([]);
                expect(unreadWarnings()).toHaveLength(1);
                expect(unreadWarnings()[0]).toContain('child process: it hung. No test was seen to load 1 of the 3 files');
            });

            it('full: every file is imported, so nothing is credited or read, and the warning says only what may be wrong', async () => {
                scanReturns({ ...scanResult('full', E), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected' });

                const result = await dryRun(await runner());

                expect(coverageOf(result)).toEqual(COVERAGE);
                expect(unreadWarnings()[0]).toStartWith(`${WARNING}A mutant of a file that the tests load, and`);
            });

            it('a dry run with failing tests does not warn: Stryker stops on it', async () => {
                scanReturns({ ...scanResult('static', [A]), handOffProblem: PROBLEM });
                launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

                await dryRun(await runner());

                expect(unreadWarnings()).toEqual([]);
            });

            it('a scan that was not started, or that read them, credits nothing and does not warn', async () => {
                launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' }, { kind: 'inspected' });

                const notStarted = await dryRun(await runner({ bun: { env: { BUN_OPTIONS: '--preload ./x.ts' } } }));
                scanReturns(scanResult('static', [A]));
                const answered = await dryRun(await runner());

                expect(coverageOf(notStarted)).toEqual(COVERAGE);
                expect(coverageOf(answered)).toEqual(COVERAGE);
                expect(unreadWarnings()).toEqual([]);
            });
        });

        it('all: the mutants are added to static after the reached ones are summed', async () => {
            scanReturns(scanResult('static', [A], [], [], [HANDED_B]));
            launches.push({ kind: 'inspected' });

            const created = await runner({ coverageAnalysis: 'all' });
            const result = await created.dryRun({ coverageAnalysis: 'all', timeout: 300_000 } as Parameters<BunTestRunner['dryRun']>[0]);

            expect(coverageOf(result)).toEqual({ 'static': { '1': 1, '2': 1, '3': 1, '17': 1, '18': 1 }, perTest: {} });
        });

        it('adds nothing to a dry run that is an Error: the lost ids are compared without the handed mutants', async () => {
            const read = spyOn(fsPromises, 'readFile').mockImplementation(((file: string) => (file === B
                ? Promise.resolve(`${HELPERS}x = stryMutAct_9fa48("17") ? 0 : (stryCov_9fa48("17"), 1);`)
                : Promise.reject(Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' })))) as never);
            scanReturns(scanResult('dynamic', [], [], ['r'], [HANDED_B]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ['1', '17'] } }, { kind: 'inspected' });

            const result = await dryRun(await runner());
            read.mockRestore();

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith('stryker-bun-runner: 1 mutant in fx/b.ts (ids 17) was reached when the tests ran on their own, and not reached');
            expect(registry()).toBeUndefined();
        });
    });

    describe('time', () => {
        it('warns before another run when less of dryRunTimeoutMinutes remains than was used (M-budget)', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', ms: 70_000 }, { kind: 'inspected' });

            await dryRun(await runner(), 120_000);

            expect(logged('warn')).toContain(
                'The dry run has used 70.0 s and 50.0 s remain of dryRunTimeoutMinutes (2); it now runs the tests again. If the initial test run times out, raise dryRunTimeoutMinutes to at least 3.'
            );
        });

        it('does not warn before another run while enough remains', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', ms: 70_000 }, { kind: 'inspected' });

            await dryRun(await runner(), 300_000);

            expect(runBunTests).toHaveBeenCalledTimes(2);
            expect(logged('warn').filter(line => line.startsWith('The dry run has used'))).toEqual([]);
        });

        it('does not warn before the first run, however little remains', async () => {
            scanSpy.mockImplementation(() => {
                clock += 200_000;
                return Promise.resolve({ result: scanResult('dynamic', [], [], ['r']), failure: null, wallMs: 200_000 });
            });
            launches.push({ kind: 'discovery', ms: 10 }, { kind: 'inspected' });

            await dryRun(await runner(), 300_000);

            // 200.0 s used before the first run, which is not warned about; 200.01 s before the second.
            expect(logged('warn').filter(line => line.startsWith('The dry run has used'))).toEqual([
                'The dry run has used 200.0 s and 100.0 s remain of dryRunTimeoutMinutes (5); it now runs the tests again. If the initial test run times out, raise dryRunTimeoutMinutes to at least 7.',
            ]);
        });

        it('stores min(d, the dry run\'s overhead): never more than its time outside the published tests', async () => {
            scanSpy.mockImplementation(() => {
                clock += 5;
                return Promise.resolve({ result: scanResult('dynamic', [], [], ['r']), failure: null, wallMs: 5 });
            });
            // d = 5 + 20 = 25 ms; elapsed 25 + 10 = 35 ms; the published tests took 12 ms: overhead 23 ms.
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 20 }, { kind: 'inspected', ms: 10 });

            await dryRun(await runner());

            expect(registry()).toMatchObject({ timeoutCorrectionMs: 23 });
        });

        it('counts the time to write the discovery run\'s plan in d', async () => {
            (preloadGenerator.writeDryRunPlan as unknown as ReturnType<typeof mock>).mockImplementation((_file: string, plan: DryRunPlan) => {
                plans.push(plan);
                clock += plan.mode === 'discover' ? 7 : 0;
                return Promise.resolve();
            });
            scanReturns(scanResult('dynamic', [], [], ['r']));
            // d = 30 (scan) + 7 (the plan) + 100 (the run); the published tests took 12 ms of the 1137 ms.
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 100 }, { kind: 'inspected', ms: 1000 });

            await dryRun(await runner());

            expect(registry()).toMatchObject({ timeoutCorrectionMs: 137 });
        });

        it('takes the stored correction off Stryker\'s timeout once, before the margin, on the dry-run worker and on another worker', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 2000 }, { kind: 'inspected', ms: 1000 });
            const dryRunner = await runner();
            await dryRun(dryRunner);
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 2030 });

            await dryRunner.mutantRun({ activeMutant: { id: '1' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);
            // 10 000 - 2030 = 7970, less max(750, 5%) = 7220.
            expect(spawned().at(-1)!.timeout).toBe(7220);

            mockReadFile.mockImplementation(((file: string) => (file === REGISTRY ? Promise.resolve(written.get(`${REGISTRY}.tmp`)!) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))) as never);
            const other = await runner();
            await other.mutantRun({ activeMutant: { id: '1' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);
            expect(spawned().at(-1)!.timeout).toBe(7220);
        });

        it('uses Stryker\'s timeout unchanged, saying so once at debug, without a usable correction', async () => {
            mockReadFile.mockImplementation(((file: string) => (file === REGISTRY
                ? Promise.resolve(JSON.stringify({ version: 2, writtenAt: 1, cachedTestNames: [], testNameIndex: [], timeoutCorrectionMs: 20_000 }))
                : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))) as never);
            const other = await runner();

            await other.mutantRun({ activeMutant: { id: '1' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);
            await other.mutantRun({ activeMutant: { id: '2' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);

            expect(spawned().map(options => options.timeout)).toEqual([9250, 9250]);
            expect(logged('debug').filter(line => line.startsWith('No usable dry-run timeout correction'))).toEqual([
                'No usable dry-run timeout correction (%s); mutant runs use Stryker\'s per-mutant timeout unchanged',
            ]);
            expect(logger.debug).toHaveBeenCalledWith('No usable dry-run timeout correction (%s); mutant runs use Stryker\'s per-mutant timeout unchanged', '20000');
        });
    });

    describe('the campaign: generation, watch list and abort marker', () => {
        it('starts a new generation with each publishing dry run, and removes a stale marker once the registry is in place', async () => {
            const order: string[] = [];
            spyOn(dryRunFiles, 'removeQuietly').mockImplementation((file: string) => {
                order.push(`rm ${path.basename(file)}`);
                return Promise.resolve();
            });
            mockRename.mockImplementation(((_from: string, to: string) => {
                order.push(`rename ${path.basename(to)}`);
                return Promise.resolve();
            }) as never);
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' }, { kind: 'inspected' });
            const created = await runner();

            await dryRun(created);
            const first = (registry()!.campaign as { generation: string }).generation;
            await dryRun(created);
            const second = (registry()!.campaign as { generation: string }).generation;

            expect(second).not.toBe(first);
            expect(order.filter(step => /abort-marker|registry/.test(step))).toEqual(['rename registry.json', 'rm abort-marker.json', 'rename registry.json', 'rm abort-marker.json']);
        });

        it('writes the watch list under its generation\'s name before the registry that names it, and renames the registry last', async () => {
            const order: string[] = [];
            (privateTempDir.writePrivateFile as unknown as ReturnType<typeof mock>).mockImplementation((file: string, data: string) => {
                written.set(file, data);
                order.push(`write ${path.basename(file)}`);
                return Promise.resolve();
            });
            mockRename.mockImplementation(((_from: string, to: string) => {
                order.push(`rename ${path.basename(to)}`);
                return Promise.resolve();
            }) as never);
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner());

            const { generation, watchListFile } = registry()!.campaign as { generation: string, watchListFile: string };
            expect(watchListFile).toBe(`watch-list-${generation}.json`);
            expect(order.filter(step => /watch-list|registry/.test(step))).toEqual([`write ${watchListFile}`, 'write registry.json.tmp', 'rename registry.json']);
        });

        it('writes earlier versions\' registry, with no generation, watch list or correction, for a result with failing tests', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            const stored = registry()!;
            expect(Object.keys(stored).toSorted((a, b) => a.localeCompare(b))).toEqual(['cachedTestNames', 'mutantTestFiles', 'printedNames', 'testFileDurations', 'testIdsByFile', 'testNameIndex', 'version', 'writtenAt']);
            expect([...written.keys()].filter(file => file.includes('watch-list'))).toEqual([]);
            expect(removeSpy).not.toHaveBeenCalledWith(path.join(RUN_DIR, 'abort-marker.json'));
        });

        it('is an Error naming the file when a campaign\'s watch list cannot be written (M-publish), and removes nothing it relies on', async () => {
            (privateTempDir.writePrivateFile as unknown as ReturnType<typeof mock>).mockImplementation((file: string) => (path.basename(file).startsWith('watch-list-') ? Promise.reject(new Error('ENOSPC: no space left')) : Promise.resolve()));
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Error);
            const message = result.status === DryRunStatus.Error ? result.errorMessage : '';
            const prefix = `stryker-bun-runner: cannot write ${RUN_DIR}/watch-list-`;
            expect(message.startsWith(prefix)).toBe(true);
            expect(message.slice(prefix.length)).toMatch(/^[0-9a-f]{32}\.json \(ENOSPC: no space left\)\. /);
            expect(message).toContain('The mutant runs need it to watch the 1 file matched by mutate that the dry run neither imported before the tests nor saw load, so the dry run stops here. No mutant was scored.');
            expect(logger.error).toHaveBeenCalledWith('%s', message);
        });

        it('is an Error naming the registry when a campaign with a watch list cannot rename it into place', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            mockRename.mockRejectedValue(new Error('EXDEV'));
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' });
            const created = await runner();

            const result = await dryRun(created);

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(`stryker-bun-runner: cannot write ${REGISTRY} (EXDEV). `);
            // The watch list no registry names is removed, and this worker starts no witness either.
            const watchList = [...written.keys()].find(file => path.basename(file).startsWith('watch-list-'))!;
            expect(removeSpy).toHaveBeenCalledWith(watchList);
            await created.mutantRun({ activeMutant: { id: '7' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);
            expect(spawned().at(-1)!.watchList).toBeUndefined();
        });

        it('only warns, as earlier versions did, when a registry without a watch list cannot be written', async () => {
            (privateTempDir.writePrivateFile as unknown as ReturnType<typeof mock>).mockImplementation((file: string) => (file.endsWith('registry.json.tmp') ? Promise.reject(new Error('ENOSPC')) : Promise.resolve()));
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logger.warn).toHaveBeenCalledWith('Failed to write dryRun registry file: %s', 'ENOSPC');
        });

        it('stores a fingerprint only in place, and the dry run then removes any marker when it starts', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('f'.repeat(64));
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' }, { kind: 'inspected' });

            await dryRun(await runner());
            expect((registry()!.campaign as { fingerprint: unknown }).fingerprint).toBeNull();
            expect(fingerprintSpy).not.toHaveBeenCalled();
            expect(removeSpy.mock.calls[0][0]).not.toBe(path.join(RUN_DIR, 'abort-marker.json'));

            removeSpy.mockClear();
            await dryRun(await runner({ inPlace: true }));
            expect((registry()!.campaign as { fingerprint: unknown }).fingerprint).toBe('f'.repeat(64));
            expect(fingerprintSpy).toHaveBeenCalledWith(E);
            // Before the scan, the launches and the registry.
            expect(removeSpy.mock.calls[0][0]).toBe(path.join(RUN_DIR, 'abort-marker.json'));
        });

        it('stores no fingerprint in place when the campaign watches nothing', async () => {
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('f'.repeat(64));
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner({ inPlace: true }));

            expect(registry()).toMatchObject({ campaign: { watchList: [], watchListFile: null, fingerprint: null } });
            expect(fingerprintSpy).not.toHaveBeenCalled();
        });

        it('writes no registry, and starts no generation, for a dry run that fails', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 fail\n' });

            await dryRun(await runner());

            expect(registry()).toBeUndefined();
            expect(removeSpy).not.toHaveBeenCalledWith(path.join(RUN_DIR, 'abort-marker.json'));
        });

        it('lets init() reject with the marker\'s message while the marker belongs to the current campaign (in place: generation and fingerprint)', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped: the witness' });
            const registrySpy = spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [C], watchListFile: 'watch-list-g1.json', handed: [], fingerprint: 'f1' });
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('f1');

            await expect(runner({ inPlace: true })).rejects.toThrow('stopped: the witness');

            expect(registrySpy).toHaveBeenCalledWith(REGISTRY);
            expect(fingerprintSpy).toHaveBeenCalledWith(E);
            expect(logger.error).toHaveBeenCalledWith('%s', 'stopped: the witness');
        });

        it('not in place, rejects on the generation alone, however the files matched by mutate changed since the witness', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [C], watchListFile: 'watch-list-g1.json', handed: [], fingerprint: null });
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('changed');

            await expect(runner()).rejects.toThrow('stopped');
            expect(fingerprintSpy).not.toHaveBeenCalled();
        });

        it('rejects when the campaign watches nothing to fingerprint', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [], watchListFile: null, handed: [], fingerprint: null });
            const fingerprintSpy = spyOn(dryRunFiles, 'campaignFingerprint');

            await expect(runner()).rejects.toThrow('stopped');
            expect(fingerprintSpy).not.toHaveBeenCalled();
        });

        it('ignores a marker of an earlier generation', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'old', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'new', watchList: [C], watchListFile: 'watch-list-new.json', handed: [], fingerprint: null });

            await runner();

            expect(logger.debug).toHaveBeenCalledWith('Ignoring the abort marker in %s: it belongs to an earlier campaign', RUN_DIR);
        });

        it('ignores a marker when the registry has no campaign', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue(undefined);

            await runner();

            expect(logger.debug).toHaveBeenCalledWith('Ignoring the abort marker in %s: it belongs to an earlier campaign', RUN_DIR);
        });

        it('in place, ignores a marker of the current generation once the files matched by mutate were written anew: a new campaign in the same directory', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [C], watchListFile: 'watch-list-g1.json', handed: [], fingerprint: 'f1' });
            spyOn(dryRunFiles, 'campaignFingerprint').mockResolvedValue('f2');

            await runner({ inPlace: true });

            expect(logger.debug).toHaveBeenCalledWith('Ignoring the abort marker in %s: the files matched by mutate changed since its campaign\'s dry run, so this is a new campaign', RUN_DIR);
        });

        it('plans nothing in a dry run after init() was rejected before it generated the preload', async () => {
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [], watchListFile: null, handed: [], fingerprint: null });
            const created = new BunTestRunner(logger, { mutate: ['fx/**/*.ts'], bun: { alwaysImport: 'all' } } as unknown as StrykerOptions);
            await expect(created.init()).rejects.toThrow('stopped');
            launches.push({ kind: 'inspected' });

            await dryRun(created);

            expect(plans).toEqual([]);
            expect(spawned()[0].dryRunPlan).toBeUndefined();
        });

        it('reads no registry in init() without a marker', async () => {
            const registrySpy = spyOn(dryRunFiles, 'readRegistryCampaign');

            await runner();

            expect(registrySpy).not.toHaveBeenCalled();
        });
    });

    describe('the witness in mutant runs', () => {
        /** A runner whose dry run published W = [C] (static: L = [A, B]). */
        async function watchingRunner(options: Record<string, unknown> = {}): Promise<BunTestRunner> {
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' });
            const created = await runner(options);
            await dryRun(created);
            return created;
        }
        const witnessLine = (options: SpawnOptions, files: string[]): string => formatWitnessLine(options.hitLimitToken!, files);
        const mutant = (testFilter: string[] = []): never => ({ activeMutant: { id: '7' }, testFilter, timeout: 10_000, sandboxFileName: 'x' }) as never;
        const FORCE = ' with --force over the whole mutate scope, not only the files named here';
        const expectedMessage = (scope: string, incremental = false): string => [
            `stryker-bun-runner: fx/c.ts was present in bun's module cache in this mutant run (mutant 7, tests: ${scope}) when the mutant first executed, `,
            'and the dry run neither imported it before the tests nor saw it load. ',
            'The coverage plan for this run may be incomplete, so the run is stopped: Stryker writes no final report and no incremental file for it ',
            '(results already reported for earlier mutants, and files from earlier runs, are left as they are). ',
            `Add fx/c.ts to bun.alwaysImport, or set bun.importDiscovery to 'run', and run again${incremental ? FORCE : ''}; `,
            'a mock.module() of that file that only some tests make has the same effect and the same remedy.',
        ].join('');

        it('passes every mutant run the watch list the registry names, with the run\'s token', async () => {
            const created = await watchingRunner();

            await created.mutantRun(mutant());

            const options = spawned().at(-1)!;
            expect(options.watchList).toBe(path.join(RUN_DIR, (registry()!.campaign as { watchListFile: string }).watchListFile));
            expect(options.hitLimitToken).toMatch(/^[0-9a-f]{32}$/);
        });

        it('passes no watch list when the campaign watches nothing', async () => {
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' });
            const created = await runner();
            await dryRun(created);

            await created.mutantRun(mutant());

            expect(spawned().at(-1)!.watchList).toBeUndefined();
        });

        it.each([
            ['Survived', () => ({ exitCode: 0, stdout: ' 1 pass\n' })],
            ['Killed', () => ({ exitCode: 1, stdout: 'tests/alpha.test.ts:\n✗ alpha [1ms]\n\n 0 pass\n 1 fail\n' })],
            ['Timeout', () => ({ exitCode: null, signal: 'SIGTERM', timedOut: true, stdout: '' })],
        ])('rejects the mutant run with M-witness, ahead of the child\'s own %s, and writes the abort marker for the campaign', async (_verdict, verdict) => {
            const markerSpy = spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            const created = await watchingRunner();
            mutantRunResult = options => ({ ...verdict(), stderr: witnessLine(options, [C]), timedOut: false, ...verdict() });

            await expect(created.mutantRun(mutant())).rejects.toThrow(expectedMessage('the whole suite'));

            const generation = (registry()!.campaign as { generation: string }).generation;
            expect(markerSpy).toHaveBeenCalledWith(RUN_DIR, { generation, message: expectedMessage('the whole suite') });
            expect(logger.error).toHaveBeenCalledWith('%s', expectedMessage('the whole suite'));
        });

        it('describes the selected tests, and adds --force with incremental', async () => {
            spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            const created = await watchingRunner({ incremental: true });
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [C]), timedOut: false });

            await expect(created.mutantRun(mutant(['tests/alpha.test.ts > alpha']))).rejects.toThrow(expectedMessage('1 covering test(s): tests/alpha.test.ts > alpha', true));
        });

        it('lists the first ten covering tests and files found loaded, and the rest of each at debug', async () => {
            const many = Array.from({ length: 12 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue([A, ...many]);
            spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected' });
            const created = await runner();
            await dryRun(created);
            const ids = Array.from({ length: 12 }, (_, index) => `tests/alpha.test.ts > t${index}`);
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, many), timedOut: false });

            await expect(created.mutantRun(mutant(ids))).rejects.toThrow(
                'stryker-bun-runner: fx/m00.ts, fx/m01.ts, fx/m02.ts, fx/m03.ts, fx/m04.ts, fx/m05.ts, fx/m06.ts, fx/m07.ts, fx/m08.ts, fx/m09.ts and 2 more were present in bun\'s module cache in this mutant run '
                + '(mutant 7, tests: 12 covering test(s): tests/alpha.test.ts > t0, tests/alpha.test.ts > t1, tests/alpha.test.ts > t2, tests/alpha.test.ts > t3, tests/alpha.test.ts > t4, '
                + 'tests/alpha.test.ts > t5, tests/alpha.test.ts > t6, tests/alpha.test.ts > t7, tests/alpha.test.ts > t8, tests/alpha.test.ts > t9 and 2 more) when the mutant first executed, '
            );
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the watched files found loaded', 'fx/m10.ts, fx/m11.ts');
            expect(logger.debug).toHaveBeenCalledWith('The rest of %s: %s', 'the covering tests', 'tests/alpha.test.ts > t10, tests/alpha.test.ts > t11');
        });

        it('sends no covering tests to debug for a run of the whole suite', async () => {
            const many = Array.from({ length: 12 }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
            eagerSpy.mockResolvedValue([A, ...many]);
            spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            scanReturns(scanResult('static', [A]));
            launches.push({ kind: 'inspected' });
            const created = await runner();
            await dryRun(created);
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, many.slice(0, 1)), timedOut: false });

            await expect(created.mutantRun(mutant())).rejects.toThrow('(mutant 7, tests: the whole suite) when the mutant first executed');
            expect((logger.debug as ReturnType<typeof mock>).mock.calls.filter(call => call[0] === 'The rest of %s: %s' && call[1] !== 'the files the runner does not import')).toEqual([]);
        });

        it('describes a run of the test files Stryker\'s testFiles option selected', async () => {
            spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            const created = await watchingRunner();
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [C]), timedOut: false });

            await expect(created.mutantRun(mutant(['tests/unit/dry-run-files.test.ts']))).rejects.toThrow(expectedMessage('the tests of 1 file(s) Stryker\'s testFiles option selected'));
        });

        it('describes the whole-suite retry of a pattern that matched nothing', async () => {
            spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            const created = await watchingRunner();
            mutantRunResult = options => (options.testNamePattern === undefined
                ? { exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [C]), timedOut: false }
                : { exitCode: 1, stdout: '', stderr: 'error: regex "x" matched 0 tests.', timedOut: false });

            await expect(created.mutantRun(mutant(['tests/alpha.test.ts > alpha']))).rejects.toThrow(expectedMessage('the whole suite, in place of its 1 covering test(s)'));
        });

        it('ignores a line without this run\'s token, and one naming a file the run does not watch', async () => {
            const created = await watchingRunner();
            mutantRunResult = () => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: formatWitnessLine('f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0f0', [C]), timedOut: false });
            const forged = await created.mutantRun(mutant());
            expect(forged.status).toBe(MutantRunStatus.Survived);

            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [A]), timedOut: false });
            const unwatched = await created.mutantRun(mutant());
            expect(unwatched.status).toBe(MutantRunStatus.Survived);
        });

        it('still rejects when the marker cannot be written, saying so', async () => {
            spyOn(dryRunFiles, 'writeAbortMarker').mockRejectedValue(new Error('EACCES'));
            const created = await watchingRunner();
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [C]), timedOut: false });

            await expect(created.mutantRun(mutant())).rejects.toThrow('was present in bun\'s module cache in this mutant run');
            expect(logger.error).toHaveBeenCalledWith(
                'Could not write the abort marker in %s (%s): a worker Stryker starts in this one\'s place will not know the campaign was stopped',
                RUN_DIR,
                'EACCES'
            );
        });

        it('warns once about a watch list the child could not use, and keeps the child\'s verdict', async () => {
            const created = await watchingRunner();
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: formatWatchListProblem(options.hitLimitToken!, '/x/watch-list.json: not valid JSON'), timedOut: false });

            const first = await created.mutantRun(mutant());
            const second = await created.mutantRun(mutant());
            expect([first.status, second.status]).toEqual([MutantRunStatus.Survived, MutantRunStatus.Survived]);

            const warnings = (logger.warn as ReturnType<typeof mock>).mock.calls.filter(call => String(call[0]).startsWith('A mutant run could not use its watch list'));
            expect(warnings).toEqual([[
                'A mutant run could not use its watch list (%s), so it could not check for files the dry run missed; its result stands. This warning is shown once.',
                '/x/watch-list.json: not valid JSON',
            ]]);
        });

        describe('a file whose mutants were credited for being handed to a worker or a child process', () => {
            /** A runner whose dry run published W = [B, C], with B handed (static: L = [A]) and credited to every test, or to `launchers`' tests. */
            async function handingRunner(launchers?: string[]): Promise<BunTestRunner> {
                scanReturns(scanResult('static', [A], [], [], [{ file: B, ids: ['17'], ...launchers === undefined ? {} : { launchers } }]));
                launches.push({ kind: 'inspected' });
                const created = await runner();
                await dryRun(created);
                return created;
            }
            const mutantOf = (sandboxFileName: string): never => ({ activeMutant: { id: '17' }, testFilter: [], timeout: 10_000, sandboxFileName, hitLimit: 100 }) as never;
            /** What the last mutant run's child got for the witness and the hit limit. */
            const guards = (): Record<string, unknown> => {
                const options = spawned().at(-1)! as SpawnOptions & { hitLimit?: number };
                return { watchList: options.watchList, hitLimit: options.hitLimit, token: typeof options.hitLimitToken };
            };
            const watchListFile = (): string => path.join(RUN_DIR, (registry()!.campaign as { watchListFile: string }).watchListFile);

            it('gives a run of its own mutant neither the witness nor a hit limit: what the test process loads and runs then follows from the mutant', async () => {
                const created = await handingRunner();
                mutantRunResult = () => ({ exitCode: 1, stdout: 'tests/alpha.test.ts:\n✗ alpha [1ms]\n\n 0 pass\n 1 fail\n', stderr: '', timedOut: false });

                const run = await created.mutantRun(mutantOf(B));

                expect(run.status).toBe(MutantRunStatus.Killed);
                expect(guards()).toEqual({ watchList: undefined, hitLimit: undefined, token: 'string' });
            });

            it('gives neither guard to a run of its own mutant when it was credited to the tests that start it, or when the tests also import it (not watched)', async () => {
                const started = await handingRunner([path.join(CWD, BETA)]);
                await started.mutantRun(mutantOf(B));
                expect(guards()).toEqual({ watchList: undefined, hitLimit: undefined, token: 'string' });

                scanReturns(scanResult('static', [A, B], [], [], [{ file: B, ids: ['17'], launchers: [path.join(CWD, ALPHA)] }]));
                launches.push({ kind: 'inspected' });
                const mixed = await runner();
                await dryRun(mixed);
                expect(registry()).toMatchObject({ campaign: { watchList: [C], handed: [B] } });
                await mixed.mutantRun(mutantOf(B));
                expect(guards()).toEqual({ watchList: undefined, hitLimit: undefined, token: 'string' });
                await mixed.mutantRun(mutantOf(C));
                expect(guards()).toEqual({ watchList: watchListFile(), hitLimit: 100, token: 'string' });
            });

            it('keeps the witness and the hit limit for a run of its own mutant when the dry run credited none of them (it held no id)', async () => {
                scanReturns(scanResult('static', [A], [], [], [{ file: B, ids: [] }]));
                launches.push({ kind: 'inspected' });
                const created = await runner();
                await dryRun(created);

                await created.mutantRun(mutantOf(B));

                expect(guards()).toEqual({ watchList: watchListFile(), hitLimit: 100, token: 'string' });
            });

            it('keeps the witness and the hit limit for a run of another file\'s mutant, which the witness still stops', async () => {
                spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
                const created = await handingRunner();
                mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [B]), timedOut: false });

                await expect(created.mutantRun(mutantOf(C))).rejects.toThrow('stryker-bun-runner: fx/b.ts was present in bun\'s module cache in this mutant run');
                expect(guards()).toEqual({ watchList: watchListFile(), hitLimit: 100, token: 'string' });
            });

            it('is known from the registry on a worker that did not run the dry run', async () => {
                await handingRunner();
                expect(registry()).toMatchObject({ campaign: { handed: [B] } });
                mockReadFile.mockImplementation(((file: string) => (file === REGISTRY ? Promise.resolve(written.get(`${REGISTRY}.tmp`)!) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))) as never);
                const other = await runner();

                const run = await other.mutantRun(mutantOf(B));
                expect(run.status).toBe(MutantRunStatus.Survived);
                expect(guards()).toEqual({ watchList: undefined, hitLimit: undefined, token: 'string' });
            });
        });

        it('takes the watch list from the registry on a worker that did not run the dry run', async () => {
            await watchingRunner();
            mockReadFile.mockImplementation(((file: string) => (file === REGISTRY ? Promise.resolve(written.get(`${REGISTRY}.tmp`)!) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))) as never);
            const markerSpy = spyOn(dryRunFiles, 'writeAbortMarker').mockResolvedValue(undefined);
            const other = await runner();
            mutantRunResult = options => ({ exitCode: 0, stdout: ' 1 pass\n', stderr: witnessLine(options, [C]), timedOut: false });

            await expect(other.mutantRun(mutant())).rejects.toThrow('was present in bun\'s module cache in this mutant run');
            expect(spawned().at(-1)!.watchList).toBe(path.join(RUN_DIR, (registry()!.campaign as { watchListFile: string }).watchListFile));
            expect(markerSpy).toHaveBeenCalledTimes(1);
        });
    });

    describe('writing the plan', () => {
        it('is an Error when the plan cannot be written: the child would follow a stale one', async () => {
            (preloadGenerator.writeDryRunPlan as unknown as ReturnType<typeof mock>).mockRejectedValue(new Error('ENOSPC'));
            scanReturns(scanResult('static', [A]));

            const result = await dryRun(await runner());

            expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: expect.stringMatching(new RegExp(String.raw`^stryker-bun-runner: cannot write the dry-run plan /tmp/dry-run-plan-${process.pid}-[0-9a-f]{16}\.json \(ENOSPC\)$`)) });
            expect(runBunTests).not.toHaveBeenCalled();
            expect(logger.error).toHaveBeenCalledWith('%s', (result as { errorMessage: string }).errorMessage);
            // A run that never started ran no test file: nothing is taken for an unscanned one (M-miss).
            expect(logged('warn')).toEqual([]);
        });

        it('is an Error when the discovery plan cannot be written', async () => {
            (preloadGenerator.writeDryRunPlan as unknown as ReturnType<typeof mock>).mockRejectedValue(new Error('ENOSPC'));
            scanReturns(scanResult('dynamic', [], [], ['r']));

            const result = await dryRun(await runner());

            expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: expect.stringMatching(new RegExp(String.raw`^stryker-bun-runner: cannot write the dry-run plan /tmp/dry-run-plan-${process.pid}-[0-9a-f]{16}\.json \(ENOSPC\)$`)) });
        });

        it('counts a first run whose plan could not be written in d, from its start, when the plain run after it publishes', async () => {
            let failures = 1;
            (preloadGenerator.writeDryRunPlan as unknown as ReturnType<typeof mock>).mockImplementation((_file: string, plan: DryRunPlan) => {
                clock += 50;
                if(failures > 0) {
                    failures--;
                    return Promise.reject(new Error('EAGAIN'));
                }
                plans.push(plan);
                return Promise.resolve();
            });
            scanReturns(scanResult('full', [A, B], [C]));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later'), seen(B, 'later')] }, ms: 200 }, { kind: 'inspected', ms: 400 });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans.map(plan => plan.mode)).toEqual(['discover', 'publish']);
            // d: the scan (30), the first run that failed writing its plan (50), and the plain run with its plan (50 + 200).
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 330 });
        });
    });

    describe('what each path says and keeps', () => {
        /** `n` mutated files after A, fx/m00.ts onwards. */
        const manyFiles = (n: number): string[] => Array.from({ length: n }, (_, index) => path.join(CWD, `fx/m${String(index).padStart(2, '0')}.ts`));
        const restLines = (): unknown[][] => (logger.debug as ReturnType<typeof mock>).mock.calls.filter(call => call[0] === 'The rest of %s: %s');

        it('logs no rest of a list that fits', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push({ kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('info')).toHaveLength(1);
            expect(restLines()).toEqual([]);
        });

        it('warns about the imports that threw in a full run that passed', async () => {
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected', record: { eagerFailures: [{ file: B, error: 'TypeError: boom' }] } });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logged('warn').filter(line => line.startsWith('Importing '))).toEqual(['Importing fx/b.ts before the tests failed: TypeError: boom. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.']);
        });

        it('warns about the imports that threw in a static run that published', async () => {
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected', record: { eagerFailures: [{ file: B, error: 'TypeError: boom' }] } });

            await dryRun(await runner());

            expect(logged('warn').filter(line => line.startsWith('Importing '))).toEqual(['Importing fx/b.ts before the tests failed: TypeError: boom. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.']);
        });

        it('counts a failed static run in d when it goes to discovery (step 3c)', async () => {
            scanReturns(scanResult('static', [A], [B]));
            launches.push(
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), ms: 100 },
                { kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 200 },
                { kind: 'inspected', ms: 400 }
            );

            await dryRun(await runner());

            // d: the scan (30), the failed first run (100) and the plain run (200).
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 330 });
        });

        it('warns about the first run\'s imports that threw when it returns that run\'s result after a plain run that was not accepted', async () => {
            scanReturns(scanResult('full', [A, B], [C]));
            launches.push(
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), record: { eagerFailures: [{ file: C, error: 'Error: no' }] } },
                { kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n 1 fail\n' }
            );

            await dryRun(await runner());

            expect(logged('warn')).toContain('Importing fx/c.ts before the tests failed: Error: no. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.');
        });

        it('names as not loaded only the named files the plain run did not load (M-named)', async () => {
            scanReturns(scanResult('full', [A], [B, C]));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() }, { kind: 'discovery', record: { observed: [seen(A, 'later'), seen(B, 'later')] } }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(logged('warn')).toContain(
                'The first run of the dry run failed while the runner imported first, among others, 2 files that test files or preloads reach only through a literal import() or require(). '
                + 'A plain run of the tests then passed without loading 1 of them, the likely cause: fx/c.ts. The runner no longer imports it. '
                + 'This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to \'run\'.'
            );
        });

        it('lists, at debug, the rest of both lists M-named shortens', async () => {
            const many = manyFiles(11);
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('full', [A], many));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() }, { kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected' });

            await dryRun(await runner({ bun: { alwaysImport: ['fx/m*.ts'] } }));

            expect(restLines()).toEqual([
                ['The rest of %s: %s', 'the named files the plain run did not load', 'fx/m10.ts'],
                ['The rest of %s: %s', 'the named files bun.alwaysImport keeps', 'fx/m10.ts'],
            ]);
        });

        it('lists, at debug, the rest of the files loaded before the tests (M-G3a) and of those it does not import (M1)', async () => {
            const many = manyFiles(11);
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', record: { observed: many.map(file => seen(file, 'by-eager-end')) } });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(restLines()).toEqual([
                ['The rest of %s: %s', 'the files loaded before the tests', 'fx/m10.ts'],
                ['The rest of %s: %s', 'the files the runner does not import', 'fx/m10.ts'],
            ]);
        });

        it('lists, at debug, the rest of the files a failing published run imported first (M-P2)', async () => {
            const many = manyFiles(11);
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push(
                { kind: 'discovery', record: { observed: [seen(A, 'later'), ...many.map(file => seen(file, 'later'))] } },
                { kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests(), coverage: { 'static': {}, perTest: {} } }
            );

            await dryRun(await runner());

            expect(restLines()).toEqual([['The rest of %s: %s', 'the files imported first', 'fx/m09.ts, fx/m10.ts']]);
        });

        it('lists, at debug, the rest of the files loaded late (M-G3b)', async () => {
            const many = manyFiles(11);
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] } }, { kind: 'inspected', record: { observed: many.map(file => seen(file, 'later')) } });

            const result = await dryRun(await runner());

            expect(result.status).toBe(DryRunStatus.Error);
            expect(restLines()).toEqual([['The rest of %s: %s', 'the files loaded late', 'fx/m10.ts (after the imports, outside a test)']]);
        });

        it('reads the instrumented sources as UTF-8 to name the files of lost mutants, and lists the rest of each list at debug (M-lost)', async () => {
            const many = manyFiles(11);
            const ids = many.map((_file, index) => String(100 + index));
            const sources = new Map(many.map((file, index) => [file, `${HELPERS}if(stryMutAct_9fa48("${ids[index]}")) {}`]));
            const readSpy = spyOn(fsPromises, 'readFile').mockImplementation(((file: string, encoding: unknown) => {
                const source = sources.get(file);
                return encoding === 'utf8' && source !== undefined ? Promise.resolve(source) : Promise.reject(new Error(`ENOENT or not read as utf8: ${file}`));
            }) as never);
            eagerSpy.mockResolvedValue([A, ...many]);
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')], reached: ids } }, { kind: 'inspected' });

            const result = await dryRun(await runner());
            readSpy.mockRestore();

            expect(result.status === DryRunStatus.Error && result.errorMessage).toStartWith(
                'stryker-bun-runner: 11 mutants in fx/m00.ts, fx/m01.ts, fx/m02.ts, fx/m03.ts, fx/m04.ts, fx/m05.ts, fx/m06.ts, fx/m07.ts, fx/m08.ts, fx/m09.ts and 1 more (ids '
            );
            expect(restLines()).toEqual([
                ['The rest of %s: %s', 'the lost mutant ids', '110'],
                ['The rest of %s: %s', 'the files of the lost mutants', 'fx/m10.ts'],
                ['The rest of %s: %s', 'the files left out', 'fx/m10.ts'],
            ]);
        });

        it('stops tracking the plain run\'s child once it exits: a dispose() after a dry run that ended with it aborts nothing', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n 1 fail\n', record: 'none' });
            const created = await runner();

            const result = await dryRun(created);
            await created.dispose();

            expect(result.status).toBe(DryRunStatus.Error);
            expect(logger.debug).not.toHaveBeenCalledWith('Aborting in-flight bun test child during dispose');
        });

        it('runs the plain run of the tests sequentially, as the published run does', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery' }, { kind: 'inspected' });

            await dryRun(await runner());

            expect(spawned()[0].sequentialMode).toBe(true);
        });

        it('says when a plain run that was not accepted printed nothing, and logs the Error as it is', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', exitCode: 1, stdout: '', stderr: '', record: 'none' });

            const result = await dryRun(await runner());

            const message = (result as { errorMessage: string }).errorMessage;
            expect(message).toContain('\nLast 500 chars of its output:\n(empty)\n');
            expect(logger.error).toHaveBeenCalledWith('%s', message);
        });

        it('shows only the last 500 characters of a plain run\'s output', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            const output = `${'x'.repeat(600)}${'y'.repeat(500)}`;
            launches.push({ kind: 'discovery', exitCode: 1, stdout: output, stderr: '', record: 'none' });

            const result = await dryRun(await runner());

            expect((result as { errorMessage: string }).errorMessage).toContain(`\nLast 500 chars of its output:\n${'y'.repeat(500)}\n`);
        });

        it('shows a plain run\'s unhandled-error blocks as bun printed them: nothing is redacted and no module is named', async () => {
            scanReturns(scanResult('dynamic', [], [], ['r']));
            const rule = '-------------------------------';
            // Any text and frame path would do; the discovery run has no secret to redact and imports no module first.
            launches.push({ kind: 'discovery', exitCode: 1, stdout: ' 1 pass\n', stderr: ['# Unhandled error between tests', rule, 'error: Stryker was here', '      at <anonymous> (Stryker was here:3:5)', rule].join('\n') });

            const result = await dryRun(await runner());

            expect((result as { errorMessage: string }).errorMessage).toContain(
                '\nbun\'s stderr holds 1 "Unhandled error between tests" block(s), errors raised outside any individual test:\n'
                + '  Unhandled error block 1 of 1:\n    error: Stryker was here\n          at <anonymous> (Stryker was here:3:5)\nTo save the full output'
            );
        });

        it('redacts the sync token from the unhandled-error blocks of an inspected run whose failure no test owns', async () => {
            scanReturns(scanResult('full', E));
            const rule = '-------------------------------';
            launches.push({ kind: 'inspected', exitCode: 1, stdout: ' 2 pass\n 1 fail\n', stderr: ['# Unhandled error between tests', rule, 'error: token run-token rejected', rule].join('\n') });

            const result = await dryRun(await runner());

            const message = (result as { errorMessage: string }).errorMessage;
            expect(result.status).toBe(DryRunStatus.Error);
            expect(message).toContain('  Unhandled error block 1 of 1:\n    error: token [redacted] rejected. Completing this dry run');
            expect(message).not.toContain('run-token');
        });

        it('removes only the record and its temporary file of a launch with no plan file (no preload)', async () => {
            const removeSpy = spyOn(dryRunFiles, 'removeQuietly');
            spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [], watchListFile: null, handed: [], fingerprint: null });
            const created = new BunTestRunner(logger, { mutate: ['fx/**/*.ts'], bun: { alwaysImport: 'all' } } as unknown as StrykerOptions);
            await expect(created.init()).rejects.toThrow('stopped');
            launches.push({ kind: 'inspected' });
            removeSpy.mockClear();

            await dryRun(created);

            const removed = removeSpy.mock.calls.map(([file]) => file);
            expect(removed.every(file => path.isAbsolute(file) && path.dirname(file) === RUN_DIR)).toBe(true);
            expect(removed.filter(file => path.basename(file).startsWith('dry-run-record-'))).toHaveLength(3);
        });

        it('is an Error naming the run\'s temporary directory when it cannot be resolved for a campaign\'s registry (M-publish)', async () => {
            let runDirGone = false;
            spyOn(privateTempDir, 'resolveRunTempDir').mockImplementation(() => (runDirGone ? Promise.reject(new Error('EACCES')) : Promise.resolve(RUN_DIR)));
            spyOn(coverageCollector, 'collectCoverage').mockImplementation(() => {
                runDirGone = true;
                return Promise.resolve(COVERAGE);
            });
            scanReturns(scanResult('static', [A, B]));
            launches.push({ kind: 'inspected' });

            const result = await dryRun(await runner());

            expect(result).toEqual({
                status:       DryRunStatus.Error,
                errorMessage: 'stryker-bun-runner: cannot write the run\'s temporary directory (EACCES). The mutant runs need it to watch the 1 file matched by mutate that the dry run '
                  + 'neither imported before the tests nor saw load, so the dry run stops here. No mutant was scored. '
                  + 'Make the run\'s temporary directory writable, or set bun.alwaysImport to \'all\' to import every mutated file first, as earlier versions did.',
            });
        });
    });

    describe('coverageAnalysis \'all\' and \'off\'', () => {
        /** A dry run with Stryker's coverageAnalysis `mode`, given both in the options and in DryRunOptions, as Stryker gives it. */
        async function dryRunIn(mode: 'perTest' | 'all' | 'off', options: Record<string, unknown> = {}): Promise<DryRunResult> {
            const created = await runner({ coverageAnalysis: mode, ...options });
            return created.dryRun({ coverageAnalysis: mode, timeout: 300_000 } as Parameters<BunTestRunner['dryRun']>[0]);
        }
        /** Raw coverage in which mutants are hit statically and by several tests, and one only with a count of 0. */
        const MIXED = { 'static': { '1': 2 }, perTest: { [`${ALPHA}@@test-1`]: { '1': 3, '2': 1 }, [`${BETA}@@test-1`]: { '2': 4, '3': 0 } } };
        const BLEED = [{ testId: `${ALPHA}@@test-1`, mutantIds: ['2'] }];

        /** The test keys a keys-only coverage file holds for the two default tests. */
        const KEYS_ONLY = { 'static': {}, perTest: { [`${ALPHA}@@test-1`]: {}, [`${BETA}@@test-1`]: {} } };

        it('off: one inspected run with nothing imported first, a coverage file of test keys only, and a result without mutantCoverage', async () => {
            launches.push({ kind: 'inspected', coverage: KEYS_ONLY });

            const result = await dryRunIn('off');

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(result.status === DryRunStatus.Complete && result.tests.map(test => test.id)).toEqual(['tests/alpha.test.ts > alpha', 'tests/beta.test.ts > beta']);
            expect('mutantCoverage' in result).toBe(false);
            expect(scanSpy).not.toHaveBeenCalled();
            expect(plans).toEqual([]);
            expect(spawned()).toHaveLength(1);
            expect(spawned()[0].dryRunPlan).toBeUndefined();
            expect(spawned()[0].coverageFile).toEqual(expect.stringMatching(/\/coverage-[^/]+\.json$/));
            expect(spawned()[0].coverageKeysOnly).toBe(true);
            expect(logger.debug).toHaveBeenCalledWith('Dry run: coverageAnalysis is \'off\', so the runner imports nothing before the tests, records no mutant coverage and runs the tests once');
            expect(logged('info')).toEqual([]);
            expect(logged('warn').filter(line => line.includes('coverage'))).toEqual([]);
        });

        it('off: names each test after the test file its key pairs it with, as perTest does, not after the file bun reports', async () => {
            // A test a shared helper defines: bun's inspector reports the helper's file.
            const helperTests = (): TestInfo[] => [
                { id: 1, name: 'same', fullName: 'same', bunName: 'same', type: 'test', status: 'pass', url: path.join(CWD, 'tests/helper.js'), elapsed: 5_000_000 },
                { id: 2, name: 'same', fullName: 'same', bunName: 'same', type: 'test', status: 'pass', url: path.join(CWD, 'tests/helper.js'), elapsed: 7_000_000 },
            ];
            (coverageMapper.mapCoverageToInspectorIds as unknown as ReturnType<typeof mock>).mockImplementation(
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- intentional pass-through mock
                (coverage: any) => ({ coverage, inspectorIdToProjectFile: new Map([[1, ALPHA], [2, BETA]]), counterKeyToTestName: new Map(), rawKeyCount: 2, orphanedKeyCount: 0 })
            );
            launches.push({ kind: 'inspected', coverage: KEYS_ONLY, tests: helperTests() }, { kind: 'inspected', coverage: KEYS_ONLY, tests: helperTests() });

            const off = await dryRunIn('off');
            const perTest = await dryRunIn('perTest');

            const named = (result: DryRunResult): unknown => result.status === DryRunStatus.Complete && result.tests.map(test => [test.id, test.fileName, test.timeSpentMs]);
            expect(named(off)).toEqual([['tests/alpha.test.ts > same', ALPHA, 5], ['tests/beta.test.ts > same', BETA, 7]]);
            expect(named(off)).toEqual(named(perTest));
            expect(spawned().map(options => options.coverageKeysOnly)).toEqual([true, false]);
        });

        it('off: no coverage-bleed warning, since its record holds no hit', async () => {
            spyOn(coverageCollector, 'collectLateHits').mockResolvedValue(BLEED);
            launches.push({ kind: 'inspected', coverage: KEYS_ONLY });

            await dryRunIn('off');

            expect(logged('warn').filter(line => line.startsWith('mutant coverage was recorded between tests'))).toEqual([]);
        });

        it.each([
            [{ alwaysImport: ['nothing/**'] }, 'bun.alwaysImport has'],
            [{ importDiscovery: 'run' }, 'bun.importDiscovery has'],
            [{ alwaysImport: 'all', importDiscovery: 'scan' }, 'bun.alwaysImport and bun.importDiscovery have'],
        ])('off: does not evaluate bun.alwaysImport, and says once at info that %o has no effect', async (bun, named) => {
            launches.push({ kind: 'inspected', coverage: KEYS_ONLY });

            await dryRunIn('off', { bun });

            expect(logger.info).toHaveBeenCalledWith('%s %s no effect with coverageAnalysis \'off\': its dry run imports no mutated file before the tests', ...named.split(/ (?=has$|have$)/));
            expect(logged('info')).toHaveLength(1);
            expect(logged('warn').filter(line => line.startsWith('bun.alwaysImport pattern'))).toEqual([]);
        });

        it('perTest: an unmatched bun.alwaysImport pattern is still warned about, and nothing is said at info', async () => {
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected' });

            await dryRunIn('perTest', { bun: { alwaysImport: ['nothing/**'] } });

            expect(logger.warn).toHaveBeenCalledWith('bun.alwaysImport pattern %s matches none of the %d files matched by mutate', '"nothing/**"', 3);
            expect(logged('info').filter(line => line.includes('no effect'))).toEqual([]);
        });

        it('off: a stack frame naming a file is not taken for a file the preload imported (no file is imported first)', async () => {
            const rule = '-------------------------------';
            launches.push({
                kind:     'inspected',
                coverage: KEYS_ONLY,
                stdout:   ' 2 pass\n 1 fail\n',
                stderr:   ['# Unhandled error between tests', rule, 'error: Stryker was here', '      at <anonymous> (Stryker was here:1:16)', rule].join('\n'),
            });

            const result = await dryRunIn('off');

            const message = (result as { errorMessage: string }).errorMessage;
            expect(result.status).toBe(DryRunStatus.Error);
            expect(message).toContain('  Unhandled error block 1 of 1:\n    error: Stryker was here\n          at <anonymous> (Stryker was here:1:16). Completing this dry run');
            expect(message).not.toContain('Stack frames point at');
        });

        it('off: a worker ignores an abort marker, and a registry\'s watch list and timeout correction, of an earlier campaign', async () => {
            // An earlier perTest campaign in the same run directory, with a watch list and a correction.
            scanReturns(scanResult('dynamic', [], [], ['r']));
            launches.push({ kind: 'discovery', record: { observed: [seen(A, 'later')] }, ms: 2000 }, { kind: 'inspected', ms: 1000 });
            await dryRun(await runner());
            expect(registry()).toMatchObject({ timeoutCorrectionMs: 2030 });
            expect((registry()!.campaign as { watchList: string[] }).watchList).not.toEqual([]);
            mockReadFile.mockImplementation(((file: string) => (file === REGISTRY ? Promise.resolve(written.get(`${REGISTRY}.tmp`)!) : Promise.reject(Object.assign(new Error('ENOENT'), { code: 'ENOENT' })))) as never);
            const markerSpy = spyOn(dryRunFiles, 'readAbortMarker').mockResolvedValue({ generation: 'g1', message: 'stopped: the witness' });
            spyOn(dryRunFiles, 'readRegistryCampaign').mockResolvedValue({ generation: 'g1', watchList: [C], watchListFile: 'watch-list-g1.json', handed: [], fingerprint: null });
            await expect(runner()).rejects.toThrow('stopped: the witness');
            markerSpy.mockClear();

            const off = await runner({ coverageAnalysis: 'off' });
            await off.mutantRun({ activeMutant: { id: '1' }, testFilter: [], timeout: 10_000, sandboxFileName: 'x' } as never);

            expect(markerSpy).not.toHaveBeenCalled();
            // Stryker's timeout less only the margin, max(750, 5%), and no watch list.
            expect(spawned().at(-1)!.timeout).toBe(9250);
            expect(spawned().at(-1)!.watchList).toBeUndefined();
        });

        it.each(['perTest', 'all', 'off'] as const)('%s: a green dry run that cannot replace an earlier registry is an Error naming both files and the cause', async (mode) => {
            const lstat = spyOn(fsPromises, 'lstat').mockResolvedValue({} as never);
            (privateTempDir.writePrivateFile as unknown as ReturnType<typeof mock>).mockImplementation((file: string) => (file.endsWith('registry.json.tmp') ? Promise.reject(new Error('ENOSPC')) : Promise.resolve()));
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected', coverage: mode === 'off' ? KEYS_ONLY : COVERAGE });

            const result = await dryRunIn(mode);

            const expected = `stryker-bun-runner: cannot write ${REGISTRY}.tmp (ENOSPC), so ${REGISTRY} still holds an earlier dry run's test names, `
              + 'test file selection, durations and coverage by test file. The mutant runs of the other workers would use them for this run, so the dry run stops here. No mutant was scored. '
              + `Make the run's temporary directory writable, or remove ${REGISTRY}.`;
            expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: expected });
            expect(lstat).toHaveBeenCalledWith(REGISTRY);
            expect(logger.error).toHaveBeenCalledWith('%s', expected);
        });

        it('a dry run with failing tests that cannot replace an earlier registry only warns, as earlier versions did', async () => {
            spyOn(fsPromises, 'lstat').mockResolvedValue({} as never);
            mockRename.mockRejectedValue(new Error('EXDEV'));
            scanReturns(scanResult('full', E));
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

            const result = await dryRunIn('perTest');

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logger.warn).toHaveBeenCalledWith('Failed to write dryRun registry file: %s', 'EXDEV');
        });

        it('a green dry run whose run directory cannot be resolved for the registry only warns when no watch list is at stake', async () => {
            let runDirGone = false;
            spyOn(privateTempDir, 'resolveRunTempDir').mockImplementation(() => (runDirGone ? Promise.reject(new Error('EACCES')) : Promise.resolve(RUN_DIR)));
            spyOn(coverageCollector, 'collectCoverage').mockImplementation(() => {
                runDirGone = true;
                return Promise.resolve(KEYS_ONLY);
            });
            launches.push({ kind: 'inspected' });

            const result = await dryRunIn('off');

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(logger.warn).toHaveBeenCalledWith('Failed to write dryRun registry file: %s', 'EACCES');
        });

        it('off: the campaign watches no file, takes nothing off the timeouts and records no per-file coverage', async () => {
            launches.push({ kind: 'inspected', ms: 400 });

            await dryRunIn('off');

            const stored = registry();
            expect(stored).toMatchObject({ timeoutCorrectionMs: 0, campaign: { watchList: [], watchListFile: null, fingerprint: null } });
            expect(stored?.mutantTestFiles).toBeUndefined();
        });

        it('off: bun.alwaysImport imports nothing either, \'all\' included', async () => {
            launches.push({ kind: 'inspected' });

            const result = await dryRunIn('off', { bun: { alwaysImport: 'all' } });

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(plans).toEqual([]);
            expect(spawned()[0].dryRunPlan).toBeUndefined();
            expect(logged('debug')).not.toContain('Dry run: %s, so the runner imports all of them before the tests, with no import scan');
        });

        it('off: a run with failing tests is returned as it is, for Stryker to report', async () => {
            launches.push({ kind: 'inspected', exitCode: 1, stdout: FAIL_OUT, tests: failingTests() });

            const result = await dryRunIn('off');

            expect(result.status === DryRunStatus.Complete && result.tests.map(test => test.status)).toEqual([TestStatus.Failed]);
            expect(registry()).not.toHaveProperty('campaign');
        });

        it('all: every mutant\'s hits, static and per test, summed into static, an empty perTest, and a mutant with no hit left out', async () => {
            launches.push({ kind: 'inspected', coverage: MIXED });

            const result = await dryRunIn('all');

            expect(result.status === DryRunStatus.Complete && result.mutantCoverage).toEqual({ 'static': { '1': 5, '2': 5 }, perTest: {} });
        });

        it('perTest: the same coverage is handed over per test', async () => {
            launches.push({ kind: 'inspected', coverage: MIXED });

            const result = await dryRunIn('perTest');

            expect(result.status === DryRunStatus.Complete && result.mutantCoverage).toEqual(MIXED);
        });

        it('all: the same import plan as perTest, and the same campaign: the files left out are watched, and per-file coverage orders the mutant runs', async () => {
            launches.push({ kind: 'inspected', coverage: MIXED });

            const result = await dryRunIn('all');

            expect(result.status).toBe(DryRunStatus.Complete);
            expect(scanSpy).toHaveBeenCalledTimes(1);
            expect(plans).toEqual([{ mode: 'publish', eager: [A], candidates: [B, C], recordFile: expect.stringContaining(path.join(RUN_DIR, 'dry-run-record-')), nonce: NONCE }]);
            expect(spawned()[0].coverageFile).toEqual(expect.stringMatching(/\/coverage-[^/]+\.json$/));
            expect(spawned()[0].coverageKeysOnly).toBe(false);
            const stored = registry();
            expect(stored).toMatchObject({ campaign: { watchList: [B, C] } });
            expect(stored?.mutantTestFiles).toEqual({ files: [ALPHA, BETA], mutants: { '1': [0], '2': [0, 1], '3': [1] } });
        });

        it('all: no coverage-bleed warning, since Stryker gets no per-test attribution for a bleed to get wrong', async () => {
            spyOn(coverageCollector, 'collectLateHits').mockResolvedValue(BLEED);
            launches.push({ kind: 'inspected', coverage: MIXED });

            await dryRunIn('all');

            expect(logged('warn').filter(line => line.startsWith('mutant coverage was recorded between tests'))).toEqual([]);
        });

        it('perTest: the coverage-bleed warning', async () => {
            spyOn(coverageCollector, 'collectLateHits').mockResolvedValue(BLEED);
            launches.push({ kind: 'inspected', coverage: MIXED });

            await dryRunIn('perTest');

            expect(logged('warn').filter(line => line.startsWith('mutant coverage was recorded between tests'))).toHaveLength(1);
        });
    });
});
