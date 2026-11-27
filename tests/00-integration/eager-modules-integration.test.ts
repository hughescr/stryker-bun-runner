/**
 * The coverage preload's eager imports through a real `bun test` child: the dry
 * run (coverage collection, with a plan) imports every module its plan lists
 * before any test runs, and a mutant run neither imports them nor carries the
 * list in the preload it parses. The list lives in the plan file beside the
 * preload, which only the dry run reads, so a mutant run's cost does not grow
 * with the number of mutated files.
 */

import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { cleanupPreloadScript, dryRunPlanFileFor, generatePreloadScript } from '../../src/coverage/preload-generator.js';
import { DRY_RUN_PLAN_ENV, PRELOAD_TIMINGS_ENV, readPreloadTimings } from '../../src/coverage/preload-logic.js';
import { resetFsMocks } from '../test-preload.js';

const EAGER_SOURCE = [
    'const g = globalThis as unknown as { __eagerImports?: number };',
    'g.__eagerImports = (g.__eagerImports ?? 0) + 1;',
    'export {};',
].join('\n');

/** Records how often the eager module had run by the time the test ran. */
const PROBE_SUITE = [
    "import { test } from 'bun:test';",
    "import { writeFileSync } from 'node:fs';",
    "test('probe', () => {",
    '    const g = globalThis as unknown as { __eagerImports?: number };',
    '    writeFileSync(process.env.EAGER_PROBE_OUT!, String(g.__eagerImports ?? 0));',
    '});',
].join('\n');

describe('eager module imports in a real bun test child', () => {
    let fixture: string;
    let preloadScript: string;

    beforeEach(async () => {
        // Resolved (macOS: /var -> /private/var): the private temp directory check refuses a symlinked ancestor.
        fixture = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-bun-eager-')));
        await writeFile(path.join(fixture, 'eager.ts'), EAGER_SOURCE);
        await writeFile(path.join(fixture, 'probe.test.ts'), PROBE_SUITE);
        preloadScript = await generatePreloadScript({
            tempDir:      path.join(fixture, 'preload'),
            coverageFile: path.join(fixture, 'coverage.json'),
            dryRunPlan:   { mode: 'publish', eager: [path.join(fixture, 'eager.ts')], candidates: null, recordFile: null, nonce: null },
        });
    });

    afterEach(async () => {
        await rm(fixture, { recursive: true, force: true });
        // generatePreloadScript wrote through the shared fs mocks, which record every call.
        resetFsMocks();
    });

    /** Run the probe suite under the preload; resolves to the eager import count the test saw. */
    async function runProbe(preloadEnv: Record<string, string>): Promise<string> {
        const { count } = await runProbeWithStderr(preloadEnv);
        return count;
    }

    /** {@link runProbe}, with the child's stderr. */
    async function runProbeWithStderr(preloadEnv: Record<string, string>): Promise<{ count: string, stderr: string }> {
        const env: Record<string, string | undefined> = { ...process.env };
        // Never inherit an enclosing run's preload variables (this suite may itself run under the runner).
        for(const name of Object.keys(env)) {
            if(name.startsWith('__STRYKER_')) {
                delete env[name];
            }
        }
        const out = path.join(fixture, 'probe.out');
        const child = Bun.spawn([process.execPath, 'test', '--config=/dev/null', '--preload', preloadScript, './probe.test.ts'], {
            cwd:    fixture,
            env:    { ...env, ...preloadEnv, EAGER_PROBE_OUT: out },
            stdout: 'pipe',
            stderr: 'pipe',
        });
        const [exitCode, stderr] = await Promise.all([child.exited, child.stderr.text()]);
        expect({ exitCode, stderr }).toMatchObject({ exitCode: 0 });
        return { count: await readFile(out, 'utf8'), stderr };
    }

    it('a profiled dry run without a plan (nothing to import first) still reports that it imported 0 files', async () => {
        const { count, stderr } = await runProbeWithStderr({ __STRYKER_COVERAGE_FILE__: path.join(fixture, 'coverage.json'), [PRELOAD_TIMINGS_ENV]: '1' });

        expect(count).toBe('0');
        const timings = readPreloadTimings(stderr);
        expect(timings?.eagerModules).toBe(0);
        expect(timings?.['at.eagerImported']).toBeNumber();
    }, 30_000);

    it('the dry run imports every module of its plan once, before the tests run', async () => {
        expect(await runProbe({ __STRYKER_COVERAGE_FILE__: path.join(fixture, 'coverage.json'), [DRY_RUN_PLAN_ENV]: dryRunPlanFileFor(preloadScript) })).toBe('1');
    }, 30_000);

    it('a run without a plan imports nothing', async () => {
        expect(await runProbe({ __STRYKER_COVERAGE_FILE__: path.join(fixture, 'coverage.json') })).toBe('0');
    }, 30_000);

    it('a mutant run imports none of them, and its preload does not carry the list', async () => {
        expect(await runProbe({
            __STRYKER_ACTIVE_MUTANT__: '1',
            __STRYKER_COVERAGE_FILE__: path.join(fixture, 'coverage.json'),
            [DRY_RUN_PLAN_ENV]:        dryRunPlanFileFor(preloadScript),
        })).toBe('0');
        const preloadSource = await readFile(preloadScript, 'utf8');
        expect(preloadSource).not.toContain(path.join(fixture, 'eager.ts'));
        expect(JSON.parse(await readFile(dryRunPlanFileFor(preloadScript), 'utf8'))).toMatchObject({ eager: [path.join(fixture, 'eager.ts')] });
    }, 30_000);

    it('cleanup removes the plan with the preload', async () => {
        await cleanupPreloadScript(preloadScript);
        await expect(readFile(dryRunPlanFileFor(preloadScript), 'utf8')).rejects.toThrow();
        await expect(readFile(preloadScript, 'utf8')).rejects.toThrow();
    });
});
