/**
 * The dry run's drain handshake, runner side: when the coverage preload's
 * tests are done it sends a drain request on the sync socket and waits for
 * 'drained', and the runner answers only once it has proof that it has
 * received every inspector event the child sent before the request. Without
 * it, a runner that fell behind on a busy machine would lose whatever it had
 * not processed when the child exited. See "The drain handshake" in
 * docs/internals.md.
 *
 * Two proofs, both resting on the one ordered inspector connection that the
 * test events arrive on:
 * - The first request of a launch is answered after a `TestReporter.enable`
 *   round trip: its reply comes after every event bun sent before it.
 * - A later request only exists when bun evaluated the preload again in the
 *   same process, which is what `--isolate` does for each test file, and bun
 *   (1.4.0 to 1.4.6 at least) answers no inspector command at all once the
 *   first file's global has been replaced, while it still sends the test
 *   events. Such a request is answered from the events: see
 *   {@link DrainHandshake} for the rule and why it proves the drain.
 * Either way the wait gives up after {@link DRAIN_ACK_SILENCE_TIMEOUT_MS} of
 * inspector silence or at {@link DRAIN_ACK_ABSOLUTE_CEILING_MS}, and the child
 * is answered then too, so it is released rather than left to time out; the
 * dry run then warns, and its completeness gate checks what arrived.
 */

import type { Logger } from '@stryker-mutator/api/logging';
import type { InspectorClient } from './inspector/index.js';
import type { RunProfile } from './run-profile.js';
import type { DrainRequest } from './utils/index.js';

/**
 * Give up a drain wait after this much TRUE silence — no frames of any kind
 * received on the inspector connection (see InspectorClient.getMsSinceLastFrame).
 * A genuinely dead stream waits this long; a stream still making progress is
 * not bounded by this value at all, only by DRAIN_ACK_ABSOLUTE_CEILING_MS.
 */
export const DRAIN_ACK_SILENCE_TIMEOUT_MS = 4000;
/**
 * Hard backstop on a drain wait's TOTAL time regardless of ongoing progress —
 * pure hang prevention, not the primary bound. Must stay BELOW the preload's
 * DRAIN_ACK_TIMEOUT_MS (40000ms, src/templates/coverage-preload.ts), which is
 * the true outermost backstop, and is added to the dry-run child's kill
 * timeout (see the runBunTests call in BunTestRunner's dry run) so the
 * whole-process kill timer cannot fire before this ceiling can matter.
 */
export const DRAIN_ACK_ABSOLUTE_CEILING_MS = 30_000;
/** Poll cadence of raceAgainstSilence's progress check. */
const DRAIN_SILENCE_POLL_INTERVAL_MS = 250;
/** Cap on individually listed found-id gaps in drain diagnostic log lines. */
const MAX_GAP_IDS_LISTED = 20;

/**
 * How a drain request settled: proven by the round trip ('ack') or by the
 * test events ('events'), or one of the give-up paths: inspector silence, the
 * absolute ceiling, the round trip rejected, or the inspector connection
 * closed before the events proved anything.
 */
export type DrainSettleReason = 'ack' | 'events' | 'silence' | 'ceiling' | 'send-rejected' | 'closed';

/** What the handshake reads from the inspector connection. */
export type DrainInspector = Pick<InspectorClient, 'send' | 'getMsSinceLastFrame' | 'getEventCounts' | 'getFoundIdGaps' | 'getTestProgress' | 'startProgressWindow' | 'onProgress' | 'hasClosed'>;

/** Rejection type for raceAgainstSilence, carrying WHICH bound fired. */
class DrainWaitTimeoutError extends Error {
    readonly reason: 'silence' | 'ceiling';
    constructor(message: string, reason: 'silence' | 'ceiling') {
        super(message);
        // Stryker disable next-line StringLiteral: this.name is never read anywhere in this codebase — only .reason drives behavior — cosmetic Error API surface only, not functionally observable
        this.name = 'DrainWaitTimeoutError';
        this.reason = reason;
    }
}

/** Rejection of a wait on the test events whose connection closed first: no further event can come. */
class InspectorClosedError extends Error {}

