/**
 * The directory Stryker was started in: the user's project.
 *
 * A worker's cwd is Stryker's sandbox copy of the project (`<tempDirName>/sandbox-XXXX`), deleted
 * when the run ends, so a path the user writes in a relative form (`bun.dryRunOutputFile`)
 * must not resolve against it. Stryker gives a plugin no option for the directory it was
 * started in (its own sandbox code notes that a `basePath` option does not exist yet),
 * and its tempDirName may be any path, so it cannot be derived from the sandbox's path either.
 * What does hold:
 *
 * - Stryker's main process loads the plugin (to read its validation schema) before it forks any
 *   worker, and its cwd then is where Stryker was started. This module records that directory in
 *   the environment on load, replacing any value already there: outside a worker, a value in the
 *   environment is not Stryker's (it may be left in the user's shell by an earlier project).
 * - Stryker forks each worker with `env: { STRYKER_MUTATOR_WORKER, ...process.env }`, so a worker
 *   (the one process that has `STRYKER_MUTATOR_WORKER`) inherits the record and keeps it.
 * - A worker that did not inherit one still loads the plugin before it changes directory into
 *   the sandbox (child-process-proxy-worker.js loads the plugins, then calls `process.chdir`),
 *   so the cwd it records at load time is the project's as well.
 * - With `inPlace` the working directory is the project, and all three agree.
 *
 * The bun children the runner spawns do not inherit the record ({@link PROJECT_DIR_ENV} is removed
 * from their environment), so a run nested in one of them records its own directory.
 */

import path from 'node:path';

/** The environment variable that carries the directory Stryker was started in from its main process to its workers. */
export const PROJECT_DIR_ENV = 'STRYKER_BUN_RUNNER_PROJECT_DIR';

/**
 * Stryker sets this in the environment of each worker it forks (`env: { STRYKER_MUTATOR_WORKER: workerId, ...process.env }`
 * in core's child-process-proxy.js); nothing else sets it, and the bun children the runner spawns inherit it from a
 * worker, which is why they get no record of ours (see {@link PROJECT_DIR_ENV}): a run nested in one starts afresh.
 */
export const STRYKER_WORKER_ENV = 'STRYKER_MUTATOR_WORKER';

/**
 * The record is transport from Stryker's main process to its workers, so only a worker may trust one it inherited.
 * Any other process (the main process, a run started by hand) takes the directory it is in, whatever the environment
 * says: a value left in the user's shell by an earlier project must not decide where a log goes.
 */
function recordProjectDirectory(): string {
    const inherited = process.env[PROJECT_DIR_ENV];
    const isWorker = process.env[STRYKER_WORKER_ENV] !== undefined;
    if(isWorker && inherited !== undefined && path.isAbsolute(inherited)) {
        return inherited;
    }
    const here = process.cwd();
    process.env[PROJECT_DIR_ENV] = here;
    return here;
}

const projectDirectory = recordProjectDirectory();

/** The directory Stryker was started in (see this module's comment). */
export function getProjectDirectory(): string {
    return projectDirectory;
}

/** `file` as an absolute path: an absolute one as it is, a relative one resolved against {@link getProjectDirectory}. */
export function resolveAgainstProject(file: string): string {
    return path.resolve(projectDirectory, file);
}
