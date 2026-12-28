# stryker-bun-runner

A [Stryker](https://stryker-mutator.io) test runner plugin for [Bun](https://bun.sh). Stryker
measures how good your tests are by making small changes (mutants) to your code and checking that
some test fails for each one. This plugin lets Stryker run your `bun test` suite, using per-test
coverage so that each mutant runs only the tests that reach it.

[![npm version](https://img.shields.io/npm/v/@hughescr/stryker-bun-runner)](https://www.npmjs.com/package/@hughescr/stryker-bun-runner) [![LICENSE](https://img.shields.io/badge/LICENSE-Apache--2.0-blue)](LICENSE.md) [![Bun](https://img.shields.io/badge/Bun-%3E%3D1.4.0-f9f1e1?logo=bun)](https://bun.sh) [![Stryker](https://img.shields.io/badge/Stryker-9%20%7C%2010-e74c3c?logo=stryker)](https://stryker-mutator.io) [![Mutation testing badge](https://img.shields.io/endpoint?url=https%3A%2F%2Fbadge-api.stryker-mutator.io%2Fgithub.com%2Fhughescr%2Fstryker-bun-runner%2Fmain)](https://dashboard.stryker-mutator.io/reports/github.com/hughescr/stryker-bun-runner/main)

- **Per-test coverage**, so each mutant runs only its covering tests, in only their files,
  cheapest file first; a static mutant's whole-suite run starts with the files likeliest to kill it.
- **Honest scoring**: a crash or a run that proves nothing is an Error, not a kill; a test file
  that a mutant stops from loading is a kill; an infinite loop is stopped early and scored Timeout.
- **A strict dry run** that fails loudly rather than hand Stryker incomplete coverage.
- **Only the files your tests load are imported**, so a file that no test loads, such as an app's
  entry point, cannot break the dry run.
- **Works with** Stryker's incremental mode, `testFiles`, `disableBail`, `ignoreStatic` and the
  TypeScript checker, with a helper that keeps your tests out of the type check.

## Contents

- [Quickstart](#quickstart)
  - [Before you start](#before-you-start) · [Install](#1-install) · [Configure](#2-configure) ·
    [Run](#3-run) · [Reading the output](#reading-the-output) ·
    [Optional: skip mutants that do not compile](#optional-skip-mutants-that-do-not-compile)
- [Upgrading: the dry run imports only what your tests load](#upgrading-the-dry-run-imports-only-what-your-tests-load)
- [Upgrading from 1.5](#upgrading-from-15)
- [Upgrading from 1.4](#upgrading-from-14)
- [Terms](#terms)
- [Requirements and compatibility](#requirements-and-compatibility)
- [Configuration](#configuration)
  - [Example with every option](#example-with-every-option) · [bun.bunArgs](#bunbunargs) ·
    [Choosing the test files](#choosing-the-test-files) · [Your bunfig.toml](#your-bunfigtoml) ·
    [coverageAnalysis](#coverageanalysis)
- [Which mutated files the dry run imports](#which-mutated-files-the-dry-run-imports)
  - [Tests run twice](#if-the-dry-run-runs-your-tests-twice) ·
    [A file fails when imported first](#if-a-mutated-file-fails-when-it-is-imported-before-the-tests) ·
    [The plain run fails](#if-the-first-plain-run-of-the-tests-fails) ·
    [A test loads a file late](#if-a-test-loads-a-mutated-file-late) ·
    [A mutant run stops the campaign](#if-a-mutant-run-stops-the-campaign) ·
    [`mock.module()`](#if-a-test-replaces-a-mutated-file-with-mockmodule) ·
    [Workers and child processes](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process) ·
    [A preload's last `afterAll`](#if-one-of-your-preloads-loads-a-mutated-file-at-the-very-end) ·
    [The earlier behaviour](#if-you-want-the-earlier-behaviour)
- [How it works](#how-it-works)
  - [How results are scored](#how-results-are-scored) · [Timeouts](#timeouts)
- [Speeding up runs](#speeding-up-runs)
  - [`ignoreStatic`](#ignorestatic-faster-but-skips-module-level-code) ·
    [Keep tests out of the TypeScript checker](#keep-tests-out-of-the-typescript-checker) ·
    [TypeScript 7's native checker](#typescript-7s-native-checker-experimental)
- [Troubleshooting](#troubleshooting)
  - [Before the dry run](#the-run-stops-before-the-dry-run) ·
    [Dry run fails](#the-dry-run-fails) · [Dry-run warnings](#warnings-during-the-dry-run) ·
    [Mutant runs](#warnings-and-results-during-mutant-runs)
- [Limitations](#limitations)
- [Advanced topics](#advanced-topics)
- [Contributing](#contributing)
- [License](#license)

## Quickstart

### Before you start

- **Bun 1.4.0 or later** (`bun --version`).
- **Node.js 22 or later** (`node --version`). Stryker itself runs on Node; only your tests run on
  Bun. Stryker 10, which the install below gets you, needs Node 22; Stryker 9 needs Node 20.
- **A project whose `bun test` passes**, with its source code under `src/` or `lib/` (Stryker's
  default; see `mutate` in [Stryker's options](https://stryker-mutator.io/docs/stryker-js/configuration/)
  otherwise).

### 1. Install

```bash
bun add -D @hughescr/stryker-bun-runner @stryker-mutator/core
```

> **Which TypeScript?** This runner works with any, or none. Two parts of Stryker are stricter:
>
> - **`@stryker-mutator/core` 10.1.1 or earlier** needs `typescript` 6 or earlier in a project with a
>   `tsconfig.json`, but does not declare that. With TypeScript 7, `stryker run` stops with
>   `TypeError: ts.parseConfigFileTextToJson is not a function`. From 10.2.0, which the install above
>   gets you, core does not use `typescript` at all.
> - **`@stryker-mutator/typescript-checker`** ([optional](#optional-skip-mutants-that-do-not-compile)),
>   10.2.0 included, needs `typescript` 6 or earlier in its default mode.
>
> If you use either, list `typescript` 6 in your own `devDependencies`. A project created with
> `bun init` gets TypeScript 7. Check with `bun pm ls`, and if it lists `typescript@7`, run:
>
> ```bash
> bun remove typescript && bun add -D typescript@^6
> ```
>
> `bun add -D 'typescript@<7'` on its own is not enough when `typescript` is listed under
> `peerDependencies` (as `bun init` lists it): it rewrites that entry but leaves TypeScript 7
> installed.
>
> This package has two optional peer dependencies, `typescript` `<7 || >=7.1` and `tsrs` `>=7.1`, so it
> installs neither. Only
> [`withTestFilesExcludedFromTypeCheck`](#keep-tests-out-of-the-typescript-checker) uses them, and it
> needs one of the two. With TypeScript 7.0, an older `tsrs` or a prerelease of either (`7.1.0-beta`,
> `7.2.0-dev...`), `npm install` stops with an `ERESOLVE` error, although the helper can use a
> prerelease that has the 7.1 compiler API; bun installs all of them.

### 2. Configure

Create `stryker.conf.mjs` in your project root:

```javascript
// @ts-check
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
};
```

`appendPlugins` is required: Stryker only loads plugins named `@stryker-mutator/*` by itself, so
without it `testRunner: 'bun'` is never registered.

### 3. Run

```bash
bunx stryker run
```

### Reading the output

Abridged output from a small project with one test file (your counts will differ):

```text
INFO DryRunExecutor Starting initial test run (bun test runner with "perTest" coverage analysis). This may take a while.
INFO DryRunExecutor Initial test run succeeded. Ran 2 tests in 0 seconds (net 1 ms, overhead 90 ms).
[Survived] EqualityOperator
src/math.ts:6:12
-       return n > 0;
+       return n >= 0;
Tests ran:
    tests/math.test.ts > isPositive
----------|------------------|----------|-----------|------------|----------|----------|
          | % Mutation score |          |           |            |          |          |
File      |  total | covered | # killed | # timeout | # survived | # no cov | # errors |
----------|--------|---------|----------|-----------|------------|----------|----------|
All files |  85.71 |   85.71 |        6 |         0 |          1 |        0 |        0 |
INFO HtmlReporter Your report can be found at: file:///home/me/demo/reports/mutation/mutation.html
INFO BunTestRunner Mutant runs on this worker: 3 (killed 2, survived 1, timeout 0, error 0); full-suite fallbacks: 0
INFO BunTestRunner Mutant runs on this worker: 4 (killed 4, survived 0, timeout 0, error 0); full-suite fallbacks: 0
```

- Each Stryker **worker** process logs one `Mutant runs on this worker` line at the end, so you
  see as many of them as Stryker has workers.
- Each worker process also logs one `Bun test runner started` line (bun version and path, test
  files, sanitized bunfig), but at `debug`, so it only shows with `--logLevel debug`. These are
  one per worker process, not one per dry run: the dry run itself happens once, on one worker.
- **`Initial test run succeeded`** means the [dry run](#terms) passed: your whole suite ran once,
  unmutated, and the runner recorded which tests reach which mutants.
- **Killed** mutants made a test fail: good. A **Survived** mutant is a change to your code that no
  test noticed; here, no test checks `isPositive(0)`. Add or strengthen a test to kill it.
- The **mutation score** is the share of mutants your tests detected. The HTML report, at
  `reports/mutation/mutation.html`, shows every mutant in your source.
- **Full-suite fallbacks** count mutants that had covering tests but had to run the whole suite
  instead (see [Terms](#terms)); a few are normal.

If something goes wrong instead, see [Troubleshooting](#troubleshooting).

### Optional: skip mutants that do not compile

Stryker's TypeScript checker type-checks each mutant first and marks the ones that do not compile
as CompileError instead of running your tests on them. It needs a `tsconfig.json` and `typescript`
6 or earlier, which your project should list itself (see the note under [Install](#1-install)):

```bash
bun add -D @stryker-mutator/typescript-checker typescript@^6
```

Then turn it on with `checkers: ['typescript']`. Stryker loads `@stryker-mutator/*` plugins by
itself, so `appendPlugins` stays as it is. To keep the checker from re-checking your tests too, wrap
the config in [`withTestFilesExcludedFromTypeCheck`](#keep-tests-out-of-the-typescript-checker):

```javascript
// @ts-check
import { withTestFilesExcludedFromTypeCheck } from '@hughescr/stryker-bun-runner';

export default await withTestFilesExcludedFromTypeCheck({
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  checkers: ['typescript'],
});
```

## Upgrading: the dry run imports only what your tests load

Most projects need no config change.

Before the dry run's tests start, the runner imports the mutated files, so that their module-level
code (constants, top-level setup) runs outside any test. Earlier versions imported every file that
your `mutate` globs match. The runner now imports only the mutated files that your tests load, and
leaves the others alone. So a file that no test loads, such as an app's entry point that fails
when it is imported outside a browser, no longer breaks the dry run
([#3](https://github.com/hughescr/stryker-bun-runner/issues/3)). How the runner finds the files,
and what to do in the rare cases where it needs help:
[Which mutated files the dry run imports](#which-mutated-files-the-dry-run-imports).

What can change after you upgrade:

- **Some results change.** Mutants in the module-level code of a file that no test loads used to be
  [static mutants](#terms), tested against the whole suite (or skipped with `ignoreStatic`). Now
  they are NoCoverage. Where another file's module-level code depended
  on such a file, results in that other file can change in either direction. To keep importing a
  file as before, list it in `bun.alwaysImport`. To go back to the earlier behaviour for every file,
  set `bun.alwaysImport: 'all'` ([how](#if-you-want-the-earlier-behaviour)).
- **With `incremental`, run once with `--force`** (`bunx stryker run --force`) after upgrading, and
  again each time you change `bun.alwaysImport`. Stryker reuses saved results for mutants that only
  run while a file loads, and one file's module-level code can change the results of mutants in
  other files, so re-running only the files that you changed is not enough.
- **The dry run may run your tests twice.** When your code could load a mutated file in a way that
  the runner cannot work out from the import statements, it first runs your tests once with nothing
  imported, to see which files they load ([details](#if-the-dry-run-runs-your-tests-twice)).
- **A test that passed only because a file was imported first** can now fail, and the dry run
  stops ([what to do](#if-the-first-plain-run-of-the-tests-fails)).
- **A file that only a package loads** is not seen by the runner. List it in `bun.alwaysImport`.
  If a mutant run later finds that a package loaded such a file, it stops the Stryker run and names
  the file ([what to do](#if-a-mutant-run-stops-the-campaign)).
- **A file that the tests run in a worker or a child process** now has its mutants tested.
  Before, a mutant there that no test reached in the test process was NoCoverage. When the path is
  written out in the call that starts the worker or the child (for a child, as the script that bun
  or node runs), the runner reports every mutant of that file as covered by the tests in the test
  files that start it, so Stryker runs those tests against each of them; when a preload may start
  it, or the runner cannot tell all the test files that do, by every test too (a
  [static mutant](#terms)), beside the tests of the test files it knows to start it. This
  holds also for a file that a test imports as well. The runner does not import a file in the test
  process because the tests hand it to a worker or a child
  ([details](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process)).
- **`coverageAnalysis: 'all'` and `'off'` now do what Stryker says they do**
  ([coverageAnalysis](#coverageanalysis)). Before, the runner gave Stryker per-test coverage
  whatever the value, so they behaved like `'perTest'`. Now, with `'all'`, each mutant that some
  test reaches runs your whole suite; with `'off'`, every mutant does, and a mutant no test reaches
  is Survived instead of NoCoverage. If you set either one, the mutant runs get slower; to keep the
  earlier speed, set `'perTest'` (or remove the setting: it is Stryker's default). With
  `incremental`, run once with `--force` after upgrading; after that, see
  [coverageAnalysis](#coverageanalysis) for when to use it again.
- **`.jsx`, `.mts` and `.cts` files are mutated files like the others**
  ([#4](https://github.com/hughescr/stryker-bun-runner/issues/4)). Before, the runner left them out
  of its own list of the files that `mutate` matches, though Stryker mutated them: it never
  imported them before the tests, `bun.alwaysImport` could not name them (and warned that the
  pattern matched none of the files), and nothing named them when no test loaded them. Now the
  module-level code of such a file that your tests load runs before the tests, so results in it
  can change, as for the other files. With `incremental`, run once with `--force` after upgrading.
- **A file you select as a test is never imported before the tests**, though its name has no test
  suffix and `mutate` matches it (`src/checks.mts` in `bun.testFiles`, say). Before, the runner
  imported it like a source file, and the dry run failed with bun's `Cannot use test during
  preload`. If `bun.alwaysImport` names such a file, it is still not imported, and the runner warns
  about the pattern.

## Upgrading from 1.5

Most projects need no config change, but these differ from 1.5:

- **Faster.** On the repo's benchmark fixture (remeda, 1766 mutants, 4 workers, `coverageAnalysis:
  'perTest'`) a full run takes about 37% less wall time than 1.5.2, with no change in which
  mutants are caught. The main reasons: a much cheaper parent-death watch in every `bun test`
  child; static mutants run their likeliest killing test files first; mutant runs ask bun to print
  only failing tests; and a cheaper dry run on large suites. [bench/README.md](bench/README.md)
  explains how it is measured.
- **Some verdicts change, toward correctness** ([How results are scored](#how-results-are-scored)).
  A mutant that makes a test, hook or module call `process.exit(0)` before bun prints its summary
  is Error, not Survived (Killed when a failing test was reported first). With `FORCE_COLOR` set,
  failing tests are now read, so `killedBy` is filled in and some Error verdicts become Killed. A
  Killed mutant's reason is now the error bun printed for the test; before, it was often unrelated
  lines. Incremental mode keeps the old verdict of mutants it reuses; run once with `--force` to
  re-score.
- **Mutant-run file order.** Static mutants (and other planned full-suite runs) run the test
  files most likely to kill them first, judged from the dry run's coverage, then cheapest first.
  The order can differ between mutants, so the runner assumes an order-independent suite
  ([Mutant runs](docs/internals.md#mutant-runs)).
- **Temporary files.** Each run's private temp directory is now removed when the Stryker run
  ends, and the directories of runs that died are swept by later runs after an hour. The
  directory names changed. Directories left by older versions are safe to delete by hand
  ([Temporary files](docs/internals.md#temporary-files)).
- **Profiling.** The new opt-in `STRYKER_BUN_PROFILE=/abs/path.jsonl` writes a per-run phase
  timing profile ([Profiling a run](CONTRIBUTING.md#profiling-a-run)).

## Upgrading from 1.4

Coming from 1.4, also read [Upgrading from 1.5](#upgrading-from-15) for what changed since.

Most projects need no config change, but these differ from 1.4:

- **`bun.timeout` now bounds only the dry run** (plus the 30 s drain-handshake allowance). Mutant
  runs use Stryker's per-mutant timeout: `timeoutFactor` × the dry-run time of the tests that
  mutant runs (the whole suite for a static mutant) + `timeoutMS` + the dry run's overhead, less a
  small margin ([Timeouts](#timeouts)). If you raised `bun.timeout` so slow mutant runs would not
  time out, raise `timeoutMS` or `timeoutFactor` instead. `bun.timeout` can now be generous: the
  runner warns above 80% use, and only a hung dry run takes that long to fail.
- **Mutant runs never randomize.** Files run cheapest first (by dry-run time; a static mutant's
  likeliest killers before that), tests in source order. The dry run still follows your bunfig `randomize` and `seed`.
- **Some verdicts change, toward correctness** ([How results are scored](#how-results-are-scored)).
  A hang that a fast test catches is Killed. An infinite loop stops at Stryker's hit limit and is
  Timeout, reason `Hit limit reached`. A bun crash or failed start with no failing test is Error
  (left out of the score), not Killed. A mutant that stops a test file loading is Killed (1.4
  usually scored it Error). A mutant that makes a test, hook or module call `process.exit(0)` is
  Error, not Survived. Incremental mode keeps the old verdict of mutants it reuses; run once
  with `--force` to re-score.
- **The dry run is stricter.** Bun's summary, the inspector's events and the coverage records must
  agree exactly (1.4 tolerated small shortfalls), and missing per-test coverage with
  `coverageAnalysis: 'perTest'` is an Error. See [the dry run fails](#the-dry-run-fails).
- **Configuration.** Some `bun.bunArgs` flags are now rejected, `--retry` and `--rerun-each`
  among them ([bun.bunArgs](#bunbunargs)). `retry` and `rerunEach` in your bunfig are dropped with
  a warning. `bun.testFiles` entries are exact paths, not substring filters, so a bare name no
  longer matches copies under `dist/` ([Choosing the test files](#choosing-the-test-files)).
  `--config`/`-c` in `bun.bunArgs` names the bunfig the runner reads, and everything outside
  `[test]` in it is kept (1.4 kept only `[install]`): [Your bunfig.toml](#your-bunfigtoml).
- **Install.** Optional peer dependencies on `typescript`, any version but 7.0, and on `tsrs` 7.1 or
  later (see the callout under [Install](#1-install)); dependencies are no longer bundled and install
  normally. Startup now requires Bun 1.4.0 or later and stops at once otherwise.
- **Test ids are unchanged**, so a 1.4 incremental report stays reusable. The one exception is a
  test retried in the dry run (a per-test `{ retry }` option, or `retry` in your bunfig): it had one
  id per attempt (`name [0]`, `name [1]`, ...) and now has the single id `name`.

## Terms

- **Mutant**: one small change Stryker makes to your source, such as `>` to `>=`. Each mutant is
  tested on its own and ends up **Killed** (a test failed), **Survived** (no test failed),
  **Timeout**, **NoCoverage** (no test reaches it), **CompileError** (with a checker) or **Error**
  (Stryker shows RuntimeError; left out of the score).
- **Dry run**: Stryker's first run of your whole suite, without mutants. It must pass. The runner
  uses it to record which tests reach each mutant.
- **Covering tests**: the tests that reached a mutant in the dry run. A mutant run normally runs
  only these.
- **Static mutant**: a mutant in code that runs only while a module loads (module-level constants,
  top-level setup), so no single test covers it, and every test has to run for it.
- **Full-suite fallback**: a mutant that had covering tests but ran the whole suite instead, because
  the list of test names was too long for the command line or matched no test.
- **killedBy**: the tests Stryker records as having killed a mutant. Incremental mode uses it to
  decide what to re-run.
- **Bail**: stopping a mutant run at the first failing test, which is enough to kill the mutant.
- **Hit limit**: Stryker's cap on how many times a mutant may execute in a mutant run (100 times
  its dry-run count). Exceeding it means an infinite loop, scored Timeout.
- **Sandbox**: the copy of your project Stryker makes under `.stryker-tmp/` and mutates.
- **Worker**: one of the processes Stryker runs mutants in; Stryker's `concurrency` option sets how
  many.
- **bunfig**: Bun's configuration file, `bunfig.toml`.
- **Preload**: a script bun runs before your tests (`[test].preload` in the bunfig). The runner adds
  its own coverage preload, which switches mutants on and records coverage.
- **Inspector**: Bun's debugging protocol. The runner uses its test events to see each test start
  and finish.
- **Drain handshake**: at the end of the dry run, the test process waits until the runner confirms
  it has received the test events, so none are lost on a busy machine. When the runner cannot
  confirm it, the dry run warns, and it is refused if any test result or any test's coverage could
  be missing or credited to the wrong test; it does not promise that every inspector event arrived.
- **Plain run**: a run of your tests that the dry run sometimes makes first, with no mutated file
  imported before the tests, only to see which mutated files the tests load. Its results are not
  reported to Stryker ([when it happens](#if-the-dry-run-runs-your-tests-twice)).

## Requirements and compatibility

| Component | Supported | Notes |
|---|---|---|
| Bun | 1.4.0 or later | Tested with 1.4.0, 1.4.2, 1.4.3 and 1.5.0. 1.4.0 is the oldest release the runner's test suite is run against, so older versions are not supported. |
| `@stryker-mutator/core` | 9.x or 10.x | Peer dependency. Stryker's `testFiles` option needs 9.6 or later. |
| Node.js | 20 or later with Stryker 9; 22 or later with Stryker 10 | Stryker runs on Node; only the test processes run on Bun. |
| `typescript` (optional) | any version but 7.0; 6 or earlier for Stryker's TypeScript checker and for `@stryker-mutator/core` 10.1.1 or earlier | Optional peer dependency (`<7 \|\| >=7.1`), used only by [`withTestFilesExcludedFromTypeCheck`](#keep-tests-out-of-the-typescript-checker), which needs this or `tsrs`. List `typescript` 6 yourself if you use the checker, whose own peer dependency can get you 7.1 (see [Install](#1-install)). TypeScript 7.0 can be added next to it, for the [native checker](#typescript-7s-native-checker-experimental). |
| `tsrs` (optional) | 7.1 or later | Optional peer dependency (`>=7.1`). When installed, `withTestFilesExcludedFromTypeCheck` uses it instead of `typescript`. |
| `@stryker-mutator/typescript-checker` (optional) | the same version as `@stryker-mutator/core` | |
| Operating system | Linux, macOS | |

At startup the runner runs `<bunPath> --version` and stops with a clear error if Bun cannot be run
or is older than 1.4.0. To upgrade Bun, run `bun upgrade`.

## Configuration

Runner options go under `bun` in your Stryker config. Stryker validates them: an unknown key under
`bun`, a wrong type, or an out-of-range value stops the run with a configuration error.

| Option | Type | Default | Description |
|---|---|---|---|
| `bun.bunPath` | `string` | `'bun'` | Bun executable to run. |
| `bun.timeout` | `number` (ms, >= 0) | `10000` | Wall-clock limit for the **dry run's** `bun test` process, which gets 30 s more for the [drain handshake](#terms). Set it comfortably above your full suite's run time; the runner warns when a dry run uses more than 80% of it. Mutant runs follow Stryker's per-mutant timeout instead (see [Timeouts](#timeouts)). Not the same as Bun's per-test `[test].timeout`. |
| `bun.inspectorTimeout` | `number` (ms, >= 0) | `5000` | Bound on each step of connecting to Bun's [inspector](#terms) in the dry run: waiting for bun to print its inspector address, connecting, and each request. Raise it if bun is slow to start. |
| `bun.env` | `object` of strings | none | Extra environment variables for every `bun test` process (and for the startup `bun --version` check). |
| `bun.bunArgs` | `string[]` | none | Extra `bun test` flags. Some are rejected, removed or handled specially; see [bun.bunArgs](#bunbunargs). |
| `bun.testFiles` | `string[]` (non-empty) | none | The test files or directories to run, instead of auto-discovery. See [Choosing the test files](#choosing-the-test-files). |
| `bun.alwaysImport` | `'all'` or `string[]` of globs | none | Mutated files that the dry run imports before the tests even when no test loads them, so that their module-level code runs before any test. `'all'` imports every file that `mutate` matches, in one run of the tests, as earlier versions did. A glob is matched against the project-relative paths of the files that `mutate` matches (dot files and dot directories included), so it cannot add a file that `mutate` leaves out. Negated (`!`) globs are rejected, and the runner warns about a glob that matches none of the files. See [Which mutated files the dry run imports](#which-mutated-files-the-dry-run-imports). |
| `bun.importDiscovery` | `'scan'` or `'run'` | `'scan'` | How the dry run finds out which mutated files the tests load. `'scan'`: by reading the import statements of the test files and preloads, with a [plain run](#terms) of the tests first only when the import statements cannot settle it. `'run'`: always with a plain run of the tests first, which also finds files that a package loads, at the cost of a second run of your suite. When the tests' imports and `bun.alwaysImport` together cover every mutated file, there is nothing to find out, and either value gives one run. |
| `bun.ignoreUnreadableLaunches` | `string[]` of files | none | Files, relative to the project directory, whose launches the runner cannot read start none of your mutated files: a shared test helper that runs `git`, or another program, from the argv its caller passes, say. In a listed file such a launch no longer makes the files handed to a worker or a child process count as started by the tests that reach the file (or by every test, when a preload reaches it). A launch the runner can read there still counts. A wrong entry can make a mutant show as Survived when a test would have killed it. See [Launches that start none of your files](#launches-that-start-none-of-your-files). |
| `bun.smol` | `boolean` | `false` | Pass Bun's `--smol` to every process: a smaller JavaScriptCore heap at some cost to speed. |
| `bun.maxChildRss` | `number` (bytes, >= 0) | none | Soft memory ceiling per `bun test` process. One that exceeds it is killed and that run scored Timeout. |
| `bun.rssCheckIntervalMs` | `number` (ms, >= 0) | `1000` | How often to check `maxChildRss`. |
| `bun.maxSpawnDepth` | integer (>= 1) | `1` | How deeply `bun test` processes may nest before the runner refuses to start another. Raise it only if your own tests run this runner; see [the troubleshooting entry](#the-dry-run-fails). |
| `bun.dryRunOutputFile` | `string` (non-empty) | none | A file to write the dry run's complete `bun test` output (stdout and stderr) to when the dry run's data-completeness check fails; without it nothing is written. A relative path resolves against the directory Stryker was started in (your project), not the sandbox, with or without `inPlace`; missing parent directories are created. Each failure replaces the file atomically (written to a new file beside it with mode 0600, then renamed over it; several workers or runs on one path: the last one wins, and the file is always one complete log). A symbolic link in a parent directory is followed; a symbolic link or a directory at the path itself is refused. Saving gets 5 seconds, so a slow disk cannot turn the error into a timeout: after that the error says saving took too long. Removed from it: colour codes, the paths of inspector addresses, the fragment of `debug.bun.sh` links and this run's tokens. Anything else the tests or the command line print, credentials included, is saved as printed, so check the file before sharing it or collecting it in CI. Each stream is kept whole up to 16 Mi (16 777 216) characters, and a longer one is cut in the middle, which the file says. See [the troubleshooting entry](#the-dry-run-fails). |

### Example with every option

```javascript
// @ts-check
/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  bun: {
    bunPath: 'bun',                // found on PATH; or an absolute path to a specific Bun
    timeout: 60_000,               // the dry run's limit, not a per-test timeout
    inspectorTimeout: 10_000,
    env: { NODE_ENV: 'test' },
    bunArgs: ['--randomize'],      // the dry run randomizes; mutant runs never do
    testFiles: ['tests'],          // a directory: every test file below it (omit to auto-discover)
    alwaysImport: ['src/plugins/**'], // imported before the tests even if no test loads them; 'all' for every mutated file
    importDiscovery: 'scan',       // 'run': always make a plain run of the tests first
    ignoreUnreadableLaunches: ['tests/helpers/run-command.ts'], // its launches start none of your mutated files
    smol: true,
    maxChildRss: 1_500_000_000,    // about 1.5 GB per bun test process
    rssCheckIntervalMs: 1000,
    maxSpawnDepth: 1,
    dryRunOutputFile: 'reports/bun-dry-run-output.log', // written only when the dry run fails its completeness check
  },
};
```

### bun.bunArgs

The runner owns parts of the `bun test` command line (one test at a time, the per-mutant test
name pattern, the config file, the inspector, bail and the file list). So:

- **Rejected at startup with an error** (rather than silently producing wrong scores):
  `--concurrent`, `--max-concurrency`, `--parallel` and `--test-worker` (break per-test coverage);
  `--shard` and `--changed` (run only part of the suite); `-t`/`--test-name-pattern` (the runner
  builds its own per mutant); `-u`/`--update-snapshots` (snapshot tests could never fail);
  `--pass-with-no-tests` (a selection that matched nothing would be scored Survived); `--watch`
  (never exits); `--coverage`, `--coverage-reporter` and `--coverage-dir` (turn Bun's own coverage
  back on); `--cwd` (moves bun out of the [sandbox](#terms)); `--inspect`, `--inspect-wait` and
  `--inspect-brk` (collide with the runner's inspector); `--retry` and `--rerun-each` (re-run tests,
  which only costs time and repeats test names, so the killing test cannot be identified).
- **Removed**: [bail](#terms) flags (`--bail`, `--bail=<N>`, `--bail <N>`). Mutant runs bail on the
  first failing test unless you set Stryker's `disableBail`; the dry run never bails.
- **Dry run only**: `--randomize` and `--seed` (`--seed=<N>` or `--seed <N>`). Mutant runs drop
  them, so a result never depends on a random order.
- **Used as your bunfig**: `--config=<path>`, `--config <path>` or `-c <path>` is taken out of the
  command line and names the bunfig the runner reads instead of `bunfig.toml` (see
  [Your bunfig.toml](#your-bunfigtoml)). The path is resolved against the project directory (in
  Stryker's sandbox, so check that `ignorePatterns` does not leave the file out), and the file must
  exist. A `--config` or `-c` with no path is rejected.
- **Fine**: anything else, for example `--only` (only `.only` tests then count as the suite, and
  the dry run fails if none is marked), `--isolate`, `--dots` or a `--reporter`.

### Choosing the test files

The runner passes `bun test` an explicit list of test files, from the first of these that is set:

1. **Stryker's `testFiles` option**. Mutant runs stay within that selection too. If
   `bun.testFiles` is also set and differs, the runner warns and uses Stryker's.
2. **`bun.testFiles`.** Entries are exact paths, relative to the project directory: a file, or a
   directory to run every test file below it. A bare name fragment is not a filter. Avoid absolute
   paths: under Stryker they point at your original files rather than the sandbox copy, so the
   mutants are never seen (the runner warns about this).
3. **Auto-discovery**, following `bun test`'s own rules: files named `*.test.*`, `*_test.*`,
   `*.spec.*` or `*_spec.*` with a JavaScript or TypeScript extension, skipping `node_modules` and
   dot-directories, starting at `[test].root` from your bunfig when it is set.

Like `bun test`, discovery searches `dist` and `build`, so compiled copies of your tests run too;
the runner warns once when it finds any. Details, including the command-line length limit:
[Choosing the test files](docs/internals.md#choosing-the-test-files).

### Your bunfig.toml

`bun test --config` replaces your bunfig rather than adding to it, so the runner hands bun a
sanitized copy of yours. Everything outside `[test]` is kept. In `[test]`, `preload`, `root`,
`pathIgnorePatterns`, `timeout`, `smol`, `randomize` and `seed` are kept; `coverage` is forced
off, and `onlyFailures` is forced off for the dry run; `retry` and `rerunEach` are dropped with a
warning; anything else is dropped. Mutant runs never randomize the test order, and in them bun
lists only failing tests. Your `[test].preload` files run before the runner's own
[preload](#terms). Details:
[the sanitized config](docs/internals.md#your-bunfigtoml-the-sanitized-config).

### coverageAnalysis

**Leave it at `'perTest'`, Stryker's default, unless you have a reason not to.** Stryker's
`coverageAnalysis` option decides how much the dry run tells Stryker about which tests reach which
mutants, and so how many tests each mutant runs:

| Value | What the runner records in the dry run | What each mutant runs |
|---|---|---|
| `'perTest'` (default) | which tests reach each mutant | only the tests that reach it ([static mutants](#terms): every test); a mutant no test reaches is NoCoverage |
| `'all'` | only whether some test reaches each mutant | every test, for each mutant that some test reaches; a mutant no test reaches is NoCoverage |
| `'off'` | nothing about mutants | every test, for every mutant; no mutant is NoCoverage (one no test reaches is Survived) |

What differs between the three values is which tests each mutant runs. With `'all'` and `'off'`
each mutant that some test reaches runs your whole suite, so the mutant runs take longer, often
much longer, and `'off'` runs the whole suite for the mutants no test reaches too. Some results
differ with `'off'` as well:

- No mutant is NoCoverage: one that no test reaches is run against every test, and is Survived.
- Stryker sets no hit limit, so a mutant that loops forever is stopped by its timeout instead of
  after a number of hits. It is still Timeout, but each one takes the whole timeout to find.

**With `incremental`, use `--force` whenever you need fresh results.** With `'all'` or `'off'`
Stryker cannot see that a new or changed test now reaches a mutant, so it keeps the earlier result
of a mutant that was Survived or NoCoverage. With these values, run with `--force` (or set
`incremental: false`) each time you need results that reflect your current tests, not only once.
The same holds, with any value, for the mutants of the files that your tests
[hand to a worker or a child process](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process):
the tests recorded as covering them (the tests known to start their file and those that reach them
in the test process; every test for those covered by every test only with `ignoreStatic`, since
without it that coverage is static, which names no test; none with `'all'`) do not show what the
worker or the child does, so run with `--force` after upgrading the runner and whenever the tests
that drive the worker or the child change.

With `'all'`, Stryker may warn that static mutants take most of the time and suggest
`ignoreStatic`. With `'all'` every mutant that some test reaches is a [static mutant](#terms) to
Stryker, and Stryker itself rejects `ignoreStatic` with any value but `'perTest'`, so the
suggestion does not apply. Set `warnings: { slow: false }` in your Stryker config to silence it.

`'off'` is also the simplest dry run: one run of your tests, with no mutated file imported first and
no coverage recorded, so `bun.alwaysImport` and `bun.importDiscovery` have no effect with it. Use it
as the way out if per-test tracking ever gets a result wrong, or the dry run fails one of its
coverage checks and you cannot fix the cause; please also
[open an issue](https://github.com/hughescr/stryker-bun-runner/issues). Details:
[coverageAnalysis](docs/internals.md#coverageanalysis).

```javascript
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  coverageAnalysis: 'off', // every mutant runs every test
};
```

## Which mutated files the dry run imports

**In the normal case you need to do nothing.** Before the dry run's tests start, the runner imports
the mutated files that your tests load, so that their module-level code runs outside any test and
its mutants are [static mutants](#terms), the same on every run. It does not import a file that no
test loads, and a mutant there that no test reaches is NoCoverage. That way a file that fails when
it is imported on its own, such as an app's entry point, does not break the dry run.

The mutated files here are the JavaScript and TypeScript files that `mutate` matches (`.js`,
`.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts` and `.cts`), other than declaration files (`.d.ts`,
`.d.mts`, `.d.cts`) and test files: files whose names end in a test suffix (such as `.test.ts`,
`_test.mts` or `.spec.jsx`, in any case), and files you select as tests (in `bun.testFiles` or
Stryker's `testFiles`) whatever their names. A test file is never imported before the tests, even
when `bun.alwaysImport` names it; the runner warns about a pattern that names only such files.

To find the files, the runner reads the import statements of your test files and preloads
(`[test].preload` in your bunfig, and `--preload` in `bun.bunArgs`), with a short `bun` process
that runs none of your code. Then:

- If the tests import every mutated file, the runner imports all of them first and runs the tests
  once, as earlier versions did.
- If some files are left out and nothing in your code could load them, the runner imports the rest
  and runs the tests once, while it checks that the left-out files really do not load.
- If your code could load a left-out file in a way that the import statements do not show, the
  runner first makes a [plain run](#terms) of the tests with nothing imported, notes which mutated
  files load, and then makes the dry run proper with those files imported first
  ([details](#if-the-dry-run-runs-your-tests-twice)).

A mutated file that your tests, or the code they import, start in a `Worker` or a child process
is not imported for that. When its path is written out in that call, the runner reports its
mutants as covered by the tests in the test files that start it, and, when a preload may start it,
by every test too ([details](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process)).

When some files are left out, an info line after the dry run says which ones, for example:

> `Dry run: of the <N> files matched by mutate, the runner imports <M> before the tests: <M> that the test files or preloads import statically. It does not import the other <K> itself: <files>. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.`

When some of those files are ones that the tests start in a worker or a child process, a sentence
after the list names them and says how their mutants are covered:
`The tests hand <n> of them to a worker or a child process (<files>), so their mutants are reported as covered by the tests in <m> test files that start them.`
For files that every test may start (a preload starts them, say) it ends `as covered by every test.`
instead, and when there are files of both kinds it names each kind:
`The tests hand <n> of them to a worker or a child process: the mutants of <a> (<files>) are reported as covered by the tests in <m> test files that start them, and those of <b> (<files>) as covered by every test.`
The advice that follows is then for the other files, and for loads in the test process only:
`If the tests do load one of the others in a way the runner cannot see (through a package), add it to bun.alwaysImport. A file that only a worker or a child process runs is not covered by that: it needs the call that starts it written in a form the runner reads (the file's path written out in the call), or coverageAnalysis: 'off'.`
When the tests hand all of them to a worker or a child process, there is no advice.

The two options that change what is imported are `bun.alwaysImport` and `bun.importDiscovery`
([options table](#configuration)). With Stryker's `incremental` set, every message below that
names `bun.alwaysImport` ends with:
`Results saved before the change are reused: run once with --force over the whole mutate scope, not only the files named here.`
How the runner decides, in full:
[Which mutated files are imported first](docs/internals.md#which-mutated-files-are-imported-first).

The rest of this section walks through the cases where you might need to act.

### If the dry run runs your tests twice

**The situation.** Your tests, or the code that they load, can reach a mutated file in a way that
the runner cannot read from the import statements, for example:

- an `import()` or `require()` whose path is computed rather than written as a string;
- `createRequire`, `eval`, `new Function`, or a loader such as `Bun.plugin`;
- an `import()` or `require()` of a mutated file in your source code rather than in a test file or
  preload (lazy routes, say).

Some settings stop the runner from reading the imports at all: in your bunfig, a `[loader]`
section, any of `jsx`, `jsxImportSource`, `jsxFactory` and `jsxFragment`, a `define` whose value is
not a literal, or `[test].pathIgnorePatterns`; in `bun.bunArgs`, flags such as `--loader`,
`--define`, `--conditions` or `--tsconfig-override`. `bun.importDiscovery: 'run'` has the same
effect on purpose.

In each case, unless the tests' imports and `bun.alwaysImport` already cover every mutated file,
the runner makes a plain run of your tests first, with nothing imported, to see which mutated files
they load, and then the dry run proper, with those files imported first.

**The message.** When some files are left out, the info line says "before the tests of the second
run":

> `Dry run: of the <N> files matched by mutate, the runner imports <M> before the tests of the second run: the <M> that a first run of the tests was seen to load. It does not import the other <K> itself: <files>. If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.`

When a setting stopped the runner from reading the imports at all (below), or that reading gave
no usable answer, the last sentence reads instead:
`If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport. A file that only a worker or a child process runs is not covered by that: it needs the call that starts it written in a form the runner reads (the file's path written out in the call), or coverageAnalysis: 'off'.`
(see [If a test runs a mutated file in a worker or a child process](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process)).

If what is left of Stryker's time budget for the dry run looks too short for the next run, a
warning says so:

> `The dry run has used <x> s and <y> s remain of dryRunTimeoutMinutes (<n>); it now runs the tests again. If the initial test run times out, raise dryRunTimeoutMinutes to at least <m>.`

**What it means.** One more run of your suite, in the dry run only, so the dry run takes about
twice as long. Each run is limited by `bun.timeout`. Mutant runs are unchanged, and the extra run
does not make their timeouts longer.

**What to do.**

1. To see why, run `bunx stryker run --logLevel debug` and look for the line that starts
   `Import scan: dynamic` (its `reasons:` name the file and what the runner could not read),
   `The import scan was not started:` (it names the setting) or, at info,
   `The import scan gave no usable answer:`.
2. If you can, change what the reason names: write the path as a string, or choose the test files
   with `[test].root` or `bun.testFiles` instead of `[test].pathIgnorePatterns`.
3. Otherwise, the runner makes one run only when every mutated file is either imported by the tests
   or listed in `bun.alwaysImport`. Listing only the file that the computed `import()` loads is not
   enough while other files are still left out. If the files that the info line lists can be
   imported safely before the tests, list them all:

   ```javascript
   bun: {
     alwaysImport: ['src/routes/**', 'src/jobs/**'],
   },
   ```

   Do not list a file that fails when it is imported outside its real environment, such as an
   app's entry point. If no test is meant to cover such a file, you can leave it out of `mutate`
   instead (with a `'!src/main.ts'` entry, say). When the runner cannot read the imports at all
   (the bunfig and `bun.bunArgs` settings above), only a `bun.alwaysImport` that keeps every mutated
   file, such as `'all'`, gives one run.
4. Or accept the extra run. If the dry run then times out, raise Stryker's `dryRunTimeoutMinutes`.
   Both runs must run the same code, so if you use `--randomize`, also give a `--seed`.

### If a mutated file fails when it is imported before the tests

**The situation.** This is the problem that the change fixed for files that no test loads
([#3](https://github.com/hughescr/stryker-bun-runner/issues/3)). It can still happen for a file
that a test does load, or that you list in `bun.alwaysImport`, when the file needs something that a
test sets up first: a DOM, a global, an environment variable.

**The message.** A warning for each import that threw:

> `Importing <file> before the tests failed: <error>. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.`

The tests that load the file then usually fail, and Stryker lists them. When the dry run made a
plain run first, and that passed, an error names the files that it imported:

> `The second run of the dry run failed although the first, a plain run of the same tests, passed. The second run imports the <n> mutated files the plain run loaded before the tests, so that their module-level code is not credited to whichever test loads them first; one of those imports probably broke the tests: <files>. Imports that threw: <file>: <error>. Make that file importable before the tests, or remove it from mutate.`

(The `Imports that threw:` sentence appears only when an import threw. If some of the files were
imported only because `bun.alwaysImport` lists them, the message counts those separately.)

If the file fails a little later instead (an error from a timer, or a promise that rejects), the
dry run fails its [completeness check](#the-dry-run-fails), and the message may name your file from
a stack frame in one of bun's `Unhandled error between tests` blocks. A named file alone does not
prove that it caused the error.

**What it means.** Importing that file before any test ran broke it, or broke the tests that use
it.

**What to do.**

1. If no test loads the file and it is in `bun.alwaysImport`, take it out of `bun.alwaysImport`.
2. If the file needs a setup that your tests do, move that setup into a preload. Code at the top
   level of a `[test].preload` file runs before the runner imports anything:

   ```toml
   # bunfig.toml
   [test]
   preload = ["./tests/setup-dom.ts"]
   ```

3. Otherwise, make the file importable on its own (move its side effects into a function that the
   app calls), or leave it out of `mutate`.

A related case fixes itself. When a test file names a file in an `import()` or `require()` that
never runs (a dead branch, a skipped test), the runner imports that file first too. If the dry run
then fails, the runner makes a plain run, and if that passes, it leaves out the files that the plain
run did not load and tries again. It warns:

> `The first run of the dry run failed while the runner imported first, among others, <n> files that test files or preloads reach only through a literal import() or require(). A plain run of the tests then passed without loading <k> of them, the likely cause: <files>. The runner no longer imports them. This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to 'run'.`

### If the first, plain run of the tests fails

**The situation.** The dry run made a [plain run](#terms) of your tests first, and it failed. A
test that passed only because earlier versions imported every mutated file before the tests fails
here, because nothing is imported first.

**The message.** An error, followed by bun's own output:

> `stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: <reasons>. The second run was not made.`

(After a discarded run it says `the second run` and `The third run was not made.`)

**What it means.** The plain run failed a test, raised an error outside any test, exited without
bun's summary (a test called `process.exit`), was killed (by `bun.timeout` or `bun.maxChildRss`),
or left no record that it finished. The reasons say which.

**What to do.**

1. Run `bun test --max-concurrency=1`, which runs the tests one at a time with nothing imported
   first, as the plain run does, and fix what fails.
2. If a test depends on a mutated file that it never imports (it relies on that file's side
   effects), import the file in the test or in a preload. The runner then sees it in the import
   statements.
3. Or avoid the plain run with `bun.alwaysImport: 'all'`
   ([the earlier behaviour](#if-you-want-the-earlier-behaviour)).

### If a test loads a mutated file late

**The situation.** A test loads a mutated file inside a test or a hook rather than through the
imports at the top of a test file. That is fine when the runner can read the load: a literal
`import('../src/x')` in a test file, or one that leads to a plain run first
([above](#if-the-dry-run-runs-your-tests-twice)). It needs help when the load goes through code
that the runner does not read, such as a package (a mocking helper given a path, a framework that
loads files from a directory).

**The message.** If the runner ran the tests once and saw the file load, it warns, throws that run
away and starts again:

> `<file> was loaded during the dry run, but the scan of the test files' imports found no route to it. The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results. To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to 'run'.`

If the plain run did not load the file but the dry run proper did, after the runner's imports, the
dry run stops:

> `stryker-bun-runner: <file> was loaded during the second run of the dry run (<where>) but not during the first, so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.`

`<where>` is `inside test "<test>"`, `after the imports, outside a test`, or `after the imports`.
After a discarded run, the message says `third` and `second` instead of `second` and `first`.

**What it means.** The first message costs time but nothing else: the runner recovers, with three
runs of your tests instead of one. The second means that the two runs did not run the same code:
importing the other files first changed what the tests do, or the tests run in a random order
without a seed. Its coverage would be credited to whichever test happened to load the file, so the
runner stops rather than report that.

**What to do.**

1. Add the file to `bun.alwaysImport`, so that it is imported before the tests:

   ```javascript
   bun: {
     alwaysImport: ['src/plugins/payments.ts'],
   },
   ```

   For the first message you can instead set `bun.importDiscovery: 'run'`, which gives two runs
   instead of three.
2. If you use `--randomize`, also give a `--seed`.
3. With `incremental`, run once with `bunx stryker run --force`.

### If a mutant run stops the campaign

**The situation.** In a mutant run, a test loaded a mutated file that the dry run neither imported
nor saw load. A package may have loaded it, while in the dry run it did not, because importing the
other files first changed what the tests did. Or a test replaced the file with `mock.module()`,
which looks the same in bun's module cache ([see below](#if-a-test-replaces-a-mutated-file-with-mockmodule)).
Either way, the mutants in that file may have been planned without all of their covering tests, so
the runner stops the whole Stryker run rather than report results that may be wrong.

**The message.** An error, and then Stryker stops with
`Unexpected error occurred while running Stryker` and exit code 1:

> `stryker-bun-runner: <file> was present in bun's module cache in this mutant run (mutant <id>, tests: <tests>) when the mutant first executed, and the dry run neither imported it before the tests nor saw it load. The coverage plan for this run may be incomplete, so the run is stopped: Stryker writes no final report and no incremental file for it (results already reported for earlier mutants, and files from earlier runs, are left as they are). Add <file> to bun.alwaysImport, or set bun.importDiscovery to 'run', and run again; a mock.module() of that file that only some tests make has the same effect and the same remedy.`

With `incremental` set, `and run again` is followed by
`with --force over the whole mutate scope, not only the files named here`.

**What it means.** The Stryker run has stopped, with no final report and no incremental file.
Results that reporters already received for earlier mutants, and files from earlier runs, are as
they were.

**What to do.**

1. Add the file to `bun.alwaysImport`, so that the dry run imports it before the tests:

   ```javascript
   bun: {
     alwaysImport: ['src/plugins/payments.ts'],
   },
   ```

   Or set `bun.importDiscovery: 'run'`, so that the dry run always makes a plain run first and sees
   what the tests load, at the cost of a second run of your suite.
2. With `incremental`, run once with `bunx stryker run --force`: Stryker would otherwise reuse saved
   results for mutants that only run while the file loads.
3. If a test replaces the file with `mock.module()`, read the next case too.

If an error `Could not write the abort marker in <dir> (<error>)` follows the message, the runner
could not save the note that stops the rest of the Stryker run, so the run may go on: treat its
results as incomplete.

### If a test replaces a mutated file with `mock.module()`

**The situation and what it means.** There are two cases.

- **The dry run imports the file before the tests**, because the tests load it (the test file
  itself, another test, or the code under test imports it). A `mock.module()` of it at the top of a
  test file or in `beforeAll` then has no effect on code that has already imported it: the test
  sees the real module, and can fail in the dry run. No message says so.
- **The dry run does not import the file, and some tests mock it.** Bun's module cache shows a
  mocked file as if it were loaded, so a mutant run of one of those tests can stop the Stryker run
  with the message in [the previous case](#if-a-mutant-run-stops-the-campaign).

**What to do.**

1. Instead of replacing a mutated file with `mock.module()`, pass the dependency in (dependency
   injection), wrap it in a small module of the test's own, or use `spyOn()` on its methods.
   `mock.module()` of modules outside `mutate` (`node:fs`, packages, files that you do not mutate)
   is not affected.
2. If a mutant run stopped, follow [the previous case](#if-a-mutant-run-stops-the-campaign). Once
   the file is imported before the tests, the first case above applies to it.

### If a test runs a mutated file in a worker or a child process

**The situation.** A test runs a mutated file inside a `Worker` or a child process, for example:

```javascript
// src/pool.ts, which a test imports
const worker = new Worker(new URL('./resize-worker.ts', import.meta.url));

// a test file
Bun.spawnSync([process.execPath, 'src/cli.ts', '--help']);
```

**What the runner does.** When the file's path is written out in the call that starts the worker
or the child, the runner reports every mutant in that file, and in the mutated files that it
loads, as covered by the tests that can start it: every test in each test file whose own code, or
code that it loads, makes that call. Stryker then runs those tests against each of these mutants.
When a preload, or another file that runs for every test file, can make the call, or the runner
cannot tell which test files can, it reports the mutants as covered by every test too, as
[static mutants](#terms), so that Stryker runs your whole suite against each of them. With
`ignoreStatic: true` it also reports them as covered by each test that ran in the dry run, so that
Stryker still runs your whole suite against them (see below for the limit). The files it loads
are those of its `import` statements, and those of a `require('…')` or an `import('…')` whose path is a string, wherever it is in the file
(in a function that may never run, too), and so on from each of those, whether or not `mutate`
matches them (an `entry.cjs` that only does `require('./cli.js')`, say), also in a file that has
something else the runner cannot follow, such as a CommonJS main guard (`if (require.main ===
module)`); a `require()` or an `import()` whose path is computed is not followed. When a file that
the worker or the child loads has something the runner cannot follow (a main guard, a
`require(process.argv[2])`, a computed `import()`), the tests that start it are taken for tests
that can start every such file, so a weaker test that starts the same file another way is never
its only test. In the test process, a file with a main guard (a test file, or a file a test loads)
is one the runner cannot read in full: it does not take that file's `require('…')` calls for
files to import before the tests (see
[If the dry run runs your tests twice](#if-the-dry-run-runs-your-tests-twice)). It still reads the
calls in that file that start a worker or a child
(`const { execFileSync } = require('node:child_process')` beside `if (require.main === module)`):
reading `require.main` does not stop it from trusting the file's `require`.

This holds whether or not a test also imports the file. A file that a unit test imports and a CLI
test runs in a child process is covered by the unit test, for what it runs in the test process,
and by every test in the CLI test's file, for what the child runs, so a weak unit test no longer
hides the CLI test that would kill the mutant.

The runner does not import a file in the test process because the tests hand it to a worker or a
child process, so a file that no test imports runs only where your tests start it. The mutant is
active there: the runner names the mutant to run in an environment variable when it starts the
tests, and the worker or the child receives it with the rest of the environment. So the test that
checks what the worker or the child does can kill the mutant, wherever it is in the file: in code
that runs when the file loads, or in a message handler that runs later. That holds for the calls in
a test file, in a preload and in the code that they load (by `import` statements, or by a
`require('…')` or an `import('…')` whose path is a string, as above), and for a file that the
worker or the child starts in turn (its tests are those that start the first one). When the file
that the worker or the child starts with is not one that `mutate` matches (a small launcher
script, say), the mutated files that it loads are reported the same way. The info line after the
dry run names those of these files that the runner does not import before the tests, and says how
their mutants are covered; a file that the tests also import is counted only in a debug line.

To find the test files that can start a file, the runner follows what each test file loads: its
`import` statements, and the files it, or the files it loads, name in a `require('…')` or an
`import('…')` whose path is a string. A test file that loads something the runner cannot follow (a
computed `import()`, say) is taken for one that can start every such file, and so is a test file
whose call the runner recognises but whose path it cannot read (see below): a path held in a `let`
or computed, a worker with a `preload` option (the files it preloads run in the worker too, and
the runner does not read them; the worker's own file is read as usual), a `fork` with an
`execArgv` option (`fork('./main.cjs', [], { execArgv: ['-r', './src/setup.js'] })`: node's flags
load files before the script, which the runner does not read; the script is read as usual), a
command line run through a shell (`exec` and `execSync` of `node:child_process`, bun's `` $`…` ``
from `bun` or `Bun.$`), a function that starts a worker or a child used other than by calling it
where it is named (`const execFileAsync = promisify(execFile)`, `const run = Bun.spawnSync`,
`{ execFile }` stored or exported, `class Pool extends Worker {}`: what it starts is called
somewhere the runner does not look; an `import`, `typeof` or `instanceof` of it does not count),
bun or node started with
something other than a script (`['bun', 'test']`, `-e`, a
script of your `package.json` such as `['bun', 'run', 'verify']`), a path that names no file that
exists, a command it cannot read, or one that may run through a shell, say. So does a test file
that starts a file whose own call the runner cannot read in that sense (a driver script that starts
what its arguments name), or that loads something the runner cannot follow (above). So a test
file that starts the CLI with a computed path, beside another that
writes the path out, has its tests run against the CLI's mutants too. A call whose command is a
plain program name (`Bun.spawnSync(['git', 'status'])`) starts none of your files and changes
nothing. A test that starts the worker or the child through code that its own file does not load
(a function that another file put on `globalThis`, say) is not counted. When the runner cannot
tell which test bun ran in which file, bun ran a test file the runner did not read, or a test file
it names as a starter ran no test, it reports these mutants as covered by every test too, beside
the tests of the starters it can tell.

This works only when the runner can read your tests' imports before the dry run. A setting that
stops it from reading them (a `[loader]` section or `jsx` settings in your bunfig, or flags such as
`--conditions`, `--loader` or `--define` in `bun.bunArgs`: see
[If the dry run runs your tests twice](#if-the-dry-run-runs-your-tests-twice)) also stops it from
reading these calls. The debug line `The import scan was not started: …` then ends with
`Files handed to a worker or a child process are not read.` The mutants that run only in the
worker or the child are then NoCoverage. (A reading that starts and then fails is
[another case](#if-the-runner-runs-out-of-time-to-read-these-calls).) Listing their files in `bun.alwaysImport` does not help:
it imports them in the test process, not where they run. If you cannot drop the setting, use
Stryker's `coverageAnalysis: 'off'`: Stryker then runs every test against every mutant, those
mutants included, at the cost of a run of your suite per mutant.

What to know about it:

- Each of these mutants costs a run of the tests in the test files that start its file, or of your
  whole suite when it is covered by every test.
- Stryker's `ignoreStatic: true` runs a static mutant only against the tests that the coverage
  names for it, and skips one that has none. With it, the mutants covered by every test are
  covered by each test too, so it runs every test against them. That costs one entry per test and
  mutant in the coverage handed to Stryker; past 5,000,000 entries (1,000 tests and 6,000 such
  mutants, say) the runner reports them as static only and warns: Stryker then skips them, or runs
  only the tests known to start their file. To test them, run without `ignoreStatic`, or write the
  path of the worker's or the child's file out in the test file that starts it, so that the runner
  can tell which tests start it.
  A mutant that runs when a test imports its file stays static, and the tests that start the file
  are among its tests, so with `ignoreStatic` those tests run for it. The mutants covered only by
  the tests that start their file are not static, and run as usual.
- A file that a test also imports, or that `bun.alwaysImport` keeps, is imported in the test
  process like any other file the tests load: its mutants keep the coverage that the tests reach
  there, and are covered by the tests that start the worker or the child too. A mutant that runs
  when the file loads in the test process is static, and stays so. There is no need to list a file
  in `bun.alwaysImport` because a worker or a child process runs it.
- In a mutant run of one of these mutants, the runner does not check for mutated files that the dry
  run missed (see [Mutant runs](docs/internals.md#the-witness-in-mutant-runs)), and does not apply
  Stryker's hit limit (the run's timeout still applies): the mutant may run in the worker or the
  child first, and what a test then loads and runs in the test process (a fallback that imports a
  support file and the mutated file and calls it many times, say) follows from the mutant. Stryker
  sets the hit limit from the hits the dry run counted, and for these mutants that count says
  nothing of what the worker or the child runs: it is one hit for each test the runner reports,
  beside what the tests reached in the test process. The runs of every other mutant keep both.
- With Stryker's `incremental`, Stryker reuses the result that an earlier run saved for one of these
  mutants unless it sees a change in the mutant or in a test that it records as covering it. By
  default those are the tests known to start its file and the tests that reach it in the test
  process: a mutant covered by every test is static, which names no test, so a change in any other
  test goes unseen. Only with `ignoreStatic` are such mutants recorded as covered by every test that
  ran; with `coverageAnalysis: 'all'`, by none. Run with `--force` after upgrading the runner, and
  whenever the tests that drive the worker or the child change.
- When the runner takes a file for one that a worker or a child process runs and it is not, its
  mutants run against the tests that seem to start it (or your whole suite) and show as Survived
  instead of NoCoverage, and their runs have neither the check nor the hit limit above. Nothing
  else changes: which files are imported, and how many times the dry run runs your tests, do not
  depend on what the runner reads here.

The runner reads these calls, and in each only the argument that names the code to run:

- `new Worker(…)` (the global one, `globalThis.Worker`, or `Worker` from `node:worker_threads`) and
  `fork(…)` from `node:child_process`: the first argument. A worker whose options may hold `eval`
  (anything but `eval: false`, or options that are not written out as an object) runs that argument
  as code, so the runner reads nothing. A worker whose options hold `preload` runs those files
  first, which the runner does not read: it reads the worker's own file, and takes the call for one
  whose path it cannot read as well (above). So it does for a `fork` whose options may hold
  `execArgv` (one other than `execArgv: false`, or options that are not written out as an object).
- `Bun.spawn(…)` and `Bun.spawnSync(…)`, and `spawn`, `spawnSync`, `execFile` and `execFileSync`
  from `node:child_process`: the script, when the command is bun or node (`process.execPath`,
  `process.argv0`, `process.argv[0]`, `'bun'` or `'node'`; `process` may be the global or a
  default or namespace import of `node:process`, and `execPath` may be imported from it). The
  script is the first argument after the command, or after `run` for bun. For node, any word there
  is the path of the script (`['node', 'cli']` runs `./cli.js`). For bun, a word with a `.` or a `/`
  is a path (after `run`, only one that starts with `./` or `../`, or is absolute); any other word
  (`['bun', 'cli']`, `['bun', 'run', 'cli']`) names a script of your `package.json` first, so the
  runner reads it as a file only when the nearest `package.json` from where the child runs has no
  script of that name, and takes the call for one whose path it cannot read when it has one. A few
  flags that take no value may come before it (`--smol`, `--bun`, `--hot`, `--watch`,
  `--no-install`, `--no-warnings`); after any other flag (`-e`, `--preload`, `--cwd`, …) or a
  subcommand of bun (`bun test`, `bun x`), the runner reads nothing. Each of
  these words may be held in a `const` (below): `const mode = 'run'` reads as `'run'` written in the
  call. With any other command, such as `echo` or `git`, it reads only the command itself, when that
  is the path of a script. For the functions of `node:child_process`, it reads nothing when the
  options may run the command through a shell: a `shell` option other than `shell: false`, or
  options that are not written out as an object. `exec` and `execSync`, and bun's shell (`$` from
  `bun`, `Bun.$`), always run a command line through a shell, so the runner reads nothing in them,
  and takes the call for one whose path it cannot read.

That argument can be a path written as a string, `new URL('…', import.meta.url)` (with or without
`.href` or `.pathname`), `import.meta.resolve('…')`, `require.resolve('…')`, or
`path.join(import.meta.dir, '…')` (also `path.resolve`, `join` or `resolve` imported from
`node:path`, `import.meta.dirname` and `__dirname`). It can also be a name that a `const` in the
same file sets to one of these, at the top level or in a block around the call, when nothing else
in the file declares that name:

```js
const CLI = path.join(import.meta.dir, '../src/cli.ts');
test('help', () => { Bun.spawnSync([process.execPath, CLI, '--help']); });
```

A plain string is read as bun reads it:
relative to the directory the worker or the child runs in, which is your project directory, or the
`cwd` written as a string in the call's options. It is not relative to the file that makes the
call. When the `cwd` is not written out as a string, or something else in the options could supply
it (a second `cwd`, a spread, a getter), the runner does not read a relative path. Anything else in
the call (other arguments, the rest of the options, the environment) is ignored. An array with a
hole before the script (`[process.execPath, , './a.js']`) gives nothing. In a file that calls
`process.chdir` anywhere (also `chdir` imported from `node:process`), the runner does not read a
path relative to the working directory (`'./cli.js'`, also with a relative `cwd`): write it
relative to the file (`new URL('./cli.js', import.meta.url)`, `path.join(import.meta.dir,
'cli.js')`) or absolute. Only a `process.chdir` in the file that makes the call counts: a helper
of another file that changes directory around a callback that starts the child (`inFixture(() =>
Bun.spawnSync([process.execPath, './cli.js']))`) is not seen, and the path is read against the
project directory.

When bun runs the script (a `Worker`, `fork`, or a command that is bun), the runner finds the file
the way bun does: `./src/cli.js` names `src/cli.ts` when there is no `src/cli.js`, `.jsx` names
`.tsx`, `.mjs` names `.mts`, `.cjs` names `.cts`, a path without an extension (`./src/cli`)
takes the extension of the file that exists, and a directory its `index` file. For `node`, it finds
the file the way node finds its main script: the path as written, else with `.js` (`./cli` names
`cli.js`; node adds no `.mjs`, `.cjs` or `.ts`), else a directory's `index.js`. A directory with a
`package.json` is not read (bun runs the file of its `module` field before that of `main`): name
the file. For a command that is itself a script, the path is taken as written. A path that names no
file that exists makes the call one whose path the runner cannot read (see above). What the script
loads in turn is resolved as bun resolves it, also for a child started with `node`: node resolves a
`require('./x')` its own way, so where an `x.js` and an `x.ts` stand side by side, the child may
load another file than the one the runner follows.

To keep it simple, the runner does not follow scopes: when a file declares or assigns the name of
the function it would read (`spawn`, `path`, `URL`, say) anywhere else, as a parameter, a variable
or the target of an assignment, it reads no call of that name in the file, and the mutants of the
file it starts keep the coverage that the tests reach in the test process. The same holds when the
file assigns the function as a property (`globalThis.Worker = FakeWorker`, `Bun.spawn = fake`,
`childProcess.fork = fake`) or assigns the global itself (`Worker = FakeWorker`), under any
spelling: a write through `globalThis`, `global`, `self` or `window`
(`globalThis.Bun.spawnSync = fake`) stops the runner from reading the other spellings too
(`Bun.spawnSync(…)`, `new globalThis.Worker(…)`). A local that only shadows the global (`const Worker = FakeWorker`)
leaves `new globalThis.Worker(…)` read. A default value declares nothing: in
`function start(worker = new Worker('./src/w.ts'))`, the call is read. `import process from
'node:process'` (or `* as process`, or `const process = require('node:process')`) is the real
`process`, not a shadow; any other declaration of `process` is.

**What is still not covered.** When the runner does not recognise the call, the file's mutants that
no test reaches in the test process are NoCoverage:

- **Any call, when the runner cannot read your tests' imports**: see the start of this section;
  `coverageAnalysis: 'off'` is the workaround.
- **Any call, when `bun.alwaysImport` keeps every file that `mutate` matches** (`'all'`, or
  patterns that match them all): the runner then imports them all with no import scan, so it reads
  no call that starts a worker or a child, and what runs only there is NoCoverage. Keep a handed
  file out of `bun.alwaysImport`, or use `coverageAnalysis: 'off'`.
- **A path the runner cannot read, when no other call names the file**: one held in a `let` or a
  `var`, built from a template with `${…}`, passed in from somewhere else, or held in a `const` that
  the runner does not read (one in another function, or set to another name). When another call
  names the file in a form the runner reads, the tests of a call it cannot read are run against the
  file's mutants too (see above); when none does, write the path out in the call, or hold it in a
  `const` as shown above.
- **A call only in a file that the tests reach solely through an `import('…')` or a `require('…')`
  in a helper (not in the test file itself), when no other call hands a file off**: the runner reads
  the files reached only that way for these calls only once it has found another call that hands a
  file off, so that a project without workers or child processes pays nothing for them. A call whose
  path or command it cannot read (an `exec`, a `` $`…` `` of bun's shell) does not count: when the
  tests have no call the runner reads except behind such an `import('…')` or `require('…')`, the
  files that call starts are NoCoverage. Import that file with an `import` statement, or name the
  path in the test file.
- **An executable script without a file extension**, started on its own (`Bun.spawn(['./bin/tool'])`
  for a script that begins with `#!/usr/bin/env bun`): the runner reads only paths of code files.
- **An entry point named through a package's `exports` or `imports` map that gives `import` and
  `require` different files**: the runner follows the file that its own reading resolves to, and
  the worker or the child may load the other one.
- **A file that your tests load and a worker or a child process runs too, when the runner could not
  read these calls**: see
  [If the runner runs out of time to read these calls](#if-the-runner-runs-out-of-time-to-read-these-calls).
- **A launch function taken out of `Bun`, or from `await import('node:child_process')`**: a function
  taken out of the global `Bun` object by destructuring or assignment (`const { spawnSync } = Bun`,
  `const start = globalThis.Bun.spawnSync`), or taken from that import
  (`const { execFileSync } = await import('node:child_process')`), is not recognised. A launch written
  through it is not read, and it does not count as a launch the runner cannot read either. So when
  another test starts the same file with a spelling the runner reads, only that other test is credited,
  and a mutant that only the first test would kill is reported as Survived. A plain
  `const start = Bun.spawnSync`, without `globalThis`, is not this case: the runner takes it for a call
  it cannot read, as for `const run = Bun.spawnSync` above. Call `Bun.spawnSync(…)` directly, or import
  the function statically (`import { spawnSync } from 'bun'`,
  `import { execFileSync } from 'node:child_process'`).

When the runner does recognise the call, but **the child is started with an environment of its
own** (an `env` option without `process.env` in it), the child does not receive the variable that
names the mutant, so it runs the original code and the mutants in its file are Survived rather than
NoCoverage. A bun `Worker`, and a child that `Bun.spawn` starts without `env`, receive the
environment that the test process started with; `Worker` from `node:worker_threads` and the
functions of `node:child_process` receive `process.env` as it is when they start. Both hold the
variable.

With Stryker's `incremental`, a result that an earlier run saved for one of these mutants
(NoCoverage from a version of the runner that did not recognise the call, or Survived) is reused
until you run with `--force`, even when the tests change, unless Stryker sees a change in a test
that it records as covering the mutant.

#### If the runner runs out of time to read these calls

The runner gives itself 5 seconds to find the files that your tests run in a worker or a child
process, and 30 seconds for the whole reading of your tests' imports. Most projects need a small
part of a second. A very large one, or a machine that other processes keep busy, can need more, and
the runner also stops when the workers' and the children's code comes to more than 1,000 files.

When it stops, or the reading fails, the runner cannot tell a file that only a worker or a child
runs from a file that no test runs. It then reports the mutants of **every mutated file that no test
was seen to load** as covered by every test, and warns:

> `The import scan could not fully read which mutated files the tests run in a worker or a child process: <reason>.` ...

Stryker then runs your whole suite for each of those mutants, also in a file that has no tests. With
Stryker's `incremental`, a result that an earlier run saved for one of them (NoCoverage, say) is
reused: run once with `--force`. With `ignoreStatic` and a very large suite, the mutants can be too
many to credit to each test (more than 5,000,000 pairs of a test and a mutant); Stryker then ignores
them, and a second warning says so. (When only finding the test files that start them takes too long, just the mutants of the
files found are covered by every test, and a debug line says so: `hand-offs credited to every test: …`.)

One gap is left: when your tests load a file and a worker or a child runs it too, only what the tests
reached in the test process is known. A mutant of such a file may be NoCoverage or Survived although
a test would kill it. If the machine was busy, run again when it is not.

#### Launches that start none of your files

An unreadable launch in a preload or a helper it imports makes the runner mark mutants of known
child-run files as static. A shared helper that runs `git` from its caller's arguments is enough. If
only test files import the helper, the runner credits those files' tests. When every test file
imports it, that can still select the whole suite. To exclude the helper's unreadable launches from
that calculation, list its file in `bun.ignoreUnreadableLaunches`.

```javascript
// tests/helpers/run-command.ts, which a preload imports
export const run = (argv) => Bun.spawnSync(argv);
```

```javascript
bun: { ignoreUnreadableLaunches: ['tests/helpers/run-command.ts'] },
```

The runner then takes each launch it cannot read in that file for one that starts nothing, so it no
longer makes the test files that reach the file, or every test when a preload reaches it, cover the
files handed to a worker or a child process. Those files stay covered by the tests whose launches
name them. A launch the runner can read in a listed file still counts: a
`Bun.spawnSync([process.execPath, 'src/cli.ts'])` added to the helper later is followed as usual. If
the launch reader fails on the whole file, the runner keeps its conservative coverage. Nothing
changes for a file you do not list, or when the option is not set.

**A wrong entry can make a mutant show as Survived when a test would have killed it.** For example,
a test might call the listed helper as `run([process.execPath, 'src/cli.ts'])`. If the runner cannot
determine that target from the helper's code, listing the helper can leave out the only test that
kills a CLI mutant. Check what callers pass to any helper you list.

Each entry is the path of one file, not a glob or a directory. The runner warns about an entry that
names no file.

### If one of your preloads loads a mutated file at the very end

**The situation.** One of your own preloads has an `afterAll` hook that loads a mutated file for
the first time, and bun runs that hook after the runner's own last `afterAll`. Nothing of the
runner runs after its own hook, so it never sees the load. Mutant runs do not see it either: they
check for missed files only at the moment that a mutant first runs, which is normally earlier.

**The message.** None. The file is not imported before the tests, and its mutants are NoCoverage.

**What to do.** Add the file to `bun.alwaysImport`:

```javascript
bun: {
  alwaysImport: ['src/report-writer.ts'],
},
```

### If you want the earlier behaviour

**The situation.** You want every file that `mutate` matches imported before the tests, as earlier
versions did, whether or not a test loads it.

**What to do.**

1. Set `bun.alwaysImport` to `'all'`:

   ```javascript
   export default {
     appendPlugins: ['@hughescr/stryker-bun-runner'],
     testRunner: 'bun',
     bun: { alwaysImport: 'all' },
   };
   ```

2. With `incremental`, run once with `bunx stryker run --force`.

The runner then reads no import statements and runs your tests once. A file that fails when it is
imported outside its real environment, such as an app's entry point, can break the dry run again.

## How it works

1. **Startup.** Each Stryker worker checks Bun's version, validates `bun.bunArgs`, writes its
   coverage preload and sanitized bunfig to a private temporary directory, and finds the test files.
2. **Dry run.** One `bun test` run of the whole suite, one test at a time (`--max-concurrency=1`,
   with `test.concurrent` tests run in turn too), so every mutant reached can be credited to the
   test that reached it. Before the tests, the preload imports the mutated files the tests load
   ([which ones](#which-mutated-files-the-dry-run-imports); establishing that can take a plain run of
   the tests first). The runner follows each test through Bun's inspector while the preload
   records which mutants each test reached, and how often. Bun's summary, the inspector's events and
   the coverage records must agree exactly, or the dry run fails
   ([the completeness gate](docs/internals.md#the-completeness-gate)).
3. **Mutant runs.** A fresh `bun test` process per mutant, with the mutant switched on. It runs only
   the covering tests (`--test-name-pattern`), only in their files, cheapest file first, and bails at
   the first failure unless `disableBail` is set. The hit limit stops infinite loops early.

More: [Mutant runs](docs/internals.md#mutant-runs), [the dry run in detail](docs/internals.md#the-dry-run-in-detail).

### How results are scored

- **Killed** when a test fails, or when bun reports an error outside any test (a test file that
  fails to load, a describe body or a hook that throws) with a failure or error count but no
  failing test. `killedBy` lists the failing tests. With no failing test it lists the selected
  tests of each file that failed to load (covering tests the run's `--test-name-pattern` certainly
  selected, when it had one), when the error was printed right below the header of one of the
  files the run handed bun and bun's summary shows that no test ran (passing tests are hidden in
  mutant runs, so nothing else shows whose tests ran). When other tests may have run beside the
  error (another file's tests passed first, or the whole suite ran without bail), the runner runs
  that file alone with the same mutant, up to three files per mutant, and then once more alone
  without the mutant (a control run, made once per file and pattern per worker), and lists its
  tests only if it fails to load alone with the mutant with no test run and loads alone without
  it. These runs spend what is left of the mutant's time limit, less the time stopping them can
  take, so with a per-mutant timeout under about four seconds they are not made; none starts
  once the runner is being disposed, and none ever changes the result from Killed. Otherwise
  `killedBy` is empty, the runner warns why, and the mutant re-runs on every incremental run.
  Stryker reuses a Killed result while at least one test in `killedBy` is unchanged; it does not
  track a test file's top-level code or its imports, so an edit there alone does not make it
  re-run the mutant. `--force` re-runs everything.
- **Survived** when every selected test passes and bun finishes the run (prints its summary).
- **Timeout** when the hit limit is exceeded, the time limit is reached, or `bun.maxChildRss` is
  exceeded.
- **Error** when the run proves nothing either way: the process crashed with no failing test that
  matches a known test, could not be started, exited with an error but no failing test and no failure
  count, exited 0 before running every selected test (a test, hook or module called
  `process.exit(0)`) with no failing test that matches a known test, or a full-suite fallback ran out of the time Stryker sized
  for the covering tests. An early exit is never Survived: the tests after it never ran.

The full table and the reasoning: [How results are scored](docs/internals.md#how-results-are-scored).

### Timeouts

Stryker sizes a timeout for every mutant run from the dry-run time of the tests it will run, plus
`timeoutMS`. The runner kills the `bun test` process a little before that, at Stryker's timeout
minus the larger of 750 ms and 5% (never more than a quarter of the timeout), and reports the
Timeout itself; if Stryker's own timer fired first, it would restart the whole worker. `bun.timeout`
only bounds the dry run. To give mutant runs more time, raise Stryker's `timeoutMS` or
`timeoutFactor`. Details: [Timeouts](docs/internals.md#timeouts).

## Speeding up runs

**What to try first, in order:** keep incremental mode on for local runs; right-size `concurrency`;
if you use the TypeScript checker, wrap your config in `withTestFilesExcludedFromTypeCheck`; then
`ignoreStatic`, if you accept what it skips; then TypeScript 7's native checker, if type checking is
still the slow part.

- **Incremental mode.** With Stryker's `incremental: true`, a run reuses the previous results
  (`reports/stryker-incremental.json` by default) and only re-tests mutants whose code or covering
  tests changed. The runner keeps test ids stable across runs, so results stay reusable. Run with
  `--force` only when the cached results look wrong.
- **`concurrency`.** Stryker runs this many workers, each with one `bun test` process at a time; with
  a checker, Stryker splits it between checker and test-runner processes. More is faster until CPU or
  memory runs out: peak memory is roughly `concurrency` × the memory one run of your suite needs. On a
  memory-constrained machine, lower it first, then consider `bun.smol` and `bun.maxChildRss`
  ([memory](docs/internals.md#memory)).
- **Launches that start none of your files.** A launch the runner cannot read in a preload (a helper
  that runs `git` from the argv it is given, say) makes every mutant of a file your tests run in a
  child process static. If you know the helper starts none of your mutated files, list its file in
  [`bun.ignoreUnreadableLaunches`](#launches-that-start-none-of-your-files).
- **Bail** is on by default: mutant runs stop at the first failing test. Stryker's
  `disableBail: true` runs every covering test instead, so killedBy lists every test that kills the
  mutant, at a cost in time.

### `ignoreStatic`: faster, but skips module-level code

Each [static mutant](#terms) runs your whole suite in a fresh process, so a project with many
module-level constants or much top-level setup can spend a large part of its time on them.
Stryker's `ignoreStatic: true` skips them. They are then never tested and not counted in your score,
so a bug a mutant there would have revealed goes unnoticed. Leave it off if module-level behaviour
matters to you; turn it on if run time matters more.

```javascript
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  ignoreStatic: true,
};
```

### Keep tests out of the TypeScript checker

`@stryker-mutator/typescript-checker` type-checks every mutant against the program of its
`tsconfigFile` (default `tsconfig.json`) and re-checks every file that imports the mutated one. If
that tsconfig includes your tests, a mutant in a widely imported module re-checks much of your test
suite too. `withTestFilesExcludedFromTypeCheck`, used in the
[example above](#optional-skip-mutants-that-do-not-compile), points the checker at the code under
test only.

Each time Stryker loads the config, the helper reads your tsconfig with the compiler installed in your
project (honouring `extends`, `files`, `include` and `exclude`) and writes
`tsconfig.stryker-checker.json` next to it. That file extends yours and lists everything your
tsconfig covers except:

- test files, found the way this runner finds them (Bun's naming rules under `[test].root`, plus
  `bun.testFiles` and Stryker's `testFiles`);
- your bunfig's `[test].preload` scripts;
- files only those import, such as test helpers, unless a `mutate` pattern covers them or they shape
  the types of other files (a global script with no imports or exports, or a module with a
  `declare global` or `declare module "x"` augmentation).

Anything the remaining code imports still comes in through the import, so the program compiles as
before. As a safety net, the helper type-checks the new program once and compares its errors in
non-test files with the original's; if leaving the tests out adds an error (a global declared only
through a test's `/// <reference types>`, say), it warns with the first few and falls back. The
returned config has `tsconfigFile` pointing at the new file and, if you set `ignorePatterns`, a
negation for it appended so Stryker copies it into the sandbox. Add `*.stryker-checker.json` to your
`.gitignore`.

The compiler is the first of these that your project has:

1. `tsrs` 7.1 or later. One that is older, or cannot be loaded or started, is passed over.
2. `typescript` 7.1 or later.
3. `typescript` 6 or earlier.

A prerelease of 7.1 or later counts if it has the 7.1 compiler API. `tsrs` and `typescript` 7.1 run as a
separate process, which ends when the helper is done, and need Node.js 20.16 or later. TypeScript 7.0
has only a preview of that API, so the helper cannot use it. This choice is the helper's alone: the
checker still needs `typescript` 6 or earlier in its default mode, so install `tsrs` beside it, not
instead of it. The result is the same with `tsrs`, `typescript` 7.1 and `typescript` 6.

It logs one line per call: an info naming the file and how many files it excluded and kept, or a
warning with the reason it fell back. It falls back, returning your config unchanged, when:

- the project has none of the compilers above, or the one it uses fails on the way;
- the tsconfig is missing, has errors or uses project references;
- the tsconfig includes no test files, or would be left with no files without them;
- leaving the tests out adds type errors;
- the file cannot be written, or was not generated by the helper.

With no `'typescript'` in `checkers` it does nothing (logged at info), so list the checker in the config
you wrap.

The tradeoff: a mutant that only breaks types your tests use, and that no test then fails at run
time, survives instead of counting as a CompileError.

### TypeScript 7's native checker (experimental)

`@stryker-mutator/typescript-checker` 10 can type-check mutants with TypeScript 7's native compiler
instead of its default mode, which uses your `typescript` package (TypeScript 6 or earlier). The
native compiler is much faster. Upstream marks this mode experimental: it uses TypeScript 7's
unstable API, does not support project references, and checks mutants one at a time.

**Is it worth it?** Try it when type checking is the slow part of your run (compare a run's time
with and without `checkers`) and your tsconfig has no project references. Otherwise stay with the
default mode.

To opt in, install TypeScript 7 under the name the checker loads it by, next to your existing
`typescript` 6 or earlier, and set the option:

```bash
bun add -D --exact @typescript/native@npm:typescript@7.0.2
```

```javascript
// @ts-check
import { withTestFilesExcludedFromTypeCheck } from '@hughescr/stryker-bun-runner';

export default await withTestFilesExcludedFromTypeCheck({
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  checkers: ['typescript'],
  typescriptChecker: { experimentalNativePreview: true },
});
```

- The checker imports `@typescript/native/unstable/sync`. Its error message suggests a `typescript7`
  alias, but it never looks for one, so use the `@typescript/native` name above.
- Pin TypeScript 7.0.2 exactly under that name. TypeScript 7.1 renames the `unstable/sync` entry point
  to `sync`, which checkers 10.0.0 to 10.1.1 cannot load.
- Keep `typescript` 6 or earlier: the checker loads it in this mode too.
  `withTestFilesExcludedFromTypeCheck` uses it as well, unless `tsrs` 7.1 or later is installed; it does
  not use the alias. The alias installs a second `tsc` that takes over
  `node_modules/.bin/tsc`, so call TypeScript 6 by its path (`node node_modules/typescript/bin/tsc`)
  where that matters.

#### Do you need the checker patch?

Only if your tsconfig turns on `noUnusedLocals` or `noUnusedParameters`, or sets
`allowUnreachableCode: false`. The checker's default mode switches those checks off for mutants,
since a mutant that leaves a variable unused is not broken. The native mode of checkers 10.0.0 to
10.1.1 fails to, whenever `tsconfigFile` is a relative path (the default, and what
`withTestFilesExcludedFromTypeCheck` sets). **Symptom:** the native checker reports more
CompileErrors than the default mode, with reasons such as
`error TS6133: 'message' is declared but its value is never read`, and those mutants are never
tested.

The fix is a one-line patch. With Bun:

1. Pin the checker, since a patch is for one exact version. The same patch fits 10.0.0 and 10.1.1;
   use your `@stryker-mutator/core` version (10.1.1 here):
   `bun add -D --exact @stryker-mutator/typescript-checker@10.1.1`.
2. Save this as `patches/@stryker-mutator%2Ftypescript-checker@10.1.1.patch` (the `%2F` is part of
   the file name):

   ```diff
   diff --git a/dist/src/ts-native/native-typescript-compiler.js b/dist/src/ts-native/native-typescript-compiler.js
   --- a/dist/src/ts-native/native-typescript-compiler.js
   +++ b/dist/src/ts-native/native-typescript-compiler.js
   @@ -43,7 +43,7 @@ export class NativeTypescriptCompiler {
            this.log.debug('Started the native TypeScript compiler on project "%s"', this.tsconfigFile);
            return this.checkSnapshot();
        }
   -    async #adjustTSConfigFile(fileName = this.options.tsconfigFile) {
   +    async #adjustTSConfigFile(fileName = this.tsconfigFile) {
            const parsedConfig = ts.parseConfigFileTextToJson(toPosixFileName(fileName), await fs.promises.readFile(fileName, 'utf-8'));
            if (parsedConfig.error) {
                return; // let the ts compiler deal with this error
   ```

3. Add it to `package.json` and run `bun install`:

   ```json
   "patchedDependencies": {
     "@stryker-mutator/typescript-checker@10.1.1": "patches/@stryker-mutator%2Ftypescript-checker@10.1.1.patch"
   }
   ```

`patchedDependencies` is a Bun feature. With npm, make the same one-line change in
`node_modules/@stryker-mutator/typescript-checker/dist/src/ts-native/native-typescript-compiler.js`
and record it with [patch-package](https://github.com/ds300/patch-package)
(`npx patch-package @stryker-mutator/typescript-checker`, plus a `"postinstall": "patch-package"`
script).

## Troubleshooting

Run Stryker with `logLevel: 'debug'` (or `--logLevel debug`) for the full detail behind any of
these. A warning that repeats for many mutants is logged in full once per worker, then at debug,
with a summary at the end: `<kind>: <N> mutants affected (first: <ids>); see debug log for details`.
Every log message: [Log output](docs/internals.md#log-output).

### The run stops before the dry run

| Message | Cause | Fix |
|---|---|---|
| `TypeError: ts.parseConfigFileTextToJson is not a function` (from Stryker) | `@stryker-mutator/core` 10.1.1 or earlier, or the TypeScript checker, with TypeScript 7 installed as `typescript`. | `bun remove typescript && bun add -D typescript@^6`; without the checker, updating `@stryker-mutator/core` to 10.2.0 or later also works (see [Install](#1-install)). |
| `Cannot find TestRunner plugin "bun"` (from Stryker) | The plugin was not loaded. | Add `appendPlugins: ['@hughescr/stryker-bun-runner']`. |
| `Config option "bun" must NOT have additional properties` (from Stryker) | A misspelt or unknown option under `bun`. Stryker does not say which. | Compare each key under `bun` with the [options table](#configuration). |
| `stryker-bun-runner: could not run "<bunPath>" (<reason>). Install bun >= 1.4.0 or set bun.bunPath in your Stryker config.` | Bun is not installed, not on `PATH`, or `bun.bunPath` is wrong. | Install Bun or set `bun.bunPath`. `bun.env` can set `PATH`. |
| `stryker-bun-runner: bun <version> at "<bunPath>" is too old; version 1.4.0 or newer is required.` | Bun before 1.4.0, which the runner does not support. | `bun upgrade`. |
| `stryker-bun-runner: bun.bunArgs contains "<flag>", which <reason>. Remove it.` (or `contains unsupported flags`) | A flag that would corrupt the scores. | Remove it; see [bun.bunArgs](#bunbunargs). |
| `has no usable path: write --config=<path>, --config <path> or -c <path>` | A `--config`/`-c` with no file name. | Give the path. |
| `Failed to read bunfig.toml at <path>` or `Failed to read bunfig (named by --config in bun.bunArgs) at <path>` | The bunfig does not parse, or the file named by `--config` is not in the sandbox. | Fix the file, or the path and `ignorePatterns`. |
| `stryker-bun-runner: refusing to use temporary directory <dir>: <problem>.` | The run's temporary directory, or a directory above it, could be changed by another user. | Delete the directory if it is a stale run directory you trust, or set `TMPDIR` to a directory only you and root control. See [Temporary files](docs/internals.md#temporary-files). |
| `[Stryker] withTestFilesExcludedFromTypeCheck: not applied: <reason>` (warning) | The helper fell back to your own tsconfig. | Act on the reason; the run continues with the full type check. If the reason is the compiler, install `tsrs` or `typescript` 7.1 or later, or `typescript` 6, which the checker needs in any case ([which compiler it uses](#keep-tests-out-of-the-typescript-checker)). |

### The dry run fails

| Message | Cause | Fix |
|---|---|---|
| Stryker lists failing tests | Your suite fails under Stryker, which runs one test at a time. A test that exceeds Bun's `[test].timeout` counts as failed. Each failure message includes the stack from Bun's inspector when Bun reports one. | Run `bun test --max-concurrency=1`. If it fails there too, you have an order-dependent or concurrency-dependent test; fix it. |
| `The second run of the dry run failed although the first, a plain run of the same tests, passed.` (an error line; Stryker then lists the failing tests) | The plain run passed, and importing one of the files before the tests broke them. The message lists the files and the imports that threw. | See [If a mutated file fails when it is imported before the tests](#if-a-mutated-file-fails-when-it-is-imported-before-the-tests). |
| `Timeout waiting for inspector URL after <N>ms (raise bun.inspectorTimeout if bun is slow to start)` | Bun did not start in time, or exited first; the message ends with bun's last stderr, with the inspector's addresses and the runner's sync token redacted. | Read that stderr (a preload that fails to resolve, say); raise `bun.inspectorTimeout` on a slow machine. |
| `Failed to connect to Bun inspector: <error>` | Connecting to the inspector did not succeed within `bun.inspectorTimeout`, or bun exited while the runner was connecting; the message ends with bun's last stderr, with the inspector's addresses and the runner's sync token redacted. | If that stderr says why bun exited, fix that; otherwise raise `bun.inspectorTimeout` on a slow or loaded machine, and re-run. |
| `Failed to start sync server: <error>` | The runner could not open its local socket on `127.0.0.1`. | Re-run; check that loopback networking is available. |
| `the dry run's sync connection to the runner` ... `before the runner signalled that it is ready to observe the tests` | The test process lost its connection to the runner before the tests started. | Usually follows another error above it; fix that one. |
| `Dry run timed out: bun.timeout is <N>ms` (and Stryker reports a timeout) | The dry run outgrew `bun.timeout` plus the 30 s drain handshake allowance. | Raise `bun.timeout` above your full suite's run time. |
| `Bun test process failed with exit code <N>` or `Bun test process terminated by signal <SIGNAL>` | Bun exited abnormally with no failing test (a missing module, a crash). The message includes stderr. | Fix what the stderr shows. |
| `stryker-bun-runner: dry run data-completeness check failed — <problems>` | Usually something in your suite: a test or hook that calls `process.exit`, an error raised outside any test (the message then shows bun's `Unhandled error between tests` blocks), or a test file that fails to load (an unresolvable import, say); the problems listed name it. Otherwise test events were lost on a heavily loaded machine. | The message is bounded; its last line says which option to set (`bun.dryRunOutputFile`) to save everything bun printed on the next run, or, if you set it, names the file it was saved to: open that first. Fix the cause in your suite; otherwise re-run, and report it if it recurs. If the message names a module of yours from a stack frame in one of bun's error blocks, the runner imported that module before any test ran: see [If a mutated file fails when it is imported before the tests](#if-a-mutated-file-fails-when-it-is-imported-before-the-tests). A named module alone does not prove that it caused the error: the message names it only because a stack frame points at it. `Cannot call test() after the test run has completed` (or the same for a hook) means bun had already ended that test file's run when the call was made, so tests registered from that point were not run. See [the completeness gate](docs/internals.md#the-completeness-gate). |
| `stryker-bun-runner: the dry run produced no mutant coverage data` | The coverage preload never ran, could not write, or the process exited before its final `afterAll` (a test calls `process.exit`). An error with `coverageAnalysis: 'perTest'` or `'all'`. | Fix the cause the message names, or set `coverageAnalysis` to `'off'` to run without coverage. |
| `stryker-bun-runner: the dry run's record of which test file ran each test, <file>, was missing, unreadable or empty` (a warning, with `coverageAnalysis: 'off'`) | The same causes as the row above. Each test is then named after the file bun reports for it, so a test that a shared helper file defines is credited to that file. | Fix the cause the message names. |
| `stryker-bun-runner: cannot write <file> (<error>), so <registry> still holds an earlier dry run's test names, ...` | The dry run could not replace the file that hands its test names to the other workers, and an earlier run's copy is still there. | Check the temporary directory (space, permissions; see [Temporary files](docs/internals.md#temporary-files)), or remove the file it names, and re-run. |
| `stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: <reasons>. The second run was not made.` (or the second and third run, after a discarded one), followed by bun's own output | The [plain run](#terms) of your tests failed. A test that passed only because earlier versions imported a file before the tests fails here. | See [If the first, plain run of the tests fails](#if-the-first-plain-run-of-the-tests-fails). |
| `stryker-bun-runner: <file> was loaded during the second run of the dry run (<where>) but not during the first, so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.` | The plain run did not load the file, but the dry run proper loaded it after the runner's imports, so the two runs did not run the same code. | See [If a test loads a mutated file late](#if-a-test-loads-a-mutated-file-late). |
| `stryker-bun-runner: <n> mutants in <files> (ids <ids>) were reached when the tests ran on their own, and not reached when the <m> files the tests load were imported first, in the second run.` (the message goes on to list the files left out) | The plain run reached mutants that the dry run proper, with the tests' files imported first, did not. Either module-level code depends on a file that was left out of the imports, or the tests do not run the same code every time. | Add the left-out file that the message names to `bun.alwaysImport`, or set `bun.alwaysImport: 'all'`. If you use `--randomize`, also give a `--seed`. |
| `stryker-bun-runner: cannot tell which mutated files the tests load: <problem>.` | The runner could not trust its own record of which mutated files loaded in this run: for example, code replaced `globalThis.__stryker__`, or the record that the test process writes was missing or unreadable. | Set `bun.alwaysImport: 'all'`, which does not need that record. Report it if it recurs. |
| `stryker-bun-runner: cannot write the dry-run plan <file> (<error>)`, or the child prints `[Stryker] Cannot read the dry-run plan <file> (<problem>); stopping instead of running the tests with nothing imported first.` | The file that tells the test process which mutated files to import could not be written or read in the run's temporary directory. | Check the temporary directory (space, permissions; see [Temporary files](docs/internals.md#temporary-files)) and re-run. |
| `stryker-bun-runner: cannot write <file> (<error>). The mutant runs need it to watch the <n> files matched by mutate that the dry run neither imported before the tests nor saw load, so the dry run stops here.` | The dry run left some mutated files out of its imports, and could not write the file that mutant runs read to check whether a test loads one of them. | Make the temporary directory writable (free space, permissions), or set `bun.alwaysImport: 'all'`. |
| `refusing to spawn` ... `at nesting depth` | Your tests themselves run this runner (they run `stryker run` on a fixture, or create a `BunTestRunner`), so `bun test` processes nest. | Give the inner runner `maxSpawnDepth: 2`: in the Stryker config your test runs (`bun: { maxSpawnDepth: 2 }`), or in the options your test passes. Setting it in your own `stryker.conf.mjs` has no effect. |

### Warnings during the dry run

| Message | Cause | Fix |
|---|---|---|
| `The dry run took <N>ms, more than 80% of bun.timeout` | The next, slightly slower dry run may be killed. | Raise `bun.timeout`. |
| `Test discovery found <N> test file(s) under a "dist" or "build" directory` | Compiled copies of your tests run too. | Set `[test].root`, or use `bun.testFiles`. `[test].pathIgnorePatterns` works too, but then the runner cannot read the tests' imports, so the dry run [runs your tests twice](#if-the-dry-run-runs-your-tests-twice). |
| `discoverTestFiles: no test files found in <dir>; falling back to Bun discovery` | Auto-discovery found nothing under the project (or `[test].root`). | Check `[test].root` and your test file names, or set `bun.testFiles`. |
| `bun.testFiles contains absolute path(s) and the current working directory appears to be a Stryker sandbox` | Absolute paths point at your original, unmutated files. | Use paths relative to the project. |
| `Both Stryker's testFiles option and bun.testFiles are set and select different test files` | Two selections disagree; Stryker's wins. | Remove one, or make them agree. |
| `These bunfig settings were ignored for mutation runs` | `[test].retry` or `[test].rerunEach` in your bunfig. | Remove them to silence the warning. |
| `The coverage preload reported problems on the dry-run child's stderr` | The preload could not write coverage, for example. | Read the `[Stryker Coverage]` lines it quotes. |
| `The dry run's coverage data shows no mutant covered by any test` | Every mutant would be NoCoverage. | Check that `mutate` matches the files your tests import, and that tests import sources, not a built copy in `dist/`. |
| `Bun exited with code <N> and its console output reported <N> failed test(s), but no failing test could be identified` | Usually an unhandled error between tests (a rejected promise nobody awaited). | Look for unawaited async work, especially in the file that ran last. |
| `mutant coverage was recorded between tests, after '<test>' completed` | Async work from that test kept running after it ended, or a `beforeAll` ran between tests. | `await` the work in the test. Harmless if it is a `beforeAll`. |
| `Failed to write dryRun registry file` | Other workers cannot read the dry run's test names. | Check the temporary directory; mutants still run, with less precise test selection. |
| `Dry run: of the <N> files matched by mutate, the runner imports <M> before the tests` ... `It does not import the other <K> itself: <files>.` (info) | Which mutated files the dry run imported before the tests, and why. Shown only when some files were left out. When it says `The tests hand <n> of them to a worker or a child process`, the mutants of those files are tested against the tests in the test files that start them, or against every test, as it says. | Nothing, unless a test loads one of the files that it does not import in a way that the runner cannot see (through a package): add that file to `bun.alwaysImport`. For a file that a worker or a child process runs, see [If a test runs a mutated file in a worker or a child process](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process). See [Which mutated files the dry run imports](#which-mutated-files-the-dry-run-imports). |
| `<file> was loaded during the dry run, but the scan of the test files' imports found no route to it. The run is discarded, and the dry run starts again` ... | The file loaded during the dry run although the test files' import statements do not lead to it (a package loaded it, say). The runner starts again with a plain run first: three runs in all. A variant names a test file that ran but that the runner did not read. | See [If a test loads a mutated file late](#if-a-test-loads-a-mutated-file-late). |
| `The first run of the dry run failed while the runner imported first, among others, <n> files that test files or preloads reach only through a literal import() or require().` ... | A test file names a file in an `import()` or `require()` that never runs (a dead branch, a skipped test), and importing that file first may have broken the run. The runner recovered, in three runs. | Remove the `import()` or `require()` that never runs, or set `bun.importDiscovery: 'run'`. See [the related case](#if-a-mutated-file-fails-when-it-is-imported-before-the-tests). |
| `The second run of the dry run (a plain run of the tests, with no mutated file imported first, made because the first run failed) did not complete cleanly either: <reasons>. The first run's result is returned.` | As above, but the plain run failed too, so Stryker sees the first run's failing tests. | Fix the failing tests that Stryker lists. |
| `<file> was not loaded in the plain run of the tests, but in the run that publishes it was loaded before the tests, while the runner imported its list first (a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this). It ran before the tests, as in earlier versions.` | A file that the plain run did not load was loaded before the tests in the dry run proper, by one of the files imported first or by a preload. | Nothing: it ran before the tests, as before. |
| `Importing <file> before the tests failed: <error>. The dry run continued, as earlier versions did without saying so.` | One of the imports before the tests threw. A test that loads the file afterwards gets the same error. | See [If a mutated file fails when it is imported before the tests](#if-a-mutated-file-fails-when-it-is-imported-before-the-tests). |
| `<N> more imports before the tests failed (listed at debug)` | More than ten of the imports before the tests threw. | As above; `--logLevel debug` lists them all. |
| `bun test child exceeded maxChildRss (<N> bytes observed) during the dry run's plain run of the tests — killing it` | The plain run of the tests went over `bun.maxChildRss`; the dry run then fails. | Raise `bun.maxChildRss` above what one run of your suite needs. |
| `The dry run has used <x> s and <y> s remain of dryRunTimeoutMinutes (<n>); it now runs the tests again.` | The dry run needs another run of the tests, which may not fit in Stryker's time budget for the dry run. | If the dry run then times out, raise `dryRunTimeoutMinutes` to the value that the message suggests. See [If the dry run runs your tests twice](#if-the-dry-run-runs-your-tests-twice). |
| `bun.alwaysImport pattern "<pattern>" matches none of the <N> files matched by mutate` | A glob in `bun.alwaysImport` keeps no file. It is matched against the project-relative paths of the files that `mutate` matches, and cannot add other files. | Fix the glob, or remove it. |
| `bun.ignoreUnreadableLaunches entry "<entry>" names no file, so it has no effect.` | The entry is mistyped, or is a directory or a glob. | Give the path of one file, relative to the project directory, or remove the entry. |
| `The import scan gave no usable answer: <reason>.` (info) | The short `bun` process that reads the tests' imports failed or timed out, so the runner makes a plain run of the tests first, and reads no file handed to a worker or a child process. | Nothing; report it if it recurs. |
| `The import scan could not fully read which mutated files the tests run in a worker or a child process: <reason>.` ... | The runner ran out of time, or the reading failed. The mutants of the files that no test was seen to load are then reported as covered by every test. | Run again when the machine is less busy; report it if it recurs. See [If the runner runs out of time to read these calls](#if-the-runner-runs-out-of-time-to-read-these-calls). |

Inspector diagnostics such as `Inspector data looks abnormal` need no action unless the dry run
also fails; see [Inspector diagnostics](docs/internals.md#inspector-diagnostics).

### Warnings and results during mutant runs

| Message or symptom | Cause | Fix |
|---|---|---|
| `Mutant <id>: bun test terminated by <SIGNAL>` ... `scoring as Error rather than Killed` | The process crashed (SIGSEGV, an out-of-memory kill) without a failing test. | A few can be a real crash in your suite; many mean memory pressure: lower `concurrency`, set `bun.maxChildRss`. |
| `Mutant <id>: could not start bun test: <error>` | Bun could not be started. | Check `bun.bunPath`, `PATH` and system limits. |
| `Mutant <id>: bun test exited with code <N> but reported no failing test and no fail/error count` | Bun failed before running tests (a missing preload, an unreadable bunfig). | Read the output in the warning. |
| `Mutant <id>: bun exited 0 before running every selected test` ... `scoring as Error rather than Survived` | The mutant made a test, hook or module call `process.exit(0)`, so bun stopped without its summary. | Usually nothing: the mutant changed behaviour. If many mutants do this, look for a `process.exit` in the code under test. |
| `Mutant <id>: inconclusive timeout, scoring as Error rather than Timeout` | A full-suite fallback did not finish within the time Stryker sized for the covering tests. | Raise Stryker's `timeoutMS` or `timeoutFactor`. |
| `Mutant <id>: --test-name-pattern matched 0 tests` or `fewer tests ran than --test-name-pattern selects` | The mutant changed a test's name (often an interpolated `it.each` title); the runner retries with the full suite. | Usually nothing; spot-check that the mutant changes a title. |
| `no exact-name registry available` or `missing from exact-name registry` | A worker could not match test ids to bun's exact names; for tests whose titles contain ` > ` that run may have needed a full-suite retry. | Check for an earlier `Failed to write dryRun registry file` warning; re-run. |
| `could not be resolved to dry-run test ids` or `no killing test identifiable — emitting empty killedBy (<reason>)` | A killed mutant whose killing test is unknown; it re-runs on every incremental run. Either a failing test's name matched no dry-run test, or could be that of several tests with different names, or bun reported an error outside any test and no failing test, and the runner could not tell for certain which file's tests it stopped. The reason in parentheses names the condition: no file list or no test index, an error not printed right below the header of one file the run handed bun, no selected test in that file (or none the run's `--test-name-pattern` certainly selected), or other tests that may have run beside the error, with what the run of that file alone showed instead of a load failure (it passed, a test failed, it was stopped, ...), that the file fails to load alone without the mutant too (its control run), why it was not run alone (too little of the time limit left, the runner being disposed), or that the run alone could not be started. | Usually harmless: expected for a mutant that makes a describe body or hook throw, or that leaves an error behind that surfaces while a later file loads. |
| `bun test child exceeded maxChildRss` | A run went over `bun.maxChildRss`; scored Timeout. | Expected for runaway mutants; raise the limit if many hit it. |
| `stryker-bun-runner: <file> was present in bun's module cache in this mutant run (mutant <id>, tests: <tests>) when the mutant first executed, and the dry run neither imported it before the tests nor saw it load.` ..., then Stryker stops with `Unexpected error occurred while running Stryker` and exit code 1 | A test loaded a mutated file that the dry run left out (a package loaded it, say), or replaced it with `mock.module()`. The runner stops the whole Stryker run, which saves no final report and no incremental file. | See [If a mutant run stops the campaign](#if-a-mutant-run-stops-the-campaign). |
| `A mutant run could not use its watch list (<problem>), so it could not check for files the dry run missed; its result stands.` | The runner could not read the list of mutated files that the dry run left out, so this mutant run could not check whether a test loaded one of them. | Check the temporary directory; re-run if it recurs. |
| `Could not write the abort marker in <dir> (<error>)` | A mutant run found a file that the dry run missed (the message above it), but the runner could not save the note that stops the rest of the Stryker run, so the run may go on. | Treat the run's results as incomplete; fix the temporary directory and act on the message above it. |
| Many mutants Timeout | Stryker's timeout is tight for your suite, or many mutants loop forever. Infinite loops stopped by the hit limit carry the reason `Hit limit reached (count/limit)`: open the mutant in the HTML report, or read `statusReason` in Stryker's JSON report. | For the others, raise `timeoutMS` or `timeoutFactor`. |
| Every mutant runs the whole suite | No per-test coverage: `coverageAnalysis` is `'all'` or `'off'` ([coverageAnalysis](#coverageanalysis)). | Use `'perTest'`. |
| The score changed after upgrading this plugin | Scoring has changed over time (for example, a crash without a matching failing test is now Error, and a test file that a mutant stops from loading is Killed). | Expected. See [Upgrading: the dry run imports only what your tests load](#upgrading-the-dry-run-imports-only-what-your-tests-load), [Upgrading from 1.5](#upgrading-from-15), [Upgrading from 1.4](#upgrading-from-14), [How results are scored](#how-results-are-scored), and the [commit history](https://github.com/hughescr/stryker-bun-runner/commits/main) for what changed. |

## Limitations

- **One test at a time.** Tests run sequentially, `test.concurrent` included, so per-test coverage
  is exact. Mutation runs are slower than a parallel `bun test`.
- **`mock.module()` of a mutated file** that the tests load has no effect in the dry run, because
  the dry run imports that file before the tests run. Use dependency injection or spy on methods
  instead ([details](#if-a-test-replaces-a-mutated-file-with-mockmodule)).
- **Workers and child processes.** The runner records no coverage inside a worker or a child
  process. When it can read the call that starts one, every mutant of the file that runs there is
  tested against the tests that can start it, or your whole suite when it cannot tell which those
  are; when no call that starts the file is one it can read (a path held in a `let`, an executable
  script without an extension), the mutants that no test reaches in the test process are
  NoCoverage ([details](#if-a-test-runs-a-mutated-file-in-a-worker-or-a-child-process)).
- **Files that load where the runner cannot see them** are not imported before the tests, and a
  mutant there that no test reaches is NoCoverage. In each case, list the file in
  `bun.alwaysImport`:
  - a file that only a package loads, and only when the other files are not imported first
    (importing them first can change what the tests do). `bun.importDiscovery: 'run'` also helps
    here. If a mutant run later sees such a file loaded, it stops the Stryker run and names the file
    ([what to do](#if-a-mutant-run-stops-the-campaign)); otherwise nothing says so;
  - a file that `mutate` matches but in which Stryker made no mutants, when it is unloaded again,
    or still loading, at the end of the dry run;
  - a file that one of your preloads first loads in an `afterAll` hook that bun runs after the
    runner's own last one ([details](#if-one-of-your-preloads-loads-a-mutated-file-at-the-very-end)).
    Nothing warns about this one.
- **Mutants credited to a different test.** Where a file's module-level code depends on a file that
  no test loads, its mutants can be credited to a different test than when every file was imported
  first. Listing the file that the code depends on in `bun.alwaysImport` restores the earlier
  result.
- **Some mutant runs cannot check for missed files.** When one of your preloads has already run a
  mutant's code before the tests start, that mutant's run does not check for files that the dry run
  missed, because it cannot tell a load that the mutant caused from one that the tests made.
- **Cross-file order dependence.** Mutant runs order files by cost, not as in the dry run, so a
  global change one test file leaves behind (an unrestored `mock.module()`) can change results.
- **No randomized order in mutant runs**, and `retry`/`rerunEach` are not supported.
- **Static mutants** each run the whole suite in a fresh process. See
  [`ignoreStatic`](#ignorestatic-faster-but-skips-module-level-code).
- **`bun.maxChildRss` is a polled, soft limit**, not a kernel-enforced one.
- **The dry run's fixed bounds** (the 30 s drain handshake ceiling, the 4 s silence limit) have no
  options. With `--isolate`, a test file that has no tests, or in which `.only` leaves some tests
  out, adds up to 4 s to the dry run, and so does every test file bun runs after it: nothing else
  can show the runner that it has every test event from those files.

## Advanced topics

[docs/internals.md](docs/internals.md) covers how the runner works in detail:

- [Mutant runs](docs/internals.md#mutant-runs): test selection, test-file ordering, fallbacks
- [How results are scored](docs/internals.md#how-results-are-scored) and
  [the hit limit](docs/internals.md#infinite-loops-the-hit-limit)
- [The dry run in detail](docs/internals.md#the-dry-run-in-detail): which mutated files are imported
  first, the start and drain handshakes, the completeness gate, coverage checks; and
  [how mutant runs check for files that the dry run missed](docs/internals.md#the-witness-in-mutant-runs)
- [Log output](docs/internals.md#log-output): start and end summaries, repeated warnings
- [Temporary files](docs/internals.md#temporary-files): the private per-run directory, removed when
  the run ends
- [Child processes](docs/internals.md#child-processes): process groups, orphan prevention,
  recursion containment
- [Memory](docs/internals.md#memory) and
  [`maxTestRunnerReuse`](docs/internals.md#maxtestrunnerreuse-compatibility)

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

Apache-2.0. See [LICENSE.md](LICENSE.md).