/**
 * A promise that rejects once EITHER `absoluteCeilingMs` total has elapsed
 * since the call, OR at least `silenceMs` has elapsed since the call AND the
 * inspector connection has received no frames at all for `silenceMs` —
 * whichever a poll tick observes first. Polls on an interval instead of a
 * fixed timer so ongoing frame arrival (proof a backlog is still draining)
 * keeps deferring the give-up.
 *
 * The silence check is deliberately anchored to THIS CALL's elapsed time, not
 * only to {@link InspectorClient.getMsSinceLastFrame}'s connection-wide clock:
 * that clock can already be stale the instant this function is invoked (e.g.
 * the final test ran for several seconds with no inspector traffic in
 * flight), and using it alone would let the very first poll tick give up
 * before the proof this call is racing against ever got a real window to
 * arrive. Requiring elapsed-since-call to also clear `silenceMs` guarantees
 * this call always waits at least `silenceMs` from its own start before
 * silence can be the reason it gives up. The ceiling is checked first so
 * that if both bounds are satisfied on the same tick (e.g. the event loop
 * stalls and resumes well past the ceiling), the more severe bound is the one
 * reported.
 *
 * `cancel()` MUST be called once the caller's race is decided: an uncleared
 * interval keeps the event loop alive indefinitely. The interval is cleared
 * ONLY there, not on rejection: the caller awaits the race and reaches
 * `cancel()` in the same microtask chain as the rejection, before the next
 * poll tick can fire, so a second clearing site could never be observed.
 */
function raceAgainstSilence(
    inspector: DrainInspector,
    silenceMs: number,
    absoluteCeilingMs: number
): { promise: Promise<never>, cancel: () => void } {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setInterval>;
    const promise = new Promise<never>((_resolve, reject) => {
        timer = setInterval(() => {
            const sinceLastFrame = inspector.getMsSinceLastFrame();
            const totalElapsed = Date.now() - startedAt;
            if(totalElapsed >= absoluteCeilingMs) {
                reject(new DrainWaitTimeoutError(`${absoluteCeilingMs}ms absolute ceiling reached`, 'ceiling'));
            } else if(totalElapsed >= silenceMs && sinceLastFrame >= silenceMs) {
                reject(new DrainWaitTimeoutError(`${sinceLastFrame}ms of inspector silence (limit ${silenceMs}ms)`, 'silence'));
            }
        }, DRAIN_SILENCE_POLL_INTERVAL_MS);
    });
    return { promise, cancel: () => clearInterval(timer) };
}

/** ' [1,2,3]' / ' [first 20,…]' suffix for gap log lines; '' when no gaps. */
export function formatGapIdList(gaps: readonly number[]): string {
    if(gaps.length === 0) {
        return '';
    }
    const shown = gaps.slice(0, MAX_GAP_IDS_LISTED).join(',');
    return gaps.length > MAX_GAP_IDS_LISTED ? ` [${shown},…]` : ` [${shown}]`;
}

/** Whether a request settled with a proof of drain, rather than by giving up. */
function isProof(reason: DrainSettleReason): boolean {
    return reason === 'ack' || reason === 'events';
}

/** What a proof's `stop` is when there is nothing to stop. */
const nothingToStop = (): void => undefined;

/** A pending proof that the drain loop can stop waiting on. */
interface PendingProof {
    promise: Promise<'ack' | 'events'>
    stop:    () => void
}

/**
 * The drain handshake of one launch of the dry-run child: {@link handle}
 * serves each drain request (the sync server hands them over one at a time,
 * in arrival order) and records how it settled.
 *
 * A request after the first is answered from the test events. It carries the
 * number of times this preload's `beforeEach` ran in its evaluation of the
 * preload: one per test attempt, retries included, so the counts of all
 * requests so far add up to the test start events the launch has sent (an
 * earlier project preload's `beforeEach` that throws can make a count smaller,
 * on a run that is failing anyway, never larger). The next file's tests do not
 * start before this request is answered. The
 * request is proven once, all at the same time:
 * 1. the test start events received reach that sum;
 * 2. no test that started is still waiting for its end event;
 * 3. at least one test was found since the previous request settled, and
 *    every test found since then has its end event.
 * Why that is every event bun sent before the request: the events come over
 * one ordered connection, and within a test file bun sends every found event
 * before the first start or end event. Every earlier request was proven, so
 * every event of the earlier files had arrived when the previous one settled,
 * and what was found since is this file's. By (3) one of its end events has
 * arrived, so all of its found events have, and each of its tests has ended:
 * skipped, pending and filtered-by-name tests get an end event with no start,
 * so the last event of the file, an end event, has arrived, and with it
 * everything before it. (1) and (2) make the same true of the run tests'
 * events from the counts alone. The completeness gate's exact comparison of
 * the preload's per-test coverage keys with the start events (one each per
 * beforeEach) fails any run whose counts would not match.
 *
 * The proof needs every earlier request of the launch to have been proven:
 * after one that was not (it settled by silence, the ceiling, a closed
 * connection or a rejected round trip, or the sync server dropped it unserved,
 * see {@link requestDropped}), a late event of an earlier file can stand in
 * for one of this file's. So from then on every request of the launch falls
 * back to the silence bound, and none is reported proven. Some files can never
 * meet (3) either: a file with no tests, and tests that get a found event and
 * nothing else (filtered out by `.only`, or under a failed `beforeAll`). Their
 * request falls back to the silence bound too, as every request did when
 * nothing else could prove it.
 */
