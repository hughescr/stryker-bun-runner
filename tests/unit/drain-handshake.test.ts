/**
 * Unit tests for src/drain-handshake.ts: how each drain request of a launch is
 * proven (the first by a TestReporter.enable round trip, every later one, as
 * under --isolate, by the test events), and how a wait that proves nothing
 * falls back to the silence and ceiling bounds. A real InspectorClient is
 * driven through a fake socket, so its event bookkeeping is exercised too;
 * every wait runs on bun's fake clock.
 */

import type { Logger } from '@stryker-mutator/api/logging';
import { afterEach, beforeEach, describe, expect, it, jest, mock, spyOn } from 'bun:test';
import { DRAIN_ACK_ABSOLUTE_CEILING_MS, DRAIN_ACK_SILENCE_TIMEOUT_MS, DrainHandshake, formatGapIdList } from '../../src/drain-handshake.js';
import { InspectorClient } from '../../src/inspector/index.js';
import type { RunProfile } from '../../src/run-profile.js';
import { runUntilSettled, trackTimers, type TrackedTimers } from '../helpers/fake-clock.js';

const OPEN = 1;

/** A stand-in for the `ws` WebSocket the client dials: records what is sent, and lets a test deliver frames. */
class FakeSocket {
    readyState = OPEN;
    readonly sent: { id: number, method: string, params: unknown }[] = [];
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

    addEventListener(event: string, listener: (event: unknown) => void): void {
        this.listeners.set(event, [...this.listeners.get(event) ?? [], listener]);
    }

    send(data: string): void {
        this.sent.push(JSON.parse(data) as { id: number, method: string, params: unknown });
    }

    close(): void {
        this.readyState = 3;
        this.emit('close', { code: 1000, reason: '', wasClean: true });
    }

    emit(event: string, payload: unknown): void {
        for(const listener of this.listeners.get(event) ?? []) {
            listener(payload);
        }
    }

    frame(message: object): void {
        this.emit('message', { data: JSON.stringify(message) });
    }
}

/** A connected client and the socket behind it, with helpers that deliver TestReporter events. */
interface Harness {
    client: InspectorClient
    socket: FakeSocket
    found:  (id: number, type?: 'test' | 'describe') => void
    start:  (id: number) => void
    end:    (id: number, status?: string) => void
    /** Answer the last `TestReporter.enable` the client sent. */
    answer: () => void
}

async function connect(): Promise<Harness> {
    const socket = new FakeSocket();
    const client = new InspectorClient({
        url:            'ws://127.0.0.1:1/x',
        WebSocketClass: function() {
            return socket;
        } as unknown as ConstructorParameters<typeof InspectorClient>[0]['WebSocketClass'],
    });
    const connected = client.connect();
    socket.emit('open', {});
    await connected;
    return {
        client,
        socket,
        found:  (id, type = 'test') => socket.frame({ method: 'TestReporter.found', params: { id, name: `t${id}`, type } }),
        start:  id => socket.frame({ method: 'TestReporter.start', params: { id } }),
        end:    (id, status = 'pass') => socket.frame({ method: 'TestReporter.end', params: { id, status, elapsed: 1 } }),
        answer: () => {
            const request = socket.sent.findLast(sent => sent.method === 'TestReporter.enable');
            socket.frame({ id: request!.id, result: {} });
        },
    };
}

function createLogger(): Logger & { debug: ReturnType<typeof mock> } {
    return { debug: mock(), info: mock(), warn: mock(), error: mock(), trace: mock(), fatal: mock() } as unknown as Logger & { debug: ReturnType<typeof mock> };
}

/** The format and arguments of every debug line whose format starts with `prefix`. */
function debugLines(logger: { debug: ReturnType<typeof mock> }, prefix: string): unknown[][] {
    return (logger.debug.mock.calls as unknown[][]).filter(call => String(call[0]).startsWith(prefix));
}

/** Is `promise` still pending after every queued microtask has run? */
async function isPending(promise: Promise<unknown>): Promise<boolean> {
    for(let i = 0; i < 10; i++) {
        // eslint-disable-next-line no-await-in-loop -- microtask turns, one after another
        await Promise.resolve();
    }
    return Bun.peek.status(promise) === 'pending';
}

