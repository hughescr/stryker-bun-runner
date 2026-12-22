/**
 * Unit tests for BunTestRunner's dry-run diagnostics and killedBy resolution helpers
 * (warnOnUnidentifiedDryRunFailure, checkCompletenessGate, emitCoverageBleedWarnings,
 * buildLocalTestFilterIndex, resolveKilledBy, dispose).
 *
 * These exercise the private helpers directly with synthetic inputs: the dryRun() pipeline
 * in front of them (checkDryRunProcessResult, the gate's own precondition) makes many of
 * their input combinations unreachable end-to-end, but each helper's contract is still
 * precise and worth pinning exactly (messages included, since they are the only place a
 * user learns why a dry run failed).
 */

import { format as formatLogCall } from 'node:util';
import type { StrykerOptions } from '@stryker-mutator/api/core';
import type { Logger } from '@stryker-mutator/api/logging';
import { DryRunStatus, TestStatus } from '@stryker-mutator/api/test-runner';
import { describe, it, expect, beforeEach, afterEach, mock, spyOn, jest } from 'bun:test';
import { BunTestRunner } from '../../src/bun-test-runner.js';
import type { DryRunCompletenessFacts } from '../../src/dry-run-completeness.js';
import type { InspectorCloseInfo } from '../../src/inspector/index.js';
import type { TestInfo } from '../../src/inspector/types.js';
import * as bunfigSanitizer from '../../src/utils/bunfig-sanitizer.js';

interface CloseInfoShape {
    code:                   number | undefined
    reason:                 string | undefined
    wasClean:               boolean | undefined
    msFromLastFrameToClose: number | undefined
}

/** The private surface under test. */
interface Internals {
    warnOnUnidentifiedDryRunFailure(
        result: { exitCode: number | null, stderr: string },
        parsed: { failed: number },
        tests:  readonly { status: TestStatus }[]
    ): void
    findCompletenessProblems(
        facts:         DryRunCompletenessFacts,
        summary:       { failed: number, errors: number },
        tests:         readonly { status: TestStatus }[],
        stderr:        string,
        eagerModules:  readonly string[],
        secrets?:      readonly string[]
    ): string[]
    completenessError(
        problems:              readonly string[],
        wasClosedUnexpectedly: boolean,
        closeInfo:             InspectorCloseInfo,
        outputLine:            string
    ): { status: DryRunStatus, errorMessage?: string }
    emitCoverageBleedWarnings(lateHits: { testId: string, mutantIds: string[] }[], counterKeyToTestName: Map<string, string>): void
    buildLocalTestFilterIndex(testFilter: string[]): { localRegistry: Set<string>, localBaseIndex: Map<string, string[]> }
    resolveKilledBy(raw: string[], localRegistry: Set<string>, localBaseIndex: Map<string, string[]>, mutantId: string): string[]
    warnLossyPatternAlternatives(filterIds: readonly string[], mutantId: string): void
    testNameIndex?:       Map<string, string>
    cachedTestNames?:     Set<string>
    baseNameIndex?:       Map<string, string[]>
    sanitizedBunfigPath?: string
}

const noCloseInfo = { code: undefined, reason: undefined, wasClean: undefined, msFromLastFrameToClose: undefined };

function asCloseInfo(info: CloseInfoShape): InspectorCloseInfo {
    return info;
}

