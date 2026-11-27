/**
 * The import scan helper's time limit with a real process tree: a wrapper script
 * given as `bun.bunPath` whose grandchild keeps the helper's pipes open after the
 * runner kills the wrapper. The runner must answer at its limit, not when the
 * pipes close (code review C, finding 9: 1.07 s for a 200 ms limit).
 *
 * The time limit is a real timer of the code under test, so timers scheduled
 * outside tests/ run on real time in this file; the test itself waits only on
 * the scan's answer.
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { runImportScan } from '../../src/coverage/import-scan-runner.js';
import { allowRealTimersFromSource } from '../real-clock-guard.js';
import { resetChildProcessMocks, resetFsMocks } from '../test-preload.js';

allowRealTimersFromSource();

afterEach(() => {
    // runImportScan spawns and writes through the preload's shared mocks, which record every call.
    resetChildProcessMocks();
    resetFsMocks();
});

describe('the import scan helper\'s time limit (real processes)', () => {
    it('answers at its time limit although a grandchild of a wrapper script keeps the helper\'s pipes open', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-timeout-')));
        const pidFile = path.join(dir, 'grandchild.pid');
        const wrapper = path.join(dir, 'bun-wrapper.sh');
        // The grandchild inherits stdout and stderr; the wrapper then waits as `sleep` itself, the process the runner kills.
        await writeFile(wrapper, `#!/bin/sh\nsleep 30 &\necho $! > '${pidFile}'\nexec sleep 30\n`, { mode: 0o755 });
        try {
            const input = { eager: [path.join(dir, 'a.js')], roots: [path.join(dir, 'a.test.js')], always: [], tsconfig: null, projectDir: dir };
            const report = await runImportScan(input, { bunPath: wrapper, workDir: path.join(dir, 'work'), timeoutMs: 200 });

            expect(report.failure).toBe('the scan helper did not finish within 200 ms');
            expect(report.wallMs).toBeLessThan(1000);
        } finally {
            process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL');
            await rm(dir, { recursive: true, force: true });
        }
    });
});