export class DrainHandshake {
    /** How each request settled, in order. */
    readonly settlements:   DrainSettleReason[] = [];
    /** The error text of the last round trip that was rejected ('send-rejected'). */
    rejection:              string | undefined;
    /** Requests served so far. */
    private requests = 0;
    /** Requests the sync server dropped without serving them (see {@link requestDropped}). */
    private dropped = 0;
    /** The test start events the requests so far add up to; undefined once one carried no count. */
    private expectedStarts: number | undefined = 0;
    /** Why a later request can no longer be proven from the events: the first request of the launch that was not proven. */
    private unprovenSince:  string | undefined;

    /**
   * @param silenceMs the silence bound of each wait; {@link DRAIN_ACK_SILENCE_TIMEOUT_MS}
   *   except in tests that need a fallback shorter than that with a real bun child.
   */
    constructor(
        private readonly inspector: DrainInspector,
        private readonly logger: Logger,
        private readonly profile?: RunProfile,
        private readonly silenceMs = DRAIN_ACK_SILENCE_TIMEOUT_MS
    ) {}

    /** Whether at least one request arrived, none was dropped, and every request has settled with a proof ('ack' or 'events'). */
    get proven(): boolean {
        return this.requests > 0 && this.dropped === 0 && this.settlements.length === this.requests && this.settlements.every(reason => isProof(reason));
    }

    /**
   * How the handshake went, for log lines: 'never requested', 'settled via
   * <reason>' or 'requested, not settled' (the child went away during the
   * wait), or for several requests (one per test file under `--isolate`)
   * '<n> requests: <reason> (<count>), …' in order of first appearance, then
   * 'not settled (<count>)'; followed by '; <n> dropped unserved' when the
   * sync server dropped any.
   */
    describe(): string {
        const served = this.describeServed();
        return this.dropped === 0 ? served : `${served}; ${this.dropped} dropped unserved`;
    }

    /** {@link describe} without the dropped requests. */
    private describeServed(): string {
        if(this.requests === 0) {
            return 'never requested';
        }
        if(this.requests === 1) {
            return this.settlements.length === 1 ? `settled via ${this.settlements[0]}` : 'requested, not settled';
        }
        const counts = new Map<string, number>();
        for(const reason of this.settlements) {
            counts.set(reason, (counts.get(reason) ?? 0) + 1);
        }
        const unsettled = this.requests - this.settlements.length;
        if(unsettled > 0) {
            counts.set('not settled', unsettled);
        }
        const byReason = [...counts].map(([how, count]) => `${how} (${count})`);
        return `${this.requests} requests: ${byReason.join(', ')}`;
    }

    /**
   * The sync server dropped a request without serving it (its client
   * disconnected while it was queued, or the server closed): its count never
   * joins the sum, so no later request of the launch can be proven from the
   * events, and the launch is not proven.
   */
    requestDropped(request: DrainRequest): void {
        this.dropped++;
        this.unprovenSince ??= 'a drain request was dropped unserved';
        this.logger.debug('Drain request dropped unserved (its client went away first), with a count of %s: no later request of this launch can be proven from the test events', String(request.startedTests));
    }

    /**
   * Serve one drain request: resolve once it is proven or the wait gave up
   * (never reject: the sync server answers the child only on resolve, and a
   * child that is not answered idles out its own 40 s backstop).
   */
    async handle(request?: DrainRequest): Promise<void> {
        const receivedAt = Date.now();
        this.profile?.at('drainRequest');
        this.requests++;
        const startedTests = request?.startedTests;
        this.expectedStarts = this.expectedStarts === undefined || startedTests === undefined
            ? undefined
            : this.expectedStarts + startedTests;
        const countsAtRequest = this.inspector.getEventCounts();
        const gapsAtRequest = this.inspector.getFoundIdGaps();
        // debug, not warn: every healthy dry run performs this handshake. The one
        // abnormal-data warn (if any) is emitted after the child exits.
        this.logger.debug(
            'Drain-request received: %d/%d/%d found/start/end events received so far; %d found-id gap(s)%s',
            countsAtRequest.found, countsAtRequest.start, countsAtRequest.end,
            gapsAtRequest.length, formatGapIdList(gapsAtRequest)
        );

        const reason = await this.prove();

        this.profile?.at('drainSettled');
        this.settlements.push(reason);
        if(!isProof(reason)) {
            this.unprovenSince ??= `drain-request ${this.requests} settled via ${reason}`;
        }
        // The next request looks only at the tests found from here on (condition 3 of the class doc).
        this.inspector.startProgressWindow();
        const countsAtSettle = this.inspector.getEventCounts();
        const gapsAtSettle = this.inspector.getFoundIdGaps();
        this.logger.debug(
            'Drain handler settled via %s after %dms; events during wait +%d/+%d/+%d found/start/end; found-id gaps %d -> %d%s',
            reason, Date.now() - receivedAt,
            countsAtSettle.found - countsAtRequest.found,
            countsAtSettle.start - countsAtRequest.start,
            countsAtSettle.end - countsAtRequest.end,
            gapsAtRequest.length, gapsAtSettle.length,
            isProof(reason) && gapsAtSettle.length > 0
                ? ` — ${reason} resolved but gaps remain: the ${reason} may under-prove drain`
                : ''
        );
    }