describe('DrainHandshake', () => {
    let harness: Harness;
    let logger: ReturnType<typeof createLogger>;
    let drain: DrainHandshake;
    let timers: TrackedTimers;

    beforeEach(async () => {
        jest.useFakeTimers();
        harness = await connect();
        logger = createLogger();
        drain = new DrainHandshake(harness.client, logger);
        timers = trackTimers();
    });

    afterEach(() => {
        timers.restore();
        jest.useRealTimers();
    });

    /** Serve the launch's first request with a round trip that bun answers. */
    async function firstRequestAcknowledged(startedTests: number): Promise<void> {
        const settled = drain.handle({ startedTests });
        harness.answer();
        await settled;
    }

    describe('the first request of a launch', () => {
        it('is answered once the TestReporter.enable round trip is, with a timeout above the ceiling', async () => {
            const settled = drain.handle({ startedTests: 1 });

            expect(harness.socket.sent).toEqual([
                { id: 1, method: 'TestReporter.enable', params: {} },
            ]);
            expect(await isPending(settled)).toBe(true);
            harness.answer();
            await settled;

            expect(drain.settlements).toEqual(['ack']);
            expect(drain.proven).toBe(true);
            expect(drain.describe()).toBe('settled via ack');
            expect(timers.pending()).toBe(0);
            // The round trip's own timeout is set above the ceiling, so the ceiling governs.
            expect(timers.delays).toContain(DRAIN_ACK_ABSOLUTE_CEILING_MS + 1000);
        });

        it('is not answered from the test events, however complete they look: without --isolate one request covers every file', async () => {
            harness.found(1);
            harness.start(1);
            harness.end(1);

            const { fakeMs } = await runUntilSettled(drain.handle({ startedTests: 1 }));

            expect(drain.settlements).toEqual(['silence']);
            expect(fakeMs).toBe(DRAIN_ACK_SILENCE_TIMEOUT_MS);
        });

        it('settles via send-rejected, keeping the error text, when the round trip is rejected', async () => {
            harness.socket.readyState = 3;

            await drain.handle({ startedTests: 0 });

            expect(drain.settlements).toEqual(['send-rejected']);
            expect(drain.rejection).toBe('WebSocket not connected');
            expect(debugLines(logger, 'Inspector drain round-trip rejected')).toEqual([
                ['Inspector drain round-trip rejected before any wait bound was hit: %s', 'WebSocket not connected'],
            ]);
            expect(debugLines(logger, 'Inspector drain wait gave up')).toEqual([]);
        });

        it('gives up at the ceiling while frames keep arriving, and leaves no timer behind', async () => {
            const settled = drain.handle({ startedTests: 1 });
            for(let elapsed = 0; elapsed < DRAIN_ACK_ABSOLUTE_CEILING_MS; elapsed += 1000) {
                jest.advanceTimersByTime(1000);
                // Something still arrives every second: never silent.
                harness.socket.frame({ method: 'Heap.garbageCollected', params: {} });
            }
            await settled;

            expect(drain.settlements).toEqual(['ceiling']);
            expect(debugLines(logger, 'Inspector drain wait gave up')).toEqual([
                ['Inspector drain wait gave up: %s', `${DRAIN_ACK_ABSOLUTE_CEILING_MS}ms absolute ceiling reached`],
            ]);
            // What is left is the unanswered round trip's own request timer, which closing the client clears.
            expect(timers.pending()).toBe(1);
            await harness.client.close();
            expect(timers.pending()).toBe(0);
        });
    });

    describe('a later request (one per test file under --isolate)', () => {
        it('is answered at once, with no round trip and no timer, when its file\'s events have all arrived', async () => {
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await firstRequestAcknowledged(1);
            harness.found(2);
            harness.found(3);
            harness.start(2);
            harness.end(2);
            harness.end(3, 'skip');
            const sentBefore = harness.socket.sent.length;
            const delaysBefore = timers.delays.length;

            await drain.handle({ startedTests: 1 });

            expect(drain.settlements).toEqual(['ack', 'events']);
            expect(drain.proven).toBe(true);
            expect(drain.describe()).toBe('2 requests: ack (1), events (1)');
            expect(harness.socket.sent).toHaveLength(sentBefore);
            expect(timers.delays).toHaveLength(delaysBefore);
            expect(debugLines(logger, 'Drain-request %d of this launch')).toEqual([[
                'Drain-request %d of this launch (bun evaluated the preload again, as --isolate does for each test file, and answers no inspector command after the first file): '
                + '%s: %s test start(s) expected, %d received, %d test(s) running, %d of %d test(s) found since the previous request without an end',
                2, 'proving it from the test events', '2', 2, 0, 0, 2,
            ]]);
        });

        it('waits for the event that completes the proof, and no longer: the end of the last test, then of a trailing skipped test', async () => {
            await firstRequestAcknowledged(0);
            const settled = drain.handle({ startedTests: 2 });
            expect(await isPending(settled)).toBe(true);

            harness.found(1);
            harness.found(2);
            harness.found(3);
            harness.start(1);
            harness.end(1);
            expect(await isPending(settled)).toBe(true);
            harness.start(2);
            // Both starts are in, but test 2 is still running.
            expect(await isPending(settled)).toBe(true);
            harness.end(2);
            // Test 3 (a skipped test after the last one that ran) has not ended yet.
            expect(await isPending(settled)).toBe(true);
            harness.end(3, 'skip');
            await settled;

            expect(drain.settlements).toEqual(['ack', 'events']);
            expect(timers.pending()).toBe(0);
        });

        it('counts a retried test\'s attempts: one start each, one end', async () => {
            await firstRequestAcknowledged(0);
            const settled = drain.handle({ startedTests: 3 });
            harness.found(1);
            harness.start(1);
            harness.start(1);
            expect(await isPending(settled)).toBe(true);
            harness.start(1);
            harness.end(1);
            await settled;

            expect(drain.settlements).toEqual(['ack', 'events']);
        });

        it('adds the counts of every request so far: a later file\'s starts do not stand in for this one\'s', async () => {
            // File 1 ran two tests; file 2 runs one. Two starts are already in, but they were file 1's.
            harness.found(1);
            harness.found(2);
            harness.start(1);
            harness.end(1);
            harness.start(2);
            harness.end(2);
            await firstRequestAcknowledged(2);
            const settled = drain.handle({ startedTests: 1 });
            harness.found(3);
            // A test found, not yet started, would already be ended if the window were all it took: it is not.
            expect(await isPending(settled)).toBe(true);
            harness.start(3);
            harness.end(3);
            await settled;

            expect(drain.settlements).toEqual(['ack', 'events']);
        });

        it('is answered from a file whose tests were all skipped (no start is due), once their end events are in', async () => {
            await firstRequestAcknowledged(0);
            const settled = drain.handle({ startedTests: 0 });
            expect(await isPending(settled)).toBe(true);
            harness.found(1);
            harness.found(2, 'describe');
            harness.found(3);
            harness.end(1, 'skip');
            expect(await isPending(settled)).toBe(true);
            harness.end(3, 'todo');
            await settled;

            expect(drain.settlements).toEqual(['ack', 'events']);
        });

        it('starts its window where the previous request settled: an earlier file\'s test that never ends does not hold it up', async () => {
            // Test 1 is filtered out by .only in the first file: found, never started or ended.
            harness.found(1);
            harness.found(2);
            harness.start(2);
            harness.end(2);
            await firstRequestAcknowledged(1);
            harness.found(3);
            harness.start(3);
            harness.end(3);

            await drain.handle({ startedTests: 1 });

            expect(drain.settlements).toEqual(['ack', 'events']);
        });

        it('falls back to the silence bound when a test end never arrives (a lost event), and says so', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.start(1);
            // ...and the end event of test 1 is lost.

            const { fakeMs } = await runUntilSettled(drain.handle({ startedTests: 1 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
            expect(fakeMs).toBe(DRAIN_ACK_SILENCE_TIMEOUT_MS);
            expect(drain.proven).toBe(false);
            expect(drain.describe()).toBe('2 requests: ack (1), silence (1)');
            expect(debugLines(logger, 'Inspector drain wait gave up')).toEqual([
                ['Inspector drain wait gave up: %s', `${DRAIN_ACK_SILENCE_TIMEOUT_MS}ms of inspector silence (limit ${DRAIN_ACK_SILENCE_TIMEOUT_MS}ms)`],
            ]);
            expect(timers.pending()).toBe(0);
        });

        it('falls back to the silence bound when the start events never reach the count', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.start(1);
            harness.end(1);

            await runUntilSettled(drain.handle({ startedTests: 2 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
        });

        it('falls back to the silence bound for a file with no test found since the previous request (nothing proves its events are in)', async () => {
            await firstRequestAcknowledged(0);

            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
        });

        it('cannot be proven from the events once a request carried no count, then or later', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.end(1, 'skip');
            await runUntilSettled(drain.handle({ startedTests: undefined }));
            harness.found(2);
            harness.end(2, 'skip');
            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence', 'silence']);
            expect(debugLines(logger, 'Drain-request %d of this launch').map(call => call[3])).toEqual(['undefined', 'undefined']);
        });

        it('takes a call without a request as a request without a count', async () => {
            const first = drain.handle();
            harness.answer();
            await first;
            harness.found(1);
            harness.end(1, 'skip');

            // With a count of 0 for the first request, these events would prove the second.
            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
        });

        it('settles via closed, at once, when the inspector connection closes before the events prove it', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.start(1);
            const settled = drain.handle({ startedTests: 1 });
            expect(await isPending(settled)).toBe(true);

            harness.socket.close();
            await settled;

            expect(drain.settlements).toEqual(['ack', 'closed']);
            expect(debugLines(logger, 'Inspector connection closed before')).toEqual([
                ['Inspector connection closed before the test events proved drain-request %d', 2],
            ]);
            expect(timers.pending()).toBe(0);
        });

        it('settles via closed when the runner closes the client during the wait', async () => {
            await firstRequestAcknowledged(0);
            const settled = drain.handle({ startedTests: 1 });
            expect(await isPending(settled)).toBe(true);

            await harness.client.close();
            await settled;

            expect(drain.settlements).toEqual(['ack', 'closed']);
        });

        it('settles via closed at once when the connection had already closed', async () => {
            await firstRequestAcknowledged(0);
            harness.socket.close();

            await drain.handle({ startedTests: 1 });

            expect(drain.settlements).toEqual(['ack', 'closed']);
        });

        it('is not proven while a test is still running, though the counts and this file\'s tests are complete', async () => {
            // The first file's test started and its end event never came.
            harness.found(1);
            harness.start(1);
            await firstRequestAcknowledged(1);
            harness.found(2);
            harness.start(2);
            harness.end(2);

            await runUntilSettled(drain.handle({ startedTests: 1 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
        });

        it('stops reading the events once a wait on them settles, whichever way', async () => {
            await firstRequestAcknowledged(0);
            const proven = drain.handle({ startedTests: 1 });
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await proven;
            const givenUp = runUntilSettled(drain.handle({ startedTests: 1 }));
            await givenUp;
            const progressReads = spyOn(harness.client, 'getTestProgress');

            harness.found(2);
            harness.start(2);
            harness.end(2);
            harness.socket.close();
            const reads = progressReads.mock.calls.length;
            progressReads.mockRestore();

            expect(reads).toBe(0);
            expect(drain.settlements).toEqual(['ack', 'events', 'silence']);
        });

        it('stops listening to the events once settled', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.end(1, 'skip');
            await drain.handle({ startedTests: 0 });
            const pendingWait = drain.handle({ startedTests: 1 });
            harness.found(2);
            harness.start(2);
            harness.end(2);
            await pendingWait;
            const settlements = [...drain.settlements];

            // Later events and a close change nothing.
            harness.found(3);
            harness.socket.close();
            await Promise.resolve();

            expect(drain.settlements).toEqual(settlements);
            expect(settlements).toEqual(['ack', 'events', 'events']);
        });
    });

    describe('after a request of the launch that was not proven', () => {
        /** The reason (second argument) of each 'Drain-request %d of this launch' line, by request number. */
        function proofPlans(): unknown[][] {
            return debugLines(logger, 'Drain-request %d of this launch').map(call => [call[1], call[2]]);
        }

        // File A: one passing test (the round trip proves it). File B: one test.skip, whose
        // found and end frames are held up until B's request has settled by silence. File C:
        // an empty describe block marked .only and a test that .only leaves out: two found frames, a count of 0.
        async function fileAProvenFileBBySilence(): Promise<void> {
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await firstRequestAcknowledged(1);
            await runUntilSettled(drain.handle({ startedTests: 0 }));
        }

        it('does not take an earlier file\'s late events for this file\'s: B\'s frames arriving during C\'s wait prove nothing, and C waits for the silence bound', async () => {
            await fileAProvenFileBBySilence();
            const fileC = runUntilSettled(drain.handle({ startedTests: 0 }));
            // B's late frames: with the window reset at B's settlement, they would look like a complete file C.
            harness.found(2);
            harness.end(2, 'skip');
            // C's own frames.
            harness.found(3, 'describe');
            harness.found(4);
            const { fakeMs } = await fileC;

            expect(drain.settlements).toEqual(['ack', 'silence', 'silence']);
            expect(fakeMs).toBe(DRAIN_ACK_SILENCE_TIMEOUT_MS);
            expect(drain.proven).toBe(false);
            expect(drain.describe()).toBe('3 requests: ack (1), silence (2)');
            expect(proofPlans()).toEqual([
                [2, 'proving it from the test events'],
                [3, 'not proving it from the test events, since drain-request 2 settled via silence; waiting for the silence bound instead'],
            ]);
        });

        it('does not take them for this file\'s when they arrived before its request either', async () => {
            await fileAProvenFileBBySilence();
            harness.found(2);
            harness.end(2, 'skip');

            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence', 'silence']);
        });

        it('never proves a later request from the events again, and names the first request that was not proven', async () => {
            await fileAProvenFileBBySilence();
            await runUntilSettled(drain.handle({ startedTests: 0 }));
            const fourth = runUntilSettled(drain.handle({ startedTests: 1 }));
            harness.found(5);
            harness.start(5);
            harness.end(5);
            await fourth;

            expect(drain.settlements).toEqual(['ack', 'silence', 'silence', 'silence']);
            expect(proofPlans().at(-1)).toEqual([4, 'not proving it from the test events, since drain-request 2 settled via silence; waiting for the silence bound instead']);
        });

        it('falls back after the first request\'s round trip was rejected, however complete the events look', async () => {
            harness.socket.readyState = 3;
            await drain.handle({ startedTests: 0 });
            harness.socket.readyState = OPEN;
            harness.found(1);
            harness.end(1, 'skip');

            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['send-rejected', 'silence']);
            expect(proofPlans()).toEqual([[2, 'not proving it from the test events, since drain-request 1 settled via send-rejected; waiting for the silence bound instead']]);
        });

        it('falls back after a request the sync server dropped unserved: its count never joined the sum', async () => {
            await firstRequestAcknowledged(0);
            // File B ran one test, and its request was dropped; file C runs none.
            drain.requestDropped({ startedTests: 1 });
            harness.found(1);
            harness.start(1);
            harness.end(1);

            await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
            expect(proofPlans()).toEqual([[2, 'not proving it from the test events, since a drain request was dropped unserved; waiting for the silence bound instead']]);
            expect(debugLines(logger, 'Drain request dropped unserved')).toEqual([[
                'Drain request dropped unserved (its client went away first), with a count of %s: no later request of this launch can be proven from the test events', '1',
            ]]);
        });

        it('still settles via closed at once when the connection closes during a fallback wait', async () => {
            await fileAProvenFileBBySilence();
            const fileC = drain.handle({ startedTests: 0 });
            expect(await isPending(fileC)).toBe(true);

            harness.socket.close();
            await fileC;

            expect(drain.settlements).toEqual(['ack', 'silence', 'closed']);
        });

        it('uses the silence bound it was given', async () => {
            drain = new DrainHandshake(harness.client, logger, undefined, 500);
            await firstRequestAcknowledged(0);

            const { fakeMs } = await runUntilSettled(drain.handle({ startedTests: 0 }));

            expect(drain.settlements).toEqual(['ack', 'silence']);
            expect(fakeMs).toBe(500);
        });
    });

    describe('after every earlier request of the launch was proven', () => {
        it('proves the next file from its own frames: B\'s frames arrived during B\'s wait, C\'s during C\'s', async () => {
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await firstRequestAcknowledged(1);
            const fileB = drain.handle({ startedTests: 0 });
            harness.found(2);
            harness.end(2, 'skip');
            await fileB;
            const fileC = drain.handle({ startedTests: 0 });
            expect(await isPending(fileC)).toBe(true);
            harness.found(3, 'describe');
            harness.found(4);
            harness.end(4, 'skip');
            await fileC;

            expect(drain.settlements).toEqual(['ack', 'events', 'events']);
            expect(drain.proven).toBe(true);
        });

        it('still cannot prove a file whose only test .only leaves out (found, never ended): it waits for the silence bound', async () => {
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await firstRequestAcknowledged(1);
            const fileB = drain.handle({ startedTests: 0 });
            harness.found(2);
            harness.end(2, 'skip');
            await fileB;
            const fileC = runUntilSettled(drain.handle({ startedTests: 0 }));
            harness.found(3, 'describe');
            harness.found(4);
            await fileC;

            expect(drain.settlements).toEqual(['ack', 'events', 'silence']);
        });
    });

    describe('its log lines', () => {
        it('logs each request and how it settled, with the events and gaps seen during the wait', async () => {
            harness.found(1);
            harness.found(3);
            const settled = drain.handle({ startedTests: 1 });
            harness.start(1);
            harness.end(1);
            harness.found(2);
            harness.answer();
            await settled;

            expect(debugLines(logger, 'Drain-request received')).toEqual([
                ['Drain-request received: %d/%d/%d found/start/end events received so far; %d found-id gap(s)%s', 2, 0, 0, 1, ' [2]'],
            ]);
            const [settledLine] = debugLines(logger, 'Drain handler settled via %s');
            expect(settledLine).toEqual([
                'Drain handler settled via %s after %dms; events during wait +%d/+%d/+%d found/start/end; found-id gaps %d -> %d%s',
                'ack', 0, 1, 1, 1, 1, 0, '',
            ]);
        });

        it('flags a proof that resolved while found-id gaps remain', async () => {
            harness.found(1);
            harness.found(3);
            harness.start(1);
            harness.end(1);
            harness.start(3);
            harness.end(3);
            await firstRequestAcknowledged(2);
            harness.found(5);
            harness.end(5, 'skip');
            await drain.handle({ startedTests: 0 });

            expect(debugLines(logger, 'Drain handler settled via %s').map(call => call.at(-1))).toEqual([
                ' — ack resolved but gaps remain: the ack may under-prove drain',
                ' — events resolved but gaps remain: the events may under-prove drain',
            ]);
        });

        it('does not flag gaps when the wait gave up rather than proving anything', async () => {
            harness.found(1);
            harness.found(3);

            await runUntilSettled(drain.handle({ startedTests: 1 }));

            expect(debugLines(logger, 'Drain handler settled via %s').map(call => [call[1], call.at(-2), call.at(-1)])).toEqual([['silence', 1, '']]);
        });

        it('marks when each request arrived and settled on the run profile', async () => {
            const at = mock();
            drain = new DrainHandshake(harness.client, logger, { at } as unknown as RunProfile);

            await firstRequestAcknowledged(0);

            expect(at.mock.calls).toEqual([['drainRequest'], ['drainSettled']]);
        });
    });

    describe('describe() and proven', () => {
        it('reports a launch with no request as never requested, and not proven', () => {
            expect(drain.describe()).toBe('never requested');
            expect(drain.proven).toBe(false);
        });

        it('reports a request still waiting as not settled, and not proven', async () => {
            const waiting = drain.handle({ startedTests: 0 });
            expect(drain.describe()).toBe('requested, not settled');
            expect(drain.proven).toBe(false);
            harness.answer();
            await waiting;
            expect(drain.describe()).toBe('settled via ack');

            const second = drain.handle({ startedTests: 1 });
            expect(drain.describe()).toBe('2 requests: ack (1), not settled (1)');
            expect(drain.proven).toBe(false);
            harness.found(1);
            harness.start(1);
            harness.end(1);
            await second;
            expect(drain.describe()).toBe('2 requests: ack (1), events (1)');
        });

        it('counts each reason in order of first appearance', async () => {
            await firstRequestAcknowledged(0);
            harness.found(1);
            harness.end(1, 'skip');
            await drain.handle({ startedTests: 0 });
            await runUntilSettled(drain.handle({ startedTests: 0 }));
            await runUntilSettled(drain.handle({ startedTests: 0 }));
            harness.socket.close();
            await drain.handle({ startedTests: 0 });

            expect(drain.describe()).toBe('5 requests: ack (1), events (1), silence (2), closed (1)');
        });

        it('adds the requests dropped unserved, and is not proven then, though every request served was', async () => {
            await firstRequestAcknowledged(0);
            drain.requestDropped({ startedTests: 1 });

            expect(drain.settlements).toEqual(['ack']);
            expect(drain.proven).toBe(false);
            expect(drain.describe()).toBe('settled via ack; 1 dropped unserved');
            drain.requestDropped({ startedTests: undefined });
            expect(drain.describe()).toBe('settled via ack; 2 dropped unserved');
        });

        it('reports a launch whose only request was dropped as never requested, dropped unserved, and not proven', () => {
            drain.requestDropped({ startedTests: 0 });

            expect(drain.describe()).toBe('never requested; 1 dropped unserved');
            expect(drain.proven).toBe(false);
        });
    });
});

describe('formatGapIdList', () => {
    it('is empty with no gaps, and lists up to 20 ids', () => {
        expect(formatGapIdList([])).toBe('');
        expect(formatGapIdList([4])).toBe(' [4]');
        const twenty = Array.from({ length: 20 }, (_, i) => i + 1);
        expect(formatGapIdList(twenty)).toBe(` [${twenty.join(',')}]`);
        expect(formatGapIdList([...twenty, 21])).toBe(` [${twenty.join(',')},…]`);
    });
});
