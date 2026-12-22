/**
 * The import scan helper's time limit with a real process tree: a wrapper script
 * given as `bun.bunPath` whose grandchild keeps the helper's pipes open after the
 * runner kills the wrapper. The runner must answer at its limit, not when the
 * pipes close (code review C, finding 9: 1.07 s for a 200 ms limit). And a
 * wrapper whose helper has printed both lines is let go, not killed, so that its
 * exit cleanup (removing a lock) runs.
 *
 * The time limit is a real timer of the code under test, so timers scheduled
 * outside tests/ run on real time in this file; the test itself waits only on
 * the scan's answer.
 */

import { createReadStream } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'bun:test';
import { IMPORT_SCAN_TIMEOUT_MS, runImportScan } from '../../src/coverage/import-scan-runner.js';
import { lifelineCut } from '../helpers/process-liveness.js';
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
            const input = { eager: [path.join(dir, 'a.js')], roots: [path.join(dir, 'a.test.js')], tests: [path.join(dir, 'a.test.js')], always: [], tsconfig: null, projectDir: dir };
            const report = await runImportScan(input, { bunPath: wrapper, workDir: path.join(dir, 'work'), timeoutMs: 1000 });

            expect(report.failure).toBe('the scan helper did not finish within 1000 ms');
            // Long before the 30 s for which the grandchild holds the pipes.
            expect(report.wallMs).toBeLessThan(10_000);
        } finally {
            process.kill(Number(await readFile(pidFile, 'utf8')), 'SIGKILL');
            await rm(dir, { recursive: true, force: true });
        }
    }, 30_000);

    it('lets a wrapper script that has delivered both lines end by itself, so that its exit cleanup runs and the next scan can start', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-lock-')));
        const lock = path.join(dir, 'launcher.lock');
        const lifeline = path.join(dir, 'lifeline');
        const wrapper = path.join(dir, 'bun-wrapper.sh');
        // A launcher that allows one run at a time: it takes a lock and removes it as it exits; a signal would leave the
        // lock behind. While the lifeline FIFO exists, the wrapper holds its write end to the very end of its exit, so
        // the test sees the wrapper gone (after its cleanup, had it the chance) as EOF on the read end.
        await writeFile(wrapper, `#!/bin/sh\nmkdir '${lock}' 2>/dev/null || { echo 'busy: launcher lock exists' >&2; exit 19; }\ntrap "rmdir '${lock}'" EXIT\n[ -p '${lifeline}' ] && exec 3>'${lifeline}'\n'${process.execPath}' "$@"\n`, { mode: 0o755 });
        await writeFile(path.join(dir, 'w.js'), 'postMessage(1);\n');
        await writeFile(path.join(dir, 'a.test.js'), 'new Worker("./w.js");\n');
        expect(await Bun.spawn(['mkfifo', lifeline]).exited).toBe(0);
        const input = { eager: [path.join(dir, 'w.js')], roots: [path.join(dir, 'a.test.js')], tests: [path.join(dir, 'a.test.js')], always: [], tsconfig: null, projectDir: dir };
        try {
            const wrapperGone = lifelineCut(createReadStream(lifeline));
            const first = await runImportScan(input, { bunPath: wrapper, workDir: path.join(dir, 'work') });
            expect(first.failure).toBeNull();
            expect(first.result.handed).toEqual([{ file: path.join(dir, 'w.js'), ids: [], launchers: [path.join(dir, 'a.test.js')] }]);
            await wrapperGone;
            await expect(stat(lock)).rejects.toThrow('ENOENT');

            // The next launch takes the lock again (without the lifeline, which nothing reads any more).
            await rm(lifeline);
            const second = await runImportScan(input, { bunPath: wrapper, workDir: path.join(dir, 'work') });
            expect(second.failure).toBeNull();
            expect(second.result.handed).toEqual(first.result.handed);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('keeps H when a grandchild of a wrapper script keeps the pipes open after the helper has printed both lines', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-open-')));
        const pidFile = path.join(dir, 'grandchild.pid');
        const wrapperPidFile = path.join(dir, 'wrapper.pid');
        const wrapper = path.join(dir, 'bun-wrapper.sh');
        // The real helper runs and exits; the grandchild still holds stdout and stderr, and so does the wrapper, as `sleep`,
        // which the runner, having both lines, lets run on.
        await writeFile(wrapper, `#!/bin/sh\necho $$ > '${wrapperPidFile}'\nsleep 30 &\necho $! > '${pidFile}'\n'${process.execPath}' "$@"\nexec sleep 30\n`, { mode: 0o755 });
        await writeFile(path.join(dir, 'w.js'), 'postMessage(1);\n');
        await writeFile(path.join(dir, 'a.test.js'), 'new Worker("./w.js");\n');
        try {
            const input = { eager: [path.join(dir, 'w.js')], roots: [path.join(dir, 'a.test.js')], tests: [path.join(dir, 'a.test.js')], always: [], tsconfig: null, projectDir: dir };
            const report = await runImportScan(input, { bunPath: wrapper, workDir: path.join(dir, 'work') });

            expect(report.failure).toBeNull();
            expect(report.result.handed).toEqual([{ file: path.join(dir, 'w.js'), ids: [], launchers: [path.join(dir, 'a.test.js')] }]);
            expect(report.result.notes.filter(note => note.startsWith('hand-offs not read'))).toEqual([]);
            // Answered at the hand-off line, long before the wrapper or the grandchild lets the pipes go.
            expect(report.wallMs).toBeLessThan(IMPORT_SCAN_TIMEOUT_MS);
        } finally {
            const pids = await Promise.all([pidFile, wrapperPidFile].map(file => readFile(file, 'utf8')));
            for(const pid of pids) {
                process.kill(Number(pid), 'SIGKILL');
            }
            await rm(dir, { recursive: true, force: true });
        }
    });
});
