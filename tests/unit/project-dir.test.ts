/**
 * The directory Stryker was started in, as the runner's worker finds it (src/utils/project-dir.ts).
 *
 * Real processes: a main process (cwd = the project) loads the module, forks a worker the way
 * Stryker does (`env: { STRYKER_MUTATOR_WORKER, ...process.env }`, no `cwd`), and the worker changes into a
 * sandbox directory the way Stryker's worker does, then asks where a relative path resolves.
 */

import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'bun:test';
import { PROJECT_DIR_ENV, STRYKER_WORKER_ENV, type getProjectDirectory, type resolveAgainstProject } from '../../src/utils/project-dir.js';
import { realSpawn, resetFsMocks } from '../test-preload.js';

const MODULE = path.resolve(import.meta.dir, '../../src/utils/project-dir.ts');

/** What a worker reports once it is in the sandbox. */
interface Report {
    cwd:      string
    project:  string
    resolved: string
    absolute: string
}

describe('the project directory a worker resolves a relative output file against', () => {
    let root: string;
    let project: string;
    let sandbox: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'sbr-project-dir-test-')));
        project = path.join(root, 'project');
        sandbox = path.join(project, '.stryker-tmp', 'sandbox-AbC123');
        await mkdir(sandbox, { recursive: true });
    });

    afterEach(async () => {
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    /** Run `script` with bun in `cwd` and return what it printed (one JSON line), failing with its stderr if it failed. */
    async function run(script: string, cwd: string, env: Record<string, string | undefined> = {}, prepare?: () => Promise<void>): Promise<Report> {
        const file = path.join(root, `script-${randomUUID()}.ts`);
        await writeFile(file, script);
        await prepare?.();
        const child = realSpawn(process.execPath, [file], { cwd, env: { ...process.env, [PROJECT_DIR_ENV]: undefined, [STRYKER_WORKER_ENV]: undefined, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        child.stdout.on('data', (data: Buffer) => {
            out += data.toString();
        });
        child.stderr.on('data', (data: Buffer) => {
            err += data.toString();
        });
        const [code] = await once(child, 'close') as [number | null];
        if(code !== 0) {
            throw new Error(`script failed with ${String(code)}: ${err}`);
        }
        return JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as Report;
    }

    /** The worker half: imports the module `importFirst`-ly or after changing directory, and reports. */
    const worker = (order: 'import-then-chdir' | 'chdir-then-import', changeTo: string): string => `
        const report = async () => {
            const pd = await import(${JSON.stringify(MODULE)});
            return pd;
        };
        let pd;
        if(${JSON.stringify(order)} === 'import-then-chdir') { pd = await report(); process.chdir(${JSON.stringify(changeTo)}); }
        else { process.chdir(${JSON.stringify(changeTo)}); pd = await report(); }
        console.log(JSON.stringify({
            cwd: process.cwd(),
            project: pd.getProjectDirectory(),
            resolved: pd.resolveAgainstProject('reports/out.log'),
            absolute: pd.resolveAgainstProject('/elsewhere/out.log'),
        }));
    `;

    /** The main half: loads the module in the project, then forks the worker script like Stryker forks its workers. */
    const main = (workerFile: string): string => `
        import { fork } from 'node:child_process';
        await import(${JSON.stringify(MODULE)});
        const child = fork(${JSON.stringify(workerFile)}, [], { execPath: process.execPath, env: { STRYKER_MUTATOR_WORKER: '1', ...process.env }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'] });
        child.stdout.on('data', d => process.stdout.write(d));
        await new Promise(resolve => child.on('close', resolve));
    `;

    it('is the directory Stryker was started in for a worker that inherits the main process\'s record, even if it changes into the sandbox before it loads the module', async () => {
        const workerFile = path.join(root, 'worker-a.ts');
        await writeFile(workerFile, worker('chdir-then-import', sandbox));

        const report = await run(main(workerFile), project);

        expect(report).toEqual({ cwd: sandbox, project, resolved: path.join(project, 'reports', 'out.log'), absolute: '/elsewhere/out.log' });
    });

    it('is the directory Stryker was started in for a worker that records it itself, because Stryker\'s worker loads the plugin before it changes into the sandbox', async () => {
        const report = await run(worker('import-then-chdir', sandbox), project);

        expect(report).toEqual({ cwd: sandbox, project, resolved: path.join(project, 'reports', 'out.log'), absolute: '/elsewhere/out.log' });
    });

    it('is the working directory itself under inPlace, where the worker does not change directory', async () => {
        const report = await run(worker('import-then-chdir', project), project);

        expect(report).toEqual({ cwd: project, project, resolved: path.join(project, 'reports', 'out.log'), absolute: '/elsewhere/out.log' });
    });

    it('is not the sandbox, which is gone when the run ends: a relative path never resolves inside it', async () => {
        const report = await run(worker('import-then-chdir', sandbox), project);

        expect(report.resolved.startsWith(sandbox)).toBe(false);
    });

    it('in a Stryker worker, keeps an absolute record it inherited, and ignores one that is not absolute', async () => {
        const inherited = await run(worker('chdir-then-import', sandbox), sandbox, { [PROJECT_DIR_ENV]: project, [STRYKER_WORKER_ENV]: '1' });
        const relative = await run(worker('import-then-chdir', sandbox), project, { [PROJECT_DIR_ENV]: 'relative/dir', [STRYKER_WORKER_ENV]: '1' });

        expect(inherited.project).toBe(project);
        expect(relative.project).toBe(project);
    });

    it('outside a Stryker worker, replaces a record already in the environment (a stale one from the user\'s shell) with the directory it is in', async () => {
        const otherProject = path.join(root, 'other-project');
        await mkdir(otherProject);

        const report = await run(worker('import-then-chdir', sandbox), project, { [PROJECT_DIR_ENV]: otherProject });

        expect(report.project).toBe(project);
        expect(report.resolved).toBe(path.join(project, 'reports', 'out.log'));
    });

    it('does not let a stale record decide where a main process\'s workers resolve: the main process records its own directory for them', async () => {
        const otherProject = path.join(root, 'other-project');
        await mkdir(otherProject);
        const workerFile = path.join(root, 'worker-stale.ts');
        await writeFile(workerFile, worker('chdir-then-import', sandbox));

        const report = await run(main(workerFile), project, { [PROJECT_DIR_ENV]: otherProject });

        expect(report.project).toBe(project);
    });

    it('in a run nested in a worker\'s bun child, which gets no record, records its own directory', async () => {
        // What the runner does when it spawns a child under a worker: the worker variable passes, the record does not.
        const report = await run(`
            import { spawnSync } from 'node:child_process';
            const { ${PROJECT_DIR_ENV}: _record, ...childEnv } = process.env;
            await import(${JSON.stringify(MODULE)});
            const nested = spawnSync(process.execPath, [${JSON.stringify(path.join(root, 'nested.ts'))}], { cwd: ${JSON.stringify(sandbox)}, env: childEnv, encoding: 'utf8' });
            process.stdout.write(nested.stdout);
        `, project, { [PROJECT_DIR_ENV]: project, [STRYKER_WORKER_ENV]: '1' }, async () => {
            await writeFile(path.join(root, 'nested.ts'), worker('import-then-chdir', sandbox));
        });

        expect(report.project).toBe(sandbox);
    });

    it('in a Stryker worker, loaded in this very process, keeps the absolute record it inherited, and leaves it in the environment', async () => {
        const saved = { record: process.env[PROJECT_DIR_ENV], worker: process.env[STRYKER_WORKER_ENV] };
        const restore = (name: string, value: string | undefined): void => {
            if(value === undefined) {
                delete process.env[name];
            } else {
                process.env[name] = value;
            }
        };
        process.env[PROJECT_DIR_ENV] = project;
        process.env[STRYKER_WORKER_ENV] = '1';
        try {
            // A query makes this a new instance of the module, which records the directory again as it loads.
            // ast-grep-ignore: no-test-dynamic-await-import -- a fresh instance of the module, whose load is what is under test
            const fresh = await import(`${MODULE}?inherited-record`) as { getProjectDirectory: typeof getProjectDirectory, resolveAgainstProject: typeof resolveAgainstProject };

            expect(fresh.getProjectDirectory()).toBe(project);
            expect(fresh.getProjectDirectory()).not.toBe(process.cwd());
            expect(fresh.resolveAgainstProject('reports/out.log')).toBe(path.join(project, 'reports', 'out.log'));
            expect(process.env[PROJECT_DIR_ENV]).toBe(project);
        } finally {
            restore(PROJECT_DIR_ENV, saved.record);
            restore(STRYKER_WORKER_ENV, saved.worker);
        }
    });

    it('records the directory in the environment, for the workers a main process forks', async () => {
        const report = await run(`
            await import(${JSON.stringify(MODULE)});
            console.log(JSON.stringify({ cwd: process.cwd(), project: process.env[${JSON.stringify(PROJECT_DIR_ENV)}], resolved: '', absolute: '' }));
        `, project);

        expect(report.project).toBe(project);
    });
});
