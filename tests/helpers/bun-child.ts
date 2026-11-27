/**
 * Run a real `bun test` child the way the coverage preload's integration tests
 * need it: a project directory, preloads in order, test files, and exactly the
 * `__STRYKER_*` variables the test gives (never one inherited from a run of
 * this suite under the runner itself).
 */

/** What a child left behind. */
export interface BunChildResult {
    readonly exitCode: number
    readonly stdout:   string
    readonly stderr:   string
}

/** How to start the child. */
export interface BunChildOptions {
    /** The project directory: the child's cwd. */
    readonly cwd:       string
    /** `--preload` files, in order (a project preload first, the runner's last). */
    readonly preloads:  readonly string[]
    /** Test files, relative to `cwd` (bun wants `./` for a path). */
    readonly testFiles: readonly string[]
    /** Variables to set, on top of this process's environment without its `__STRYKER_*` ones. */
    readonly env?:      Readonly<Record<string, string>>
}

/** Start `bun test` with no bunfig of its own and wait for it to exit; resolves with its exit code and output. */
export async function runBunTestChild(options: BunChildOptions): Promise<BunChildResult> {
    const env: Record<string, string | undefined> = { ...process.env };
    for(const name of Object.keys(env)) {
        if(name.startsWith('__STRYKER_')) {
            delete env[name];
        }
    }
    const child = Bun.spawn([
        process.execPath,
        'test',
        '--config=/dev/null',
        ...options.preloads.flatMap(file => ['--preload', file]),
        ...options.testFiles,
    ], {
        cwd:    options.cwd,
        env:    { ...env, ...options.env },
        stdin:  'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { exitCode, stdout, stderr };
}
