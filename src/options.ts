/**
 * Type definitions for plugin options
 */

import type { StrykerOptions } from '@stryker-mutator/api/core';

/**
 * Configuration options specific to the Bun test runner
 */
export interface BunTestRunnerOptions {
    /**
   * Custom path to the bun binary
   * @default 'bun'
   */
    bunPath?: string

    /**
   * Dry-run child-process timeout in milliseconds — the maximum wall-clock time
   * the dry run's `bun test` subprocess may run (plus a fixed 30 s allowance for
   * the coverage drain handshake) before it is killed. Mutant runs follow
   * Stryker's per-mutant `MutantRunOptions.timeout` instead, and fall back to
   * this value only when Stryker supplies none.
   * @default 10000
   *
   * Note: this is distinct from Bun's per-test timeout configured via
   * `[test].timeout` in `bunfig.toml`.  The two are independent: `bunfig.toml`
   * controls when Bun itself declares a single test timed out; this option
   * controls when the Stryker runner forcibly kills the whole child process.
   */
    timeout?: number

    /**
   * Timeout for inspector connection in ms
   * @default 5000
   */
    inspectorTimeout?: number

    /**
   * Additional environment variables to pass to bun test
   */
    env?: Record<string, string>

    /**
   * Additional bun test flags to pass.
   *
   * Bail flags (`--bail`, `--bail=<N>`, or a space-separated `--bail <N>`) are
   * stripped if present — bail is fully managed by the runner based on
   * Stryker's `disableBail` option, so a bail flag configured here would
   * otherwise silently override that decision.
   *
   * Flags that would break per-test coverage attribution or the runner's own
   * test selection (`--concurrent`, `--max-concurrency`, `--parallel`,
   * `--test-worker`, `--shard`, `--changed`, `-t`/`--test-name-pattern`,
   * `-u`/`--update-snapshots`, `--pass-with-no-tests`, `--watch`,
   * `--coverage`, `--coverage-reporter`, `--coverage-dir`, `--cwd`,
   * `--inspect`, `--inspect-wait`, `--inspect-brk`), and the flags that re-run
   * tests (`--retry`, `--rerun-each`), make `init()` throw instead of being
   * passed through — see src/utils/bun-args.ts.
   *
   * `--randomize` and `--seed` apply to the dry run only: mutant runs drop them.
   *
   * `--config=<path>` (or `--config <path>` / `-c <path>`) names the bunfig the
   * runner sanitizes and reads `[test].root` from, resolved against the project
   * directory. It is removed from the bun command line, because the runner
   * always passes bun its own sanitized `--config`. Without a path it throws.
   *
   * @example ['--only', '--verbose']
   */
    bunArgs?: string[]

    /**
   * Explicit list of test file paths (must be non-empty when provided).
   * When provided, BunTestRunner skips auto-discovery (which walks the project
   * the way `bun test` does — `.test`/`_test`/`.spec`/`_spec` files, starting at
   * `[test].root` from bunfig.toml when set) and uses exactly this list. Useful for restricting mutation testing to a subset, or for callers
   * that run outside Stryker's sandboxed cwd and need to point at a specific
   * file set. Relative paths resolve against the bun subprocess's cwd.
   *
   * IMPORTANT: In a Stryker mutation-testing run, each worker's cwd is set to
   * a sandbox directory (`.stryker-tmp/sandbox-XYZ/`) containing sandbox copies
   * of the project files. Relative paths are resolved against that sandbox cwd
   * and therefore point at the mutated copies. Absolute paths bypass the sandbox
   * and always point at the ORIGINAL (unmutated) files — mutations will be
   * silently ignored. Always prefer relative paths in Stryker context.
   *
   * An empty array (`[]`) is invalid — use `undefined` or omit the option to
   * fall back to auto-discovery.
   */
    testFiles?: string[]

    /**
   * Pass Bun's `--smol` flag to every `bun test` child, trading some speed for
   * a significantly smaller JavaScriptCore heap footprint. Recommended on
   * memory-constrained machines, especially at higher Stryker `concurrency`,
   * since peak memory during a campaign is roughly
   * `concurrency × per-run suite footprint` (each run is an isolated process
   * that exits when it completes — see "Memory model" in docs/internals.md).
   * @default false
   */
    smol?: boolean

    /**
   * Soft memory ceiling, in bytes, for each `bun test` child's resident set
   * size (RSS). When set, the child's RSS is polled periodically; a run that
   * exceeds this ceiling is killed and reported as a Timeout for that one
   * mutant, rather than being left to grow toward system-wide swap
   * exhaustion. This is a polled userspace check, not a kernel-enforced
   * limit — see "Memory containment" in docs/internals.md for why a true hard ceiling
   * (rlimit/cgroup) isn't used. Omit to disable.
   */
    maxChildRss?: number

