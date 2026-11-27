/**
 * Unit tests for process-runner
 * Tests the Bun process spawning and management utilities
 */

import type { ChildProcess } from 'node:child_process';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, mock, jest, spyOn } from 'bun:test';
import { COVERAGE_KEYS_ONLY_ENV, DRY_RUN_PLAN_ENV, LIFELINE_FD_ENV, WATCH_LIST_ENV } from '../../src/coverage/preload-logic.js';
import { runBunTests, readSpawnDepth, killAllLiveChildren, ensureSignalCleanup, removeSignalCleanup, stripAnsi, SPAWN_DEPTH_ENV, DEFAULT_MAX_SPAWN_DEPTH } from '../../src/process-runner.js';
import * as processRss from '../../src/utils/process-rss.js';
import { PROJECT_DIR_ENV } from '../../src/utils/project-dir.js';
import { mockSpawn, resetChildProcessMocks, mockKillProcessGroup, resetProcessGroupMocks } from '../test-preload.js';

/**
 * Extended mock interface for ChildProcess with handler storage
 * Used to capture event handlers during mocking for later invocation in tests
 */
interface MockChildProcess extends Partial<ChildProcess> {
    stdoutHandler?: (data: Buffer) => void
    stderrHandler?: (data: Buffer) => void
    exitHandler?:   (code: number | null) => void
    closeHandler?:  (code: number | null, signal?: NodeJS.Signals | null) => void
    errorHandler?:  (error: Error) => void
}

const CLEANUP_SIGNAL_NAMES: NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

