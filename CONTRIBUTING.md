# Contributing to stryker-bun-runner

Issues and pull requests are welcome at
[github.com/hughescr/stryker-bun-runner](https://github.com/hughescr/stryker-bun-runner). How the
runner works is described in [docs/internals.md](docs/internals.md).

## Tests, lint and types

```bash
bun install
bun test
bun run lint
bun run typecheck
```

`bun run lint` runs three linters, and fails on any finding, warnings included:

- Oxlint, under Node (Bun truncates its large piped output), with
  [`@hughescr/oxlint-config-default`](https://www.npmjs.com/package/@hughescr/oxlint-config-default) and this
  project's `oxlint.config.ts`. Its type-aware rules run on `tsrs`, against the nearest `tsconfig.json`. A rule
  of an ESLint plugin that Oxlint runs as a JS plugin has an alias (`n-js/…`, `jest-js/…`, `unicorn-js/…`,
  `import-x-js/…`, `eslint-core/…`), and a disable comment must name the alias. It also enforces the module
  boundaries of `src/` in `boundaries.config.mjs`: the files that run inside the `bun test` children and the
  import scan helper import no other local code, and the rest of `src/` imports only downward through its
  layers. Every file under `src/` belongs to a module there, so a new top-level file needs an entry.
- ESLint, on `package.json` only (`eslint.package-json.config.mjs`).
- ast-grep (`bun run check:ast-grep`), with the shared package's rules and this project's own in `.ast-grep/`
  (`sgconfig.yml`). To exempt one line, put `// ast-grep-ignore: <rule> -- <why>` on the line above it, or at
  the end of the line itself.

`bun run lint:fix` applies Oxlint's and ESLint's automatic fixes. Some of them are not safe (an
`await` added where the function is not `async`), so read the diff and run the type check and the
tests after it.

## Mutation testing

This project's own mutation score is held at 100%. Run it with:

```bash
bun run build && bun run mutate
```

The local config is incremental: it reuses `reports/stryker-incremental.json` and only re-tests
what changed. Use `bun run mutate --force` (or delete that file) only when the cached results look
wrong, that is, when they do not reflect a change you made.

## Writing reliable tests

Each rule below comes from a test that failed only some of the time.

- **Clean up after yourself.** Undo each mock, spy, fake timer, env change and listener after the test
  (or, for a `beforeAll` fixture, the file) that made it; never reset state before a test instead.
  Module mocks go only in `tests/test-preload.ts`. `tests/leak-guard.ts` enforces all this.
- **Never wait on the real clock.** Use fake timers (`jest.useFakeTimers()`, helpers in
  `tests/helpers/fake-clock.ts`) or wait on an event. Stryker pays any real wait once per mutant.
  `tests/real-clock-guard.ts` fails a test whose real timer fires.
- **Assert only on what your test created.** Global totals such as `jest.getTimerCount()` include
  work you did not start (Stryker's preload adds its own). Count your own timers with `trackTimers()`.
- **Wait on the event that proves the state you need, not on polling or time.** Let the OS allocate
  resources atomically: bind port 0 and read the port back, never check that a port is free and
  then use it.
- **Write process tests against the final state.** A process changes state in stages: a dying one
  closes its pipes before it is reaped, and a signal sent between two steps can be lost.
- **Keep tests fast.** A test that times out keeps running, and what it does late lands in the next
  test. Under CI load, a slow test times out.
- **Keep the evidence on error paths.** Carry the child's stderr (or similar) into the error, so a
  failure can be diagnosed instead of being called flaky.
- **Stress a new test before landing it.** Run it many times with different `--seed` values and
  under CPU load (`yes > /dev/null` a few times over). When it breaks, keep the seed.

## Profiling a run

To see where the wall-clock of a `stryker run` goes, set `STRYKER_BUN_PROFILE` to the absolute
path of a file in the environment Stryker runs in, then summarise it:

```bash
STRYKER_BUN_PROFILE=/tmp/profile.jsonl bun run mutate
bun bench/profile-summary.ts /tmp/profile.jsonl
```

Every worker appends one JSON line per dry or mutant run (its phases: `prep`, `spawn`, `startup`,
`inspector`, `load`, `tests`, `teardown`, `stdio`, `finish`, with the marks between them) and one
summary line when it is disposed. The script prints each phase's share of the time and its count,
mean, p50, p95 and total by run status and scope (targeted, static, fallback, files). The dry run's
line also carries a `detail` of finer timings, which the script prints step by step: the coverage
preload's own (start, `ready`, eager imports, first test, its hooks' total time, the coverage write
and its size, the drain handshake), reported on the child's stderr only when profiling, and the
runner's steps after the child exits (coverage read, mapping, tests built, gate, registry). Unset, empty,
`0` or `false` means off, and a value that is not an absolute path is warned about and also means
off. Off, the runner does no timing at all. See `src/run-profile.ts` for the line formats.

Mutant runs hide passing tests, and bun writes nothing to stderr until the first file that fails or
prints something (its header), or its summary. So a mutant run's `startup` runs to that point and
holds the loading and the tests before it; in a run where nothing prints before the decisive line,
`load` and `tests` are 0 and `file headers seen` counts only the files that printed. Compare
`startup` + `load` + `tests` across runs.

## Checking orphan prevention on a machine

```bash
bun scripts/verify-orphan-lifeline.ts
```

The script spawns a real host process that runs a one-test suite, holding Bun's fake timers,
through the runner's spawn path and coverage preload. It then kills the host with SIGKILL and waits
up to 5 s for the child to exit. It prints `PASS` or `FAIL` with timings and exits 0 or 1. `FAIL`
with a timer in the child's fake-timer queue means the lifeline pipe is unavailable on that machine
and the child fell back to the timer watchdog. The orphan integration test in the suite also passes
through that fallback (more slowly), so this script is the check that the lifeline itself works on
a given machine. See [Orphan prevention](docs/internals.md#orphan-prevention).

## Checking that a stopped campaign saves nothing

```bash
bun run build && bun scripts/release-gates/abort-through-core.ts
```

A release gate for the mutant-run witness, run against the installed `@stryker-mutator/core` and the
built plugin in `dist/`. In a temporary project it runs one normal `stryker run` (concurrency 2,
`incremental`, a JSON report, one file whose mutants are NoCoverage), then a forced one in which a
test loads, through a package, a mutated file the dry run left out. It passes when the second run
exits with code 1 and prints the witness's message, and the first run's JSON report and incremental
file are byte for byte unchanged. It prints `PASS` or `FAIL` with each check and exits 0 or 1, in
about 2 s. It is a script, not a test, because it needs the built plugin, which the mutation run's
sandbox does not copy. See [The witness in mutant runs](docs/internals.md#the-witness-in-mutant-runs).

## Checking that the three coverageAnalysis values agree

```bash
bun run build && bun scripts/release-gates/coverage-analysis-through-core.ts
```

A release gate for Stryker's `coverageAnalysis`, run against the installed `@stryker-mutator/core`
and the built plugin in `dist/`. It runs the same small campaign (a file the tests call, with one
surviving mutant; a file whose module-level code the tests read; a file no test loads) three times,
with `'perTest'`, `'all'` and `'off'`, each in a fresh temporary project. It passes when every
campaign exits 0 and every mutant has the same status in all three, except the mutants of the file
no test loads: NoCoverage with `'perTest'` and `'all'`, Survived with `'off'`; and when the
surviving mutant, which one test reaches, ran that one test with `'perTest'` and the whole suite
with `'all'` and `'off'` (the JSON report's `testsCompleted`), which is what tells `'all'` from
`'perTest'`. It prints `PASS` or
`FAIL` with each check and exits 0 or 1, in about 3 s. See
[coverageAnalysis](docs/internals.md#coverageanalysis).

## `// Stryker disable` comments

A `// Stryker disable` comment in `src/` is only for a genuinely equivalent mutant, with an
independently confirmed reason. Prefer writing the test that kills the mutant.

Mind the scope. Stryker only honours a `// Stryker disable` or `// Stryker restore` comment that
comes directly before a statement or expression it visits. A comment that is the last line before a
closing brace (the end of an `if` block, a `catch` clause or a function body) is ignored without any
warning. When that comment is a `// Stryker restore`, the range disable it was meant to end stays
active to the end of the file and silently marks every later mutant of those mutators as Ignored.
Put the restore before the next statement after the block, or prefer
`// Stryker disable next-line` on the exact line.

`tests/unit/stryker-disable-scopes.test.ts` fails on any directive Stryker would ignore and on any
range disable without a matching restore.