    /**
   * Poll interval in milliseconds for the {@link maxChildRss} check.
   * @default 1000
   */
    rssCheckIntervalMs?: number

    /**
   * Maximum `bun test` spawn nesting depth before the runner refuses to spawn.
   *
   * The runner can spawn `bun test` from inside a `bun test` it already
   * spawned. If a nested run falls back to auto-discovery while its cwd is the
   * project root, it picks up the project's entire suite — including the test
   * that spawned it — and the nesting never terminates. This ceiling makes that
   * finite: a run at or beyond the limit fails with a non-zero exit code
   * instead of spawning. See "Recursion containment" in docs/internals.md.
   *
   * The default of 1 allows the runner's own `bun test` children and nothing
   * deeper, which is right for every project whose tests do not themselves
   * drive this runner. Raise it to 2 only if yours do — note that the value
   * must be set on the runner instance making the *nested* call, since that is
   * where the ceiling is enforced.
   *
   * @default 1
   */
    maxSpawnDepth?: number

    /**
   * A file to write the dry run's complete `bun test` output (stdout and stderr) to
   * when the dry run's data-completeness check fails. Without it nothing is written,
   * and the error message ends with a line saying to set this option and run again.
   *
   * A relative path resolves against the directory Stryker was started in (your
   * project), not against Stryker's sandbox copy, which is deleted when the run ends;
   * `inPlace` makes no difference. Missing parent directories are created, and a
   * symbolic link in a parent directory is followed. Each failure replaces the file
   * atomically (a new file beside it, mode 0600, renamed over it: an old file is never
   * truncated in place, and a hard link to it keeps the old content; with several workers
   * or runs, the last rename wins). A symbolic link, a directory or any other
   * non-regular file at the path itself is refused. Saving is given a few seconds (5);
   * if it takes longer the error is reported without it, and says so.
   *
   * Removed from the file: ANSI colour codes, the paths of inspector `ws://` addresses,
   * the fragment of `debug.bun.sh` links and this run's tokens. Everything else the
   * tests or the command line print, credentials included, is saved as printed:
   * check the file before sharing it or collecting it in CI. Each stream is kept
   * whole up to 16 Mi (16 777 216) characters; a longer one is cut in the middle,
   * and the file says so.
   *
   * @example 'reports/bun-dry-run-output.log'
   */
    dryRunOutputFile?: string

    /**
   * Files matched by `mutate` that the dry run imports before the tests even when
   * no test loads them, so that their module-level code runs before any test.
   *
   * `'all'` imports every file `mutate` matches, in one run of the tests. A list
   * holds glob patterns, matched against the project-relative paths of the files
   * `mutate` matches (dot directories and dot files included); nothing is globbed
   * again, so a pattern can only keep a file `mutate` already matched. A file is
   * kept when any pattern matches it. Negated patterns (`!…`) are not supported. A
   * pattern that matches none of those files is reported at warn.
   *
   * @example ['src/plugins/**', 'src/register.ts']
   */
    alwaysImport?: 'all' | string[]

    /**
   * How the dry run establishes which mutated files the tests load.
   *
   * - `'scan'`: the runner reads the imports of the test files and the preloads.
   *   When that settles the question, the tests run once; when project code could
   *   load a mutated file in a way the reading cannot settle, a plain run of the
   *   tests is observed first.
   * - `'run'`: a plain run of the tests is always observed first, unless the files
   *   the tests import (with `alwaysImport`) already cover every mutated file.
   *
   * @default 'scan'
   */
    importDiscovery?: 'scan' | 'run'

    /**
   * Files whose launches the runner cannot read start no mutated file: a shared
   * test helper that runs `git`, or another program, from the argv its caller
   * passes, say. Each entry is a path relative to the project directory, as a
   * test file or a preload is.
   *
   * A launch that starts a worker or a child process, and whose script the
   * runner cannot read, otherwise makes the runner take the test files that can
   * reach it for test files that can start every file handed to a worker or a
   * child process, and every test when a preload can reach it (see "If a test
   * runs a mutated file in a worker or a child process" in the README). In a
   * listed file, such a launch starts nothing. A launch the runner can read
   * there still counts, and so does every launch of a listed file whose
   * launches the runner failed to read at all.
   *
   * A wrong entry can make a mutant show as Survived (or NoCoverage) when a
   * test would have killed it: list a file only when none of its launches, and
   * none that run through a function it exports or stores, starts code that
   * `mutate` matches.
   *
   * @example ['tests/helpers/run-command.ts']
   */
    ignoreUnreadableLaunches?: string[]
}

/**
 * Extended Stryker options with Bun-specific configuration
 */
export interface StrykerBunOptions extends StrykerOptions {
    /**
   * Bun test runner specific configuration
   */
    bun?: BunTestRunnerOptions
}