describe('runBunTests', () => {
    let mockChildProcess: MockChildProcess;
    let ambientSpawnDepth: string | undefined;

    beforeEach(() => {
        // These tests drive runBunTests directly with a mocked spawn, so they must
        // be independent of the depth this process happens to be running at. That
        // matters concretely: when this suite runs under Stryker it is itself a
        // depth-1 `bun test` child, and every spawn assertion below would hit the
        // recursion ceiling instead of the mock. Tests that care about depth set
        // it explicitly via withSpawnDepth().
        ambientSpawnDepth = process.env[SPAWN_DEPTH_ENV];
        delete process.env[SPAWN_DEPTH_ENV];

        // Create a mock child process
        /* eslint-disable @typescript-eslint/no-explicit-any -- mock child process with any-typed properties */
        mockChildProcess = {
            stdout: {
                on: mock((event: string, handler: (data: Buffer) => void) => {
                    // Store handler for later invocation
                    if(event === 'data') {
                        mockChildProcess.stdoutHandler = handler;
                    }
                }),
            } as any,
            stderr: {
                on: mock((event: string, handler: (data: Buffer) => void) => {
                    // Store handler for later invocation
                    if(event === 'data') {
                        mockChildProcess.stderrHandler = handler;
                    }
                }),
            } as any,
            on: mock((event: string, handler: (...args: any[]) => void) => {
                // Store handlers for later invocation
                switch(event) {
                    case 'close':
                    {
                        mockChildProcess.closeHandler = handler;
                        break;
                    }
                    case 'exit':
                    {
                        mockChildProcess.exitHandler = handler;
                        break;
                    }
                    case 'error':
                    {
                        mockChildProcess.errorHandler = handler;
                        break;
                    }
                }
                return mockChildProcess as ChildProcess;
            }) as any,
            kill: mock(() => true),
            pid:  12_345,
        };
        /* eslint-enable @typescript-eslint/no-explicit-any -- re-enable after mock setup */

        // Configure preload mock spawn to return our mock child process
        mockSpawn.mockImplementation(() => mockChildProcess as ChildProcess);
    });

    afterEach(() => {
        // Undo everything this test set up, so no later test inherits it.
        if(ambientSpawnDepth === undefined) {
            delete process.env[SPAWN_DEPTH_ENV];
        } else {
            process.env[SPAWN_DEPTH_ENV] = ambientSpawnDepth;
        }
        // A mock child the test never closed is still tracked: forget it (the group
        // signal goes to the inert mock), and drop the signal listeners the spawn attached.
        killAllLiveChildren();
        removeSignalCleanup();
        resetChildProcessMocks();
        resetProcessGroupMocks();
        jest.useRealTimers();
    });

    describe('successful test runs', () => {
        it('should spawn bun test with correct arguments', async () => {
            // Start the async operation
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Wait a tick for spawn to be called
            await Promise.resolve();

            // Simulate successful test run
            mockChildProcess.stdoutHandler?.(Buffer.from('test output'));
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(mockSpawn).toHaveBeenCalledWith(
                'bun',
                ['test'],
                expect.objectContaining({
                    stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
                })
            );
            expect(result.exitCode).toBe(0);
            expect(result.timedOut).toBe(false);
        });

        it('reports the executable and the arguments it is about to spawn, before spawning, and nothing else', async () => {
            const spawnedWith: (readonly string[])[] = [];
            let spawnCallsWhenReported = -1;
            const resultPromise = runBunTests({
                bunPath:       '/opt/bun',
                timeout:       5000,
                bail:          true,
                bunArgs:       ['--smol'],
                testFiles:     ['/p/a.test.ts'],
                syncToken:     'secret-token',
                hitLimitToken: 'secret-hit-token',
                onSpawn:       (command) => {
                    spawnCallsWhenReported = mockSpawn.mock.calls.length;
                    spawnedWith.push(command);
                },
            });
            await Promise.resolve();
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(spawnedWith).toEqual([['/opt/bun', 'test', '--bail', '--smol', '/p/a.test.ts']]);
            expect(spawnCallsWhenReported).toBe(0);
            expect(JSON.stringify(spawnedWith)).not.toContain('secret');
        });

        it('does not hand the child the directory Stryker was started in: a run nested in it records its own', async () => {
            const before = process.env[PROJECT_DIR_ENV];
            process.env[PROJECT_DIR_ENV] = '/the/project';
            try {
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
                await Promise.resolve();
                mockChildProcess.closeHandler?.(0);
                await resultPromise;
            } finally {
                if(before === undefined) {
                    delete process.env[PROJECT_DIR_ENV];
                } else {
                    // eslint-disable-next-line require-atomic-updates -- puts back the value this one test replaced
                    process.env[PROJECT_DIR_ENV] = before;
                }
            }

            const spawnEnv = mockSpawn.mock.calls[0]?.[2] as { env: Record<string, string | undefined> };
            expect(PROJECT_DIR_ENV in spawnEnv.env).toBe(false);
        });

        it('spawns the child and returns its result as usual when the onSpawn callback throws', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                onSpawn: () => {
                    throw new Error('diagnostics must not change how a run behaves');
                },
            });
            await Promise.resolve();
            mockChildProcess.stdoutHandler?.(Buffer.from('out'));
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(mockSpawn).toHaveBeenCalledTimes(1);
            expect(result).toEqual(expect.objectContaining({ exitCode: 0, stdout: 'out', timedOut: false }));
        });

        it('should collect stdout output', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Simulate test output
            mockChildProcess.stdoutHandler?.(Buffer.from('line 1\n'));
            mockChildProcess.stdoutHandler?.(Buffer.from('line 2\n'));
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(result.stdout).toBe('line 1\nline 2\n');
            expect(result.stderr).toBe('');
        });

        it('should collect stderr output', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Simulate error output
            mockChildProcess.stderrHandler?.(Buffer.from('warning: test warning\n'));
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(result.stderr).toBe('warning: test warning\n');
        });

        it('should collect both stdout and stderr', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Simulate mixed output
            mockChildProcess.stdoutHandler?.(Buffer.from('stdout line\n'));
            mockChildProcess.stderrHandler?.(Buffer.from('stderr line\n'));
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(result.stdout).toBe('stdout line\n');
            expect(result.stderr).toBe('stderr line\n');
        });
    });

    describe('failed test runs', () => {
        it('should handle non-zero exit codes', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Simulate test failure
            mockChildProcess.stdoutHandler?.(Buffer.from('test failed\n'));
            mockChildProcess.closeHandler?.(1);

            const result = await resultPromise;

            expect(result.exitCode).toBe(1);
            expect(result.timedOut).toBe(false);
            expect(result.signal).toBeNull();
        });

        it('reports the terminating signal when the child dies from a signal on its own', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Node reports a signal death as close(code = null, signal = 'SIGSEGV')
            mockChildProcess.closeHandler?.(null, 'SIGSEGV');

            const result = await resultPromise;

            expect(result.exitCode).toBeNull();
            expect(result.signal).toBe('SIGSEGV');
            expect(result.timedOut).toBe(false);
            expect(result.memoryLimitExceeded).toBe(false);
        });

        it('reports signal: null for a normal exit', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            mockChildProcess.closeHandler?.(0, null);

            const result = await resultPromise;

            expect(result.exitCode).toBe(0);
            expect(result.signal).toBeNull();
        });

        it('keeps timedOut: true alongside the signal when the runner itself killed the child on timeout', async () => {
            jest.useFakeTimers();
            try {
                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 100,
                });

                jest.advanceTimersByTime(150);
                mockChildProcess.closeHandler?.(null, 'SIGTERM');

                const result = await resultPromise;

                // The runner-initiated kill is identified by timedOut, never by the signal alone.
                expect(result.timedOut).toBe(true);
                expect(result.exitCode).toBeNull();
                expect(result.signal).toBe('SIGTERM');
            } finally {
                jest.useRealTimers();
            }
        });

        it('should handle process errors', async () => {
            const resultPromise = runBunTests({
                bunPath: 'invalid-bun-path',
                timeout: 5000,
            });

            // Simulate process error
            const error = new Error('ENOENT: no such file or directory');
            mockChildProcess.errorHandler?.(error);

            const result = await resultPromise;

            expect(result.exitCode).toBeNull();
            expect(result.signal).toBeNull();
            expect(result.stderr).toContain('ENOENT: no such file or directory');
        });

        it('exposes the spawn error text in an explicit spawnError field (not only in stderr)', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            mockChildProcess.errorHandler?.(new Error('spawn bun ENOENT'));

            const result = await resultPromise;

            expect(result.spawnError).toBe('spawn bun ENOENT');
            expect(result.exitCode).toBeNull();
            expect(result.signal).toBeNull();
            expect(result.timedOut).toBe(false);
        });

        it('leaves spawnError undefined when the child closes normally', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(result.spawnError).toBeUndefined();
        });
    });

    describe('timeout handling', () => {
        it('should send SIGTERM (not immediate SIGKILL) when the timeout fires', async () => {
            jest.useFakeTimers();

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 100, // Short timeout for testing
            });

            // Advance timers past the timeout, but not past the SIGKILL grace period
            jest.advanceTimersByTime(150);

            // Process responds to SIGTERM and exits promptly
            mockChildProcess.closeHandler?.(null);

            const result = await resultPromise;

            expect(result.timedOut).toBe(true);
            expect(result.exitCode).toBeNull();
            expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
            expect(mockChildProcess.kill).not.toHaveBeenCalledWith('SIGKILL');

            jest.useRealTimers();
        });

        it('should escalate to SIGKILL when the process ignores SIGTERM past the grace period', async () => {
            jest.useFakeTimers();

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 100,
            });

            // Fire the timeout (sends SIGTERM) then let the grace period elapse
            // WITHOUT the process closing — it should escalate to SIGKILL.
            jest.advanceTimersByTime(100 + 500 + 1);

            expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
            expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');

            // Now let the (unresponsive) process actually close so the promise resolves
            mockChildProcess.closeHandler?.(null);
            const result = await resultPromise;

            expect(result.timedOut).toBe(true);
            expect(result.exitCode).toBeNull();

            jest.useRealTimers();
        });

        it('does not escalate to SIGKILL if the process closes within the grace period, even once time advances past it', async () => {
            jest.useFakeTimers();
            try {
                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 100,
                });

                // Fire the timeout (sends SIGTERM, schedules a grace-period SIGKILL).
                jest.advanceTimersByTime(100);

                // The process responds promptly and exits — this must mark the run as
                // closed (hasClosed) so the still-pending grace-period escalation is
                // skipped even once that timer later fires.
                mockChildProcess.closeHandler?.(null);

                // Advance well past the 500ms grace period.
                jest.advanceTimersByTime(600);

                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
                expect(mockChildProcess.kill).not.toHaveBeenCalledWith('SIGKILL');

                const result = await resultPromise;
                expect(result.timedOut).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('reaps the process group when its leader exits during the grace period', async () => {
            jest.useFakeTimers();
            try {
                mockKillProcessGroup.mockImplementation(() => true);
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 100 });

                jest.advanceTimersByTime(100);
                mockChildProcess.exitHandler?.(null);
                mockChildProcess.closeHandler?.(null);

                expect(mockKillProcessGroup).toHaveBeenNthCalledWith(1, 12_345, 'SIGTERM');
                expect(mockKillProcessGroup).toHaveBeenNthCalledWith(2, 12_345, 'SIGKILL');
                jest.advanceTimersByTime(600);
                expect(mockKillProcessGroup).toHaveBeenCalledTimes(2);
                await resultPromise;
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not escalate to SIGKILL if the process errors within the grace period, even once time advances past it', async () => {
            jest.useFakeTimers();
            try {
                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 100,
                });

                // Fire the timeout (sends SIGTERM, schedules a grace-period SIGKILL).
                jest.advanceTimersByTime(100);

                // The process errors out (e.g. spawn failure surfaced late) — this must
                // mark the run as closed (hasClosed) via the 'error' handler so the
                // still-pending grace-period escalation is skipped once that timer fires.
                mockChildProcess.errorHandler?.(new Error('boom'));

                // Advance well past the 500ms grace period.
                jest.advanceTimersByTime(600);

                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
                expect(mockChildProcess.kill).not.toHaveBeenCalledWith('SIGKILL');

                const result = await resultPromise;
                expect(result.timedOut).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('should not timeout if process completes in time', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Complete quickly
            mockChildProcess.closeHandler?.(0);

            const result = await resultPromise;

            expect(result.timedOut).toBe(false);
            expect(mockChildProcess.kill).not.toHaveBeenCalled();
        });
    });

    describe('environment variable handling', () => {
        it('hands the child a parent lifeline on fd 3 and names it, overriding an inherited value', async () => {
            // A runner nested inside another run inherits the outer child's value
            // through process.env; this run's child must be told about its own pipe.
            // The child's environment is built synchronously, before the first await.
            const inherited = process.env[LIFELINE_FD_ENV];
            process.env[LIFELINE_FD_ENV] = '9';
            let resultPromise: ReturnType<typeof runBunTests>;
            try {
                resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000, env: { [LIFELINE_FD_ENV]: '8' } });
            } finally {
                if(inherited === undefined) {
                    delete process.env[LIFELINE_FD_ENV];
                } else {
                    process.env[LIFELINE_FD_ENV] = inherited;
                }
            }
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnOptions = mockSpawn.mock.calls[0][2];
            expect(spawnOptions.stdio).toEqual(['ignore', 'pipe', 'pipe', 'pipe']);
            expect(spawnOptions.env![LIFELINE_FD_ENV]).toBe('3');
        });

        it('should pass custom environment variables', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                env:     {
                    CUSTOM_VAR:  'custom_value',
                    ANOTHER_VAR: 'another_value',
                },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const spawnOptions = spawnCall[2];

            expect(spawnOptions.env).toMatchObject({
                CUSTOM_VAR:  'custom_value',
                ANOTHER_VAR: 'another_value',
            });
        });

        it('should set __STRYKER_ACTIVE_MUTANT__ when activeMutant is provided', async () => {
            const resultPromise = runBunTests({
                bunPath:      'bun',
                timeout:      5000,
                activeMutant: '42',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const spawnOptions = spawnCall[2];

            expect(spawnOptions.env!.__STRYKER_ACTIVE_MUTANT__).toBe('42');
        });

        it('should set __STRYKER_HIT_LIMIT__ when hitLimit is provided, overriding any value in env', async () => {
            const resultPromise = runBunTests({
                bunPath:      'bun',
                timeout:      5000,
                activeMutant: '42',
                hitLimit:     1100,
                env:          { __STRYKER_HIT_LIMIT__: '7' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(mockSpawn.mock.calls[0][2].env!.__STRYKER_HIT_LIMIT__).toBe('1100');
        });

        it('should never pass on an inherited __STRYKER_HIT_LIMIT__ when hitLimit is not provided', async () => {
            // A nested run (this runner driven from inside a mutant run) inherits the outer
            // run's limit through process.env, which is spread into the child env exactly
            // like `env` here; the child must only ever see the limit this run was given.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                env:     { __STRYKER_HIT_LIMIT__: '600' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(Object.hasOwn(mockSpawn.mock.calls[0][2].env!, '__STRYKER_HIT_LIMIT__')).toBe(false);
        });

        it('should set __STRYKER_HIT_LIMIT_TOKEN__ when hitLimitToken is provided, overriding any value in env', async () => {
            const resultPromise = runBunTests({
                bunPath:       'bun',
                timeout:       5000,
                activeMutant:  '42',
                hitLimit:      1100,
                hitLimitToken: '0123456789abcdef0123456789abcdef',
                env:           { __STRYKER_HIT_LIMIT_TOKEN__: 'outer-token' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(mockSpawn.mock.calls[0][2].env!.__STRYKER_HIT_LIMIT_TOKEN__).toBe('0123456789abcdef0123456789abcdef');
        });

        it('should never pass on an inherited __STRYKER_HIT_LIMIT_TOKEN__ when hitLimitToken is not provided', async () => {
            // An inherited token (from an outer mutant run, through process.env) would let
            // the nested child's preload report a hit limit the outer runner accepts.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                env:     { __STRYKER_HIT_LIMIT_TOKEN__: 'outer-token' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(Object.hasOwn(mockSpawn.mock.calls[0][2].env!, '__STRYKER_HIT_LIMIT_TOKEN__')).toBe(false);
        });

        it('should set __STRYKER_COVERAGE_FILE__ when coverageFile is provided', async () => {
            const resultPromise = runBunTests({
                bunPath:      'bun',
                timeout:      5000,
                coverageFile: '/tmp/coverage.json',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const spawnOptions = spawnCall[2];

            expect(spawnOptions.env!.__STRYKER_COVERAGE_FILE__).toBe('/tmp/coverage.json');
        });

        it('should set __STRYKER_SYNC_PORT__ when syncPort is provided', async () => {
            const resultPromise = runBunTests({
                bunPath:  'bun',
                timeout:  5000,
                syncPort: 8080,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const spawnOptions = spawnCall[2];

            expect(spawnOptions.env!.__STRYKER_SYNC_PORT__).toBe('8080');
        });
    });

    describe('test filtering and options', () => {
        it('should add --test-name-pattern when testNamePattern is provided', async () => {
            const resultPromise = runBunTests({
                bunPath:         'bun',
                timeout:         5000,
                testNamePattern: 'should.*add',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).toContain('--test-name-pattern');
            expect(args).toContain('should.*add');
        });

        it('should add --bail flag when bail is true', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    true,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).toContain('--bail');
        });

        it('should add --preload flag when preloadScript is provided', async () => {
            const resultPromise = runBunTests({
                bunPath:       'bun',
                timeout:       5000,
                preloadScript: '/tmp/preload.ts',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).toContain('--preload');
            expect(args).toContain('/tmp/preload.ts');
        });

        it('should add custom bunArgs', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: ['--only', '--verbose'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).toContain('--only');
            expect(args).toContain('--verbose');
        });

        it('should combine all options correctly', async () => {
            const resultPromise = runBunTests({
                bunPath:         '/custom/bun',
                timeout:         5000,
                testNamePattern: 'myTest',
                bail:            true,
                preloadScript:   '/tmp/preload.ts',
                bunArgs:         ['--verbose'],
                activeMutant:    '123',
                coverageFile:    '/tmp/coverage.json',
                env:             { CUSTOM: 'value' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const [bunPath, args, options] = spawnCall;

            expect(bunPath).toBe('/custom/bun');
            expect(args).toEqual([
                'test',
                '--preload',
                '/tmp/preload.ts',
                '--test-name-pattern',
                'myTest',
                '--bail',
                '--verbose',
            ]);

            expect(options.env!.__STRYKER_ACTIVE_MUTANT__).toBe('123');

            expect(options.env!.__STRYKER_COVERAGE_FILE__).toBe('/tmp/coverage.json');

            expect(options.env!.CUSTOM).toBe('value');
        });
    });

    describe('sequentialMode option', () => {
        it('should add --max-concurrency=1 flag (a real bun test flag) when sequentialMode is true', async () => {
            const resultPromise = runBunTests({
                bunPath:        'bun',
                timeout:        5000,
                sequentialMode: true,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).toContain('--max-concurrency=1');
            // `--concurrency` is not a bun test flag; it must never be emitted.
            expect(args).not.toContain('--concurrency=1');
        });

        it('should not add any concurrency flag when sequentialMode is false', async () => {
            const resultPromise = runBunTests({
                bunPath:        'bun',
                timeout:        5000,
                sequentialMode: false,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            expect(args).not.toContain('--max-concurrency=1');
            expect(args).not.toContain('--concurrency=1');
        });
    });

    describe('bunfigPath option', () => {
        // bun requires the equals-joined form `--config=PATH`.  With a space-
        // separated pair, bun silently ignores the flag and treats PATH as a
        // positional test-file filter, so the project's own bunfig.toml is used
        // and the sanitized overrides never take effect.
        it('should pass --config=<path> as a single joined argument when bunfigPath is set', async () => {
            const resultPromise = runBunTests({
                bunPath:    'bun',
                timeout:    5000,
                bunfigPath: '/tmp/sanitized-bunfig.toml',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toContain('--config=/tmp/sanitized-bunfig.toml');
            // Regression guard: reject the space-separated form entirely.
            expect(args).not.toContain('--config');
            expect(args).not.toContain('/tmp/sanitized-bunfig.toml');
        });

        it('should place --config=<path> before --preload in arg order', async () => {
            const resultPromise = runBunTests({
                bunPath:       'bun',
                timeout:       5000,
                bunfigPath:    '/tmp/sanitized.toml',
                preloadScript: '/tmp/preload.ts',
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            const configIdx  = args.indexOf('--config=/tmp/sanitized.toml');
            const preloadIdx = args.indexOf('--preload');

            expect(configIdx).toBeGreaterThan(-1);
            expect(preloadIdx).toBeGreaterThan(-1);
            expect(configIdx).toBeLessThan(preloadIdx);
        });

        it('should not add --config flag when bunfigPath is undefined', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args.some(a => a.startsWith('--config'))).toBe(false);
        });
    });

    describe('argument ordering', () => {
        it('should maintain correct argument order', async () => {
            const resultPromise = runBunTests({
                bunPath:         'bun',
                timeout:         5000,
                preloadScript:   '/tmp/preload.ts',
                testNamePattern: 'test',
                bail:            true,
                bunArgs:         ['--only'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Verify order: test, preload, test-name-pattern, bail, then custom args
            expect(args[0]).toBe('test');
            expect(args[1]).toBe('--preload');
            expect(args[2]).toBe('/tmp/preload.ts');
            expect(args[3]).toBe('--test-name-pattern');
            expect(args[4]).toBe('test');
            expect(args[5]).toBe('--bail');
            expect(args[6]).toBe('--only');
        });
    });

    describe('testFiles positional args', () => {
        it('should append testFiles as positional args after all flags', async () => {
            const resultPromise = runBunTests({
                bunPath:   'bun',
                timeout:   5000,
                bail:      true,
                testFiles: ['tests/alpha.test.ts', 'tests/beta.test.ts'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];

            // Flags must come before positional file args
            // Passed as absolute paths: see process-runner.file-args.test.ts.
            const bailIdx  = args.indexOf('--bail');
            const alphaIdx = args.indexOf(path.resolve('tests/alpha.test.ts'));
            const betaIdx  = args.indexOf(path.resolve('tests/beta.test.ts'));

            expect(bailIdx).toBeGreaterThan(-1);
            expect(alphaIdx).toBeGreaterThan(-1);
            expect(betaIdx).toBeGreaterThan(-1);
            expect(alphaIdx).toBeGreaterThan(bailIdx);
            expect(betaIdx).toBe(alphaIdx + 1);
        });

        it('should preserve testFiles order (sorted lexicographically by caller)', async () => {
            const resultPromise = runBunTests({
                bunPath:   'bun',
                timeout:   5000,
                testFiles: ['tests/a.test.ts', 'tests/b.test.ts', 'tests/c.test.ts'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            const aIdx = args.indexOf(path.resolve('tests/a.test.ts'));
            const bIdx = args.indexOf(path.resolve('tests/b.test.ts'));
            const cIdx = args.indexOf(path.resolve('tests/c.test.ts'));

            expect(aIdx).toBeGreaterThan(-1);
            expect(bIdx).toBe(aIdx + 1);
            expect(cIdx).toBe(aIdx + 2);
        });

        it('should place testFiles after bunArgs', async () => {
            const resultPromise = runBunTests({
                bunPath:   'bun',
                timeout:   5000,
                bunArgs:   ['--only'],
                testFiles: ['tests/foo.test.ts'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            const onlyIdx = args.indexOf('--only');
            const fooIdx  = args.indexOf(path.resolve('tests/foo.test.ts'));

            expect(onlyIdx).toBeGreaterThan(-1);
            expect(fooIdx).toBeGreaterThan(-1);
            expect(fooIdx).toBeGreaterThan(onlyIdx);
        });

        it('should not add any positional file args when testFiles is undefined', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    true,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];

            // Only flags, no unexpected positional args
            expect(args).toEqual(['test', '--bail']);
        });

        it('should not add any positional file args when testFiles is empty', async () => {
            const resultPromise = runBunTests({
                bunPath:   'bun',
                timeout:   5000,
                testFiles: [],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];

            expect(args).toEqual(['test']);
        });
    });

    describe('inspector debugging', () => {
        it('adds --inspect on a loopback port bun picks itself when inspect is set', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                inspect: true,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];
            // Host is pinned to 127.0.0.1 (not left bare) so bun's bind address
            // matches InspectorClient's dial address exactly. A bare --inspect=<port>
            // makes bun bind ::1 only, while a dial to "localhost" resolves via
            // Node's fast path to 127.0.0.1 — deterministic ECONNREFUSED on any
            // host with that v4/v6 split (e.g. Docker Desktop for Mac). This
            // assertion is the regression test for that mismatch: it fails if the
            // host prefix is ever dropped or changed.
            // Port 0: bun binds whatever port the OS gives it and prints that port in
            // its banner. A port chosen in advance (probed free, then released) can be
            // taken by another process before bun binds it, and bun then exits with
            // EADDRINUSE instead of starting.
            expect(args).toContain('--inspect=127.0.0.1:0');
        });

        it('adds no --inspect flag when inspect is not set', async () => {
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000, inspect: false });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args.some(arg => arg.startsWith('--inspect'))).toBe(false);
        });

        it('should call onInspectorReady when inspector URL is found in stderr', async () => {
            const onInspectorReady = mock(() => {});

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                inspect: true,
                onInspectorReady,
            });

            // Simulate Bun's inspector URL output in stderr. Bun echoes back the
            // host we passed to --inspect (verified live: `--inspect=127.0.0.1:P`
            // produces "ws://127.0.0.1:P/..."), so the dial URL forwarded to
            // onInspectorReady — and from there into InspectorClient — must be
            // 127.0.0.1, matching the bind host pinned in runBunTests above.
            mockChildProcess.stderrHandler?.(Buffer.from('Debugger listening on:\nListening:\n  ws://127.0.0.1:9229/abc123def456\n'));

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(onInspectorReady).toHaveBeenCalledWith('ws://127.0.0.1:9229/abc123def456');
        });

        it('should only extract inspector URL once even with multiple stderr chunks', async () => {
            const onInspectorReady = mock(() => {});

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                inspect: true,
                onInspectorReady,
            });

            // Simulate inspector URL in multiple chunks
            mockChildProcess.stderrHandler?.(Buffer.from('Debugger listening on:\n'));
            mockChildProcess.stderrHandler?.(Buffer.from('Listening:\n  ws://127.0.0.1:9229/session1\n'));
            mockChildProcess.stderrHandler?.(Buffer.from('More stderr output\n'));

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            // Should be called exactly once
            expect(onInspectorReady).toHaveBeenCalledTimes(1);
            expect(onInspectorReady).toHaveBeenCalledWith('ws://127.0.0.1:9229/session1');
        });
    });

    describe('bunArgs mutation tests', () => {
        it('should not add bunArgs when array is empty', async () => {
            // This test kills mutations on line 134: options.bunArgs.length > 0
            // If the mutation changes > 0 to >= 0, empty array would pass the check
            // but spreading empty array is harmless, so this may not kill that mutation
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: [],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Args should only contain 'test', no extra elements
            expect(args).toEqual(['test']);
        });

        it('should not add bunArgs when undefined - kills line 134 ConditionalExpression mutation', async () => {
            // CRITICAL: This test kills the mutation on line 134: if(options.bunArgs && options.bunArgs.length > 0) → if(true)
            // If mutated to if(true), the code would execute args.push(...options.bunArgs) with undefined bunArgs
            // This would throw: "Cannot spread undefined" or similar error
            // We expect this to NOT throw and work correctly
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: undefined,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Should work fine with no bunArgs added
            expect(args).toEqual(['test']);
        });

        it('should not crash when bunArgs is null - additional safety test', async () => {
            // Additional test to ensure null is handled (not just undefined)
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: null as unknown as string[] | undefined,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            expect(args).toEqual(['test']);
        });
    });

    describe('conditional check mutation tests', () => {
        it('should not add empty bunArgs array elements - line 134 mutation', async () => {
            // Kills mutation on line 134: if(options.bunArgs && options.bunArgs.length > 0)
            // If mutated to if(true), empty bunArgs would be spread incorrectly
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: [], // Empty array should not add anything to args
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Should only have 'test', not any empty bunArgs
            expect(args).toEqual(['test']);
        });

        it('should skip testNameFilter when not provided - line 145 mutation', async () => {
            // Kills mutation on line 145: if(options.testNamePattern) → if(true)
            // If mutated to always true, would crash trying to access undefined testNamePattern
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                // testNamePattern intentionally not provided
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Should not include --test-name-pattern flag
            expect(args).not.toContain('--test-name-pattern');
        });

        it('should skip bail when not provided - line 150 mutation', async () => {
            // Kills mutation on line 150: if(options.bail) → if(true)
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false, // Explicitly false
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Should not include --bail flag
            expect(args).not.toContain('--bail');
        });

        it('should skip --config when bunfigPath not provided', async () => {
            // Kills mutation on if(options.bunfigPath) → if(true)
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                // bunfigPath intentionally omitted
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const spawnCall = mockSpawn.mock.calls[0];

            const args = spawnCall[1];

            // Should not include any --config flag (neither `--config=<path>` nor `--config` on its own)
            expect((args).some(a => a.startsWith('--config'))).toBe(false);
        });

        it('should skip onInspectorReady callback when not provided - line 179 mutation', async () => {
            // Kills mutation on line 179: if(options.onInspectorReady) → if(true)
            // If mutated to always true, would crash trying to call undefined callback
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                inspect: true,
                // onInspectorReady intentionally not provided
            });

            // Simulate inspector output
            mockChildProcess.stderrHandler?.(Buffer.from('Listening:\n  ws://127.0.0.1:9229/abc123\n'));
            mockChildProcess.closeHandler?.(0);

            // Should not crash despite onInspectorReady being undefined
            expect(await resultPromise).toBeDefined();
        });

        it('should only extract inspector URL when stderr contains expected pattern - line 187 mutation', async () => {
            // Kills mutation on line 187: if(match) → if(true)

            const onInspectorReady = mock(() => {});

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                inspect: true,
                onInspectorReady,
            });

            // Send stderr that DOESN'T contain the inspector URL pattern
            mockChildProcess.stderrHandler?.(Buffer.from('Some random stderr output\n'));
            mockChildProcess.stderrHandler?.(Buffer.from('Error: something happened\n'));
            mockChildProcess.closeHandler?.(0);

            await resultPromise;

            // Callback should NOT be called because pattern didn't match
            expect(onInspectorReady).not.toHaveBeenCalled();
        });

        // A run nested inside another (a suite that drives this runner, as this package's own
        // integration tests do under Stryker) inherits the outer child's __STRYKER_* variables
        // through process.env, which is spread into the child env exactly like `env` here. The
        // child must only ever see what THIS run was given: an inherited active mutant switches
        // off a nested dry run's coverage, and an inherited coverage file or sync port points the
        // nested preload at the outer run's file and sync server.
        it.each([
            ['__STRYKER_ACTIVE_MUTANT__', '17'],
            ['__STRYKER_COVERAGE_FILE__', '/tmp/outer-run/coverage.json'],
            ['__STRYKER_SYNC_PORT__', '41234'],
            [DRY_RUN_PLAN_ENV, '/tmp/outer-run/plan.json'],
            [WATCH_LIST_ENV, '/tmp/outer-run/watch.json'],
            [COVERAGE_KEYS_ONLY_ENV, '1'],
        ])('should never pass on an inherited %s when this run does not set it', async (name, inheritedValue) => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                env:     { [name]: inheritedValue },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(Object.hasOwn(mockSpawn.mock.calls[0][2].env!, name)).toBe(false);
        });

        it('should not pass on inherited __STRYKER_* variables for empty activeMutant/coverageFile or a zero syncPort', async () => {
            const resultPromise = runBunTests({
                bunPath:      'bun',
                timeout:      5000,
                activeMutant: '',
                coverageFile: '',
                syncPort:     0,
                env:          { __STRYKER_ACTIVE_MUTANT__: '17', __STRYKER_COVERAGE_FILE__: '/tmp/outer-run/coverage.json', __STRYKER_SYNC_PORT__: '41234', __STRYKER_SYNC_TOKEN__: 'outer' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const env = mockSpawn.mock.calls[0][2].env!;
            expect(Object.hasOwn(env, '__STRYKER_ACTIVE_MUTANT__')).toBe(false);
            expect(Object.hasOwn(env, '__STRYKER_COVERAGE_FILE__')).toBe(false);
            expect(Object.hasOwn(env, '__STRYKER_SYNC_PORT__')).toBe(false);
            expect(Object.hasOwn(env, '__STRYKER_SYNC_TOKEN__')).toBe(false);
        });

        it('should override inherited __STRYKER_* variables with the values this run was given', async () => {
            const resultPromise = runBunTests({
                bunPath:      'bun',
                timeout:      5000,
                activeMutant: '42',
                coverageFile: '/tmp/this-run/coverage.json',
                syncPort:     8080,
                syncToken:    'inner',
                dryRunPlan:   '/tmp/this-run/plan.json',
                watchList:    '/tmp/this-run/watch.json',
                env:          {
                    __STRYKER_ACTIVE_MUTANT__: '17',
                    __STRYKER_COVERAGE_FILE__: '/tmp/outer-run/coverage.json',
                    __STRYKER_SYNC_PORT__:     '41234',
                    __STRYKER_SYNC_TOKEN__:    'outer',
                    [DRY_RUN_PLAN_ENV]:        '/tmp/outer-run/plan.json',
                    [WATCH_LIST_ENV]:          '/tmp/outer-run/watch.json',
                },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(mockSpawn.mock.calls[0][2].env).toMatchObject({
                __STRYKER_ACTIVE_MUTANT__: '42',
                __STRYKER_COVERAGE_FILE__: '/tmp/this-run/coverage.json',
                __STRYKER_SYNC_PORT__:     '8080',
                __STRYKER_SYNC_TOKEN__:    'inner',
                __STRYKER_DRY_RUN_PLAN__:  '/tmp/this-run/plan.json',
                __STRYKER_WATCH_LIST__:    '/tmp/this-run/watch.json',
            });
        });

        it.each([
            [true, '1'],
            [false, undefined],
            [undefined, undefined],
        ])('sets the keys-only variable to \'1\' only when coverageKeysOnly is true (given %s), whatever was inherited', async (coverageKeysOnly, expected) => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                coverageKeysOnly,
                env:     { [COVERAGE_KEYS_ONLY_ENV]: 'inherited' },
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(mockSpawn.mock.calls[0][2].env![COVERAGE_KEYS_ONLY_ENV]).toBe(expected);
        });
    });

    describe('null stdout/stderr handling mutation tests', () => {
        it('should handle null stdout gracefully - line 179 mutation', async () => {
            // Kills mutation on line 179: if(childProcess.stdout) → if(true)
            // If mutated to always true, would crash trying to call .on() on null stdout
            // Create a child process with null stdout
            const mockChildProcessNullStdout: MockChildProcess = {
                stdout: null, // Explicitly null

                stderr: {
                    on: mock((event: string, handler: (data: Buffer) => void) => {
                        if(event === 'data') {
                            mockChildProcessNullStdout.stderrHandler = handler;
                        }
                    }),
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock child process with any-typed properties
                } as any,
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock requires any-typed handler
                on: mock((event: string, handler: (...args: any[]) => void) => {
                    if(event === 'close') {
                        mockChildProcessNullStdout.closeHandler = handler;
                    } else if(event === 'error') {
                        mockChildProcessNullStdout.errorHandler = handler;
                    }
                    return mockChildProcessNullStdout as ChildProcess;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock child process with any-typed properties
                }) as any,

                kill: mock(() => true),
            };

            // Override preload mock to return our custom child process
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock implementation needs any type
            mockSpawn.mockImplementation(() => mockChildProcessNullStdout as any);

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Only stderr data, no stdout
            mockChildProcessNullStdout.stderrHandler?.(Buffer.from('stderr output\n'));
            mockChildProcessNullStdout.closeHandler?.(0);

            const result = await resultPromise;

            // Should not crash and stdout should be empty
            expect(result.stdout).toBe('');
            expect(result.stderr).toBe('stderr output\n');
            expect(result.exitCode).toBe(0);
        });

        it('should handle null stderr gracefully - line 187 mutation', async () => {
            // Kills mutation on line 187: if(childProcess.stderr) → if(true)
            // If mutated to always true, would crash trying to call .on() on null stderr
            // Create a child process with null stderr
            const mockChildProcessNullStderr: MockChildProcess = {

                stdout: {
                    on: mock((event: string, handler: (data: Buffer) => void) => {
                        if(event === 'data') {
                            mockChildProcessNullStderr.stdoutHandler = handler;
                        }
                    }),
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock child process with any-typed properties
                } as any,
                stderr: null, // Explicitly null
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock requires any-typed handler
                on:     mock((event: string, handler: (...args: any[]) => void) => {
                    if(event === 'close') {
                        mockChildProcessNullStderr.closeHandler = handler;
                    } else if(event === 'error') {
                        mockChildProcessNullStderr.errorHandler = handler;
                    }
                    return mockChildProcessNullStderr as ChildProcess;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock child process with any-typed properties
                }) as any,

                kill: mock(() => true),
            };

            // Override preload mock to return our custom child process
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock implementation needs any type
            mockSpawn.mockImplementation(() => mockChildProcessNullStderr as any);

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Only stdout data, no stderr
            mockChildProcessNullStderr.stdoutHandler?.(Buffer.from('stdout output\n'));
            mockChildProcessNullStderr.closeHandler?.(0);

            const result = await resultPromise;

            // Should not crash and stderr should be empty
            expect(result.stdout).toBe('stdout output\n');
            expect(result.stderr).toBe('');
            expect(result.exitCode).toBe(0);
        });

        it('should handle both stdout and stderr being null - comprehensive test', async () => {
            // Test that both null stdout and null stderr are handled correctly
            const mockChildProcessBothNull: MockChildProcess = {
                stdout: null, // Explicitly null
                stderr: null, // Explicitly null
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock requires any-typed handler
                on:     mock((event: string, handler: (...args: any[]) => void) => {
                    if(event === 'close') {
                        mockChildProcessBothNull.closeHandler = handler;
                    } else if(event === 'error') {
                        mockChildProcessBothNull.errorHandler = handler;
                    }
                    return mockChildProcessBothNull as ChildProcess;
                    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock child process with any-typed properties
                }) as any,

                kill: mock(() => true),
            };

            // Override preload mock to return our custom child process
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- mock implementation needs any type
            mockSpawn.mockImplementation(() => mockChildProcessBothNull as any);

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Process completes with no output
            mockChildProcessBothNull.closeHandler?.(0);

            const result = await resultPromise;

            // Should not crash and both outputs should be empty
            expect(result.stdout).toBe('');
            expect(result.stderr).toBe('');
            expect(result.exitCode).toBe(0);
        });
    });

    describe('processKilled state mutation tests', () => {
        it('should return null exitCode when process is killed by timeout', async () => {
            // This test kills mutations on line 129 (processKilled = true → false)
            // and line 165 (processKilled ? null : code)
            // If processKilled stays false or the ternary is mutated,
            // exitCode would incorrectly be the signal code instead of null
            jest.useFakeTimers();

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 100,
            });

            // Advance timers past the timeout
            jest.advanceTimersByTime(150);

            // Process was killed, close with no exit code (SIGKILL)
            mockChildProcess.closeHandler?.(null);

            const result = await resultPromise;

            // When process is killed by timeout, exitCode MUST be null
            expect(result.exitCode).toBeNull();
            expect(result.timedOut).toBe(true);

            jest.useRealTimers();
        });

        it('should return actual exitCode when process exits normally', async () => {
            // Verify that when processKilled is false, we get the actual exit code
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            // Process exits normally with code 1
            mockChildProcess.closeHandler?.(1);

            const result = await resultPromise;

            // When process exits normally, exitCode should be the actual code
            expect(result.exitCode).toBe(1);
            expect(result.timedOut).toBe(false);
        });

        it('should return null exitCode even if close handler receives a code after timeout kill', async () => {
            // This test specifically targets the mutation: processKilled = true → processKilled = false
            // Even if the close handler receives a non-null exit code (e.g., 143 for SIGTERM),
            // we should return null because processKilled should be true
            jest.useFakeTimers();

            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 100,
            });

            // Advance timers past the timeout
            jest.advanceTimersByTime(150);

            // Close handler receives exit code 143 (typical for SIGTERM) instead of null
            // But we should still return null because processKilled was set to true
            mockChildProcess.closeHandler?.(143);

            const result = await resultPromise;

            // Critical: exitCode must be null even though close handler received 143
            // This proves processKilled flag is working correctly
            expect(result.exitCode).toBeNull();
            expect(result.timedOut).toBe(true);

            jest.useRealTimers();
        });
    });

    describe('AbortSignal support', () => {
        it('aborts child process when signal fires after spawn', async () => {
            jest.useFakeTimers();
            try {
                const controller = new AbortController();

                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 10_000,
                    signal:  controller.signal,
                });

                // Let spawn happen
                await Promise.resolve();

                // Fire abort signal — should SIGTERM the child and resolve with timedOut:true
                controller.abort();

                // Simulate process closing after SIGTERM with a non-null exit code (e.g. 143
                // for SIGTERM on Linux).  processKilled=true must override the code to null;
                // mutating processKilled=false would leave exitCode=143 instead.
                mockChildProcess.closeHandler?.(143);

                const result = await resultPromise;

                expect(result.timedOut).toBe(true);
                expect(result.exitCode).toBeNull();
                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
            } finally {
                jest.useRealTimers();
            }
        });

        it('resolves immediately with timedOut:true when signal is already aborted before spawn', async () => {
            const controller = new AbortController();
            controller.abort();  // Already aborted before calling runBunTests

            const result = await runBunTests({
                bunPath: 'bun',
                timeout: 10_000,
                signal:  controller.signal,
            });

            // Must resolve immediately without spawning a child process
            expect(result.timedOut).toBe(true);
            expect(result.exitCode).toBeNull();
            expect(result.memoryLimitExceeded).toBe(false);
            expect(result.signal).toBeNull();
            expect(result.stdout).toBe('');
            expect(result.stderr).toBe('');
        });

        it('does not kill process when signal fires after process already closed normally', async () => {
            jest.useFakeTimers();
            try {
                const controller = new AbortController();

                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 10_000,
                    signal:  controller.signal,
                });

                // Process exits normally before abort fires
                mockChildProcess.closeHandler?.(0);

                const result = await resultPromise;

                mockKillProcessGroup.mockClear();
                (mockChildProcess.kill as ReturnType<typeof mock>).mockClear();
                controller.abort();

                // Normal exit — no abort involvement
                expect(result.exitCode).toBe(0);
                expect(result.timedOut).toBe(false);
                expect(mockKillProcessGroup).not.toHaveBeenCalled();
                expect(mockChildProcess.kill).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('removes the abort listener when the child reports an error', async () => {
            const controller = new AbortController();
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 10_000, signal: controller.signal });
            mockChildProcess.errorHandler?.(new Error('spawn failed'));
            await resultPromise;

            mockKillProcessGroup.mockClear();
            (mockChildProcess.kill as ReturnType<typeof mock>).mockClear();
            controller.abort();

            expect(mockKillProcessGroup).not.toHaveBeenCalled();
            expect(mockChildProcess.kill).not.toHaveBeenCalled();
        });

        it('escalates to SIGKILL when the process ignores SIGTERM after abort', async () => {
            jest.useFakeTimers();
            try {
                const controller = new AbortController();

                const resultPromise = runBunTests({
                    bunPath: 'bun',
                    timeout: 10_000,
                    signal:  controller.signal,
                });

                await Promise.resolve();
                controller.abort();

                // Let the 500ms grace period elapse without the process closing
                jest.advanceTimersByTime(501);

                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGKILL');

                mockChildProcess.closeHandler?.(null);
                const result = await resultPromise;

                expect(result.timedOut).toBe(true);
                expect(result.exitCode).toBeNull();
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('smol option', () => {
        it('adds --smol flag when smol is true', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                smol:    true,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args = mockSpawn.mock.calls[0][1];
            expect(args).toContain('--smol');
        });

        it('does not add --smol flag when smol is false', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                smol:    false,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args = mockSpawn.mock.calls[0][1];
            expect(args).not.toContain('--smol');
        });

        it('does not add --smol flag when smol is undefined', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args = mockSpawn.mock.calls[0][1];
            expect(args).not.toContain('--smol');
        });
    });

    describe('maxChildRss memory ceiling', () => {
        let getRssSpy: ReturnType<typeof spyOn>;
        let clearIntervalSpy: ReturnType<typeof spyOn>;

        beforeEach(() => {
            getRssSpy = spyOn(processRss, 'getProcessRssBytes');
            clearIntervalSpy = spyOn(globalThis, 'clearInterval');
        });

        afterEach(() => {
            getRssSpy.mockRestore();
            clearIntervalSpy.mockRestore();
        });

        it('does not probe RSS at all when maxChildRss is not set', async () => {
            jest.useFakeTimers();
            try {
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });

                jest.advanceTimersByTime(5000);
                mockChildProcess.closeHandler?.(0);
                await resultPromise;

                expect(getRssSpy).not.toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('kills the child and resolves memoryLimitExceeded:true when RSS exceeds maxChildRss', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(200 * 1024 * 1024);
                const onMemoryLimitExceeded = mock();

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                    onMemoryLimitExceeded,
                });

                // Fire one poll tick and let the RSS probe's promise settle
                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                expect(getRssSpy).toHaveBeenCalledWith(12_345);
                expect(onMemoryLimitExceeded).toHaveBeenCalledWith(200 * 1024 * 1024);
                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

                // Close with a non-null "exit code" (e.g. 137, typical for SIGKILL) to
                // prove exitCode is forced to null via processKilled, not merely because
                // we happened to pass null as the close code.
                mockChildProcess.closeHandler?.(137);
                const result = await resultPromise;

                expect(result.memoryLimitExceeded).toBe(true);
                expect(result.timedOut).toBe(true);
                expect(result.exitCode).toBeNull();
            } finally {
                jest.useRealTimers();
            }
        });

        it('clears the RSS poll interval as soon as the ceiling is exceeded (before the process closes)', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(200 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                // The interval must already be cleared at this point — the process
                // hasn't closed yet (mockChildProcess.closeHandler has not fired).
                expect(clearIntervalSpy).toHaveBeenCalled();

                mockChildProcess.closeHandler?.(null);
                await resultPromise;
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not relabel a timeout when an earlier RSS probe resolves high afterward', async () => {
            jest.useFakeTimers();
            try {
                let resolveRss!: (rss: number | null) => void;
                getRssSpy.mockImplementation(() => new Promise((resolve) => {
                    resolveRss = resolve;
                }));
                const onMemoryLimitExceeded = mock();
                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            200,
                    maxChildRss:        100,
                    rssCheckIntervalMs: 100,
                    onMemoryLimitExceeded,
                });

                jest.advanceTimersByTime(100);
                expect(getRssSpy).toHaveBeenCalledTimes(1);
                jest.advanceTimersByTime(100);
                resolveRss(200);
                await Promise.resolve();
                await Promise.resolve();

                expect(mockChildProcess.kill).toHaveBeenCalledTimes(1);
                expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');
                expect(onMemoryLimitExceeded).not.toHaveBeenCalled();

                mockChildProcess.closeHandler?.(null);
                const result = await resultPromise;
                expect(result.timedOut).toBe(true);
                expect(result.memoryLimitExceeded).toBe(false);
            } finally {
                jest.useRealTimers();
            }
        });

        it('clears the RSS poll interval when the process closes normally (maxChildRss set, ceiling never exceeded)', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(10 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                mockChildProcess.closeHandler?.(0);
                await resultPromise;

                expect(clearIntervalSpy).toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('clears the RSS poll interval when the process errors (maxChildRss set)', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(10 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                mockChildProcess.errorHandler?.(new Error('spawn failed'));
                await resultPromise;

                expect(clearIntervalSpy).toHaveBeenCalled();
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not kill the child when RSS is exactly equal to maxChildRss (only strictly greater kills)', async () => {
            jest.useFakeTimers();
            try {
                const ceiling = 100 * 1024 * 1024;
                getRssSpy.mockResolvedValue(ceiling);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        ceiling,
                    rssCheckIntervalMs: 1000,
                });

                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                expect(mockChildProcess.kill).not.toHaveBeenCalled();

                mockChildProcess.closeHandler?.(0);
                const result = await resultPromise;

                expect(result.memoryLimitExceeded).toBe(false);
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not re-kill or re-fire the callback if a poll tick was already queued when the ceiling was exceeded', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(200 * 1024 * 1024);
                const onMemoryLimitExceeded = mock();

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 10,
                    onMemoryLimitExceeded,
                });

                // Advance past several poll intervals in one shot. Fake-timer
                // implementations commonly invoke all due callbacks in a single
                // synchronous burst, so a second (and third) tick's synchronous
                // prefix can run before the first tick's probe promise resolves —
                // exercising the reentrancy guard at the top of checkMemoryCeiling.
                jest.advanceTimersByTime(35);
                await Promise.resolve();
                await Promise.resolve();
                await Promise.resolve();

                // Regardless of how many ticks fired before the first kill took
                // effect, the ceiling must only be reported/acted on once.
                expect(onMemoryLimitExceeded).toHaveBeenCalledTimes(1);
                const killMock = mockChildProcess.kill as ReturnType<typeof mock>;
                const sigtermCalls = killMock.mock.calls.filter((c: unknown[]) => c[0] === 'SIGTERM');
                expect(sigtermCalls.length).toBe(1);

                mockChildProcess.closeHandler?.(null);
                const result = await resultPromise;

                expect(result.memoryLimitExceeded).toBe(true);
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not kill the child while RSS stays below maxChildRss', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(10 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                expect(mockChildProcess.kill).not.toHaveBeenCalled();

                mockChildProcess.closeHandler?.(0);
                const result = await resultPromise;

                expect(result.memoryLimitExceeded).toBe(false);
                expect(result.timedOut).toBe(false);
            } finally {
                jest.useRealTimers();
            }
        });

        it('treats a null RSS probe result as unknown and does not kill the child', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(null);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                jest.advanceTimersByTime(1000);
                await Promise.resolve();
                await Promise.resolve();

                expect(mockChildProcess.kill).not.toHaveBeenCalled();

                mockChildProcess.closeHandler?.(0);
                const result = await resultPromise;

                expect(result.memoryLimitExceeded).toBe(false);
            } finally {
                jest.useRealTimers();
            }
        });

        it('stops polling once the process has already closed', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(10 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                mockChildProcess.closeHandler?.(0);
                await resultPromise;

                const callsAtClose = getRssSpy.mock.calls.length;

                // Advance well past several more poll intervals — the interval was
                // cleared on close, so the call count must not increase.
                jest.advanceTimersByTime(5000);
                await Promise.resolve();

                expect(getRssSpy.mock.calls.length).toBe(callsAtClose);
            } finally {
                jest.useRealTimers();
            }
        });

        it('defaults the poll interval to 1000ms when rssCheckIntervalMs is not provided', async () => {
            jest.useFakeTimers();
            try {
                getRssSpy.mockResolvedValue(10 * 1024 * 1024);

                const resultPromise = runBunTests({
                    bunPath:     'bun',
                    timeout:     60_000,
                    maxChildRss: 100 * 1024 * 1024,
                });

                jest.advanceTimersByTime(999);
                await Promise.resolve();
                expect(getRssSpy).not.toHaveBeenCalled();

                jest.advanceTimersByTime(1);
                await Promise.resolve();
                expect(getRssSpy).toHaveBeenCalledTimes(1);

                mockChildProcess.closeHandler?.(0);
                await resultPromise;
            } finally {
                jest.useRealTimers();
            }
        });

        it('does not probe RSS when the child has no pid', async () => {
            jest.useFakeTimers();
            try {
                // eslint-disable-next-line @typescript-eslint/no-explicit-any -- test override of mock child process shape
                (mockChildProcess as any).pid = undefined;

                const resultPromise = runBunTests({
                    bunPath:            'bun',
                    timeout:            60_000,
                    maxChildRss:        100 * 1024 * 1024,
                    rssCheckIntervalMs: 1000,
                });

                jest.advanceTimersByTime(1000);
                await Promise.resolve();

                expect(getRssSpy).not.toHaveBeenCalled();

                mockChildProcess.closeHandler?.(0);
                await resultPromise;
            } finally {
                jest.useRealTimers();
            }
        });
    });

    describe('bail is fully runner-managed — user bunArgs bail flags are stripped', () => {
        it('strips a bare --bail from bunArgs when the runner\'s own bail is false (disableBail case)', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test']);
        });

        it('strips the dry-run construction path too — bunArgs bail is stripped even when options.bail is omitted entirely', async () => {
            // dryRun never passes a `bail` option at all (undefined, not false) — this
            // must be stripped just the same as the explicit disableBail case above.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bunArgs: ['--bail'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test']);
        });

        it('strips the equals form --bail=3 from bunArgs', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail=3'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test']);
        });

        it('strips the space-separated --bail 5 form, dropping the trailing numeric token too', async () => {
            // Bun itself does not accept this form (the number is left over as a
            // positional test-file filter — see the regression guard test below), but
            // if a user writes it anyway both tokens must be dropped so the leftover
            // number doesn't survive as a stray positional filter.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail', '5'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test']);
        });

        it('does not swallow a non-numeric token that happens to follow a bare --bail', async () => {
            // Only a purely-numeric token immediately after a bare --bail is the
            // space-separated bail form; anything else (e.g. a test-file filter the
            // user genuinely intended) must survive.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail', 'not-a-number'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', 'not-a-number']);
        });

        it('does not swallow a trailing numeric token after the equals-form --bail=<N> (pairing only applies to the bare flag)', async () => {
            // The "consume the next token" pairing exists only to handle bun's
            // space-separated quirk for the *bare* `--bail` flag. A token that
            // follows the *equals* form is an unrelated, independent argument
            // (e.g. a positional test-file filter) and must survive untouched.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail=3', '5'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', '5']);
        });

        it('does not swallow a digit-prefixed but non-numeric token (e.g. "5x") after a bare --bail', async () => {
            // Confirms the trailing $ anchor in /^\d+$/ matters: a token that
            // merely starts with digits but has trailing non-digit characters
            // is not the space-separated bail-threshold form and must be left
            // alone rather than swallowed.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail', '5x'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', '5x']);
        });

        it('does not swallow a token with digits only at the end (e.g. "abc5") after a bare --bail', async () => {
            // Confirms the leading ^ anchor in /^\d+$/ matters: a token that
            // merely *ends* with digits but has non-digit characters before
            // them is not purely numeric and must be left alone rather than
            // swallowed.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail', 'abc5'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', 'abc5']);
        });

        it('swallows a multi-digit numeric token after a bare --bail, not just single digits', async () => {
            // Confirms the `+` quantifier in /^\d+$/ matters: a multi-digit
            // threshold like '42' must be recognised and stripped, not just
            // single-digit thresholds like the '5' used in other tests here.
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bail', '42'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test']);
        });

        it('does not strip look-alike flags such as --bailout', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--bailout'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', '--bailout']);
        });

        it('passes non-bail bunArgs entries through unchanged and in order, stripping only the bail entries', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    false,
                bunArgs: ['--only', '--bail', '--verbose', '--bail=2'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', '--only', '--verbose']);
        });

        it('emits exactly one --bail (the runner\'s own) when the runner bails, even if bunArgs also requests bail', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    true,
                bunArgs: ['--bail'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args.filter(a => a === '--bail').length).toBe(1);
            expect(args).toEqual(['test', '--bail']);
        });

        it('does not let a bunArgs --bail=<N> survive alongside the runner\'s own --bail', async () => {
            const resultPromise = runBunTests({
                bunPath: 'bun',
                timeout: 5000,
                bail:    true,
                bunArgs: ['--bail=9'],
            });

            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            const args: readonly string[] = mockSpawn.mock.calls[0][1];
            expect(args).toEqual(['test', '--bail']);
        });
    });

    describe('recursive-spawn guard', () => {
        function setSpawnDepthEnv(value: string | undefined): void {
            if(value === undefined) {
                delete process.env[SPAWN_DEPTH_ENV];
            } else {
                process.env[SPAWN_DEPTH_ENV] = value;
            }
        }

        /**
         * Run `body` with the spawn-depth env var forced to `depth`, restoring
         * whatever was there before (the variable is genuinely present when this
         * suite itself runs underneath the runner).
         */
        async function withSpawnDepth(depth: string | undefined, body: () => Promise<void>): Promise<void> {
            const original = process.env[SPAWN_DEPTH_ENV];
            setSpawnDepthEnv(depth);
            try {
                await body();
            } finally {
                setSpawnDepthEnv(original);
            }
        }

        describe('readSpawnDepth', () => {
            it('reads a positive integer', () => {
                expect(readSpawnDepth('3')).toBe(3);
            });

            it.each([
                ['absent', undefined],
                ['empty string', ''],
                ['non-numeric', 'not-a-number'],
                ['negative', '-1'],
                ['non-integer', '1.5'],
                ['zero', '0'],
            ])('treats a %s value as depth 0', (_label, raw) => {
                expect(readSpawnDepth(raw)).toBe(0);
            });
        });

        it.each([
            [undefined, '1'],
            ['1', '2'],
            ['4', '5'],
        ])('stamps the child environment with depth+1 — from %s to %s', async (envDepth, expected) => {
            await withSpawnDepth(envDepth, async () => {
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000, maxSpawnDepth: 99 });
                mockChildProcess.closeHandler?.(0);
                await resultPromise;

                const spawnOptions = mockSpawn.mock.calls[0][2];
                expect(spawnOptions.env![SPAWN_DEPTH_ENV]).toBe(expected);
            });
        });

        it.each([
            [String(DEFAULT_MAX_SPAWN_DEPTH), undefined, 'at the default ceiling'],
            [String(DEFAULT_MAX_SPAWN_DEPTH + 5), undefined, 'beyond the default ceiling'],
            ['2', 2, 'at an explicit ceiling'],
            ['1', 1, 'at a ceiling tighter than a nested caller would need'],
        ])('refuses to spawn at depth %s with ceiling %s — %s', async (envDepth, maxSpawnDepth) => {
            await withSpawnDepth(envDepth, async () => {
                const result = await runBunTests({ bunPath: 'bun', timeout: 5000, maxSpawnDepth });

                expect(mockSpawn).not.toHaveBeenCalled();
                expect(result.exitCode).toBe(1);
                expect(result.timedOut).toBe(false);
                expect(result.stderr).toContain('refusing to spawn');
                expect(result.stderr).toContain('maxSpawnDepth');
                expect(result.stdout).toBe('');
                expect(result.memoryLimitExceeded).toBe(false);
            });
        });

        it.each([
            [undefined, undefined, 'a top-level run under the default ceiling'],
            ['1', 2, 'a project whose own tests drive the runner, having raised the ceiling'],
        ])('still spawns at depth %s with ceiling %s — %s', async (envDepth, maxSpawnDepth) => {
            await withSpawnDepth(envDepth, async () => {
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000, maxSpawnDepth });
                mockChildProcess.closeHandler?.(0);
                const result = await resultPromise;

                expect(mockSpawn).toHaveBeenCalled();
                expect(result.exitCode).toBe(0);
            });
        });

        it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])('refuses invalid maxSpawnDepth %s before spawning', async (maxSpawnDepth) => {
            const result = await runBunTests({ bunPath: 'bun', timeout: 5000, maxSpawnDepth });

            expect(mockSpawn).not.toHaveBeenCalled();
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('expected a positive integer');
        });

        it('refuses without building argv or cloning the environment', async () => {
            await withSpawnDepth(String(DEFAULT_MAX_SPAWN_DEPTH), async () => {
                // The guard is the first thing runBunTests does, so a refusal must
                // not have touched the spawn path at all.
                await runBunTests({ bunPath: 'bun', timeout: 5000, bunArgs: ['--only'] });

                expect(mockSpawn).not.toHaveBeenCalled();
            });
        });
    });

    describe('process-group kill', () => {
        it('spawns detached so the child leads its own process group', async () => {
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(mockSpawn).toHaveBeenCalledWith(
                'bun',
                ['test'],
                expect.objectContaining({ detached: true })
            );
        });

        it('signals the process group on timeout, escalating to SIGKILL', async () => {
            jest.useFakeTimers();

            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 100 });
            jest.advanceTimersByTime(100 + 500 + 1);

            expect(mockKillProcessGroup).toHaveBeenCalledWith(12_345, 'SIGTERM');
            expect(mockKillProcessGroup).toHaveBeenCalledWith(12_345, 'SIGKILL');

            mockChildProcess.closeHandler?.(null);
            await resultPromise;

            jest.useRealTimers();
        });

        it('does not also signal the child directly when the group signal succeeded', async () => {
            jest.useFakeTimers();
            mockKillProcessGroup.mockImplementation(() => true);

            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 100 });
            jest.advanceTimersByTime(150);
            mockChildProcess.closeHandler?.(null);
            await resultPromise;

            expect(mockKillProcessGroup).toHaveBeenCalledWith(12_345, 'SIGTERM');
            expect(mockChildProcess.kill).not.toHaveBeenCalled();

            jest.useRealTimers();
        });

        it('falls back to the direct child when the group signal fails', async () => {
            jest.useFakeTimers();
            // The preload default already returns false; state it explicitly so the
            // test does not silently depend on that default.
            mockKillProcessGroup.mockImplementation(() => false);

            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 100 });
            jest.advanceTimersByTime(150);
            mockChildProcess.closeHandler?.(null);
            await resultPromise;

            expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

            jest.useRealTimers();
        });

        it('reaps every live child on signal cleanup', async () => {
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
            await Promise.resolve();

            // The child is live at this point: signal cleanup must reach it.
            killAllLiveChildren();
            expect(mockKillProcessGroup).toHaveBeenCalledWith(12_345, 'SIGKILL');

            // And a second sweep finds nothing, because the set was cleared.
            mockKillProcessGroup.mockClear();
            killAllLiveChildren();
            expect(mockKillProcessGroup).not.toHaveBeenCalled();

            mockChildProcess.closeHandler?.(0);
            await resultPromise;
        });

        it('stops tracking a child once it has closed, so cleanup does not signal a dead pid', async () => {
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
            await Promise.resolve();
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            killAllLiveChildren();

            expect(mockKillProcessGroup).not.toHaveBeenCalled();
        });

        it('stops tracking a child that failed to spawn, so cleanup does not signal a dead pid', async () => {
            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
            await Promise.resolve();
            mockChildProcess.errorHandler?.(new Error('spawn failed'));
            await resultPromise;

            killAllLiveChildren();

            expect(mockKillProcessGroup).not.toHaveBeenCalled();
        });

        it('attaches its signal listeners once and is idempotent thereafter', () => {
            const before = CLEANUP_SIGNAL_NAMES.map(s => process.listenerCount(s));

            expect(ensureSignalCleanup()).toBe(true);
            for(const [i, sig] of CLEANUP_SIGNAL_NAMES.entries()) {
                expect(process.listenerCount(sig)).toBe(before[i] + 1);
            }

            // A second call must not stack another listener on any signal.
            expect(ensureSignalCleanup()).toBe(false);
            for(const [i, sig] of CLEANUP_SIGNAL_NAMES.entries()) {
                expect(process.listenerCount(sig)).toBe(before[i] + 1);
            }

            removeSignalCleanup();
            for(const [i, sig] of CLEANUP_SIGNAL_NAMES.entries()) {
                expect(process.listenerCount(sig)).toBe(before[i]);
            }
        });

        it('registers its signal listeners only once across many spawns', async () => {
            const before = process.listenerCount('SIGINT');

            for(const _ of [1, 2, 3]) {
                const resultPromise = runBunTests({ bunPath: 'bun', timeout: 5000 });
                mockChildProcess.closeHandler?.(0);
                // eslint-disable-next-line no-await-in-loop -- sequential spawns: each must settle before the next
                await resultPromise;
            }

            // One listener was added in total, no matter how many spawns.
            expect(process.listenerCount('SIGINT') - before).toBe(1);
        });

        it('falls back to the direct child when the process has no pid', async () => {
            jest.useFakeTimers();
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- deliberately simulating a failed spawn with no pid
            (mockChildProcess as any).pid = undefined;

            const resultPromise = runBunTests({ bunPath: 'bun', timeout: 100 });
            jest.advanceTimersByTime(150);
            mockChildProcess.closeHandler?.(null);
            await resultPromise;

            expect(mockKillProcessGroup).not.toHaveBeenCalled();
            expect(mockChildProcess.kill).toHaveBeenCalledWith('SIGTERM');

            jest.useRealTimers();
        });
    });

    describe('inspector URL scraping tolerates a coloured banner', () => {
        // Verbatim from a real interactive terminal (bun 1.3.14, kitty, FORCE_COLOR=1).
        // bun dims the URL, so \x1B[2m lands between the newline and `ws://` —
        // exactly where the pattern expects whitespace only. A non-TTY run never
        // produces this, which is why it reads as a phantom failure.
        const COLOURED_BANNER = [
            '--------------------- Bun Inspector ---------------------',
            'Listening:',
            '  \u001B[2mws://127.0.0.1:59443/s5nbnuivpe\u001B[0m',
            'Inspect in browser:',
            '',
        ].join('\n');

        it('extracts the URL from a dimmed banner', async () => {
            const onInspectorReady = mock((_url: string) => undefined);
            const resultPromise = runBunTests({
                bunPath: 'bun', timeout: 5000, inspect: true, onInspectorReady,
            });
            await Promise.resolve();
            mockChildProcess.stderrHandler?.(Buffer.from(COLOURED_BANNER));
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(onInspectorReady).toHaveBeenCalledWith('ws://127.0.0.1:59443/s5nbnuivpe');
        });

        it('still extracts the URL from an uncoloured banner', async () => {
            const onInspectorReady = mock((_url: string) => undefined);
            const resultPromise = runBunTests({
                bunPath: 'bun', timeout: 5000, inspect: true, onInspectorReady,
            });
            await Promise.resolve();
            mockChildProcess.stderrHandler?.(Buffer.from('Listening:\n  ws://127.0.0.1:6499/plain\n'));
            mockChildProcess.closeHandler?.(0);
            await resultPromise;

            expect(onInspectorReady).toHaveBeenCalledWith('ws://127.0.0.1:6499/plain');
        });

        describe('stripAnsi', () => {
            it('removes CSI sequences', () => {
                expect(stripAnsi('\u001B[2mws://x\u001B[0m')).toBe('ws://x');
            });

            it('leaves the colon form of a colour, and CSI sequences with < = > parameters, as they are: what result scoring reads depends on it', () => {
                // These are what stripAnsi did before the diagnostics were added; the diagnostics have a stripper of their own.
                expect(stripAnsi('\u001B[38:2::255:0:0mname\u001B[0m')).toBe('\u001B[38:2::255:0:0mname');
                expect(stripAnsi('\u001B[4:3munderlined\u001B[4:0m')).toBe('\u001B[4:3munderlined\u001B[4:0m');
                expect(stripAnsi('a\u001B[<1;2Mb\u001B[>4;1mc\u001B[=7hd')).toBe('a\u001B[<1;2Mb\u001B[>4;1mc\u001B[=7hd');
            });

            it('removes an OSC-8 hyperlink wrapper', () => {
                expect(stripAnsi('\u001B]8;;http://a\u0007label\u001B]8;;\u0007')).toBe('label');
            });

            it('leaves plain text untouched', () => {
                expect(stripAnsi('Listening:\n  ws://127.0.0.1:1/x')).toBe('Listening:\n  ws://127.0.0.1:1/x');
            });
        });
    });
});