    /** Wait for this request's proof, or give up; never rejects. */
    private async prove(): Promise<DrainSettleReason> {
        const first = this.requests === 1;
        // See the class doc: the events prove a request only while every earlier one was proven.
        const provable = this.unprovenSince === undefined;
        if(!first) {
            const progress = this.inspector.getTestProgress();
            this.logger.debug(
                'Drain-request %d of this launch (bun evaluated the preload again, as --isolate does for each test file, and answers no inspector command after the first file): '
                + '%s: %s test start(s) expected, %d received, %d test(s) running, %d of %d test(s) found since the previous request without an end',
                this.requests,
                provable ? 'proving it from the test events' : `not proving it from the test events, since ${this.unprovenSince}; waiting for the silence bound instead`,
                String(this.expectedStarts), progress.testStarts, progress.testsRunning, progress.unendedTests, progress.foundTests
            );
            if(provable && this.eventsProveDrain()) {
                return 'events';
            }
        }
        const { promise: silence, cancel } = raceAgainstSilence(this.inspector, this.silenceMs, DRAIN_ACK_ABSOLUTE_CEILING_MS);
        const proof = first ? this.roundTrip() : this.waitForEvents(provable);
        try {
            // silence is Promise<never>: it only ever rejects.
            return await Promise.race([proof.promise, silence]);
        } catch (error) {
            return this.giveUpReason(error);
        } finally {
            cancel();
            proof.stop();
        }
    }

    /** The settle reason for a wait that was rejected, logged. */
    private giveUpReason(error: unknown): DrainSettleReason {
        if(error instanceof DrainWaitTimeoutError) {
            // Which bound fired and what it observed (e.g. how long the stream had been silent).
            this.logger.debug('Inspector drain wait gave up: %s', error.message);
            return error.reason;
        }
        if(error instanceof InspectorClosedError) {
            this.logger.debug('Inspector connection closed before the test events proved drain-request %d', this.requests);
            return 'closed';
        }
        this.rejection = error instanceof Error ? error.message : String(error);
        this.logger.debug('Inspector drain round-trip rejected before any wait bound was hit: %s', this.rejection);
        return 'send-rejected';
    }

    /**
   * A `TestReporter.enable` round trip: idempotent and already answered once
   * before the tests started, so a safe no-op ping. Its per-call timeout is
   * deliberately ABOVE the absolute ceiling so the silence/ceiling race always
   * governs this wait, never send()'s own fixed per-request timer.
   */
    private roundTrip(): PendingProof {
        return {
            promise: this.inspector.send('TestReporter.enable', {}, DRAIN_ACK_ABSOLUTE_CEILING_MS + 1000).then(() => 'ack' as const),
            stop:    nothingToStop,
        };
    }

    /**
   * Resolve on the first event that completes the proof (see the class doc),
   * unless the request is not `provable`; reject if the connection closes first.
   */
    private waitForEvents(provable: boolean): PendingProof {
        let stop = nothingToStop;
        const promise = new Promise<'events'>((resolve, reject) => {
            const check = (): void => {
                if(provable && this.eventsProveDrain()) {
                    resolve('events');
                } else if(this.inspector.hasClosed) {
                    reject(new InspectorClosedError());
                }
            };
            stop = this.inspector.onProgress(check);
            // The connection may have closed already.
            check();
        });
        return { promise, stop: () => stop() };
    }

    /** Conditions (1)–(3) of the class doc. */
    private eventsProveDrain(): boolean {
        const expected = this.expectedStarts;
        if(expected === undefined) {
            return false;
        }
        const progress = this.inspector.getTestProgress();
        return progress.testStarts >= expected && progress.testsRunning === 0 && progress.foundTests > 0 && progress.unendedTests === 0;
    }
}