describe('BunTestRunner diagnostics and killedBy resolution', () => {
    let mockLogger: Logger;
    let runner: BunTestRunner;
    let internals: Internals;

    /** Every call of one logger level, rendered the way a real logger would print it. */
    function rendered(fn: unknown): string[] {
        return (fn as ReturnType<typeof mock>).mock.calls.map(args => formatLogCall(...(args as [string, ...unknown[]])));
    }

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
        runner = new BunTestRunner(mockLogger, {} as unknown as StrykerOptions);
        internals = runner as unknown as Internals;
        // Drop the constructor's own "initialized" debug line so each test sees only what it triggers.
        (mockLogger.debug as ReturnType<typeof mock>).mockClear();
    });

    afterEach(() => {
        jest.restoreAllMocks();
    });

    describe('warnOnUnidentifiedDryRunFailure', () => {
        const passed = { status: TestStatus.Success };
        const failed = { status: TestStatus.Failed };

        it('warns with the exit code, failed count and the LAST 500 chars of stderr when no built test failed', () => {
            const stderr = `${'a'.repeat(100)}${'b'.repeat(500)}`;

            internals.warnOnUnidentifiedDryRunFailure({ exitCode: 1, stderr }, { failed: 2 }, [passed]);

            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(rendered(mockLogger.warn)[0]).toBe(
                'Bun exited with code 1 and its console output reported 2 failed test(s), '
                + 'but no failing test could be identified from inspector or console data. '
                + 'An unhandled error firing between tests (e.g. a rejected fire-and-forget '
                + `promise) is a likely cause. Last 500 chars of stderr:\n${'b'.repeat(500)}`
            );
        });

        it('renders a missing exit code (signal death) as "null"', () => {
            internals.warnOnUnidentifiedDryRunFailure({ exitCode: null, stderr: '' }, { failed: 1 }, []);

            expect(rendered(mockLogger.warn)[0]).toContain('Bun exited with code null and');
        });

        it('warns for a clean exit code when the console recap still counted failures (e.g. retried attempts)', () => {
            internals.warnOnUnidentifiedDryRunFailure({ exitCode: 0, stderr: '' }, { failed: 1 }, [passed]);

            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
        });

        it('does not warn when the console recap counted no failures', () => {
            internals.warnOnUnidentifiedDryRunFailure({ exitCode: 0, stderr: 'noise' }, { failed: 0 }, [passed]);

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });

        it('does not warn when a built test is Failed, even alongside passing tests', () => {
            internals.warnOnUnidentifiedDryRunFailure({ exitCode: 1, stderr: '' }, { failed: 1 }, [passed, failed, passed]);
            internals.warnOnUnidentifiedDryRunFailure({ exitCode: 1, stderr: '' }, { failed: 1 }, [failed]);

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('findCompletenessProblems and completenessError', () => {
        const OUTPUT_FILE_HINT = 'To save the full output of the bun test process when this happens, set the bun.dryRunOutputFile option to a file path in your Stryker configuration and run again.';
        const green: readonly { status: TestStatus }[] = [{ status: TestStatus.Success }];

        function hierarchy(statuses: TestInfo['status'][]): TestInfo[] {
            return statuses.map((status, i) => ({ id: i + 1, name: `t${i + 1}`, fullName: `t${i + 1}`, type: 'test' as const, status }));
        }

        /** n ids, all passing, in execution order. */
        function passing(n: number): { order: number[], tree: TestInfo[] } {
            const tree = hierarchy(Array.from({ length: n }, () => 'pass' as const));
            return { order: tree.map(t => t.id), tree };
        }

        function gate(opts: {
            order?:   number[]
            tree?:    TestInfo[]
            passed?:  number
            failed?:  number
            errors?:  number
            keys?:    { keyCount: number, unmatchedKeyCount: number }
            closed?:  boolean
            tests?:   readonly { status: TestStatus }[]
            close?:   CloseInfoShape
            stderr?:  string
            eager?:   string[]
            saved?:   string
            secrets?: string[]
            printed?: boolean
        }): { status: DryRunStatus, errorMessage?: string } | null {
            const problems = internals.findCompletenessProblems(
                {
                    executionOrder:        opts.order ?? [],
                    testHierarchy:         opts.tree ?? [],
                    summary:               { passed: opts.passed ?? 0, skipped: 0, todo: 0, printed: opts.printed ?? true },
                    coverageKeys:          opts.keys,
                    coveredTestIds:        [],
                    resultTestIds:         [],
                    duplicateFoundIdCount: 0,
                },
                { failed: opts.failed ?? 0, errors: opts.errors ?? 0 },
                opts.tests ?? green,
                opts.stderr ?? '',
                opts.eager ?? [],
                opts.secrets
            );
            return problems.length === 0
                ? null
                : internals.completenessError(problems, opts.closed ?? false, asCloseInfo(opts.close ?? noCloseInfo), opts.saved ?? OUTPUT_FILE_HINT);
        }

        const PREFIX = 'stryker-bun-runner: dry run data-completeness check failed — ';
        const SUFFIX = '. Completing this dry run would hand Stryker test results or coverage that are silently '
          + 'missing or credited to the wrong tests, so it is reported as an error instead, and the test registry has NOT '
          + 'been persisted. If a cause named above is in your test suite, fix it there; otherwise re-run the dry run, and '
          + 'if this recurs, please report it at https://github.com/hughescr/stryker-bun-runner/issues with this message, '
          + `your bun version and a debug log (logLevel: 'debug').\n${OUTPUT_FILE_HINT}`;

        it('says bun printed no summary, not that inspector events were lost, when a test left the process early', () => {
            const result = gate({ order: [1], tree: hierarchy([undefined]), printed: false, closed: true });

            expect(result?.status).toBe(DryRunStatus.Error);
            expect(result?.errorMessage).toContain('bun printed no test summary');
            expect(result?.errorMessage).toContain('process.exit');
            expect(result?.errorMessage).not.toContain('were lost');
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
        });

        it('reports the exact error message for a single lost test, and logs it through logger.error', () => {
            const { order, tree } = passing(9);

            const result = gate({ order, tree, passed: 10 });

            const expected = `${PREFIX}bun's summary counts 10 passing test(s), but the Bun inspector reported 9: `
              + `test events were lost or merged on the way from bun to the runner${SUFFIX}`;
            expect(result).toEqual({ status: DryRunStatus.Error, errorMessage: expected });
            expect(mockLogger.error).toHaveBeenCalledTimes(1);
            expect(mockLogger.error).toHaveBeenCalledWith('%s', expected);
        });

        it('reports a coverage-key count that differs from the test starts by one', () => {
            const { order, tree } = passing(10);

            expect(gate({ order, tree, passed: 10, keys: { keyCount: 11, unmatchedKeyCount: 0 } })?.errorMessage).toBe(
                `${PREFIX}the coverage preload recorded 11 per-test coverage key(s), one per test run (retries included), `
                + `but the Bun inspector reported 10 test start(s): per-test coverage would be credited to the wrong tests${SUFFIX}`
            );
        });

        // The stderr of the dry run measured in GitHub issue #3, trimmed: bun's two errors at the top, then the passing tests and the summary.
        const RULE = '-------------------------------';
        const ISSUE_3_STDERR = [
            'src/editor/edits.test.ts:',
            '--------------------- Bun Inspector ---------------------',
            'Listening:',
            '  ws://127.0.0.1:43979/bca814ce-5f53-48b0-8fe6-7446b61cd8f2',
            '--------------------- Bun Inspector ---------------------',
            '',
            '# Unhandled error between tests',
            RULE,
            '31158 |         throw Error("Target container is not a DOM element.");',
            '                      ^',
            'error: Target container is not a DOM element.',
            '      at <anonymous> (/work/webui/node_modules/react-dom/cjs/react-dom-client.development.js:31158:15)',
            '      at <anonymous> (/work/webui/src/main.tsx:206:98)',
            RULE,
            '',
            '# Unhandled error between tests',
            RULE,
            '6 | test(\'blocks are not an edit\', () => {',
            '    ^',
            'error: Cannot call test() after the test run has completed',
            '      at /work/webui/src/editor/edits.test.ts:6:1',
            RULE,
            '',
            'src/editor/fixture.test.ts:',
            '(pass) every block in the sample WXR is valid Gutenberg content [28.46ms]',
            '',
            ' 70 pass',
            ' 1 fail',
            ' 2 errors',
            'Ran 71 tests across 11 files.',
        ].join('\n');

        it('Signal C: without any "Unhandled error between tests" block, offers the unloadable-spec-file guess as one possibility, with the LAST 500 chars of stderr', () => {
            const { order, tree } = passing(10);

            const result = gate({ order, tree, failed: 3, passed: 10, stderr: `${'x'.repeat(100)}${'y'.repeat(500)}` });

            expect(result?.errorMessage).toBe(
                `${PREFIX}bun's console summary reported 3 failing test(s), but none of them could be `
                + 'attributed to an individual test — a whole spec file that fails to load (e.g. an unresolvable '
                + 'import) can produce this shape, but no "Unhandled error between tests" block was found in bun\'s stderr to say what happened. '
                + `Last 500 chars of stderr:\n${'y'.repeat(500)}${SUFFIX}`
            );
        });

        it('Signal C fallback: removes nothing but colour codes and addresses from the stderr tail when it is given no tokens', () => {
            const { order, tree } = passing(10);

            const result = gate({ order, tree, failed: 1, passed: 10, stderr: 'Stryker was here' });

            expect(result?.errorMessage).toContain('Last 500 chars of stderr:\nStryker was here. Completing this dry run');
        });

        it('Signal C fallback: redacts inspector addresses, the debug.bun.sh link, colour codes and the run\'s tokens from the stderr tail', () => {
            const { order, tree } = passing(10);
            const esc = String.fromCodePoint(27);
            const stderr = [
                `Listening: ${esc}[38:2::255:0:0mws://127.0.0.1:43979/bca814ce-5f53-48b0-8fe6-7446b61cd8f2${esc}[0m`,
                'Inspect in browser: https://debug.bun.sh/#127.0.0.1:43979/bca814ce-5f53-48b0-8fe6-7446b61cd8f2',
                `${esc}[31merror${esc}[0m: bad token sync-secret-42`,
            ].join('\n');

            const result = gate({ order, tree, failed: 1, passed: 10, stderr, secrets: ['sync-secret-42'] });

            expect(result?.errorMessage).toContain(
                'Last 500 chars of stderr:\n'
                + 'Listening: ws://127.0.0.1:43979/[redacted]\n'
                + 'Inspect in browser: https://debug.bun.sh/#[redacted]\n'
                + `error: bad token [redacted]${SUFFIX}`
            );
        });

        it('redacts the run\'s tokens from the unhandled-error blocks it shows', () => {
            const { order, tree } = passing(10);
            const stderr = ['# Unhandled error between tests', RULE, 'error: token sync-secret-42 rejected', RULE].join('\n');

            expect(gate({ order, tree, failed: 1, passed: 10, stderr, secrets: ['sync-secret-42'] })?.errorMessage).toContain('    error: token [redacted] rejected');
        });

        it('ends the message with the line about the saved output, on a line of its own, for every reason the gate can fail on', () => {
            const { order, tree } = passing(9);
            const saved = 'Full output of the bun test process was saved to /tmp/stryker-bun-runner-logs-501/dry-run-x.log.';

            const dataLoss = gate({ order, tree, passed: 10, saved });
            const unattributed = gate({ order, tree: passing(10).tree, failed: 2, passed: 10, stderr: 'boom', saved });
            const noSummary = gate({ order: [1], tree: hierarchy([undefined]), printed: false, saved });

            for(const result of [dataLoss, unattributed, noSummary]) {
                expect(result?.errorMessage?.endsWith(`(logLevel: 'debug').\n${saved}`)).toBe(true);
                expect(result?.errorMessage?.split('\n').at(-1)).toBe(saved);
            }
            expect(mockLogger.error).toHaveBeenCalledWith('%s', dataLoss?.errorMessage);
        });

        it('says in one line that the output could not be saved, when that is what the line says', () => {
            const { order, tree } = passing(9);
            const saved = 'Full output of the bun test process could not be saved: EACCES: permission denied, mkdir \'/x\'.';

            const reason = 'bun\'s summary counts 10 passing test(s), but the Bun inspector reported 9: test events were lost or merged on the way from bun to the runner';
            expect(gate({ order, tree, passed: 10, saved })?.errorMessage).toBe(`${PREFIX}${reason}${SUFFIX.replace(OUTPUT_FILE_HINT, saved)}`);
        });

        it('ends with the hint about the bun.dryRunOutputFile option, in one line, when no output file is configured', () => {
            const { order, tree } = passing(9);

            const message = gate({ order, tree, passed: 10 })?.errorMessage ?? '';

            expect(message.split('\n').at(-1)).toBe(OUTPUT_FILE_HINT);
            expect(message.split('\n')).toHaveLength(2);
        });

        describe('finds the reasons once, and finds none unless the gate fails the run (item 3)', () => {
            const facts = (extra: Partial<DryRunCompletenessFacts> = {}): DryRunCompletenessFacts => ({
                executionOrder:        [1, 2],
                testHierarchy:         hierarchy(['pass', 'pass']),
                summary:               { passed: 2, skipped: 0, todo: 0, printed: true },
                coverageKeys:          undefined,
                coveredTestIds:        [],
                resultTestIds:         [],
                duplicateFoundIdCount: 0,
                ...extra,
            });
            const failedTest: readonly { status: TestStatus }[] = [{ status: TestStatus.Failed }, { status: TestStatus.Success }];

            it('finds none for a healthy run', () => {
                expect(internals.findCompletenessProblems(facts(), { failed: 0, errors: 0 }, green, 'noise', [])).toEqual([]);
            });

            it('finds none when a built test failed, whatever else disagrees (data loss, bun counted failures, no summary)', () => {
                expect(internals.findCompletenessProblems(facts({ summary: { passed: 9, skipped: 0, todo: 0, printed: true } }), { failed: 0, errors: 0 }, failedTest, '', [])).toEqual([]);
                expect(internals.findCompletenessProblems(facts(), { failed: 3, errors: 0 }, failedTest, '', [])).toEqual([]);
                expect(internals.findCompletenessProblems(facts({ summary: { passed: 0, skipped: 0, todo: 0, printed: false } }), { failed: 0, errors: 0 }, failedTest, '', [])).toEqual([]);
            });

            it('finds the data loss, the failures bun counted that nothing accounts for, and a missing summary, each when it alone is the problem', () => {
                expect(internals.findCompletenessProblems(facts({ summary: { passed: 3, skipped: 0, todo: 0, printed: true } }), { failed: 0, errors: 0 }, green, '', [])).toEqual([
                    'bun\'s summary counts 3 passing test(s), but the Bun inspector reported 2: test events were lost or merged on the way from bun to the runner',
                ]);
                expect(internals.findCompletenessProblems(facts(), { failed: 1, errors: 0 }, green, 'boom', [])).toHaveLength(1);
                expect(internals.findCompletenessProblems(facts({ summary: { passed: 0, skipped: 0, todo: 0, printed: false } }), { failed: 0, errors: 0 }, green, '', [])).toEqual([
                    expect.stringContaining('bun printed no test summary') as unknown as string,
                ]);
            });

            it('only finds the reasons, and logs and builds the message separately, once, from those reasons', () => {
                const problems = internals.findCompletenessProblems(facts({ summary: { passed: 3, skipped: 0, todo: 0, printed: true } }), { failed: 0, errors: 0 }, green, '', []);
                expect(mockLogger.error).not.toHaveBeenCalled();

                internals.completenessError(problems, false, asCloseInfo(noCloseInfo), OUTPUT_FILE_HINT);

                expect(mockLogger.error).toHaveBeenCalledTimes(1);
            });
        });

        describe('never lets punctuation pile up where the reasons are joined (item 8)', () => {
            const advice = 'exclude it from \'mutate\' (add a \'!<path>\' glob) and re-run.';
            const reasons = [
                `bun's summary counts 10 passing test(s), but the Bun inspector reported 9: test events were lost or merged on the way from bun to the runner`,
                `bun's console summary reported 1 failing test(s), but none of them could be attributed to an individual test. Stack frames point at /m/a.ts (block 1). ${advice}`,
                'a reason that ends in an ellipsis [... 5 more]',
                'a reason that ends in a full stop.',
            ];

            it('has no ".;" and no ".." (an ellipsis excepted) in any ordered combination of reasons, with or without the close context', () => {
                const combos: string[][] = [[]];
                for(const reason of reasons) {
                    combos.push(...combos.map(combo => [...combo, reason]));
                }
                const nonEmpty = combos.filter(combo => combo.length > 0);
                expect(nonEmpty).toHaveLength(15);

                for(const combo of nonEmpty) {
                    for(const closed of [false, true]) {
                        const message = internals.completenessError(combo, closed, asCloseInfo(noCloseInfo), OUTPUT_FILE_HINT).errorMessage ?? '';

                        expect(message).not.toContain('.;');
                        expect(message).not.toMatch(/(?<!\.)\.\.(?!\.)/);
                        expect(message).not.toContain('. .');
                        expect(message).toContain(' Completing this dry run would hand Stryker');
                    }
                }
            });

            it('writes the full stop after a reason once, and keeps the separator between reasons', () => {
                const [first, second] = [reasons[1] ?? '', reasons[0] ?? ''];

                const message = internals.completenessError([first, second], true, asCloseInfo(noCloseInfo), OUTPUT_FILE_HINT).errorMessage ?? '';

                expect(message).toContain('re-run; bun\'s summary counts 10 passing test(s)');
                expect(message).toContain('the way from bun to the runner; the inspector WebSocket also closed unexpectedly');
                expect(message).toContain('listed only as context. Completing this dry run');
            });
        });

        it('takes a closing full stop off every reason but the last, and leaves the last one whole when it ends in an ellipsis', () => {
            const message = internals.completenessError(['the first ends here.', 'the last ends in an ellipsis...'], false, asCloseInfo(noCloseInfo), OUTPUT_FILE_HINT).errorMessage ?? '';

            expect(message).toContain('check failed — the first ends here; the last ends in an ellipsis... Completing this dry run');
        });

        it('lets a late-call error that ends the message with a full stop be followed by the advice with a single one', () => {
            const { order, tree } = passing(10);
            const stderr = ['# Unhandled error between tests', RULE, 'error: boom', '      at /work/webui/src/main.tsx:1:1', RULE].join('\n');

            const message = gate({ order, tree, failed: 1, passed: 10, stderr, eager: ['/work/webui/src/main.tsx'], closed: true })?.errorMessage ?? '';

            expect(message).toContain('and re-run; the inspector WebSocket also closed unexpectedly');
        });

        it('does not double the full stop when the last reason ends with one', () => {
            const { order, tree } = passing(10);
            const stderr = ['# Unhandled error between tests', RULE, 'error: boom', '      at /work/webui/src/main.tsx:1:1', RULE].join('\n');

            const message = gate({ order, tree, failed: 1, passed: 10, stderr, eager: ['/work/webui/src/main.tsx'] })?.errorMessage ?? '';

            expect(message).toContain(`exclude it from 'mutate' (add a '!<path>' glob) and re-run. Completing this dry run would hand Stryker`);
            expect(message).not.toContain('..');
        });

        it('Signal C: shows bun\'s "Unhandled error between tests" blocks instead of the stderr tail, naming the test file and the eager module, with the mutate remedy', () => {
            const { order, tree } = passing(10);

            const result = gate({ order, tree, failed: 1, passed: 10, stderr: ISSUE_3_STDERR, eager: ['/work/webui/src/i18n/index.ts', '/work/webui/src/main.tsx'] });

            expect(result?.errorMessage).toBe(
                `${PREFIX}bun's console summary reported 1 failing test(s), but none of them could be attributed to an individual test. `
                + 'bun\'s stderr holds 2 "Unhandled error between tests" block(s), errors raised outside any individual test:\n'
                + '  Unhandled error block 1 of 2:\n'
                + '    31158 |         throw Error("Target container is not a DOM element.");\n'
                + '                          ^\n'
                + '    error: Target container is not a DOM element.\n'
                + '          at <anonymous> (/work/webui/node_modules/react-dom/cjs/react-dom-client.development.js:31158:15)\n'
                + '          at <anonymous> (/work/webui/src/main.tsx:206:98)\n'
                + '  Unhandled error block 2 of 2:\n'
                + '    6 | test(\'blocks are not an edit\', () => {\n'
                + '        ^\n'
                + '    error: Cannot call test() after the test run has completed\n'
                + '          at /work/webui/src/editor/edits.test.ts:6:1\n'
                + 'bun reported `Cannot call test() after the test run has completed` for test file /work/webui/src/editor/edits.test.ts (block 2). '
                + 'bun had already ended that file\'s run when the call was made, so tests registered from that point were not run. '
                + 'An error raised outside any test, such as those in the blocks shown, is what makes bun end a run early.\n'
                + 'Stack frames point at /work/webui/src/main.tsx (block 1). '
                + 'The module(s) named here are in the list of files this run\'s coverage preload imports before any test runs: '
                + 'files matched by your Stryker \'mutate\' globs that the tests load or name in import() or require(), and any that bun.alwaysImport keeps. '
                + 'If no test needs one of them imported first (typically an entry point with top-level side effects), take it out of bun.alwaysImport, '
                + `remove the import() or require() of it that never runs, or exclude it from 'mutate' (add a '!<path>' glob) and re-run${SUFFIX}`
            );
        });

        it('Signal C: fails a run whose only trace of an error outside any test is the error count, and shows its block', () => {
            const { order, tree } = passing(10);
            const stderr = ['# Unhandled error between tests', RULE, 'error: boom', '      at /work/webui/src/main.tsx:1:1', RULE].join('\n');

            const message = gate({ order, tree, errors: 1, passed: 10, stderr, eager: ['/work/webui/src/main.tsx'] })?.errorMessage ?? '';

            expect(message).toStartWith(`${PREFIX}bun's console summary reported 1 error(s) raised outside any test. bun's stderr holds 1 "Unhandled error between tests" block(s)`);
            expect(message).toContain('Stack frames point at /work/webui/src/main.tsx (block 1). ');
            expect(message).not.toContain('failing test(s)');
        });

        it('Signal C: with blocks but no eager module among their frames, shows the blocks and claims no module', () => {
            const { order, tree } = passing(10);

            const message = gate({ order, tree, failed: 1, passed: 10, stderr: ISSUE_3_STDERR, eager: ['/work/webui/src/other.ts'] })?.errorMessage ?? '';

            expect(message).toContain('bun\'s stderr holds 2 "Unhandled error between tests" block(s)');
            expect(message).toContain('bun had already ended that file\'s run when the call was made');
            expect(message).not.toContain('likely cause');
            expect(message).not.toContain('Stryker \'mutate\' globs');
            expect(message).not.toContain('Last 500 chars of stderr');
            expect(message).not.toContain('a whole spec file that fails to load');
        });

        it('joins the data-loss problems, then the unattributable failures, then the close context, with "; "', () => {
            const { order, tree } = passing(10);

            const result = gate({ order, tree, passed: 70, failed: 30, keys: { keyCount: 10, unmatchedKeyCount: 2 }, closed: true, stderr: 'boom' });

            expect(result?.errorMessage).toBe(
                `${PREFIX}bun's summary counts 70 passing test(s), but the Bun inspector reported 10: test events were lost or merged on the way from bun to the runner; `
                + '2 of 10 per-test coverage key(s) matched no test the inspector reported, so their coverage would be dropped; '
                + 'bun\'s console summary reported 30 failing test(s), but none of them could be attributed to an individual test — '
                + 'a whole spec file that fails to load (e.g. an unresolvable import) can produce this shape, '
                + 'but no "Unhandled error between tests" block was found in bun\'s stderr to say what happened. Last 500 chars of stderr:\nboom; '
                + `the inspector WebSocket also closed unexpectedly (close code/reason not captured), which is routine on its own and listed only as context${SUFFIX}`
            );
        });

        it('does not evaluate at all when a built test already Failed', () => {
            const { order, tree } = passing(10);

            expect(gate({ order, tree, passed: 100, failed: 5, keys: { keyCount: 0, unmatchedKeyCount: 50 }, tests: [{ status: TestStatus.Failed }] })).toBeNull();
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        it('evaluates when no built test Failed, even if some were skipped', () => {
            const { order, tree } = passing(10);

            expect(gate({ order, tree, passed: 9, tests: [{ status: TestStatus.Skipped }, { status: TestStatus.Success }] })?.status).toBe(DryRunStatus.Error);
        });

        it('returns null for a healthy run and an unexpected close alone is never a trigger', () => {
            const { order, tree } = passing(10);

            expect(gate({ order, tree, passed: 10, keys: { keyCount: 10, unmatchedKeyCount: 0 }, closed: true, close: { code: 1006, reason: 'x', wasClean: false, msFromLastFrameToClose: 5 } })).toBeNull();
            expect(mockLogger.error).not.toHaveBeenCalled();
        });

        describe('unexpected-close context', () => {
            const fired = (extra: Parameters<typeof gate>[0]): string => {
                const { order, tree } = passing(10);
                return gate({ order, tree, passed: 9, closed: true, ...extra })?.errorMessage ?? '';
            };
            const closedDetail = (detail: string): string =>
                `; the inspector WebSocket also closed unexpectedly (${detail}), which is routine on its own and listed only as context`;

            it('says the close code/reason were not captured when the close event carried no code', () => {
                expect(fired({ close: noCloseInfo })).toContain(closedDetail('close code/reason not captured'));
            });

            it('names the captured code, reason, cleanliness and timing', () => {
                const message = fired({ close: { code: 1006, reason: 'abnormal', wasClean: false, msFromLastFrameToClose: 12 } });

                expect(message).toContain(closedDetail('close code=1006 reason="abnormal" wasClean=false, 12ms after the last received frame'));
            });

            it('treats a genuinely captured code of 0 as captured, and an absent reason as the empty string', () => {
                const message = fired({ close: { code: 0, reason: undefined, wasClean: true, msFromLastFrameToClose: 0 } });

                expect(message).toContain(closedDetail('close code=0 reason="" wasClean=true, 0ms after the last received frame'));
            });

            it('is omitted when the socket did not close unexpectedly', () => {
                expect(fired({ closed: false })).not.toContain('closed unexpectedly');
            });
        });
    });

    describe('emitCoverageBleedWarnings', () => {
        const hit = (n: number): { testId: string, mutantIds: string[] } => ({ testId: `file@@test-${n}`, mutantIds: ['1', '2'] });

        it('lists each late hit with the resolved test name and mutant ids', () => {
            internals.emitCoverageBleedWarnings([hit(1)], new Map([['file@@test-1', 'Suite > my test']]));

            expect(rendered(mockLogger.warn)).toEqual([
                'mutant coverage was recorded between tests, after \'Suite > my test\' completed — likely fire-and-forget async work '
                + 'leaking past the test boundary (or beforeAll/fixture code running between tests); attribution for 2 '
                + 'mutant(s) may be wrong (mutant IDs: 1, 2)',
            ]);
        });

        it('emits no suppression line when the hits exactly fill the cap', () => {
            const hits = Array.from({ length: 25 }, (_, i) => hit(i));

            internals.emitCoverageBleedWarnings(hits, new Map());

            expect(mockLogger.warn).toHaveBeenCalledTimes(25);
            expect(rendered(mockLogger.warn).some(m => m.includes('suppressed'))).toBe(false);
        });

        it('caps individual warnings at 25 and summarises the rest', () => {
            const hits = Array.from({ length: 28 }, (_, i) => hit(i));

            internals.emitCoverageBleedWarnings(hits, new Map());

            expect(mockLogger.warn).toHaveBeenCalledTimes(26);
            expect(rendered(mockLogger.warn)[25]).toBe('...and 3 more coverage-bleed warning(s) suppressed');
        });

        it('logs nothing for no late hits', () => {
            internals.emitCoverageBleedWarnings([], new Map());

            expect(mockLogger.warn).not.toHaveBeenCalled();
        });
    });

    describe('buildLocalTestFilterIndex', () => {
        it('indexes base names to every suffixed id and gives each suffixed id an identity entry', () => {
            const { localRegistry, localBaseIndex } = internals.buildLocalTestFilterIndex(['a [1]', 'a [2]', 'b']);

            expect([...localRegistry]).toEqual(['a [1]', 'a [2]', 'b']);
            expect(localBaseIndex.get('a')).toEqual(['a [1]', 'a [2]']);
            expect(localBaseIndex.get('a [1]')).toEqual(['a [1]']);
            expect(localBaseIndex.get('a [2]')).toEqual(['a [2]']);
            expect(localBaseIndex.get('b')).toEqual(['b']);
            expect(localBaseIndex.size).toBe(4);
        });

        it('keeps the unsuffixed id AND its suffixed siblings under the base name, whatever the order', () => {
            const suffixedFirst = internals.buildLocalTestFilterIndex(['x [1]', 'x']).localBaseIndex;
            const plainFirst = internals.buildLocalTestFilterIndex(['x', 'x [1]']).localBaseIndex;

            expect(suffixedFirst.get('x')).toEqual(['x [1]', 'x']);
            expect(plainFirst.get('x')).toEqual(['x', 'x [1]']);
            expect(plainFirst.get('x [1]')).toEqual(['x [1]']);
        });
    });

    describe('resolveKilledBy', () => {
        function resolve(raw: string[], filter: string[]): string[] {
            const { localRegistry, localBaseIndex } = internals.buildLocalTestFilterIndex(filter);
            return internals.resolveKilledBy(raw, localRegistry, localBaseIndex, 'm1');
        }

        it('an exact registry id resolves to exactly itself, not to its suffixed siblings', () => {
            expect(resolve(['x'], ['x', 'x [1]'])).toEqual(['x']);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a base name expands to every local registry id, and says so', () => {
            expect(resolve(['x'], ['x [1]', 'x [2]'])).toEqual(['x [1]', 'x [2]']);

            expect(mockLogger.debug).toHaveBeenCalledTimes(1);
            expect(rendered(mockLogger.debug)[0]).toBe('Expanded killedBy base name "x" → 2 local registry IDs for mutant m1');
        });

        it('an exact name known only to the instance registry resolves to exactly itself', () => {
            internals.cachedTestNames = new Set(['y']);
            internals.baseNameIndex = new Map([['y', ['y', 'y [1]']]]);

            expect(resolve(['y'], ['other'])).toEqual(['y']);
            expect(mockLogger.debug).not.toHaveBeenCalled();
        });

        it('a base name known only to the instance registry expands, and says so', () => {
            internals.cachedTestNames = new Set(['z [1]', 'z [2]']);
            internals.baseNameIndex = new Map([['z', ['z [1]', 'z [2]']]]);

            expect(resolve(['z'], ['other'])).toEqual(['z [1]', 'z [2]']);

            expect(rendered(mockLogger.debug)).toEqual(['Expanded killedBy base name "z" → 2 instance registry IDs for mutant m1']);
        });

        it('drops names no registry knows, with one warning', () => {
            expect(resolve(['ghost'], ['other'])).toEqual([]);

            expect(mockLogger.warn).toHaveBeenCalledTimes(1);
            expect(rendered(mockLogger.warn)[0]).toContain('ghost');
        });

        const unresolvedWarning = (count: number, sample: string): string => `Mutant m1: ${count} failed test name(s) could not be resolved to dry-run test ids `
          + `and will not be recorded in killedBy — this mutant's Killed verdict will not be reusable from the incremental cache: ${sample}`;

        it('names every unresolved test, comma-separated and without an ellipsis, when there are at most five', () => {
            expect(resolve(['g1', 'g2', 'g3', 'g4', 'g5'], ['other'])).toEqual([]);

            expect(rendered(mockLogger.warn)).toEqual([unresolvedWarning(5, 'g1, g2, g3, g4, g5')]);
        });

        it('names only the first five unresolved tests, then an ellipsis, when there are more', () => {
            expect(resolve(['g1', 'g2', 'g3', 'g4', 'g5', 'g6'], ['other'])).toEqual([]);

            expect(rendered(mockLogger.warn)).toEqual([unresolvedWarning(6, 'g1, g2, g3, g4, g5, …')]);
        });
    });

    describe('warnLossyPatternAlternatives', () => {
        const registryMissWarning = (missing: number, total: number, sample: string): string => `Mutant m2: ${missing} of ${total} testFilter ids missing from exact-name registry `
          + `(lossy fallback; " > " titles among them may be silently dropped): ${sample}`;

        beforeEach(() => {
            internals.testNameIndex = new Map([['present', 'present']]);
        });

        it('names one missing id exactly, without an ellipsis', () => {
            internals.warnLossyPatternAlternatives(['present', 'a'], 'm2');

            expect(rendered(mockLogger.warn)).toEqual([registryMissWarning(1, 2, 'a')]);
        });

        it('names all missing ids, comma-separated and without an ellipsis, when there are exactly five', () => {
            internals.warnLossyPatternAlternatives(['a', 'b', 'present', 'c', 'd', 'e'], 'm2');

            expect(rendered(mockLogger.warn)).toEqual([registryMissWarning(5, 6, 'a, b, c, d, e')]);
        });

        it('names only the first five missing ids, then an ellipsis, when there are more', () => {
            internals.warnLossyPatternAlternatives(['a', 'b', 'c', 'present', 'd', 'e', 'f'], 'm2');

            expect(rendered(mockLogger.warn)).toEqual([registryMissWarning(6, 7, 'a, b, c, d, e, …')]);
        });
    });

    describe('dispose', () => {
        it('cleans up the sanitized bunfig and says so', async () => {
            const cleanup = spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig').mockResolvedValue(undefined);
            internals.sanitizedBunfigPath = '/tmp/sanitized-bunfig.toml';

            await runner.dispose();

            expect(cleanup).toHaveBeenCalledTimes(1);
            expect(cleanup).toHaveBeenCalledWith('/tmp/sanitized-bunfig.toml');
            expect(rendered(mockLogger.debug)).toContain('Cleaning up sanitized bunfig: /tmp/sanitized-bunfig.toml');
        });

        it('does not touch the sanitizer when no sanitized bunfig exists', async () => {
            const cleanup = spyOn(bunfigSanitizer, 'cleanupSanitizedBunfig').mockResolvedValue(undefined);

            await runner.dispose();

            expect(cleanup).not.toHaveBeenCalled();
        });
    });
});
