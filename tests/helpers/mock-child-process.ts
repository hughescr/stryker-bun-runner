/**
 * Typed stand-ins for the ChildProcess that the spawn mock (tests/test-preload.ts)
 * hands to the code under test.
 *
 * A stand-in holds only the parts the code under test uses, and the handlers it
 * registers, which the test calls to play the child's events. It reaches the code
 * under test through {@link asChildProcess}, the one cast.
 */

import type { ChildProcess } from 'node:child_process';
import type { mock } from 'bun:test';

/** A handler the code under test registers on the child: the stand-in keeps it for the test to call with the event's arguments. */
export type ChildHandler = (...args: unknown[]) => void;

/** An output stream stand-in, whose `on` keeps the 'data' handler. */
export interface MockStream {
    on: ReturnType<typeof mock>
}

/** A child process stand-in, with the handlers the code under test registered on it and its output streams. */
export interface MockChildProcess {
    stdout?:        MockStream | null
    stderr?:        MockStream | null
    on:             ReturnType<typeof mock>
    kill?:          ReturnType<typeof mock>
    pid?:           number
    stdoutHandler?: (data: Buffer) => void
    stderrHandler?: (data: Buffer) => void
    exitHandler?:   (code: number | null) => void
    closeHandler?:  (code: number | null, signal?: NodeJS.Signals | null) => void
    errorHandler?:  (error: Error) => void
}

/** The stand-in, as the ChildProcess that spawn returns. */
export function asChildProcess(fake: object): ChildProcess {
    return fake as unknown as ChildProcess;
}
