# How stryker-bun-runner works

This is the detailed companion to the [README](../README.md). You do not need it to use the
runner. Read it when you want to know exactly why a mutant got the result it did, what a
diagnostic means, or how the runner keeps its processes and files safe.

- [The shape of a run](#the-shape-of-a-run)
- [Choosing the test files](#choosing-the-test-files)
- [Mutant runs](#mutant-runs)
- [How results are scored](#how-results-are-scored)
- [Timeouts](#timeouts)
- [Infinite loops: the hit limit](#infinite-loops-the-hit-limit)
- [Your bunfig.toml: the sanitized config](#your-bunfigtoml-the-sanitized-config)
- [The dry run in detail](#the-dry-run-in-detail)
- [Log output](#log-output)
- [Temporary files](#temporary-files)
- [Child processes](#child-processes)
- [Memory](#memory)
- [`maxTestRunnerReuse` compatibility](#maxtestrunnerreuse-compatibility)
- [Test names and coverage attribution](#test-names-and-coverage-attribution)

## The shape of a run

Stryker starts several worker processes, and each creates one `BunTestRunner`. Every
`dryRun` and every `mutantRun` spawns a brand-new `bun test` process and waits for it to exit;
a `bun test` child is never reused across runs. The plugin talks to the child in three ways:

- **Bun's inspector protocol** (a WebSocket on `127.0.0.1`, enabled with
  `--inspect=127.0.0.1:0`: bun binds a port the OS picks and prints its URL, which the runner
  reads from bun's stderr). Its `TestReporter` events tell the runner which tests exist,
  when each starts and ends, and how it ended. Bun added those events in 1.3.7
  ([oven-sh/bun#25986](https://github.com/oven-sh/bun/pull/25986)); the runner itself requires
  Bun 1.4.0 or later, the oldest release its test suite is run against.
- **A coverage preload** (`--preload`), a script the runner generates. It activates the mutant
  under test, records which mutants each test executed (dry run only), arms Stryker's hit
  limit, and guards against the child outliving its parent.
- **A sync socket** (dry run only), a WebSocket server the runner opens on `127.0.0.1`, on a port
  the OS picks. The child is given the port and a random token in its environment, and dials
  `/sync/<token>`; the server refuses any other path, so a child cannot be released by another
  run's sync server that the OS has since given the same port. It is used for
  the start and end handshakes described in [The dry run in detail](#the-dry-run-in-detail).

Every child runs with `--max-concurrency=1`, and the preload replaces `describe.concurrent`,
`test.concurrent` and `it.concurrent` with their sequential forms. Per-test coverage needs to
know which test is running when a mutant executes, and concurrent tests would interleave.

## Choosing the test files

The files the runner hands `bun test` come from the first of these that applies:

1. **Stryker's own `testFiles` option** (Stryker 9.6 and later, and 10). Stryker passes the
   matching files to the dry run, and the runner runs exactly those. Every later "run all tests"
   run (a mutant with no coverage, a static mutant, a pattern that matched nothing) runs those
   same files, and a targeted run is narrowed to the covering tests' files among them, so tests
   outside your selection never run. An empty list counts as not set. The selection is shared
   with the other workers through the dry-run registry.
2. **`bun.testFiles`**, used as given.
3. **Auto-discovery**, described below.

If both Stryker's `testFiles` and `bun.testFiles` are set and select different files, the runner
warns once and uses Stryker's. Stryker's debug log names the source the dry run used
(`Dry run test files: <N> from <source>`).

### Auto-discovery

Discovery follows `bun test`'s own rules (measured on Bun 1.4.2), so it picks up exactly what a
plain `bun test` would, and hands bun an explicit, sorted list so the order is stable:

- File names ending in `.test.`, `_test.`, `.spec.` or `_spec.` followed by `js`, `jsx`, `ts`,
  `tsx`, `mjs`, `cjs`, `mts` or `cts` (case-insensitive).
- `node_modules` and dot-directories (`.git`, `.stryker-tmp`, ...) are skipped. Other
  directories, `dist` and `build` included, are searched.
- `[test].root` from your bunfig is respected: the search starts there (resolved against the
  project directory). Bun ignores `root` for files passed on the command line, which is why the
  runner applies it itself. `[test].pathIgnorePatterns` is applied by bun even to listed files,
  so it keeps working; the import scan does not reproduce bun's matching, so with it the dry run
  observes a plain run of the tests first (see
  [Which mutated files are imported first](#which-mutated-files-are-imported-first)).
- A symlinked directory or file is followed unless its real path is inside `node_modules`,
  `.stryker-tmp` or `.git`.

Because `dist` and `build` are searched, a project whose TypeScript build emits compiled tests
(for example `dist/**/*.test.js`) gets those copies run too: slower, and a stale compiled test can
fail the dry run. The runner keeps parity with `bun test` and warns once when auto-discovery finds
a test file below a `dist` or `build` directory. To leave them out, set `[test].root` (for
example `root = "./tests"`), list your tests in `bun.testFiles`, or add the directory to
`[test].pathIgnorePatterns` (for example `pathIgnorePatterns = ["dist/**"]`), which costs the dry
run a plain run of the tests.

If discovery finds nothing, the runner warns and passes no file list, so bun discovers the tests
itself.

### Files are passed as exact paths

`bun test` takes an argument that starts with `/`, `./` or `../` as a path (that file, or every
test file below that directory, run in the order given) and any other argument as a substring
filter, run in bun's own directory-scan order. The runner therefore passes every test file as an
absolute path. For `bun.testFiles` this means: files and directories work, a bare name fragment
is not a filter (bun fails with "had no matches"), and a relative path does not also match a
copy elsewhere, such as under `dist/`.

### The command-line budget

A full-suite run on a large project lists every test file, and the operating system limits the
command line plus the environment (macOS: 1 MiB). The file arguments get a budget of 128 KiB
(131,072 bytes). Past it, the runner passes the shorter `./`-relative paths, which bun also
treats as paths and runs in order (logged once at debug). If even those do not fit:

- auto-discovered files are not listed at all, so bun finds and runs every test file itself, in
  its own order (logged once at info). A targeted run keeps its `--test-name-pattern`, so only the
  covering tests run;
- files you chose with `bun.testFiles` or Stryker's `testFiles` are still passed, with a warning
  that spawning bun may fail with `E2BIG`. List directories instead of individual files.

## Mutant runs

For each mutant, Stryker tells the runner which tests covered it in the dry run, or, for a static
mutant and with `coverageAnalysis` `'all'` or `'off'` (see [coverageAnalysis](#coverageanalysis)),
none, which means every test. The runner then:

1. **Selects the covering tests** with a `--test-name-pattern` built from their exact bun names
   (from the dry-run registry), and passes bun only the files those tests live in. A pattern over
   100,000 UTF-8 bytes would risk the operating system's argument limits, so the runner runs the
   full suite instead.
2. **Orders the files: cheapest first, and a static mutant's likeliest killers before that.** The
   dry run records how long each test file took (the sum of its tests' durations as bun reports
   them; time spent loading the file or in `beforeAll` hooks is not counted) and shares it through
   the registry. Every mutant run hands bun its files in ascending order of that time: the
   covering files for a targeted run, every file for a full-suite run. With bail, a fast unit test
   usually kills the mutant before a slow integration file even loads. Files with the same time
   keep their alphabetical order; files with no recorded time go last.

   A planned full-suite run (a static mutant, a mutant with no coverage, or a run scoped to
   Stryker's `testFiles`) that bails then moves the files likeliest to kill its mutant to the
   front. Most files of a full suite never call into the mutated module, and under cheapest first
   a killed static mutant typically ran a third of the suite before the file that killed it. The
   ranks, in this order (files that rank the same stay cheapest first):
   - **The mutant's own coverage**: the files whose tests executed this mutant in the dry run. The
     dry run records which mutants each test file's tests executed, from the raw per-test coverage,
     so a static mutant's per-test hits count even though the coverage handed to Stryker drops
     them. The registry holds it as a table of test files plus, per mutant, the indices of its
     files.
   - **The source file's coverage**: then the files whose tests executed more of the mutated source
     file's other mutants, usually the module's own unit tests. The runner reads a source file's
     mutant ids from its instrumented copy in the sandbox, once per worker.
   - **Name**: then the test file named after the source file (`src/foo.ts`, `foo.test.ts`).

   Everything else keeps cheapest first: targeted runs (their files all executed the mutant, and
   on the benchmark fixture fewer than 3% of killed targeted mutants needed a second file), the
   full-suite fallbacks below (Stryker sized their deadline for the covering tests only, so moving
   a slower file ahead of the killer could turn a kill into an inconclusive Error), and runs with
   `disableBail` (every file runs whatever the order).

   **What the order can and cannot change.** The runner assumes an order-independent suite: each
   test file passes or fails under a mutant whatever ran before it in the same process. (A suite
   that leaks state between files, such as a `mock.module()` that is never restored, is a bug in
   the suite; see below.) Under that assumption:
   - *A mutant that every file survives stays Survived.* Only a failure (bail), a hang (the
     deadline) or the hit limit stops a run early. If no file fails, every file runs in any order,
     the same tests pass, and the run takes the same total time against the same deadline. A
     reorder never runs fewer files when nothing fails.
   - *A detected mutant stays detected, as Killed or Timeout.* When some file fails, hangs or trips
     the hit limit, every order stops at the first such file it reaches, and which one that is can
     change the verdict between Killed and Timeout:
     - one file fails a test and another hangs or loops: whichever runs first decides;
     - files that pass but run slowly: the deadline is for the whole run, so reaching the killer
       later can let the deadline fire first (Timeout), and earlier the reverse;
     - the hit counter is cumulative over the run: passing files that execute the mutant add to
       it, so a different set of them before the killer can trip the limit sooner or later;
     - bun's per-test timeout (`[test].timeout`) against the runner's deadline: an awaited hang
       is a failing test (Killed) if bun's timeout fires first and a Timeout if the deadline does,
       so when the hanging test starts matters.
   - *The exception: a mutant that crashes bun or exits the process.* If the mutant makes one file
     crash bun (a signal) or call `process.exit()`, and another file kills it, the order decides
     which ends the run. A crash, or an exit (with any code) with no failing test, is Error; never
     Survived. Any order has this exposure, cheapest first included: it needs a
     mutant that drives the code under test into a crash or an exit, which a normal test never
     reaches.
3. **Turns randomized order off.** `[test].randomize` (and `[test].seed`, or `--randomize` and
   `--seed` in `bun.bunArgs`) shuffles both the file order and the test order within each file.
   The dry run keeps your setting, so order-dependent tests still show up there. Mutant runs turn
   it off, so a mutant's verdict never depends on a random order: they use a copy of the
   sanitized bunfig with `randomize = false` and no `seed` (bun has no flag that turns randomize
   off), and `--randomize`/`--seed` are removed from their `bun.bunArgs`. The runner says so once
   at debug.
4. **Bails on the first failing test** unless Stryker's `disableBail` is set. Dry runs never bail.
   A bail flag in `bun.bunArgs` (`--bail`, `--bail=<N>`, `--bail <N>`) is removed: bail is
   decided by `disableBail` alone.
5. **Hides passing tests.** The mutant-run copy of the sanitized bunfig also sets
   `onlyFailures = true`, so bun prints no line for a passing, skipped or `todo` test. A mutant run
   is scored only from what still prints: the failing tests with their file headers, bun's summary
   counts, the `Ran N tests` and `Bailed out` lines, the zero-match error, `# Unhandled error
   between tests` blocks, and whatever the tests and the coverage preload print themselves (bun
   prints a file's header before them too). On a 165-file suite that cuts a full run's stderr from
   126 KB to 115 bytes and makes its `bun test` about 36 ms faster (bun 1.4.2). The dry run prints
   every test.
6. **Runs the child** with the mutant active, under the time limit described in
   [Timeouts](#timeouts) and Stryker's hit limit.

Because mutant runs order files by kill likelihood and cost rather than in the dry run's order,
and two mutants' runs may order the same files differently, a suite whose test files depend on
each other's order may behave differently in mutant runs. The usual cause is a
`mock.module()` (or another global change) in one file that leaks into the files bun runs after
it in the same process. Fix such leaks (restore the mock in `afterAll`, or avoid module mocks in
files that share a process) rather than relying on file order. With bail, `killedBy` names the
first failing test, so which test it names depends on the order too.

**Zero-match retry.** A `--test-name-pattern` can match no test at all, usually because the mutant
changed a value interpolated into an `it.each` title. Bun then exits with an error. The runner
retries once with the full suite rather than scoring a false kill. If the retry also matches
nothing, or there was no pattern to retry, the mutant is scored Error.

**Partial-match retry.** When some selected tests match and others do not, bun exits 0 with no
message about it. So before a targeted run is scored Survived, the runner compares the number of
tests that passed with the number the pattern selects: the covering tests, and the other tests of
the files run that have the same name as one. When fewer passed, it retries once with the full
suite. A mutant that makes a covering test skip itself gets the retry too. The count cannot show a
missing test when the same mutant makes another test of a selected name pass that the dry run did
not run, or that had another title.

**Full-suite fallbacks.** A mutant that had covering tests but ran the whole suite (pattern too
long, a covering test that no pattern can select because its title, or that of a
`describe` block around it, is missing, or its whole name is empty or holds a NUL character, or
either retry) is a full-suite fallback. The end-of-run summary counts them.

**Stryker's `testFiles` option.** With it set, Stryker gives static and no-coverage mutants a
list of test file paths (inside the sandbox) instead of test ids, and sizes their timeout for
those files. The runner recognises that shape (no entry is a known test id, and every entry is
an existing test file), runs exactly those files without a `--test-name-pattern`, and scores a
run stopped at the deadline as a normal Timeout.

### The witness in mutant runs

When the dry run left some mutated files out of its import list and did not see them load (W, the
watch list; see [Which mutated files are imported first](#which-mutated-files-are-imported-first)),
every mutant run checks that the tests do not load one of them on their own (with `coverageAnalysis:
'off'` the dry run leaves no coverage plan to check, so W is empty). A mutant run imports
nothing first, so until the active mutant's code first executes it is a plain run of the tests it
selects.

- **The check.** The publishing dry run writes W as a JSON list beside the registry, with the
  private-file helpers, under a name of its own campaign generation's that the registry names; the
  registry is renamed into place last, so a registry is never paired with another campaign's list. A
  dry run that needs W and cannot write it or the registry is an Error naming the file: its mutant
  runs would watch nothing. Each mutant run's preload reads and decodes it once, before any test, with
  the file-system functions it captured at load (a test that spies on `node:fs` sees no read), and
  removes its variable from the environment. The instrumented code counts each execution of the
  active mutant through `__stryker__.hitCount`, which the preload already owns as an accessor; the
  first time it is set, the preload looks each file of W up in `require.cache`, under its string and
  its real path. Nothing else runs in the setter: no file is read and nothing is parsed there.
- **The report.** A file found there is reported on one stderr line signed with the run's random
  per-spawn token (the hit limit's), so a test that happens to print a line of the same shape does
  not stop a campaign (the token guards against such accidents, not against project code that sets
  out to stop its own campaign: a project preload that runs first can read it). The runner accepts the line only with that token and only when every file it names is in
  W, and it takes priority over the run's own verdict (Killed, Survived, Timeout).
- **Not armed** for a run of a mutant of a file whose mutants the dry run credited for being handed
  to a worker or a child process, however it credited them: the runner passes that child no watch list (see
  [Files handed to a worker or a child process](#files-handed-to-a-worker-or-a-child-process)). The
  check has no moment other than the mutant's first execution in the test process, so nothing of it
  is left in such a run.
- **Disarmed** for a run in which the active mutant had already executed when the check was armed (a
  project preload ran mutated code): such a run cannot tell a load the tests made from one the
  mutant caused.
- **What it shows.** The tests loaded a file that the dry run neither imported nor saw, before the
  mutant ran, so the coverage plan for that file may be incomplete. A load the mutant itself causes
  happens after its first execution and is not reported. The check does not fire when every mutant
  that runs executes before the load, when no mutant run includes the loading test, or when the file
  is cached under another spelling or evicted by then. The check sees what is in bun's module cache,
  not what ran: a file a test replaces with `mock.module` and then imports is in the cache although
  its own code never ran, and its entry looks the same as a loaded file's (measured on bun 1.4.5:
  the same fields, `loaded` true, a module namespace as `exports`), so it is reported the same way.
  The dry run imports such a file before the tests when its tests mock it too; a mock that only some
  mutant runs make has the same remedy as a missed load.
- **The stop.** The worker writes an abort marker into the run's private directory (a temporary
  file renamed over it, so a reader sees all of it or none) and rejects the mutant run with the
  witness's message. Stryker answers a rejected mutant run by disposing the worker and starting
  another, whose `init()` rejects while the marker belongs to the current campaign; a rejected
  `init()` during that recovery ends the campaign with exit code 1, before Stryker writes its final
  report or the incremental file. That was measured on core 9.0.0, 9.6.1, 10.0.0 and 10.1.1, and
  `bun scripts/release-gates/abort-through-core.ts` checks it against the installed core
  ([CONTRIBUTING.md](../CONTRIBUTING.md#checking-that-a-stopped-campaign-saves-nothing)). Reporter
  events already sent for earlier mutants, and files from earlier runs, are left as they were.
  Known limit: a marker that cannot be written is logged at error and the mutant run is still
  rejected, but the worker Stryker starts in its place does not know of the stop, and the campaign
  goes on with that worker. There is no second channel for the stop.
- **Which campaign a marker stops.** Each publishing dry run creates a new campaign generation (128
  random bits) and stores it in the registry with W; the marker names the generation it stops.
  Stryker core offers a runner no campaign identifier, so the rest depends on where the run
  directory is:
  - Without `inPlace` (the default), every campaign runs in a new sandbox, the workers' working
    directory, and the run directory is keyed by it (see [Temporary files](#temporary-files)): it
    only ever holds one campaign's registry. An `init()` rejects when the marker's generation is the
    registry's, whatever has happened to the files since.
  - With `inPlace`, campaigns of one process share the run directory, and Stryker starts a new
    campaign's workers before its dry run replaces the generation. So the registry also stores a
    fingerprint of the files `mutate` matches (each one's device, inode, size and modification
    time), and an `init()` rejects only when the marker's generation is the registry's and the files
    still have that fingerprint: core writes the instrumented files anew at the start of every
    campaign, so a new campaign's differ. Its dry run also removes any marker when it starts. Two
    in-place campaigns one after the other from one process (or the API) therefore both run, with
    two known limits. A second campaign that writes none of the files `mutate` matches again (core
    writes only the files it instruments) is still refused at `init()`, before its dry run. And a
    file `mutate` matches that something writes again after the witness (a test, a watcher) makes
    the recovery `init()` of the stopped campaign pass, so that campaign goes on and writes its
    report. The watch list of an earlier generation is not removed when a later campaign replaces
    the registry, so a long-lived process that runs many in-place campaigns leaves one such file
    per campaign in the run directory until the directory itself is removed (see
    [When the directory is removed](#when-the-directory-is-removed)).
  - A result with failing tests starts no campaign: its registry is the one earlier versions wrote,
    with no generation, no watch list and no timeout correction.
  - With `coverageAnalysis: 'off'` no mutant run watches anything, so a worker reads no marker at
    `init()`, and takes no watch list and no timeout correction from the registry: any it finds are
    an earlier campaign's.
- **A registry that cannot be replaced.** A green dry run whose registry write fails while an
  earlier run's registry is still in place is an Error naming both files and the cause, whatever
  `coverageAnalysis` is: other workers would load that registry's test names, test file selection,
  durations and coverage by test file for this campaign. With no earlier registry, the failure is
  only warned about, as in earlier versions.
- **Incremental.** Stryker reuses a result that is not Killed for a mutant that only runs while its
  file loads, even once that file is on the list. So the stop saves nothing, and every message that
  names `bun.alwaysImport` as a remedy adds, when `incremental` is set, to run once with `--force`
  over the whole `mutate` scope.

The cost is one small file read per mutant run and one cache lookup per file of W at the mutant's
first execution (0.03 to 0.09 ms for 17 files, about 1.3 ms for 5,000).

## How results are scored

| What happened in the mutant run | Result |
|---|---|
| One or more tests failed and could be matched to dry-run tests | **Killed**, `killedBy` lists them |
| No failing test, but a non-zero fail or error count (` 1 fail`, ` 1 error`, `Bailed out after 1 failure`): bun printed an error outside any test (`# Unhandled error between tests`), from a test file that failed to load, a describe body or a hook that threw, or a rejection nothing caught. The block was printed right below the header of one file the run handed bun, and bun's summary shows that no test ran, in the run or in a run of that file alone (and then a control run shows the file loading alone without the mutant) | **Killed**, `killedBy` lists that file's selected dry-run tests (see *Who killed a mutant that stopped a file loading* below) |
| The same, but the file's run alone did not fail to load with no test run either (or was not made), or its control run did not show it loading without the mutant, or no block can be pinned on one file of the run, or no selected dry-run test belongs to the file | **Killed**, empty `killedBy` (warned, with the reason) |
| Tests failed but none could be matched to a dry-run test | **Killed**, empty `killedBy` (warned) |
| Every selected test passed: exit 0 and bun printed its summary | **Survived** |
| Exit 0 with no summary (a test, hook or module called `process.exit(0)`), after a failing test that matches a dry-run test was reported (possible without bail) | **Killed**, `killedBy` lists the failing tests |
| Exit 0 with no summary and no failing test that matches a dry-run test | **Error**, reason `bun exited 0 before running every selected test: ...` |
| The active mutant exceeded Stryker's hit limit | **Timeout**, reason `Hit limit reached (count/limit)` |
| The runner killed the child at its time limit, or for exceeding `bun.maxChildRss` | **Timeout** |
| A full-suite fallback was killed at the limit Stryker sized for the covering tests only | **Error** (`inconclusive timeout`) |
| The child died from a signal (SIGSEGV, an out-of-memory SIGKILL, ...) and no failing test could be matched to a dry-run test | **Error** |
| The child could not be started (for example `spawn bun ENOENT`) | **Error** |
| Non-zero exit with no failing test and no fail or error count (a missing preload, an unreadable bunfig) | **Error** |
| `--test-name-pattern` matched 0 tests, after the full-suite retry or with nothing to retry | **Error** |

Stryker shows Error as RuntimeError and leaves it out of the mutation score. Each Error is logged
at warn (see [Log output](#log-output)).

**Coloured output.** `FORCE_COLOR` set where Stryker runs reaches every `bun test` child, and bun
then colours its output even when piped, printing `✗ name` for `(fail) name` with colour codes
around both. The runner removes colour codes from each line before reading it, so failing tests,
file headers and the summary read the same with or without colour, and so do `killedBy`, the
reason below, and every result above.

**The tests credited with a kill.** The runner compares each `(fail)` line with what bun prints for
each test of the dry run, not with its id: an id has control characters replaced, its ends trimmed
and sometimes a number. It allows for what bun adds to a name: the time, `(attempt N)` for a
retried test and `(run N)` for a repeated one. A wrong credit is worse than none, because
Stryker's incremental mode reuses it, so a line credits nobody when:

- tests with different names can print it (a retried `x`, and a test titled `x (attempt 2)`);
- it can be the start of a title that spans several lines, which the runner never credits;
- an error's text also holds lines that look like `(fail)` lines, and bun ran without bail. With
  bail, the runner takes the last such line for the real one.

Tests with the very same name are all credited (only the covering ones, if any are), since nothing
in the output tells them apart. For the same reason, a mutant that gives a test exactly the title
of another test in the file (or that title and `(attempt 2)`) can credit that other test.

**The reason given for a kill.** A Killed mutant's reason (`statusReason` in Stryker's reports, shown
for the mutant in the HTML report) is the report bun printed for each failing test: the code frame,
the error, the expected/received diff and the stack. Bun prints that report *before* the test's
`(fail)` line, so the runner takes the lines between the previous file header, test line or failing
test and the `(fail)` line, starting at the code frame (or, without one, at the first `error:` or
`…Error:` heading) so that whatever a test printed on stderr before failing is left out. A note bun
prints right *after* the `(fail)` line is added to it: `^ this test timed out after 5000ms.`, and the
note for a `.failing` test that passed. When the lines before such a note hold no code frame and no
error heading (a timed-out test after other tests' output), the note alone is the reason. Each
test's report is cut at 4,000 characters, before its notes are added, so a note is never cut; the reports of
several failing tests (a run without bail) are joined with a blank line. A Killed run with no
failing-test report gives the first 1,000 characters of bun's stderr instead. When no test failed
(a test file that failed to load, say) or none could be identified, that is followed, when it cuts
bun's summary off, by bun's summary lines (see below); a run with a failing test that bun printed
no report for gives the 1,000 characters alone.

Bun's summary lines, in that message and in the no-killing-test warning, are the block from the
` N pass` line nearest above the last `Ran N tests` line through that line and the
`Bailed out after N failures` line, at most ten lines of at most 200 characters each. The `Ran`
and `Bailed out` lines and the pass, skip, pending, fail and error counts are always among them;
other lines of the block (`N expect() calls`, snapshot counts) fill what is left. They are not
added when the cut-off text already holds the whole block. When the output holds a complete
summary and then a later attempt cut short, the later one is shown: a ` N pass` line after the
last `Ran` line is read as a summary cut before its `Ran` line, and a later `bun test v…` banner
with no summary after it shows none rather than the earlier attempt's.

**Why load failures are Killed.** A mutant can stop a test file from loading: a source module
throws at import (a mutated module-level constant or config object, say), a source file no longer
parses, or a `describe` body throws. Bun reports that only in its summary. Stryker only mutates
source files, and the dry run, which must pass, loaded every one of those files without error,
so the load failure came from the mutant. Stryker's jest and vitest runners score a test file
that fails to load the same way. The residual risk is a test file that only loads after some
other file has run: a targeted run passes bun only the covering tests' files, so such a file fails
here and not in the dry run. That is a test-isolation defect, as it would be under jest.

**Who killed a mutant that stopped a file loading.** No test fails when a file cannot load, so
there is no failing test to name in `killedBy`. A wrong entry is worse than none: on an
incremental run Stryker reuses a Killed result while at least one test in its `killedBy` is
unchanged. So the runner names tests only when the output proves which file's tests the mutant
stopped, and otherwise leaves `killedBy` empty.

Bun prints such an error as an `# Unhandled error between tests` block, but the block is not
specific to a file that failed to load: a `describe` body that throws beside a test that still
passes, or a rejection an `afterAll` hook leaves behind after the file's tests passed, print the
same block, and an asynchronous error that an earlier file's test left behind (a timer that
throws) can be raised while the next file is loading, which prints it below the next file's
header. Mutant runs hide passing tests (`onlyFailures`), so no line says which file's tests ran;
only bun's summary counts do, and they are for the whole run. Measured on bun 1.4.5, the runner
credits a block's file when all of these hold:

- **No test ran.** Without bail: ` 0 pass`, a `Ran N tests` count equal to the skip, pending and
  fail counts together, and no more fails than blocks (each file that fails to load counts one).
  With bail bun prints no counts: `Ran N tests` must equal the `Bailed out after K failures`
  count, so the run counted nothing but the failure that stopped it (a skipped test before it
  counts too). When the run's summary does not show this (another file's tests passed before
  the file that failed, as in a static mutant's run whose likeliest killers come first, or the
  whole suite ran without bail), the runner runs that file alone, and the run alone must show it:
  see *Confirming a load failure alone* below.
- **The block names one file of the run.** The last line before it that is not blank is a file
  header (`tests/a.test.ts:`, also with GitHub Actions' `::group::` prefix), and since the block
  before it nothing else looks like a header: bun prints a file's header the first time the file
  prints anything, so a block a file prints before anything else comes right below its header,
  while a file that logged first, or a test that printed another file's header, leaves the block
  unattributed. The header, resolved against the child's working directory, must equal exactly
  one of the files this spawn handed bun, its dry-run key (the path with any Stryker sandbox
  prefix stripped) must name that same file, and no other of them may share the key. A file
  outside the run (one Stryker's
  `testFiles` option left out), a file below a directory entry of `bun.testFiles`, and every
  file of a spawn that handed bun no list (an auto-discovered list over the argv budget) get no
  credit. Nothing carries over from one block to the next.

A credited file's selected tests go into `killedBy`, the file's that imported the mutated module
through a barrel included:

- with covering tests, those of them that belong to the file. A full-suite fallback (a pattern
  too long for the command line, or the retry of one that matched nothing) runs more tests than
  Stryker planned, and still credits only the covering tests, so `killedBy` never names a test
  that was not meant to run;
- without covering tests (a static mutant, `coverageAnalysis` `'all'` or `'off'`, a run of
  Stryker's `testFiles`), every test of the file that ran in the dry run.

When the run was narrowed by a `--test-name-pattern`, a selected test must also be one the
pattern as spawned certainly selects: bun's exact name for it is in the registry and the pattern
matches it, or the name the pattern was built from needed no rewrite of the id. A test whose
name was rebuilt by collapsing ` > ` or stripping a ` [N]` suffix may be one bun's name for which
the pattern does not match (a literal title `a > b` is rebuilt as `a b`), so it did not run and
is not credited. This holds for the direct credit and for the credit after a run alone, which has
the same pattern; a full-suite retry has no pattern, so it is not narrowed this way.

**Confirming a load failure alone.** When the blocks name files of the run and the run's summary
is all that refused the credit, the runner runs each such file that has selected tests alone,
through the same spawn as the mutant run: the active mutant, bun arguments, mutant-run bunfig,
preload, bail setting, sequential mode, memory limit and hit limit, and the same
`--test-name-pattern` when the run was narrowed, with the file list cut to that one file. Its
environment differs from the run's in what the runner sets for the preload: a hit-limit token of
its own, no watch list (no witness: the run already passed it), and, like every child, no
`STRYKER_BUN_PROFILE` (it reports to no profile). The run alone confirms its file only when it
exits non-zero with no failing test, a block right below that file's header, and a summary that
shows no test ran, as above. Run alone, the file cannot show another file's passing tests or
another file's errors, so its block and its summary are its own. Anything else confirms nothing:
a pass, a real failing test, a stop at the time limit or for `bun.maxChildRss`, the hit limit, a
signal, a block under no header or another one, or tests counted beside the block.

A file can also fail to load alone for a reason of its own: it depends on setup an earlier file
of the suite does, so it throws at load whenever it runs alone, with the mutant or without. So a
confirmed run alone is followed by a **control run**: the same file alone, spawned the same way
but with no mutant active (and so no hit limit). The file is credited only when the control run
shows it loading: it ran to bun's summary, its `Ran N tests` line counts at least one test, it
printed no error block at all, and it was neither stopped, signalled nor unable to start. Its
tests need not pass: a failing test is not a load failure. A block right below the file's header
means the file fails to load alone without the mutant too, and anything else is inconclusive;
both credit nothing, and the warning says which. A control run has no mutant, so its outcome for
a file and pattern is the same for every mutant: the runner keeps a conclusive one (loads, or
fails to load) for its lifetime, keyed by the working directory, the file, the pattern and the
bail setting, so each costs at most one spawn per worker, and a file known to fail to load alone
without the mutant is not run alone again. An inconclusive one (stopped at the deadline, by a
dispose or for memory, a signal, a start that failed) is not kept.

Neither run ever changes the run's verdict (Killed): they only add tests to `killedBy`. A run
alone or a control run that throws or rejects (its spawn, say) confirms nothing, and the run's
own result is returned as it was, with the reason in the warning.

- The runs alone and control runs are made one at a time, after the mutant run, and spend what is
  left of the same deadline as the run (Stryker's per-mutant timeout less the runner's margin).
  Each reads the clock once and gets what is left less the longest stopping it can take: the
  SIGTERM-to-SIGKILL grace (500 ms) plus the wait for a killed child's output to close (2,000
  ms). So even a child that ignores SIGTERM and leaves its pipes held open is gone, and its result
  read, by the deadline, and Stryker's own timer never fires on a run that was Killed. When what
  is left cannot cover that and a useful run (one grace period, 500 ms), the run is not made and
  the warning says so; with a short per-mutant timeout (under about four seconds), no file is run
  alone at all. A control run counts against the same deadline.
- At most three files are run alone per mutant; control runs do not count against that. With
  bail, which is the default, a run names one file; without bail, a mutant in a module many test
  files import can make all of them fail to load. One confirmed file already makes the kill
  reusable, so files past the third get no credit from a run alone: the warning names them when
  nothing is credited, and a debug line does when a file is.
- A file is run in a process of its own rather than all of them in one, since a shared run could
  again print one file's errors below another's header.
- A run of one file only (a mutant whose covering tests are all in it) is not run again: the run
  alone would be the same run.
- Once `dispose()` begins, no run alone or control run starts: the one in flight is killed (SIGTERM,
  then SIGKILL), the files still queued are not run, and nothing is credited from this path, since
  the preload and bunfig they use are being removed. A runner Stryker initializes again afterwards
  runs files alone again.

In practice credit goes to a targeted run in which every covering file fails to load (one file,
or several without bail; with bail, the first file bun ran, when it failed before any test ran),
to a static run with bail whose first file fails to load, and, after a run alone and its control
run, to a file that failed to load after other files' tests passed and loads without the mutant.
A describe body that throws beside a test that passes, an error left behind by an earlier file,
and a file that fails to load alone without the mutant too get none.

The dry run records which of its test ids belong to which test file (skipped tests left out) and
shares the list through the registry; each id in `killedBy` comes from that list, so it is always
a dry-run test id. A file whose tests' ids do not all start with the file's own path is left out
of the list, and a worker that reads the list from the registry rejects all of it when an entry is
malformed, a file is listed twice, or an id is unknown or does not start with its file.

What crediting the file's tests does and does not buy: Stryker reuses the Killed result while at
least one credited test is unchanged, and re-runs the mutant once none is, as for any other kill. It does not track a test file's top-level code
or its imports, so an edit there, outside any test body, does not by itself make Stryker re-run
the mutant; `--force` re-runs everything. One case the checks above cannot tell apart, and that is
accepted: in a run in which no test ran at all, an asynchronous error that one file that failed
to load starts and that is raised while the next file is loading is printed under the next
file's header, and bun then registers none of that file's tests. That file's tests did not run,
so it is credited.

When nothing can be credited `killedBy` stays empty and the runner warns
`no killing test identifiable — emitting empty killedBy (<reason>)`, where the reason names the
condition that refused the credit (no file list, no test index, a block under no single file's
header, no selected test in the file, or other tests that may have run, with what each file's run
alone and its control run showed, why a file was not run alone, or that the run was that one
file alone, or that the runner was disposed meanwhile); such a mutant runs again on every
incremental run. A signal death or an early exit 0 with no failing test is Error whatever blocks
bun printed (see the table above).

**Why crashes are Error.** A signal death or a failed spawn is not evidence that a test caught the
mutant, so it scores Killed only when a failing test was reported and matched to a known test.

**Why an early exit 0 is Error, not Survived.** Bun prints its summary (` N pass` through
`Ran N tests across M files`) only after the last file has run. It does so on every run that gets
that far, with `onlyFailures`, a `-t` pattern, `--dots`, junit and the AI-agent reporter alike, and
the dry run already fails when the summary is missing (see
[The completeness gate](#the-completeness-gate)). When a test, a hook or a module at load calls
`process.exit(0)`, bun 1.4.2 exits 0 and prints nothing more, not even the count of the tests that
already passed. So exit 0 without a summary means the selected tests after that point never ran:
the mutant changed what the suite does, and the run is not Survived. With no failing test it is
scored as the other early terminations are (a non-zero exit with no failing test, a signal death),
Error, since no test is known to have failed; a failing test reported before the exit makes it
Killed, but only when it matches a dry-run test (as for a signal death, a failing-test line that a
test printed itself is no evidence).
The runner checks for the summary, not its count: the count legitimately falls short of the
selected tests (a `-t` alternative that matches nothing, skipped, pending and `.only`-filtered
tests), while a missing summary is never part of a complete run.

## Timeouts

Stryker gives every mutant run its own timeout: `timeoutFactor` × the dry-run time of the tests
it plans to run for that mutant + `timeoutMS` + the dry run's overhead. For an ordinary mutant
those are its covering tests; for a static mutant, the whole suite. Stryker enforces that timeout
itself, and when it fires it restarts the whole worker process, which costs about a second.

The runner therefore kills a mutant run's `bun test` child slightly earlier and reports the
Timeout itself: at Stryker's timeout minus the larger of 750 ms and 5%, with the margin never more
than 25% of the timeout, so a very small `timeoutMS` still leaves the run three quarters of its
budget. The 750 ms covers the runner's 500 ms SIGTERM-to-SIGKILL grace period. The budget starts
when `mutantRun` is called, and a zero-match retry gets only what is left of it, because Stryker's
timer covers both runs. Before the margin, the runner takes off Stryker's timeout the dry run's
extra work that Stryker counted as overhead (the import scan, a discarded run, a plain run of the
tests), once, as recorded in the registry ([the timeout correction](#which-mutated-files-are-imported-first)).

`bun.timeout` (default 10,000 ms) bounds each run of the tests in the dry run. The dry-run child is
killed at `bun.timeout` + 30 s, the extra 30 s being the drain handshake's ceiling. Before a second or
third run, the runner warns when less of Stryker's `dryRunTimeoutMinutes` remains than was used. The runner warns when a
completed dry run used more than 80% of `bun.timeout`. Mutant runs use `bun.timeout` only when
Stryker supplies no usable timeout. `bun.timeout` is not Bun's per-test `[test].timeout`, which
is independent: a test that exceeds `[test].timeout` fails (in the dry run, Stryker then stops on
the failed test).

One case cannot be scored reliably. When the runner falls back to the full suite for a mutant
that has covering tests, Stryker's timeout was sized for those covering tests, not the full
suite. A full suite that is merely slower than that budget looks the same as a mutant that
hangs, and the runner cannot extend Stryker's timer. Such a run is scored Error, not Timeout, so
it does not inflate the score, and is logged at warn as `inconclusive timeout`. If you see it
often, raise Stryker's `timeoutMS` or `timeoutFactor`.

## Infinite loops: the hit limit

Most mutants that hang loop forever (`i++` becomes `i--`, a loop body becomes `{}`). The runner
supports Stryker's infinite-loop protection, so such a mutant is usually stopped within
milliseconds instead of running until the timeout.

- **Real hit counts.** The dry run records how many times each mutant executed, per test and
  outside tests, and reports those counts to Stryker. Stryker sums them per mutant and gives each
  mutant run a hit limit of 100 × that sum. When the runner moves a mutant's coverage (for example,
  a mutant that also runs at module load is reported as static), its hits move with it, so the sum
  does not change.
- **Enforcement.** For a mutant run, the coverage preload sets `__stryker__.hitCount = 0` and
  `__stryker__.hitLimit` in the child. Stryker's instrumented code counts every execution of the
  active mutant and throws `Stryker: Hit count limit reached (N)` once the count exceeds the limit,
  which breaks the loop.
- **Scoring.** The preload writes a `__STRYKER_HIT_LIMIT_REACHED__ <token> <count>` line to the
  child's stderr the moment the limit is exceeded; it cannot wait for the end of the run, because
  `--bail` exits without running `afterAll` hooks. `<token>` is a random 128-bit value the runner
  generates for each child and passes in `__STRYKER_HIT_LIMIT_TOKEN__`; the preload removes that
  variable from `process.env` before any test code runs, and the runner ignores a line without the
  matching token, so a test that prints a line of the same shape cannot turn a surviving mutant
  into a Timeout. The run is scored Timeout with the reason `Hit limit reached (count/limit)`, as
  Stryker's jest, vitest, mocha and tap runners do, whether the error failed a test, a test caught
  it, or the run was killed anyway.

A loop that is merely hot is not affected: a mutant has to run 100 times more often than in the
whole dry run before it is stopped. A mutant that loops forever without passing through its own
mutant switch on each iteration still runs until the timeout, as does any run where Stryker
supplies no hit limit (for example with `coverageAnalysis: 'off'`), and any run of a mutant whose
file the dry run credited for being handed to a worker or a child process: Stryker's limit for it is
100 × hits that measured nothing of the worker or the child (one per credited test, beside what the
tests reached in the test process), which an in-process fallback that executes the mutant more often
would pass, so the runner does not apply it (see
[Files handed to a worker or a child process](#files-handed-to-a-worker-or-a-child-process)).

In a small project with 7 such mutants, a full Stryker run took 4 s instead of 18 s with identical
results. A single `i++` to `i--` mutant took about 0.7 s instead of about 4.7 s with Stryker's
default `timeoutMS`.

## Your bunfig.toml: the sanitized config

At startup the runner reads your project's `bunfig.toml` (if present), or the file named by
`--config`/`-c` in `bun.bunArgs` (which must then exist), and writes a sanitized copy that it
passes to every `bun test` child with `--config`. `--config` replaces your bunfig rather than
layering on top of it, so:

- **Everything outside `[test]` is copied unchanged**: `[install]`, `[loader]`, `define`, `jsx*`,
  `[macros]`, `[run]`, `smol`, `logLevel`, `telemetry`, a top-level `preload`, and any key this
  plugin has never heard of. (Bun 1.4.2 does not run a top-level `preload` for `bun test`, only
  `[test].preload`; use `[test].preload` to register a Bun plugin for your tests.)
- **`[test]` is rebuilt from an allowlist**: `preload`, `root`, `pathIgnorePatterns`, `timeout`,
  `smol`, `randomize` and `seed` are forwarded; any other `[test]` key is dropped and logged at
  debug with the reason. If you need another `[test]` key forwarded, please open an issue.
- **Forced off**: `coverage = false` and `onlyFailures = false`. A `coverageThreshold` miss makes
  bun exit 1 even when no test fails, which would be mistaken for a mutant kill, and the dry run
  reads every test's result. Mutant runs set `onlyFailures = true` themselves (see below).
- **Dropped with a warning**: `retry` and `rerunEach`. Bun then runs with no retry and no rerun.
  They re-run tests, which multiplies the cost of every mutant run and repeats test names, so a
  `killedBy` test cannot be resolved to one test; neither can improve a mutation score. A per-test
  `{ retry: N }` in test code cannot be controlled by the runner and still applies.
- **A copy for mutant runs**: next to the sanitized file, with `.mutant-runs.toml` in place of
  `.toml`, the same except `onlyFailures = true` and, when `randomize` or `seed` turns
  randomization on, `randomize = false` and no `seed` (see [Mutant runs](#mutant-runs)).
  Randomization applies to the dry run only. A copy is needed because the sanitized file's
  `onlyFailures = false` wins over a `--only-failures` flag, and bun has no flag that turns
  randomize off.
- **Paths**: relative `preload` (top-level and `[test]`) and `[test].root` paths are made absolute,
  anchored at the project (sandbox) directory. Bun resolves relative bunfig paths against its
  working directory, not the bunfig's location, and the sanitized file lives in the temp directory.

Your `[test].preload` files run first, then the runner's coverage preload.

## The dry run in detail

### coverageAnalysis

Stryker's `coverageAnalysis` option decides what the dry run hands Stryker, and so which tests each
mutant run gets. Stryker's default, and the recommended setting, is `'perTest'`. What Stryker core
does with each shape is read from core 10.0.0 and 10.1.1, where it is the same
(`TestCoverage.from` in `dist/src/mutants/test-coverage.js`, `MutantTestPlanner.planMutant` in
`dist/src/mutants/mutant-test-planner.js`, `executeNoCoverage` in
`dist/src/process/4-mutation-test-executor.js`):

| Value | What the dry run returns | What Stryker does with it |
|---|---|---|
| `'perTest'` | each test's hits under its id in `perTest`, hits outside any test in `static` | a mutant reached only by tests runs those tests; a mutant with a `static` hit (a static mutant) runs every test; a mutant reached by nothing is NoCoverage |
| `'all'` | every reached mutant's hits, static and per test summed, in `static`; `perTest` empty | every reached mutant is a static mutant to Stryker and runs every test; a mutant reached by nothing is NoCoverage |
| `'off'` | no `mutantCoverage` at all (not an empty one) | every mutant runs every test, with no hit limit; none is NoCoverage |

"Every test" is every test of Stryker's `testFiles` selection when that is set (see
[Mutant runs](#mutant-runs)).

Stryker rejects `ignoreStatic` with any value but `'perTest'`, so a static mutant is always run
with `'all'`.

**`'all'`** takes the same steps as `'perTest'`: the same import list and procedure (below), the
same checks, and the same [witness](#the-witness-in-mutant-runs) in the mutant runs, since a mutant
the dry run missed would be NoCoverage here too. Only the shape it hands over differs. The summed
hits are the totals Stryker computes from per-test coverage, so the [hit limit](#infinite-loops-the-hit-limit)
is the same. The registry keeps which test files reached which mutants, so a mutant run still puts
the files likeliest to kill its mutant first. The coverage-bleed warning is not given: Stryker gets
no per-test attribution for it to be wrong about.

**`'off'`** uses nothing the dry run learns about coverage, so the dry run is one inspected run of
the tests: nothing imported first, no import scan, no plain run. `bun.alwaysImport` is not
evaluated (an unmatched pattern is not warned about); if it or `bun.importDiscovery` is set, one
info line says it has no effect. The preload still records one key per test start, as with
`'perTest'`, but writes the keys with no hit (the child gets `__STRYKER_COVERAGE_KEYS_ONLY__=1`):
the key names the test file that ran the test, which is how a test a shared helper defines is
credited to that test file rather than to the helper bun's inspector reports, so the test ids, file
names and per-file durations are those of `'perTest'`. Stryker gets no coverage. The
[completeness gate](#the-completeness-gate) compares the keys too. If the keys file is missing, the
dry run warns that tests are named after the file bun reports, and completes. The campaign watches
no file, since there is no coverage plan for a missed file to leave incomplete, and takes nothing
off the mutant runs' timeouts. Mutant runs order their files cheapest first, with only the file
named after the source moved ahead.

Both are slower than `'perTest'` in the mutant runs, `'off'` the most, as every mutant runs every
test. `'off'` is the way out when per-test tracking gives a wrong result, or a dry-run check about
coverage cannot be made to pass.

### Which mutated files are imported first

The dry run's preload imports a list of mutated files before any test file runs, one after another,
each awaited, so that their module-level code runs outside any test and its mutants are recorded as
static, the same on every run. A failed import is recorded, warned about, and the run continues.
Earlier versions put every file `mutate` matches on that list, including files no test loads, such
as an entry point that breaks when imported outside a browser
([#3](https://github.com/hughescr/stryker-bun-runner/issues/3)). The list now holds the files the
tests load. Terms used below:

- **E**: the files `mutate` matches with a code extension (`.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`,
  `.tsx`, `.mts`, `.cts`: every extension Stryker's instrumenter parses as JavaScript or
  TypeScript; `src/utils/code-files.ts` defines the set once for E, the test-file suffix and the
  scan), without declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and test files, sorted by path.
  Test files are the files with a test suffix (`TEST_FILE_SUFFIX_RE`, any case), which
  `resolveEagerModulesFromGlobs` leaves out, and the dry run's own test files: what the test-file
  arguments it hands bun expand to (bun.testFiles or Stryker's testFiles, directories expanded with
  the runner's walker; when an entry cannot be expanded, the entries as paths), which the dry run
  takes out with `withoutSelectedTestFiles` before K, the shortcut and the scan see E, comparing
  paths and realpaths. Importing one from the preload would register its tests outside bun's test
  context ("Cannot use test during preload"). With `coverageAnalysis` `'off'` nothing is imported,
  so E is not narrowed. The campaign's fingerprint still covers every file `mutate` matches, as
  `init()` computes it.
- **K**: the files of E that `bun.alwaysImport` keeps (`'all'`: all of E). Its globs are matched with
  picomatch against the project-relative paths of E, dot paths included; nothing is globbed again.
  A pattern that keeps no file is warned about: as matching only test files the dry run runs when
  it matches one that was taken out of E, otherwise as matching none of the files.
- **Roots**: the test files the dry run hands bun (directory entries expanded with the runner's own
  walker), every `[test].preload` file, and every `--preload` in `bun.bunArgs`.
- **H**: the files of E that a root, or project code the roots import statically, name, or load
  with a literal `require()` or `import()` (below), hands to a worker or a child process by a
  literal path, with the files of E those import statically, load with a literal `require()` or
  `import()`, or hand on in turn (through project code outside E too), each with the ids of the
  mutants its code holds and the test files that can start it (its launchers), with or without a
  mark that every test may too, or none when only every test is known to. H changes nothing in the
  procedure below: not L, not the scan's
  answer, not the number of runs, not the scan's time beyond its own small budget. Only publication
  reads it (see [Files handed to a worker or a child process](#files-handed-to-a-worker-or-a-child-process)).
- **L**: the list the run that publishes results imports first, E's own strings in E's order.

**The procedure** (with `coverageAnalysis` `'perTest'` or `'all'`; with `'off'` nothing is imported
first, see [coverageAnalysis](#coverageanalysis)):

1. **Shortcut.** E is empty, or K covers E: earlier versions' dry run, L = E, no scan. One run.
2. **The import scan** reads the roots' imports (below) and answers `full`, `static` or `dynamic`.
   - `full`: the files the roots import statically, the files a root names in a literal `import()`
     or `require()`, and K together cover E. L = E, earlier versions' run, no sensors. One run. If it
     fails and the roots name files, step 4 follows (a named file may be an entry point that only a
     dead branch imports), and the failed run's result is returned if the plain run is not accepted.
   - `static`: something is left out and no reason was found that project code could load it. L is
     the covered files; one run with the load sensors (below) watching the rest. Then, first match
     wins: the sensors cannot be trusted (an Error, M-refuse); a file of E outside L was seen, or a
     test file ran that the scan did not read (warn, M-miss: the run is discarded and step 4
     follows, three runs in all); the run failed (with named files, step 4 follows as for `full`;
     without, its result is returned as earlier versions returned it); otherwise it publishes.
   - `dynamic`, or `static` under `bun.importDiscovery: 'run'`: step 4. `'run'` does not override
     `full`: with nothing left out there is nothing to discover.
3. No scan is started, and the answer is `dynamic`, when the runner cannot name the roots exactly
   (bun finds the test files itself; an entry of `bun.testFiles` that is neither a file nor a
   directory), or the command line, environment or bunfig can change what the tests load or how
   imports resolve in a way the scan does not model (`--conditions`, `--define`, `--loader`,
   `--tsconfig-override`, `--path-ignore-patterns`, an unknown flag or a test-name filter in
   `bun.bunArgs`; a preload or other such flag in `BUN_OPTIONS`; a flag that loads code in
   `NODE_OPTIONS`; in the bunfig the children run with, a non-empty `[loader]`, a `define` whose
   value is not a literal (an identifier such as `require` can stand for a loader), any of `jsx`,
   `jsxImportSource`, `jsxFactory` and `jsxFragment`, a non-empty `[test].pathIgnorePatterns` (bun
   skips the test files it matches even when the runner names them), or a top-level key the runner
   does not know). Measured neutral on bun 1.4.5, or documented as such, and so no reason: a
   top-level `preload` (`bun test` does not run it), `conditions` at the top level or in `[test]` or
   `[run]` (no effect on `bun test`), `smol`, `logLevel`, `telemetry`, `env`, `[console]`,
   `[serve]`, `[install]`, `[run]`, and the `[test]` keys `root`, `timeout`, `smol`, `randomize` and
   `seed`. The sanitized bunfig drops every other `[test]` key, so the children never see it.
   `--isolate` is neutral too: bun then evaluates each test file and the preload in a fresh global
   object, and each evaluation merges what it saw into the launch's record. A file seen after the
   import loop in any evaluation counts as seen after the loop for the launch (its module-level code
   ran inside a test there), whatever another evaluation saw; an earlier record of the launch that
   cannot be read or parsed, that carries another nonce, that is not marked complete, or that has a
   field without its type (only its own fields and its entries' own fields count; counts must be
   non-negative safe integers, as the runner requires), makes the new record carry a sensor problem
   that names the field (M-refuse).
4. **Two runs.** A plain run of the tests (discovery) records which files of E load, then the run
   that publishes imports L = what loaded, with K, and is judged by the rules below.

**The scan** is a short `bun` process (`src/coverage/import-scan.ts`, built into
`dist/templates/import-scan.js`) that executes nothing of the project. It is started from the run's
private directory, with `--no-macros`, an empty `--config` (so no bunfig of the project, and no
preload in it, applies), and without `BUN_OPTIONS` and `NODE_OPTIONS`; a file with a macro import is
not transpiled. It prints its answer, sets, reasons and statistics on a first line as soon as they
are settled, then does the hand-off work (H, below) and prints it on a second line. It is killed
after 30 s, and a failure or a timeout before the first line is `dynamic`. For each project file it
reaches, it takes bun's own transpiled output (types and comments removed, imports used only as
types removed as bun removes them at run time, and in TypeScript unused imports too) and reads:

| In a scanned file | Treated as |
|---|---|
| `import`, `export ... from` | a static edge |
| a literal `import("…")`, or a direct `require("…")` with one string argument, in a root | a named edge |
| the same in any other file; a literal `require.resolve()` of a file of E | a possible load |
| the path that names the code a call starting a worker or a child process runs (below) | a hand-off, never a reason |
| a computed, aliased or passed `import()` or `require`, a member-accessed `require`, `require.main` (a CommonJS main guard, `if (require.main === module)`, included: its file's literal `require()` calls then give no edge, as for any `require` that is not the plain one; the hand-off reader still reads its launchers bound through `require`), computed access on `module`, `import.meta` or a loader alias, a call through a computed key that is not a literal (a string, a number, a plain template, `true`, `false` or `null`) on `globalThis`, `global`, `self` or `window` (`globalThis[k](…)`, also inside grouping parentheses such as `(globalThis?.[k])(…)`, and `new window[k]` when that member is itself the constructor, not `new window[k].C()`; reading, writing or deleting such a key, as a copy of jsdom's globals does, loads nothing), `module.constructor._load`, `createRequire`, `eval`, the `Function` constructor (aliased, passed or called) other than the instrumentation header's exact `new Function("return this")`, `Bun.plugin`, a `plugin` from `bun`, an import of `node:module` or `node:vm`, a macro import; a file it cannot read or tokenize | unknown |

The transpiler replaces some expressions with constants and drops the branch a constant condition
rules out, with every load in it. Three of those constants are not what a `bun test` child sees, so
the scan keeps them as written: `process.env.NODE_ENV` and `process.env.BUN_ENV`, which it would
print as the scan process's own `BUN_ENV` or `NODE_ENV`, else "development" (the child reads its own,
with `NODE_ENV` "test" when unset), and `process.browser`, which it would print as `true` (the child
sees `false`). Both branches of a condition on them then stay in the output, and a literal load in
either is read as above (folded, `if (process.env.NODE_ENV === 'test') require('./x.js')` vanished,
and a mutated file the tests load could be left out with no message). The other folds among the
expressions probed on bun 1.4.5, `typeof require` and `import.meta.hot`, print the value every
`bun test` child has; `tests/unit/import-scan-folds.test.ts` fails when bun folds another of them.

Each specifier is resolved with bun's resolver from the importing file, both as an import and as a
require. A built-in, a non-code asset or package code (a real path with a `node_modules` segment) is
not followed; project code is (after realpath; a workspace package linked into `node_modules` is
project code), and every string of E with that real path is marked. A specifier that resolves to
nothing, or to different files for import and require, is unknown. The import of the automatic JSX
runtime that bun adds to a file with JSX (told from one written in the source by transpiling the
file a second time without it) is never an edge: `bun test` loads `<source>/jsx-dev-runtime`, or
`<source>/jsx-runtime` under `NODE_ENV=production` or `jsx: "react-jsx"`, and its choice can differ
from the transpiler's (measured on bun 1.4.5: `jsx: "react-jsxdev"` under `NODE_ENV=production`).
Both runtimes are resolved, one that does not resolve is left out, and the import is not followed
while every runtime that resolves is package code; when one is project code (by its real path,
whatever its extension) or a file of E, the
scan cannot tell which of the two the tests load, and that is unknown. A runtime import written in
the source is an ordinary import. The applicable tsconfig is the
project's `tsconfig.json` (else `jsconfig.json`), with its `extends` chain; one that cannot be read
or used makes the answer `dynamic` unless the roots and K already cover E. The answer is `full`
when the static and named edges with K cover E; otherwise `dynamic` when the files within reach
over all edges hold an unknown or a file of E outside that cover; otherwise `static`. One worklist
is shared, and the walk over possible loads stops at the first decisive reason. The scan's answer,
its sets (H among them), its reasons and notes, and its time and file count are logged at debug
(`Import scan: <answer> in <N> ms over <M> files; ...`); the time is the launch's up to the first
line, and the count is of the files read for the answer, neither counting the hand-off work after
it.

**Hand-offs.** In each file the scan reads that contains one of the words `Worker`, `spawn`,
`spawnSync`, `fork`, `execFile` and `execFileSync`, two more passes over its tokens (not over the
file: one pairs the brackets and reads the declarations, the other the calls of the few names that
can start anything) find the calls that start a worker or a child process, and read only the slot
that names the code it runs:

- `new Worker(x, …)` (the global `Worker`, `globalThis.Worker`, or `Worker` from
  `node:worker_threads`) and `fork(x, …)`: `x`, the first argument;
- `Bun.spawn(…)` and `Bun.spawnSync(…)` (or `spawn` and `spawnSync` from `bun`) with `[command, …]`
  or `{ cmd: [command, …] }`, and `spawn`, `spawnSync`, `execFile` and `execFileSync` from
  `node:child_process` with `(command, [args])`: when the command is `process.execPath`,
  `process.argv0`, `process.argv[0]` (of the global `process`, or of a name bound once to the whole
  of `node:process` or `process` by a default or namespace import or a whole `require()`),
  `execPath`, `argv0` or `argv[0]` bound once to that export of `node:process`, `"bun"` or
  `"node"`, the script, the first argument after any
  of a short list of flags that take no value (`--smol`, `--bun`, `--hot`, `--watch`,
  `--no-install`, `--no-warnings`, `--no-deprecation`, `--expose-gc`, `--trace-warnings`) and, but
  for node, one `run`. For node, any literal there is the path of its main entry (`node cli` runs
  `./cli.js`), but `inspect` (its debugger), which means no hand-off. For bun, a literal with a `.`
  or a `/` is a path (after `run`, only one that starts with `./` or `../` or is absolute); without
  `run`, one of bun's own subcommands (`BUN_SUBCOMMANDS`: `test`, `x`, `build`, `install`, … and
  the names bun reserves) means no hand-off; any other word, with `run` or without, is a hand-off
  marked `packageScript`. Measured on bun 1.4.5: `bun cli` and `bun run cli` run the script `cli`
  of the nearest `package.json` from the working directory (that one only: an empty
  `package.json` in the directory hides a parent's script, and with none there the parent's
  applies), else the file `cli` resolves to, before a `node_modules/.bin/cli`. The scan resolves a
  `packageScript` hand-off as a path only when that nearest `package.json` (from the child's
  working directory, above) has no script of that name, or there is none; one that has it, cannot
  be read or parsed, or whose `scripts` is not an object makes the launch unreadable. Any other
  flag (`-e`, `--eval`, `-p`, `--preload`, `--cwd`, …) or a spread or a computed argument before
  the script means no hand-off. The command and each argument are read through a `const` (below) before this grammar
  (`literalThrough`, and `runtimeAt` for the command), so a name bound to `"run"`, a flag, a
  script's name or `process.execPath` reads as that expression written in its place. Any other
  command (`echo`, `git`, `bunx`) hands off nothing but itself, when it is a
  path (a literal with a `/`, or one of the forms below): an executable script. A command of
  `node:child_process` hands off nothing when its options may run it through a shell: a `shell`
  property that is not the literal `false`, or options that are not an object literal it can read.
- A worker whose options may hold `eval` (a property that is not the literal `false`, or options
  that are not an object literal it can read) runs its first argument as code: no hand-off. One
  whose options may hold `preload` (a property that is not the literal `false`) runs those files
  in the worker before its own, which the reader does not read: the worker's path is still a
  hand-off, and the launch is unreadable too (below).

An array or argument list with a hole (an empty entry before the last: `[process.execPath, ,
"./a.js"]`) gives nothing, since what follows the hole is not where it seems. Reading a property of
an options object (`cmd`, `cwd`, `eval`, `shell`) takes only a single `key: value`; a second
property of that key, a spread, a computed key, a getter, a setter, a method or a shorthand that
could supply it makes the property unknown, which gives no hand-off where the property matters.

The slot holds, as the whole of it, a string literal or a template without substitutions, or
`new URL("…", import.meta.url)` (with `.href` or `.pathname`, and `URL` declared nowhere in the
file), `import.meta.resolve("…")`, `require.resolve("…")`, or `path.join`/`path.resolve` (or a bare
`join`/`resolve`, and in either case bound to `node:path` once) of `import.meta.dir`,
`import.meta.dirname` or `__dirname` and literals (bun's transpiler, at the scan's options, declares
`var __dirname = ""` itself in every file that uses it, so a declaration of `__dirname` is not
looked at). How bun resolves each was
measured (bun 1.4.5): a plain relative path is relative to the working directory of the worker or
the child, not to the calling file (`new Worker("./worker.ts")` in `sub/driver.js` runs the
project directory's `worker.ts`; `Bun.spawnSync([process.execPath, "./child.js"], { cwd: "./other" })`
runs `other/child.js`, as do `child_process.spawnSync`, `execFileSync` and `fork` with that `cwd`,
and a relative command path with a `cwd` runs the file there). The scan resolves it against the
project directory (where `bun test` runs), or against a literal `cwd` of the options object; a
`cwd` that is not a literal, an options argument that is not an object literal (or a second
argument of `spawn` or `fork` that is neither an array nor an object literal), a spread or a
computed key in the options gives no hand-off for a relative path. Nor does any relative path in a
file that calls `process.chdir` (also `process?.chdir`, a member of a literal
`require("node:process")`, `chdir` of a name bound to that module, or its `chdir` export however
bound) anywhere, unless its `cwd` is an absolute literal: no flow is followed,
and a test that changes directory before it starts `./cli.js` runs the file of that directory, not
the project's. The other forms keep their own
meaning: the URL as that URL, the resolves as they resolve from the file, the joined path from the
file's directory, in that file too. Anything that only resembles one of them (`new URL("…", base)`)
gives nothing, and so does anything else in the call (the options, an `env` value, the arguments
of another command). The slot may also be a name bound by a `const` whose whole initialiser is one
of these forms (`const CLI = path.join(import.meta.dir, "../src/cli.ts")`, then
`Bun.spawnSync([process.execPath, CLI])`), read as if the initialiser were written in the slot: the
`const` must be the name's only declaration anywhere in the file (a parameter, a second declarator,
a destructuring target or an import of the same name gives nothing, as for a launcher's name) and
stand at the top level or in a block (`{ … }`) that holds the launch. A `let` or a `var`, a
`const` in a `for` head or a destructuring, a `const` in another block, and a name bound to another
name (one step only) give nothing.

**Unreadable launches.** A launch the reader recognises (a real `new Worker(…)` or `fork(…)`, or a
spawn of the list above, through a launcher the file does not replace) that gives no hand-off is
unreadable: a worker or a `fork` without a path the reader can read, or with `eval`; a command that
runs bun or node without a script it can read (after another flag, a subcommand such as `bun test`,
a word that names a script of the nearest `package.json`, a spread, a hole, a computed path, or a
relative path whose working directory it cannot tell); a
command it cannot read (`Bun.spawn(cmd)`, `[tool, …]`); or a command of `node:child_process` that
may run through a shell. So is a launch whose path the reader reads but which names no file that
exists as the receiving runtime resolves it (below), or that cannot be looked at (a name too long):
a misread path is then a widened credit, never a silent nothing. A command written as a bare name (a literal without a `/`: `git`,
`echo`, `bunx`, also through a `const`) runs no file of the project and is no launch at all. A file
with an unreadable launch can start any handed file: see
[the launchers of H](#which-mutated-files-are-imported-first) below. A reader that fails on a file
counts as an unreadable launch there. In a file that `bun.ignoreUnreadableLaunches` lists, an
unreadable launch (a path that names no file included) starts nothing (`ImportScan.keepsUnreadableLaunch`),
while a launch the reader reads there still adds its hand-off; a file on which the reader fails keeps
its unreadable launch, since the reader read none of its launches (`CodeFacts.launchesUnread`).
Unreadable launches never add a file to H; a worker with
`preload` (above) adds its own file, and is unreadable for its preload files, and so is a `fork`
whose options may hold `execArgv` (an `execArgv` other than `false`, or options that are not an
object literal it can read): node's command line before the script
(`['-r', './src/setup.js']`, which bun's `fork` runs, measured on bun 1.4.5) loads files the reader
does not read. Bun's `Worker` takes `execArgv` only as the worker's `process.execArgv` and runs
nothing of it (measured on bun 1.4.5), so that option of a worker changes nothing. A command line
run through a shell is unreadable whatever it holds, written out or not: `exec` and `execSync` of
`node:child_process` (a `spawn` with `shell` above is the same case), and bun's shell, `$` from
`bun` (or a member of a namespace or default import of it) and `Bun.$`, tagging a template or
called (`$.escape(…)` and `$.braces(…)` start nothing). Before, the reader saw no launch in either.

**A launcher that escapes a direct call.** A launcher the reader recognises (the real `Worker`,
`fork`, the commands of `node:child_process` including `exec` and `execSync`, `Bun.spawn`,
`Bun.spawnSync`, bun's `$`, through any binding above) that the file uses other than by calling
or constructing it where it names it is an unreadable launch (`HandOffReader.escapes`): passed
(`promisify(execFile)`, `promisify(cp.execFile)`,
`promisify(require("node:child_process").execFile)`), assigned or bound to another name
(`const W = Worker`, `const s = Bun.spawn`), stored (`{ execFile }`, `{ run: execFile }`), returned,
exported (`export { execFile }`, `export default execFile`, `module.exports = { fork }`), extended
(`class P extends Worker {}`), or read as a property (`execFile.call(…)`, `Bun.spawnSync.bind(Bun)`);
and a whole module of launchers handed on (`helper(cp)` for a binding of `node:child_process`,
`node:worker_threads` or `bun`, or `module.exports = require("node:child_process")`, a literal
`require()` of one that is not the whole initialiser of a declarator). What it starts is then
called where the reader does not look. Not counted: a declaration of it (an import, a `require`
binding, whole, destructured or one member, which binds the name whose uses are judged instead),
`typeof` and `instanceof`, a property key (`{ Worker: 1 }`, a method `spawn() {}`), the names of an
`export { … } from` (no binding of the file) and an exported name after `as`
(`export { pool as Worker }`), and a launcher the file replaces or declares itself,
which is no launcher of it. A feature test such as `if (globalThis.Worker)` counts: it only widens
the credit. So a test file that runs the CLI through `promisify(execFile)` is a launcher of every
file of H, and its tests run against a file that another test file's launch names. The reader runs
on a file only when its text holds a launcher's word (`HAND_OFF_WORDS`, with `child_process` and
`worker_threads`, through which `exec`, `execSync` and a module handed on whole must be bound),
`Bun.$`, or both `bun` as a module name and a `$` of its own: a project without them reads nothing
more.

The script of a launch that bun runs (a worker, `fork`, a command that runs bun) names the file the
receiving bun resolves as its entry point, and the scan resolves the absolute path (from a plain
path, a URL or a joined path) with `Bun.resolveSync` to get it. Measured on bun 1.4.5 for a
`Worker`, `Bun.spawn` and `fork`, with only TypeScript files present: `./w.js` runs `w.ts`, `w.tsx`
or `w.mts`; `.jsx` runs `.tsx`, `.mjs` runs `.mts`, `.cjs` runs `.cts`; an extensionless path takes
the extension of the file that exists, and a directory its `index`; `.mjs` and `.cjs` do not run a
`.ts`, nor `.js` a `.cts` (bun finds no file); a `.js` file that exists runs itself, even beside a
`.ts` of the same name. `Bun.resolveSync` of the absolute path gave the file bun ran in every case
but one: a directory with a `package.json` that has both `module` and `main`, where `bun ./dir`
runs `module` and `Bun.resolveSync` gives `main`. A script that names a directory with a
`package.json` is therefore not read at all. The script of `node` is resolved as node resolves its
main entry (`entryFile`; measured on node 26 with `"type": "module"`): the path as written when it
is a file (an extensionless file too), else with `.js`, `.json`, then `.node`, before any
directory of that name; else, for a directory without a `package.json`, its `index` with those
extensions. Node adds no `.mjs`, `.cjs`, `.ts` or `.mts` (`node ./cli` with only `cli.mjs` or
`cli.ts` fails), and takes a directory's `main` (not read, as for bun). A command that is itself a
path keeps its spelling: the operating system runs the file as written. Whatever the runtime, a
resolved path that names no file that exists is an unreadable launch (above).

A callee counts through a named import (aliases included), a namespace or default import, a
`const`/`let`/`var` binding of a literal `require()` (whole, destructured, or one member) that is
the whole of its initialiser (`require("child_process") || x` binds nothing), or a member of a
literal `require()` itself; a call may be optional (`spawn?.(…)`). The scan does not model scopes,
so it is conservative: a launcher name that the file declares anywhere other than by its one
recognised binding (another declarator of any `var`/`let`/`const` list, a parameter of a function,
method, arrow or `catch`, a function or class name, a destructuring target, an assignment, plain,
compound or destructuring, or an update) gives no hand-off through that name anywhere in the file,
and a global (`Worker`, `Bun`, `globalThis`, `URL`, and `process` for the command) declared
anywhere is not the global, except `process` declared once by a default or namespace import of
`node:process` or `process`, or a whole `require()` of one (`processBinding`): that is the real
one. An unrelated `function noop(spawn) {}` thus silences a real call
elsewhere. A default value in a parameter list or a destructuring pattern (`function
start(worker = new Worker("./w.js"))`, `{ a = spawn(…) } = o`) declares nothing: the reader passes
over it when it collects the names a pattern binds, and reads its calls as any others. A launcher
the file writes as a member, plainly or compounded (`globalThis.Worker = …`, also through
`global`, `self` or `window`; `Bun.spawn = …`, `Bun.spawnSync = …`; `cp.fork = …` through a binding
of `node:child_process`, or `require("child_process").fork = …`), is replaced in that file as an
assigned name is: no hand-off is read through it (for `Bun.spawn`, nor through `spawn` from `bun`).
Each launcher has one key (`launcherKey`) for its writes and its calls, whatever the spelling: the
global `Worker` written bare (`Worker = …`, an assignment that is not a declaration) or through
`globalThis`, `global`, `self` or `window` stops `new Worker(…)` and `new globalThis.Worker(…)`
alike, and `Bun.spawnSync` written through such an object (`globalThis.Bun.spawnSync = …`), or the
whole `Bun` (`Bun = …`, `globalThis.Bun = …`), stops `Bun.spawnSync(…)` and the `spawnSync` of
`bun`. A local that only shadows a global (`const Worker = Fake`) writes nothing of it, and a
global object the file declares is not the global. No flow is followed: the write counts wherever
it is in the file. Nor does a binding through `require`, or `require.resolve`, count in a file where some
`require` is aliased, passed, shadowed or reached as a member (a `require.resolve(…)` whose argument
is not a single literal, as Stryker's instrumentation writes a mutated one, does not count against
it, nor does a read of `require.main`: a CommonJS main guard, `require.main === module` or
`module === require.main`, or `require.main.filename`, reads the plain `require`'s main module, so
`const { execFileSync } = require("node:child_process")` beside it is read; what is reached through it is
judged on its own, and `require.main.require(…)` is a `require` reached as a member). Only the
reader trusts `require` there (`CallCollector.requireAliased`): for the answer, the file keeps the
unknown and the edges it had, as before hand-offs were read. A missed hand-off leaves the file's mutants as measured, or, when another launch of the file
is read, leaves its test file out of the file's launchers (see
[Files handed to a worker or a child process](#files-handed-to-a-worker-or-a-child-process)).

In a mutated file, Stryker's mutant switches (`stryMutAct_<suffix>("1") ? mutated : (stryCov_<suffix>("1"),
original)`, nested for several mutants) are looked through to the original expression, as is the
counter's group on its own where bun's transpiler moved the switch outward (it rewrites
`require.resolve(c ? a : b)` into `c ? require.resolve(a) : require.resolve(b)`). Only in a file
with Stryker's real instrumentation header, and only its own helpers called with string literals,
are switches looked through. The real header (`instrumentationHeader` in
`src/coverage/import-scan.ts`) is the first `function stryNS_<suffix>` at the top level, followed
token for token by the whole header that `@stryker-mutator/instrumenter` writes for that suffix
(`instrumentationHeaderSource`, a copy of the instrumenter's `instrumentationBabelHeader`), with the
three helpers used nowhere else in the file but as direct calls (a member or a method of that name
declares nothing; another declaration, a parameter, an assignment, an alias or a read of one
disqualifies the file). A look-alike (`function stryMutAct_fake(id){return true} function
stryCov_fake(){} new Worker(stryMutAct_fake('1') ? './a.js' : './b.js')`) yields nothing, and so
does a switch of the real names in a file without the real header. Unit tests feed files
instrumented by the installed instrumenter through the reader and compare their hand-offs with
those of the source, and check that its header is recognised for every loader the scan uses.

A path counts when its real path is a file of E, or another code file of project code (not under
`node_modules`): an entry point outside `mutate`, whose loads the scan follows to the files of E
(below). A path that names package code or a file that is not code is ignored; one that names no
file that exists, or cannot be looked at (one too long for the file system), is an unreadable
launch (above). Nothing about a hand-off is a reason, a failure while reading one is a missed
hand-off, and a hand-off is not who loads a file in a reason's `(from …)`. Hand-offs are taken from
the roots and from the files the static and named edges reach, and then (`loadedHandOffs`, before
the launchers) from the files those load in turn over a static import or a literal `require()` or
`import()` (`testProcessFiles`); a file reached only through a `require.resolve()` gives none. That
second walk runs only when the first found a file of H; an unreadable launch alone (an `exec`, a
`` $`…` `` of bun's shell, with H empty) does not start it: a project without hand-offs reads no
file more than the answer did (measured on bun 1.4.5, on a project whose one test imports a helper
that lazily imports 252 files: the hand-off work takes 0.2 ms, where running the second walk there
took about 51 ms). So a project with no readable launch except in a file reached solely through
such a literal call in a helper gets no H, and NoCoverage for what runs only in the worker or the
child, whatever unreadable launches it has (the remedy: import that file statically, or name the
path in the test file). H is
read after the scan's answer and reasons are settled and printed: the scan follows the static
imports and the hand-offs of each handed file, and its literal `require("…")` and `import("…")`
(the calls its records hold, at any position in the file) that resolve to project code, a file of E
or not (an `entry.cjs` that only requires `./cli.js`), as it follows a static import, adds the
files of E among them to H, and reads nothing in them as a reason. A `require()` or
`import()` with a computed specifier is not followed. A literal `require()` in a file whose
`require` is not the plain one (`require(process.argv[2])` beside `require("./src/lib.cjs")`, or a
CommonJS main guard, `require.main === module`) is followed too: the answer records no edge for it (`CodeFacts.unprovenCalls` keeps its specifier
apart), and H's walks alone resolve it, when they reach the file (`walkEdges`), so the answer's
walks neither see it nor pay for it. Such a file still has something unknown, which widens the
launchers (below). The calls are followed in this walk only, never for the answer or L: a file of H is at most
a whole-suite run for its mutants, so no proof that the call runs is needed. So a project gets the same answer, reasons and sets but H with
its hand-offs as with them held in variables (tested on the issue's, the pool's and a side-effect
shape).

**The mutant ids of H.** For each file of E in H the scan transpiles the file again and reads, from
its tokens, the string literals of the direct calls of the mutant switch (`stryMutAct_<suffix>("1")`,
one argument) and of the coverage counter (`stryCov_<suffix>("1", "2")`) of its real header (above);
a call with any other argument (or an id longer than 32 characters) gives nothing. A file without
the real header (not instrumented, a look-alike, or a file a `Stryker disable all` comment leaves
without a mutant, where the instrumenter writes no header) has none, and nothing in a comment or a
string counts: a comment is not in bun's output, and a string is one token. A unit test instruments
sources with the installed instrumenter and compares the ids read with the mutants it placed (an
ignored mutant is not placed). The transpiler drops a branch whose condition it folds to a
constant, and the ids in it: measured on bun 1.4.5, a branch of `?:`, `&&` or `||` whose test the
instrumenter leaves unmutated and bun folds (a literal such as `0`, `null`, `undefined` or `NaN`,
`typeof require`, `typeof window`, `import.meta.hot`, a function literal). Such a branch is dead
code wherever bun runs the file too, and its lost id only leaves its mutant NoCoverage.

**The launchers of H.** Once H and its ids are settled, the scan names for each file of H the test
files that can start it (`ImportScan.attribute`). The scan's input names which roots are test files
(`tests`: the test files bun runs, without any that is also a preload, compared by real path); the
other roots are preloads, which run for every test file. The scan walks the roots' loading closure
over static, named and possible edges (every load it knows of in the test process, not only the
static imports, so that a test reaching a hand-off through a literal `require()` or `import()` in a
helper counts), reading a file the answer's walks did not read when it must. It takes those edges
as H's walks do (`walkEdges`, with the literal requires of a file whose `require` is not the plain
one), so every file whose hand-offs add to H is in that closure. Every file of that
closure with a hand-off is a site, H's own or not; the roots that reach a site, over those edges
reversed, can start it. A file of the closure with something unknown (a computed `import()`, a file
that cannot be read) can load any file, and a file with an unreadable launch (above) can start any
file, so the roots that reach either can start every site: a test file is then a launcher of every
file of H, and a preload makes every file of H credited to every test as well. A site whose handed
closure holds a file with an unreadable launch (a driver script that starts what its arguments
name), or with anything the answer would take for unknown (a `require` that is not the plain one,
a computed `import()`, a loader, a file that cannot be read: `ImportScan.incomplete`), starts any
file of H too: the roots that can start that site can start every file of H. An incomplete closure
so widens the credit, and never leaves a weaker test, which starts the same file another way, as its
only owner. A
file of H gets as launchers the test files among the roots of every site whose handed closure (as
H's walk follows it: static and handed edges, and literal calls of project code) holds it; when a
root that is not a test file can start one of those sites, it is marked `every` too, which means
every test as well as those launchers (and every test alone when it has no launcher). A site that
only a `require.resolve()` reaches adds launchers to the files of H it starts, never a file to H.
An unusable tsconfig (the transpiled output and the resolution may differ from bun's), a file of
the walk whose hand-offs could not be read, the budget's time running out, or any other failure,
in the attribution or in growing H from the files the test process loads through a literal call,
gives every file of H as far as it was settled no launchers, with the note `hand-offs credited to
every test: <reason>` (no note when H was still empty), and leaves H as it is; so does a total of
more than 100,000 launchers (`MAX_LAUNCHERS`), where the launchers known are dropped with the rest,
since printing them is what the bound is for. A file of H that no site credits (which the shared
edges above should rule out) is printed without launchers, for every test, and the other files keep
theirs. The hand-off line carries each file of H as
`{ file, ids, launchers, every }`, the launchers as ascending indices into the input's `tests`,
the key absent for every test alone, and `every: true` only beside launchers; the runner checks
that they are distinct indices in range, in ascending order, and not an empty list, that `every`
is absent or `true` beside launchers, and reads them back as the test files' paths. A project
without hand-offs does none of the attribution.

**The hand-off work's budget.** All of H's work (reading the hand-offs of the files the answer
reads, the walk over H's closure, reading H's ids, and naming its launchers) has its own budget
inside the helper: 5 s of wall time and 1,000 files visited by the walk, and at most 100,000 ids
in all. Over any of them before H's first walk is settled, or on any error there (a handed file
whose ids cannot be read, say), H is empty, the result notes `hand-offs not read: <reason>` and
gives the reason in `handOffProblem` (see [When H cannot be read](#files-handed-to-a-worker-or-a-child-process));
the answer, its sets, reasons and statistics are those printed before it. Over any of them while H grows
from the files the test process loads through a literal call, or while the launchers are named, H
stays as the first walk settled it (or as grown) and every file of it is credited to every test
(above); while H grows, files of it may be missing, so `handOffProblem` gives the reason then too.
The time is checked before each file of the walk and between the resolutions of a
file's imports; reading hand-offs while the answer is read is timed against the same budget, and
once it is spent no file's hand-offs are read. This repository's whole scan takes about 120 ms over
150 files, of which reading hand-offs takes about 10 ms, and H's walk costs about a millisecond for a
file of ordinary size. The wall time is far above that because it also passes while other processes
hold the CPU, and running out of it costs whole-suite runs. The runner, for its part, gives the hand-off line the budget's wall time and 250 ms of
grace after the answer's line, and then kills the helper and uses the answer without H, so that
not even one file of the closure that is slow to transpile can delay the dry run by more. It takes
the output as soon as the hand-off line's newline is in, without waiting for the pipes to close (a
grandchild of a wrapper script given as `bun.bunPath` can hold them open). It does not signal the
helper then: a wrapper may still have work to do as it exits (removing a lock it took, say), so the
runner clears its timers, drops whatever the process prints later, and unreferences the process and
its streams, so that they hold neither the worker's event loop nor anything else while the process
ends by itself. The kill is kept for the failures: the time limit, the output limit, and a hand-off
line that does not follow in time. A hand-off line without its newline, or one that cannot be used,
gives no H. A
regression test runs the real helper on a project whose only difference from another is a
never-called hand-off to an entry point whose closure is past a small budget, and gets the same
answer, runs and time to the answer. The time of the whole launch, H's work included, counts
towards the timeout correction (see below): it is time the dry run spent.

Limits of the reading, by design (a file whose only launches the reader cannot read gets
NoCoverage, as before hand-offs were read; when another launch of the same file is read, an
unreadable launch credits its tests too, see above): a path held in a `let`, a `var`, a parameter
or anything but a `const` of the same file; an extensionless executable script with a bun shebang (not
a code file); an entry point named through a package `exports`/`imports` map that gives `import`
and `require` different files (the scan follows the one its resolve gives); a child started with an
environment that omits the parent's variables (see below); a scan that is not started (the
command line, the environment or the bunfig can change what it would model) reads no hand-off at
all, which its M-scan line ends by saying (`Files handed to a worker or a child process are not
read.`); a `bun.alwaysImport` that keeps every file of E (`'all'`, or
patterns that match them all) takes the shortcut of step 1, with no scan, so no hand-off is read
and what runs only in a worker or a child is NoCoverage (`legacyReason` in `bun-test-runner.ts`).
Whenever M1 concerns hand-offs (it names handed files, or none
were read), it gives `bun.alwaysImport` as the remedy for a package's loads only, since importing a
file in the test process does not cover what runs in a worker or a child, and says in a sentence of
its own that such a file needs its launch written in a form the scan reads, or `coverageAnalysis:
'off'` (not when a scan that was started did not read them: M-unread, below, covers that); otherwise M1 is that of earlier versions, byte for byte. The static closure of a handed
entry point is resolved with the scan helper's own package conditions, so a child started with
others (`--conditions`, or `node` in place of bun) may load a different conditional target of a
package `exports` map; in the same way a child started with `node` resolves a `require("./x")` as
node does, and the scan as bun does, so an `x.js` beside an `x.ts` may be the file the child loads
where the scan follows the other. A `process.chdir` counts only in the file that holds the launch:
a helper of another file that changes directory around a callback that makes the launch is not
seen, and a relative path is read against the project directory. A project with no readable launch
except in a file reached solely through a literal `import()` or `require()` in a helper gets no H,
whatever unreadable launches it has (see `loadedHandOffs` above). A hand-off nested inside a handed file that itself runs with another `cwd`
is resolved against the project directory, not that `cwd`. A worker or a child started through a package-style specifier (a `#alias` of the
`imports` map, a tsconfig path, a package name) is not read: only a path is; write the path. A launcher
taken out of the global `Bun` object by destructuring or assignment (`const { spawnSync } = Bun`,
`const start = globalThis.Bun.spawnSync`), or taken from `await import("node:child_process")`, is not
recognised: a launch written through it is not read, and it does not count as an unreadable launch
either (a plain `const start = Bun.spawnSync`, without `globalThis`, is an unreadable launch instead: see
"A launcher that escapes a direct call", above), so when another test starts the same file with a spelling
the reader reads, only that other test is credited, and a mutant that only the first test would kill is
Survived. Write `Bun.spawnSync(…)` directly, or import the function statically
(`import { spawnSync } from "bun"`, `import { execFileSync } from "node:child_process"`). The runs of
handed mutants have no check for unexpected loads (the witness, see below), so a suite whose
behaviour differs between the dry run and later runs for its own reasons (a cache left in the
sandbox, say, that makes a later run skip the child and load the code in the test process) goes
undetected for those mutants.

The M-scan line names the files handed to a worker or a child process as a set of its own (`<n>
handed to a worker or a child process [<files>]`, between the named files and those of
`bun.alwaysImport`) only when there are some or a note of the hand-off work says something of them
(`hand-offs read in …`, `hand-offs not read: …`); a project without hand-offs gets the line of
earlier versions, byte for byte.

#### Files handed to a worker or a child process

A file of H is never imported in the test process because it is handed: running a worker or a
child script there would run its top-level code in the wrong process (a side effect such as setting
a global changes what the tests reach). Instead, at publication, after every check of the published
run has passed (the rules, the completeness gate, the timeout correction, the reached-ids
comparison), the runner credits every mutant id the scan read in each file of H (see
[The mutant ids of H](#which-mutated-files-are-imported-first)), whether or not the run also loaded
the file in the test process (`src/coverage/handed-coverage.ts`):

- **To the tests that start it**, when the scan named its launchers and the results tell the tests
  of at least one of them: each test that ran (not a skipped one) of each launcher whose tests are
  known gets one hit of the id in its per-test entry, beside what it measured (a measured count is
  never lowered). A test belongs to the file its `fileName` names, resolved against the project
  directory: the file bun ran it in, which the coverage preload takes from `Bun.main` for each test
  that starts (with and without `--isolate`; a nested `describe` or an `.each` name changes nothing
  of it).
- **To every test**, as one hit in `mutantCoverage.static`: Stryker then runs every test for it.
  With Stryker's `ignoreStatic` (the runner reads it from the Stryker options it is given), which
  runs only the per-test entries of a static mutant, also as one hit in the per-test entry of each
  test of the dry run that ran (not a skipped one), beside what it measured (a measured count is
  never lowered), so that Stryker runs every test there too, never only a weaker test that reached
  it in the test process. Without `ignoreStatic` those entries would change nothing, so none is
  added. This applies beside the launchers' tests when the scan marks it `every` (a
  root that is not a test file can start it too) or the mapping cannot be trusted in full (a test
  that ran names no file, from bun's console or an inspector id that no event described, or a file
  that is not among the scan's tests, whose hand-offs the scan did not read; or one of the launchers
  has no test that ran); alone when the scan named no launcher (only a root that is not a test file
  is known to start it, the attribution failed, the launchers numbered more than `MAX_LAUNCHERS`, or
  no site credited the file), and when no launcher's test is known. With `coverageAnalysis: 'all'`
  (every reached mutant runs every test there, and Stryker rejects `ignoreStatic`) every file is
  credited to every test, as the `static` hit alone.

**When H cannot be read** by a scan that was started (its own limits, the helper's time limit, or any
failure), an empty H says nothing, and NoCoverage would claim that no test reaches a file the runner
knows nothing about; the same goes for a file missing from an H that was cut short while it grew.
Before the run that publishes, the runner then adds to what was found of H every other file of E that
this run does not import (no test was seen to load it), with the ids read from its instrumented
text (`unreadHandOffs`, `unreadHandedFiles`), and credits each to every test. The read is of
text, not tokens, since the runner may run under Node: an id too many only runs a mutant against more
tests than it needs. The runs of those mutants have no witness and no hit limit, like those of H. One
warning (M-unread, `handOffProblemMessage`) gives the reason and names the files. A file of L that a
worker or a child runs too gets no credit for that: crediting L would run every mutant against every
test. A scan that was not started changes nothing here, since a setting causes that, not a limit.

An id already measured as static keeps its measured count either way (no hit in `static` is
added or lowered), and still gets the per-test hits of its launchers' tests, and, with
`ignoreStatic`, of every test: Stryker runs only those entries of a static mutant, so a mutant at
load of a file a weak test imports, which a strong test runs in a child, is run against the strong
test rather than Ignored. With `ignoreStatic`, the cost is a per-test entry for each test and each
id credited to every test, in the result handed to Stryker and in Stryker's own map of tests by
mutant (3,000 tests and 5,000 ids took 508 ms and 132 MB of JSON). It is bounded by
`EVERY_TEST_ENTRY_LIMIT` (`coverage/handed-coverage.ts`, 5,000,000 entries): past it, those ids
are reported as static alone, the launchers' tests keep their entries, and one warning names how
many mutants that leaves to Stryker's `ignoreStatic` filter (Ignored, or run against only the
tests known to start or reach them), with the remedy: run without `ignoreStatic`, or write the
worker's or the child's path out in the test file that starts it. When the scan read H, the parent reads no handed file: it
may run under Node, without bun's transpiler, and the helper already tokenises exactly these files.
The ids and the tests are taken one by one, so that no number of them overflows a call's arguments,
and before the registry is written: the files of H that hold an id are stored with the campaign
(`handed`, beside the watch list, in the registry that is renamed into place; a list of distinct
absolute paths, which may name a file that is not watched), and nothing after the write depends on
how many ids there are. A file that holds no id adds nothing and is said at debug, with how many
ids were credited each way. With `'off'` there is no coverage to add to (Stryker runs every test
anyway). The warning that no mutant is covered by any test is not given when H holds an id: a
coverage that covers nothing measures no id as static, so publication credits that id; any other
launch warns as earlier versions did.

What Stryker does with them (`@stryker-mutator/core`, `mutants/mutant-test-planner.js` and
`mutants/test-coverage.js`): a mutant with per-test entries and no `static` count runs the tests of
those entries, as any mutant the tests reach in the test process; the runner turns their ids into
the test files to hand bun and a `--test-name-pattern` (see [Mutant runs](#mutant-runs)). A mutant
with a `static` count above 0 is static, so it gets a run plan with the whole suite: with
Stryker's `testFiles` set, the project's test files as `testFilter` and `mutantActivation:
'runtime'`, else no filter and `mutantActivation: 'static'` (the runner sets the environment
variable either way); with `ignoreStatic` it is Ignored (`Static mutant (and "ignoreStatic" was
enabled)`), or, when it has per-test entries too, runs only those. Its hit limit is 100 × the hits
Stryker sums, a count that measured nothing of the worker or the child; the runner does not apply
it in such a run (below), and the run's timeout still does. With `incremental`, Stryker's differ
reuses the result an earlier run saved for such a mutant (NoCoverage from a version that did not
credit it, or Survived) unless it sees a change in the mutant or in a test it records as covering
it (the tests of its per-test entries: by default the launchers' tests and those that reached it in
the test process, since the every-test credit is then the `static` hit alone, which names no test,
so a change in another test goes unseen; with `ignoreStatic`, every test that ran too; with
`coverageAnalysis: 'all'`, none): M1 says so when it names handed files, and advises
`--force` after upgrading and whenever the tests that drive the worker or the child change. In the mutant run the
instrumentation header of the worker or the child takes the active mutant from
`process.env.__STRYKER_ACTIVE_MUTANT__`, which the runner sets in the environment it starts `bun
test` with (measured on bun 1.4.5): a bun `Worker` and a child of `Bun.spawn` without `env` get the
environment the test process started with, not changes made to `process.env` since; a `Worker` of
`node:worker_threads` and a child of `node:child_process` get `process.env` as it is when they
start. A child given an `env` of its own without that variable runs the original code, and its
mutants survive. `tests/00-integration/worker-child-integration.test.ts` kills, through a worker
and a child, mutants at load and in a message handler, in the pool shape and through an entry point
outside `mutate`; a file that a weak unit test imports and a strong CLI test runs in a child, covered
by exactly the unit test and the tests of the CLI test's file; a file that one of three test files
starts, whose mutant's run executes that file's tests alone, with and without `--isolate`; and a
file a preload starts, credited to every test, and killed with `ignoreStatic`'s filter too. The registry's per-file coverage gets nothing from
the credit: it records what the tests reached in the test process, so a static one's full-suite
runs put a test file named after the source file first, and otherwise keep cheapest first (see
[Mutant runs](#mutant-runs)).

Such a file stays on the watch list when the run did not load it, but a mutant run of one of its own
mutants, however publication credited it, has neither the witness nor a hit limit: the runner passes
that child no watch list and no hit limit (every other mutant run is as before, its own file and the
other watched files guarded). Its mutant may first run
in the worker or the child, and what the tests then load and execute in the test process follows
from it: a fallback that, when the worker's reply is wrong, imports a support file and the handed
file and calls its code. The witness looks at the module cache when the mutant first executes in
the test process, which here is after that fallback's loads, and would take them for loads the dry
run missed; the hit limit, 100 × hits that measured nothing of the worker or the child, would score a
fallback that calls the mutated code more than 100 times as a Timeout. The worker decides by
Stryker's `sandboxFileName` of the active mutant, against the campaign's `handed` in the registry.
`tests/00-integration/worker-child-integration.test.ts` has both cases (a watched support file
loaded by the fallback, and 150 calls under a planner-style hit limit of 100) Killed by their test,
and the first also with `coverageAnalysis: 'off'`.

A file of H that the tests also load in the test process (on L, or seen loading) keeps its measured
coverage, and its mutants get the credit beside it, so that one that runs only in the worker or the
child is no longer NoCoverage and the tests that start the worker or the child run for each one. A
file wrongly taken for a handed one costs runs of the tests credited for its mutants, which then
show as Survived where they showed NoCoverage, and their own runs have neither the witness nor a hit
limit: H changes neither L, nor the scan's answer, nor the number of runs, nor W, nor any check of
the dry run.

The launchers follow the loads the scan knows. A test file that can reach an unreadable launch (a
script held in a `let` or computed, a path that names no file, a command it cannot read, a worker
with `preload`, a `fork` with `execArgv`, a command line run through a shell, a launcher passed on
as in `promisify(execFile)`), or that
starts a file whose handed closure has one or has something unknown, is a launcher of every file of H, so its tests run for
the mutants of a file that another test file's launch names: a mutant that only they kill is Killed
(`tests/00-integration/worker-child-integration.test.ts` has that case). When a preload can reach
one, the files of H are credited to every test, with `ignoreStatic` per test too, so that it still runs every
test (the integration test has that case too, and one of an unmutated `entry.cjs` that requires the
CLI, one of a CommonJS entry point with a main guard beside a weaker test that starts its library
another way, one of a mutant at load of a file a weak test imports, run with `ignoreStatic`'s
filter by the strong test that starts it in a child, and one of a test file whose `require` is not
the plain one and which reaches a launch only through its literal `require()`, beside a weak test
that imports a file another test starts in a child, killed with `ignoreStatic`'s filter, and one of
a CLI with a main guard that a test requires, which starts a child through
`const { execFileSync } = require("node:child_process")`, beside a weaker test that requires the library). A command written as a bare name (`['git', 'status']`) makes no test file a launcher. What the
reader does not recognise as a launch at all (a launcher the file replaces or declares itself, or
one reached through code its file does not load, such as a function another file put on
`globalThis`) does not count: a mutant that only such a test kills is Survived.

What a `static` answer establishes: no statement of the recognised subset, in project code the
roots can reach, can load a file of E outside L. It says nothing of package code, which is assumed
not to load a mutated file of the project that the project's own code never imports. When a
package does load one and still does with L imported first, the sensors see it (M-miss). When
importing L first suppresses that load, nothing in the dry run sees it; the witness (see
[The witness in mutant runs](#the-witness-in-mutant-runs)) stops the campaign if a mutant run
shows it, and `bun.importDiscovery: 'run'` avoids the case.

**The load sensors** are installed in the published run when L is shorter than E, and in
discovery (`src/coverage/load-sensors.ts`):

- **The header sensor**: an accessor on `globalThis.__stryker__`, which Stryker's instrumentation
  header reads once per evaluation of an instrumented file, before its first statement. A short
  stack (8 frames) names the file; a `file:` URL is converted, a query is dropped after the last
  `/`, and the path is matched to E by its string and by its real path, so two strings of E with one
  real path are both marked. It also says whether a test was running.
- **The cache sensor**: `file in require.cache` for each unseen file of E, under its string and its
  real path, when the sensors are installed, after the import loop and at the end of the run. It
  sees files without a header. The cache's keys are never listed: on bun 1.4.0 that costs about
  60 ms for 7,700 keys.

A header event whose file cannot be read, an accessor that is not the runner's at the end, or a
sensor that cannot be installed makes the run's observations untrustworthy (M-refuse). What the
sensors cannot see: a file without a header (no mutants) that is loaded and gone before the end of
the run, never finishes loading, or is cached only under another spelling; a file loaded and
discarded by a project preload before the sensors exist; a file executed only in a worker or a child
process (the scan's hand-offs credit one started with a literal path to the tests that start it: see
[Files handed to a worker or a child process](#files-handed-to-a-worker-or-a-child-process)); a
file first loaded by an `afterAll` hook of a project preload that bun runs after the
runner's own final `afterAll`, which writes the run's record. Nothing of the runner runs in the
child after that hook (under `bun test` neither an `exit` nor a `beforeExit` listener runs:
measured on bun 1.4.5), so such a
load is in no record: the file is not imported before the tests and its mutants get no coverage
from the dry run. It is on the mutant runs' watch list, but the witness looks only at the moment a
scheduled mutant first executes, which is normally before that hook, so it does not see the load
either, and nothing warns. The remedy is `bun.alwaysImport` for that file.

**The records.** Each run with sensors writes one JSON record, in its final `afterAll`, to a fresh
path in the run's private directory, which the runner reads and removes: the files seen (by which
sensor, before or after the end of the import loop, in which test), the imports that threw, and any
sensor problem. Discovery's record also carries `complete`, the number of test attempts started, the
mutant ids reached, and a nonce the runner generated for that launch, which the preload removes from
the environment before any test file loads.

**Discovery** runs the published run's `bun test` command line, bunfig and preloads without the
inspector and the sync server, with nothing imported first and the sensors on, bounded by
`bun.timeout`. It is accepted only when every one of these holds: exit code 0; not killed (time
limit, signal, `bun.maxChildRss`); bun printed its summary; the summary counts no failing test and
no error outside a test; the record exists, parses, says `complete`, has the expected shape and
carries this launch's nonce; and at least as many test attempts started as passed. A test that calls
`process.exit(0)` gives exit code 0 with no summary and no record, so it is rejected twice over.
Otherwise the dry run is an Error naming every reason, with bun's own output (M-P1). Discovery
publishes nothing: no test, status, timing or coverage of it reaches Stryker.

**Rules for the run that publishes after discovery**, in this order:

1. The sensors cannot be trusted: Error (M-refuse).
2. A file of E outside L that a file of L imported during the import loop: warned (M-G3a), and
   published, since it ran before the tests as in earlier versions. One first seen after the loop:
   Error (M-G3b), since its coverage would be credited to whichever test loaded it. L is never
   enlarged from the published run.
3. The run failed: its own result is returned, with an error line naming the imports first and those
   that threw (M-P2).
4. When L is shorter than E, a mutant id discovery reached that has no hit in the published run is
   an Error (M-lost): module-level code depends on a file left out, or the tests do not repeat.
5. Otherwise it publishes.

Nothing is persisted before a published run passes every rule. The registry then starts the
campaign (see [The witness in mutant runs](#the-witness-in-mutant-runs)).

**The timeout correction.** Stryker sizes each mutant's timeout from the dry run's overhead, which
the scan, a discarded run and discovery would lengthen. The registry stores `min(d, h)`: `d` is the
time spent on those, and `h` is the time spent inside the dry run less the published tests' own
durations. Each mutant run subtracts it from Stryker's timeout once, before the runner's own
margin (see [Timeouts](#timeouts)).

**Facts relied on**, measured on bun 1.4.0 and 1.4.4:

- The header sensor fires once per evaluation of an instrumented file, before its first statement,
  also for a file that throws, is evicted, is loaded by `require`, under a query string or through a
  symbolic link. The sensors do not change coverage. Their cost is about 0.5 ms per dry run.
- `file in require.cache` works for ES modules and CommonJS, with absolute keys equal to the list's
  strings; a direct lookup costs nothing measurable.
- A test file's own `afterEach` runs before the runner's. `delete require.cache[k]` evicts ES modules
  too.
- A failed `import()` is cached for CommonJS too: a later `require` of the same file throws the same
  error without evaluating it again. Importing a `.cjs` or `.cts` file with `import()` before the
  tests makes a later `require()` of it a cache hit, one instance (`.cts` measured on bun 1.4.5).
- A plain run (no `--inspect`, no sync server) loads the same files and gives byte-identical raw
  coverage as an inspected one, in about 95% of its time.

### The start handshake

The coverage preload starts no test until the runner sends `ready` over the sync socket, and the
runner sends it only once its inspector is connected, `TestReporter.enable` has been answered, and
its drain handler is registered, so every test event from then on is observed. The preload waits
for `ready` with no deadline of its own, however slow the machine; the runner's side is bounded
instead. Waiting for bun's inspector URL, connecting the inspector, and `TestReporter.enable` are
each bounded by `bun.inspectorTimeout`. When one of them fails, the dry run fails at once and the
child is stopped: killed, or, when the runner still wants its output for the error message, told
to exit by closing the sync socket. If the sync socket fails or closes before `ready`, the preload
exits without running a test and the dry run fails with a message saying so. The inspector-URL
wait is event-driven: it ends the moment bun prints the URL, the child exits, or
`bun.inspectorTimeout` passes.

### The drain handshake

When the tests are done, the child does not exit straight away. Its final `afterAll` writes the
coverage file, then sends `drain-request <n>` on the sync socket, `<n>` being the number of times
the coverage preload's `beforeEach` ran (once per test attempt, retries included; an earlier
project preload's `beforeEach` that throws can make it smaller, on a run that is failing anyway),
and waits for `drained`. That `afterAll` has a timeout of its own, 60 s, above the child's 40 s
fallback for the wait, so neither bun's default per-test timeout nor `--timeout` can fail the hook
while the runner is still answering (under `--isolate`, bun would then start the next test file
during the wait); no timeout of the project's tests or hooks changes. The runner answers once it
has proof that it has received and processed every inspector event the child sent before asking,
or once its wait gives up (below). Without this, a runner that fell behind on a busy machine would
lose whatever it had not processed when the child exited. Requests are served one at a time, in
arrival order; one that arrives before the runner's drain handler is registered is queued and
served once the handler is in place, and a repeat from a child whose request is still waiting is
answered with it. A queued request whose child disconnects, or that is still queued when the sync
server closes, is dropped unserved, and the launch is then not proven. Both proofs rest on the
events arriving, in order, on one inspector connection:

- **The first request of a launch**: a `TestReporter.enable` round trip. Its reply comes after
  every event bun sent before it. Without `--isolate` this is the only request.
- **Each later request**: one per test file under `--isolate`, where bun evaluates the preload
  again for each file. Once the first file's global object has been replaced, bun answers no
  inspector command at all (measured on bun 1.4.0 to 1.4.6), while it still sends the test
  events, so a round trip there could only wait out the silence bound below. The runner proves
  these requests from the events instead. The counts of all requests so far add up to the test
  start events the launch has sent (the next file's tests do not start until this request is
  answered). The request is proven when the start events received reach that sum, no started
  test is still waiting for its end event, and at least one test was found since the previous
  request settled and every test found since then has its end event. Within a file bun sends
  every `TestReporter.found` event before the first start or end event, and every test that is
  not filtered out by `.only` ends with an end event (skipped, pending and filtered-by-name tests
  get one with no start). So once one of the file's end events is in, all of its found events
  are, and once all of its tests have ended, the file's last event, and everything before it,
  has arrived. That holds only while every earlier request of the launch was proven: after one
  that was not, a late event of an earlier file could stand in for one of this file's. So once a
  request of a launch settles without proof (or one is dropped unserved), every later request of
  that launch waits for the silence bound below, and the launch is reported as not proven. The
  completeness gate's exact comparison of coverage keys with start events (one each per
  `beforeEach`) fails any run whose counts would not match.

The runner's wait is progress-based: it keeps waiting while the inspector connection is still
receiving frames of any kind, and gives up only after 4 s of complete silence, or at an absolute
ceiling of 30 s. Either way it then sends `drained` at once, so the child is released rather than
left to time out. A wait on the events also ends at once if the inspector connection closes.
Under `--isolate`, a file waits for the silence bound when it can never meet the proof (a test
file with no tests, or one with a test that is found and then neither run nor skipped: left out
by `.only`, or under a failed `beforeAll`), and so does every file after it in the same launch.
The child's own fallback (40 s, above the runner's ceiling) only matters when the sync channel
itself is dead. After the child exits, the runner gives the inspector socket up to 1 s to finish
closing before it reads the collected data. These bounds are fixed; there are no options for
them.

What a wait that gives up does not prove is that every inspector frame arrived. The dry run does
not need that, and does not promise it: it is refused whenever a test result or a test's coverage
could be missing or credited to the wrong test, which is what the completeness gate below checks
against bun's summary and the preload's coverage keys. A lost end event of a test that ran is
caught there (the test started and has no result), and so is a lost start or a test missing from
the events. Frames whose loss changes nothing Stryker is given are not: a `TestReporter.found`
event of a test that never ran and never reported a result (left out by `.only`, say) can be lost
after a wait that gave up, and the dry run is still accepted, with the one abnormal-drain warning
(see [Inspector diagnostics](#inspector-diagnostics)).

Mutant runs are not held open this way: they run small, filtered subsets, and the completeness
gate does not apply to them.

### The completeness gate

A dry run produces three records of the same run: bun's console summary, the inspector's
`TestReporter` events, and the coverage preload's per-test keys (one each time a test starts).
Before reporting the dry run Complete, the runner compares them **exactly**, with no absolute or
percentage slack, because a single lost event is enough to credit coverage to the wrong test or
drop it, and Stryker would then score those mutants wrongly without saying so. Any unexplained
difference fails the dry run with `stryker-bun-runner: dry run data-completeness check failed — `
followed by every problem found, joined by `; `. The test registry is not persisted, so other
workers cannot load a corrupted one. The gate only runs when no test failed; a dry run with
failing tests is reported as such, and Stryker stops on it. With `coverageAnalysis: 'off'` the
per-test keys carry no hits, and are compared all the same.

What the gate guarantees is that the dry run is refused when any test result or any test's
coverage could be missing or misattributed. It does not promise that every inspector frame
arrived: a lost `TestReporter.found` event of a test that never ran and never reported a result
leaves nothing that Stryker is given missing, and is not refused (see
[The drain handshake](#the-drain-handshake)).

| Problem in the message | What was lost | Likely cause |
|---|---|---|
| `bun's summary counts <N> <passing, skipped or todo> test(s), but the Bun inspector reported <M>` | test events: some tests bun ran never reached the runner, or two were merged | inspector events lost between bun and the runner, or bun reused a test id |
| `<N> test(s) started but never reported a result` | `TestReporter.end` events | the same |
| `<N> test(s) reported a pass or fail result without a TestReporter.start event` | `TestReporter.start` events, so those tests' coverage cannot be paired with them | the same |
| `the coverage preload recorded <N> per-test coverage key(s), one per test run (retries included), but the Bun inspector reported <M> test start(s)` | the pairing of coverage with tests | a lost start event, or a coverage key recorded by something other than the preload |
| `<N> of <M> per-test coverage key(s) matched no test the inspector reported` | that coverage | the same, or a whole test file missing from the inspector stream |
| `coverage was recorded under <N> test id(s) that this dry run does not report as tests` | coverage Stryker would ignore | a naming disagreement inside the runner: please report it |
| `<N> TestReporter.found event(s) reused a test id already seen` | a test merged into another under one id | Bun's `TestReporter` id collision |
| `<N> test(s) or describe block(s) name a parent describe block whose TestReporter.found event never arrived` | the describe path of those tests' names, which mutant runs need to select them | a lost `TestReporter.found` event |
| `bun's console summary reported <N> failing test(s), but none of them could be attributed to an individual test`, or, when bun counted errors and no failure, `bun's console summary reported <N> error(s) raised outside any test` | every failure in the run | an error raised outside any test, which the message shows as bun's `Unhandled error between tests` blocks, first block first, with the file and eager module a stack frame points at when there is one; or, when stderr holds no such block, a test file that fails to load, such as an unresolvable import (the message then includes the end of stderr). The blocks are bounded as a safety net: at most 20 blocks and 16000 characters in all. When that forces text out, source-snippet lines (each cut to 300 characters) go first, then later blocks the message does not refer to, last first, then the end of each remaining block, always with a note of what was left out; error and stack-frame lines are never cut otherwise |
| `bun printed no test summary (no ' N pass' or ' N fail' lines): the test process most likely exited before it finished` | every test after the point where the process left, and their coverage; when this applies it is the only problem listed | a test or hook called `process.exit`, or the process crashed |
| `<N> test(s) ended with a status this runner does not recognise` | those tests' results | a Bun release whose inspector protocol reports a status this runner does not know: please report it |

The message is bounded (at most 20 error blocks and 16000 characters), so a user who needs
everything bun printed names a file in the `bun.dryRunOutputFile` option. Without it nothing is
written, and the message ends with a line of its own saying which option to set. With it, whatever
reason fails the dry run, the runner writes the bun child's complete stdout and stderr to exactly
that path and ends the message with `Full output of the bun test process was saved to <absolute
path>.` (the path with any control characters written out). If the file cannot be written, that
line says so and why, in one line; the completeness error itself is never changed, and nothing the
save does can throw into the gate. Nothing is written for a dry run that does not fail the
completeness gate.

The file is the user's choice, so there is no directory, naming or cleanup scheme. Each failure
replaces it atomically: the text goes to a new file in the same directory (created exclusively,
mode 0600, under a random name), which is then renamed over the target. So an existing file is
never truncated in place (a hard link to it keeps the old content), a write that fails leaves the
previous log as it was, saves at once each leave one complete log (the last rename wins, with
several workers or runs on one path), and the result has mode 0600 whatever the mode of the file it
replaces. Missing parent directories are created and a symbolic link in a parent directory is
followed; a symbolic link, a directory or another non-regular file at the final path component is
refused, not replaced. The only file the runner ever removes is its own temporary file. The save
gets 5 seconds: it is awaited before the error is returned, and a slow file system must not push
the dry run past Stryker's timeout (turning the error into a Timeout), so after 5 seconds the last
line says saving took too long, the error goes out, and the abandoned save removes its temporary
file instead of replacing the target when it finishes.

A relative path resolves against the directory Stryker was started in, never the sandbox, which
is deleted when the run ends: Stryker offers a plugin no option for that directory, so the plugin
records its working directory in an environment variable when it is loaded. In any process that is
not a Stryker worker (one without `STRYKER_MUTATOR_WORKER`, which Stryker sets in each worker it
forks) that replaces whatever value was there, so a stale one left in the user's shell decides
nothing. A worker (which inherits the main process's record) keeps an inherited absolute value, and
otherwise records its own directory when it loads the plugin (Stryker's worker loads the plugins
before it changes into the sandbox). The bun children the runner spawns do not get the record, so a
run nested in one records its own. `inPlace` changes nothing, since the working directory is then
the project.

The file starts with a header (what it is, the time, Bun's version, the working directory the child
was spawned in, the Bun command line, how the process ended, whether the capture was complete),
then holds stdout and stderr, each under its own heading. Removed from it: ANSI colour codes, the
paths of inspector `ws://` addresses, the fragment of `debug.bun.sh` links and the run's sync token;
the same removal applies to everything the message shows of stderr, and to the header. Nothing else
is removed: whatever the tests or the command line print, credentials included, is saved as
printed, so check the file before sharing it or collecting it in CI. Each stream is kept whole up to
16 Mi (16 777 216) characters; a longer one keeps its first and last halves, with a marker where the
middle was cut and a line in the header saying so. When the runner stopped reading before the
child's output closed (a process the child started held it open), the header says the capture is
incomplete instead of saying the output was saved in full.

When the inspector socket also closed before the runner expected it, the message adds that as
context; on its own that is routine and never fails a dry run. If a cause is in your suite, fix
it there; otherwise re-run, since a loss caused by load on the machine does not recur. If it does
recur, please open an issue with the message, your Bun version and a debug log
(`logLevel: 'debug'`).

Each comparison accounts exactly for what makes the records differ on healthy runs, as observed
with Bun 1.3.7, 1.3.14 and 1.4.2:

- skipped and todo tests (`test.skip`, `skipIf`, `if(false)`, `describe.skip`, `test.todo`) get an
  end event but are never started and record no coverage key, and bun counts them on their own
  summary lines, so counts are compared per status;
- a todo test that `bun test --todo` runs is started and records a key;
- a retried test (`{ retry: N }`) is started, and records a key, once per attempt but is counted
  once, so keys are compared with starts and statuses with distinct tests (its attempts' coverage
  is merged into its one result);
- tests that `.only` filters out are reported as found but never started or counted;
- `test.each` and `describe.each` rows, duplicate titles, `test.failing`, `test.concurrent`, tests
  defined in a shared helper module, `--randomize`, `--isolate`, `--dots`, `--only-failures`,
  `--reporter=junit` and `FORCE_COLOR` (whose colour codes are stripped before the summary is read)
  all complete normally.

The runner reads the counts only from bun's own summary block (the lines from ` N pass` to
`Ran N tests across N files`), so a test that logs a line that looks like a summary line, such as
` 3 skip` or `Ran 9 tests`, cannot change them. A test that exceeds its timeout ends with the
inspector status `timeout`, which bun counts as a failure, and the dry run reports it as a failed
test. Coverage recorded while no test is running (module load, `beforeAll`, or between tests) goes
to Stryker's static coverage, which runs every test for that mutant, so it is never lost.

### Coverage checks

Without coverage data from the dry run, Stryker runs the full test suite for every mutant, which
can turn minutes into hours, and it does not say why. So the runner checks what it collected:

- **No coverage data** (the file the preload writes at the end of every dry run was missing,
  unreadable or empty): with `coverageAnalysis: 'perTest'` or `'all'` this fails the dry run (with
  `'all'`, Stryker would otherwise plan the mutants as for `'off'`), and the message names `'off'` as
  the way to run without coverage; a present but empty coverage is not missing. With `'off'` the
  file holds only the test keys, and a missing one is a warning (see
  [coverageAnalysis](#coverageanalysis)); the other checks do not apply. Likely causes: the coverage preload never ran
  (something in `[test].preload` or `bun.bunArgs` replaces or bypasses it), the temporary
  directory is not writable, or the child exited before its final `afterAll` (a test calls
  `process.exit`). A dry run with failing tests skips this check.
- **Coverage that covers no mutant**: every mutant would be NoCoverage, so the runner warns,
  naming your `mutate` globs.
- **The preload's own `[Stryker Coverage] ...` diagnostics** (for example a failed coverage write)
  are surfaced at warn, since bun's stderr is otherwise not shown for a passing dry run.

### Coverage bleed

During the dry run the preload notices mutant coverage recorded in the gap between one test's
`afterEach` and the next test's `beforeEach` in the same file, while no test is running, and the
runner warns: `mutant coverage was recorded between tests, after '<testName>' completed`. The
likely cause is a fire-and-forget promise chain (or other async work) started by that test and
still running after it ended. A same-file `beforeAll` or fixture running in that gap looks the
same and triggers it too, so check for one before assuming a leak. The warning never changes a
result; the fix, when it is a real leak, is to `await` the work before the test ends. At most 25
are logged, then `...and <N> more coverage-bleed warning(s) suppressed`. Only `coverageAnalysis:
'perTest'` gives it: with `'all'` and `'off'` Stryker gets no per-test attribution for it to be
wrong about.

### Inspector diagnostics

A healthy dry run is quiet about the handshakes at warn. The detail is at debug
(`Drain-request received`, `Drain handler settled via ...`, `Post-drain inspector snapshot`,
`Post-drain inspector close/collision diagnostics`, and under `--isolate` a `Drain-request <n> of
this launch` line for each request after the first): how each drain request settled (`ack` for
the round trip, `events` for the proof from the test events, or `silence`, `ceiling`,
`send-rejected` or `closed`), with a count per way for a launch that made several, the event
counts seen during the wait, any gaps in bun's test ids, the WebSocket close code, reason and
timing, and raw versus unique `TestReporter.found` counts.

At warn, the dry run logs one `Inspector data looks abnormal after the dry run:` line, only when
a drain request did not settle via `ack` or `events` (or none was made, or one was dropped
unserved), gaps in the found ids
remain, or a found id was reused (the Bun `TestReporter` id-collision bug, in which two interleaved
id sequences merge two tests under one id; on an otherwise passing run the completeness gate also
fails it). The
WebSocket close code is not a condition: bun closes the inspector socket with code 1006 (`wasClean`
false, reason `Connection ended`) a few milliseconds after the drain acknowledgment on every
healthy run. A close with reason `ERR_WEBSOCKET_TIMEOUT` mid-run, on a roughly 252-second cadence,
points at a separate Bun bug where `idleTimeout: 0` websockets are closed on a ping cycle.

`Inspector request unanswered after <N>ms even though other frames are still arriving` (warn)
fires when an inspector request goes unanswered for 2 seconds while other frames keep arriving: a
protocol-level stall, distinct from total silence.

## Log output

### Start and end summaries

Each Stryker worker logs a start line at `debug` and an end line at `info`, and nothing else at info for individual mutants:

- **Start**, at `debug` (shown with `--logLevel debug`), once per runner at the end of `init()`.
  It is not `info` because every worker process logs its own copy, which at high concurrency looks
  like many dry runs; the dry run itself happens once, on one worker:
  `Bun test runner started: bun <version> at <bunPath>; <N> test file(s) from <source>; sanitized bunfig <path>[; bail on|off]`.
  `<source>` is `auto-discovery` or `bun.testFiles`; Stryker's `testFiles` option only arrives with
  the dry run, which names its source in the debug log. When discovery finds no files the line says
  `no test files found by the runner, bun will discover them itself`. The `bail` part appears when
  Stryker passes `disableBail`: `bail off` if it is set, `bail on` if not.
- **End**, at `dispose()`, for a worker that ran at least one mutant:
  `Mutant runs on this worker: <N> (killed <K>, survived <S>, timeout <T>, error <E>); full-suite fallbacks: <F>`.

### Repeated warnings are aggregated

A per-mutant warning can repeat for thousands of mutants. Each kind is logged in full at warn the
first time it occurs in a worker, so the strings to grep for still appear. Later occurrences go to
debug with the same text, and at `dispose()` the runner adds one summary warn per kind that
affected more than one mutant:

```text
<kind>: <N> mutants affected (first: <id>, <id>, … up to 5 ids); see debug log for details
```

| Kind (as the summary names it) | First warn |
|---|---|
| `--test-name-pattern matched 0 tests (retried with the full suite)` | `Mutant <id>: --test-name-pattern matched 0 tests — ... retrying once with the full suite` |
| `fewer tests ran than --test-name-pattern selects (retried with the full suite)` | `Mutant <id>: fewer tests ran than --test-name-pattern selects — ... retrying once with the full suite` |
| `--test-name-pattern matched 0 tests with no covering tests left to retry` | `Mutant <id>: --test-name-pattern matched 0 tests with no covering tests left to retry — not a kill` |
| `no exact-name registry available (lossy covering-test patterns)` | `Mutant <id>: no exact-name registry available — ...` |
| `testFilter ids missing from exact-name registry (lossy fallback)` | `Mutant <id>: <N> of <M> testFilter ids missing from exact-name registry ...` |
| `bun test terminated by a signal, scoring as Error rather than Killed` | `Mutant <id>: bun test terminated by <SIGNAL> ... — scoring as Error rather than Killed` |
| `could not start bun test, scoring as Error rather than Killed` | `Mutant <id>: could not start bun test: <error> — scoring as Error rather than Killed` |
| `bun test exited non-zero with no failing test and no fail/error count, scoring as Error rather than Killed` | `Mutant <id>: bun test exited with code <N> but reported no failing test and no fail/error count — scoring as Error rather than Killed` |
| `bun test exited 0 before printing its summary, scoring as Error rather than Survived` | `Mutant <id>: bun exited 0 before running every selected test: ... — scoring as Error rather than Survived` |
| `inconclusive timeout, scoring as Error rather than Timeout` | `Mutant <id>: inconclusive timeout, scoring as Error rather than Timeout` |
| `failed test names could not be resolved to dry-run test ids` | `Mutant <id>: <N> failed test name(s) could not be resolved to dry-run test ids ...` |
| `no killing test identifiable, emitting empty killedBy` | `Mutant <id>: no killing test identifiable — emitting empty killedBy (<reason>)` |
| `bun test child exceeded maxChildRss, reporting a timeout` | `bun test child exceeded maxChildRss (<N> bytes observed) during mutant run <id>` |
| `dryRun registry file has an unexpected version (skipped)`, `dryRun registry file is malformed (treated as absent)`, `failed to load the dryRun registry file` | a worker that never ran the dry run could not use the shared registry; it retries on every mutant |

The signal and no-evidence warnings include the first 600 (signal) or 500 (no evidence) characters
of bun's output, which in a mutant run lists no passing test (see [Mutant runs](#mutant-runs)). The
no-killing-test warning includes the first 600 characters of stdout and of stderr, each followed,
when that cuts bun's summary off, by its summary lines (see
[How results are scored](#how-results-are-scored)), so the `Ran N tests` and `Bailed out` lines
always show. The
early-exit warning includes the last 500 characters of its output (stdout, then stderr), which show
where the exit happened.
Run Stryker with `logLevel: 'debug'` (or `--logLevel debug`) to see every occurrence.

## Temporary files

The runner's temporary files (the coverage preload script every `bun test` child executes; for each
launch of the tests in the dry run, its own plan, which says what that child imports first and
watches, its own record and its own coverage data file, all removed when the launch is done, however
it ended; the sanitized bunfig and its mutant-run copy; the dry-run test registry; the mutant runs'
watch list, named by the registry; the abort marker; and the import scan's input and empty bunfig)
live in one directory per Stryker run, private to the user running Stryker:

```text
$TMPDIR/stryker-bun-runner-<uid>-<space>-<pid>-<hash>-<n>/
```

`$TMPDIR` is the OS temp directory (`os.tmpdir()`, usually `/tmp`), resolved to its real path.
`<pid>` is the Stryker main process's pid, and `<hash>` is derived from the Stryker sandbox
directory and that pid. `<space>` says which processes that pid can refer to: on Linux it is
derived from the boot id and the pid namespace, so containers that share a temp directory get
different values; elsewhere it is a constant. Every worker is a direct child of the main process, so every worker of one
run finds the same directory, including workers recycled by `maxTestRunnerReuse`, while separate
runs, also concurrent ones in the same project, get separate directories. The directory is created with
mode `0700` and its files with mode `0600`; a file is always created fresh (a stale file or a
symlink at its path is removed first, never written through), and the coverage file is opened with
`O_NOFOLLOW`.

The name is predictable (the pid shows in `ps`, and with `--inPlace` the sandbox directory is your
project), so another local user can create it first. The runner never uses a directory that is not
yours (a symlink, owned by another user, or accessible to group or others): such a directory is
skipped. `<n>` is the first of 16 numbered candidates (`-0` to `-15`) that is yours or that the
runner could create, and all workers of a run settle on the same one. Only if all 16 are unusable
does the run stop.

The runner also checks every directory above it, up to `/`, and **refuses to run** if any of them
would let another user rename the run directory away and put their own in its place: one owned by
someone other than you or root, one writable by group or others without the sticky bit that `/tmp`
has, or a symlink. Another user could otherwise swap the preload script and run their code as you.
This matters when `TMPDIR` points somewhere other than `/tmp`, such as a shared scratch area. The
error, `stryker-bun-runner: refusing to use temporary directory ...`, names the directory at fault.
Delete it if it is a stale run directory you trust, or set `TMPDIR` to a directory that only you and
root control.

### When the directory is removed

Each worker removes its own files on `dispose()`, but no worker removes the directory or its
`registry.json`, because none can tell whether it is the last one. Stryker restarts a worker (for
`maxTestRunnerReuse`, after a timeout, or after a crash) by disposing and killing it first and only
then forking its replacement, which loads the registry. With `concurrency: 1` no worker is alive in
between, so a "last one out" rule would delete the registry from under the next worker. Late workers
need it too: with checkers configured, Stryker starts more workers once checking is done.

The directory is needed for exactly as long as the Stryker main process lives: only that process
forks the run's workers. So the main process removes it: Stryker's plugin loader imports the plugin
there too, and the plugin removes the run's directory when that process exits.

- **At the end of a run,** the main process disposes every worker before it exits (each gets 2 s
  to dispose, then is killed), so no worker is left.
- **On a signal** (Ctrl-C, `SIGTERM`), Stryker disposes the sandbox and calls `process.exit`
  without disposing the workers, so the directory is removed while workers may still be running.
  Their run is over all the same: nothing will take their results, and a `bun test` child that is
  mid-run may fail for the missing files. A worker remembers its parent at `init()` and, once that
  has changed, never creates the directory again, so an orphaned worker cannot leave a new one
  behind under its new parent's pid.

A run killed outright (`SIGKILL`, or a crash of the main process) runs no exit code and leaves its
directory behind. A later Stryker run removes it when it exits: on exit, the plugin also removes
every run directory of yours whose main process no longer exists and that has not changed for an
hour. Several things protect what is still in use:

- **Concurrent runs** never remove each other's directories, because their main processes are
  alive.
- **The hour** protects a live run whose pid only looks dead to the process judging it (see the
  assumption below). A working run changes its directory far more often: every worker start
  writes files there, and each worker refreshes the directory's modification time at least every 10
  minutes while it runs mutants. The exiting process's own directories go at once.
- **The checks.** Nothing is removed unless it passes the same checks as a directory the runner
  uses (a real directory, not a symlink, owned by you, mode `0700`, named for your uid). Nothing at
  all is removed if a directory above `$TMPDIR` fails the checks above. These run before the
  owner's pid is looked at.
- **A reused pid.** If a dead run's pid has been reused by another process, its directory stays
  until that process is gone too.
- **A cap.** At most 1000 run directories are examined per exit, the exiting process's own first.

The guarantee is per user: another user's files are never touched. The removal itself works by
path (Node's recursive `rm`), so another process running as you could race it, as it could anything
else of yours.

The pids in names are judged under one assumption: **one `<space>`, one process table.** Separate
process tables that share a `<space>` and a `$TMPDIR` break it. An example is clones of one VM
snapshot, which keep the boot id and the initial pid namespace. There, a live run's pid can look
dead from the other side, and only the hour protects it.

Some directories are never judged, because their `<pid>` says nothing to the process that would
judge them:

- A directory with another `<space>`, on Linux. That covers one from another container sharing the
  temp directory, one from an earlier start of the same container (a restarted container gets a
  new pid namespace, and with it a new `<space>`), and one from before a reboot. Only the OS's temp
  cleaning, or a reboot that clears `$TMPDIR`, removes these.
- On Linux without a readable `/proc` the runner cannot tell its own `<space>`, and removes nothing.
  Its directories get a `<space>` of their own that matches no other.
- Directories left by versions of the runner that did not put the main process's pid in the name
  (`stryker-bun-runner-<uid>-<hash>-<n>`). Nothing records whose run those were. Delete them by hand
  once no Stryker run is going.

`stryker serve` keeps directories longer: one long-lived main process runs many runs, so their
directories are removed when the server exits.

## Child processes

### Kills reach the whole process tree

Every `bun test` child is spawned detached, so it leads its own process group, and every kill
path (the time limit, an abort, the `maxChildRss` ceiling) signals that whole group: SIGTERM, then
SIGKILL 500 ms later if the child is still alive. This matters when your suite itself spawns
processes: signalling only the direct child would leave its grandchildren running, reparented to
PID 1, and a suite that starts a server or a database would leak one on every timed-out mutant. If
the group signal cannot be delivered, the runner signals the direct child.

A process your suite starts that leaves the group (with `setsid`, say) is out of reach of these
signals, and if it inherited the child's stdout or stderr it keeps them open after the child exits.
The runner waits at most 2 s after the child exits for them to close, then takes the run's result
with the output read so far; a dry-run error then says its stderr tail may be cut short.

A detached child is not in the terminal's foreground process group, so it does not die on its own
when you press Ctrl-C. The runner therefore traps `SIGINT`, `SIGTERM` and `SIGHUP`, kills every
live child's group, and re-raises the signal so the default behaviour is preserved.

### Orphan prevention

- **`dispose()` kills any run still in flight.** If Stryker disposes a runner while its `dryRun`
  or `mutantRun` has not finished (tearing down a stuck worker, say), the child is killed the same
  way, and a mutant run confirming a load failure starts no further run of a file alone (see
  *Confirming a load failure alone* in [How results are scored](#how-results-are-scored)).
- **A lifeline pipe covers a parent killed outright.** If the Stryker worker is killed with
  SIGKILL, no cleanup code runs at all. So every child is spawned with an extra pipe on file
  descriptor 3 (named to it in `__STRYKER_LIFELINE_FD__`), whose other end only the worker holds.
  The kernel closes every descriptor of a process that exits, however it exits, so the child's
  preload sees end-of-file when the worker dies. On the next event loop turn it prints
  `[Stryker] Parent process is no longer running — terminating to avoid an orphaned bun test process`
  on stderr, and exits. This is an I/O event, not a timer, so it works whatever the suite does
  with timers: Bun moves a real interval that ticks while `jest.useFakeTimers()` is in effect into
  the fake-timer queue, where it never fires again on its own, so a polling check would be lost in
  any suite that uses fake timers. No native addon or `prctl(PR_SET_PDEATHSIG)` is involved, and
  the processes a suite spawns do not inherit the pipe.
- **How the pipe is read.** The preload reads the lifeline through Bun's own file stream,
  `Bun.file(fd).stream()`, not Node's `fs.createReadStream`. On Bun 1.4.2 a Node read stream on
  the pipe costs every `bun test` child about 18 ms of CPU before its first test. That is more than
  a small mutant run's own work, and it is paid on every run: a trivial test file took 29.3 ms with
  it and 11.6 ms with Bun's stream, against 11.3 ms with no lifeline at all. On the benchmark
  fixture, switching readers took a whole Stryker run from 28.7 s to 22.8 s.
  - Whether Stryker runs on Node or on Bun, descriptor 3 is one end of a socketpair.
  - Under `--isolate`, Bun 1.5 also ends pending reads when it tears down each test file.
    The preload defers the exit with `setImmediate`. Bun discards that callback during teardown.
    The next file starts a fresh read on the same pipe.
  - Bun reads a close-on-exec duplicate of descriptor 3, made when the stream opens (Bun 1.4.2).
    Closing descriptor 3 itself is therefore harmless, and processes the suite spawns do not
    inherit the duplicate.
  - What would break the watch is something in the process closing the duplicate's number, such
    as a helper that closes every descriptor from 3 up, or a double close. The read then hangs and
    the parent goes unwatched. If the number is reused, the child can see another descriptor's
    end-of-file and exit as if orphaned, or swallow that descriptor's bytes. Either takes a bug in
    the suite; the runner never touches the descriptor after the spawn.
- **Fallback.** If the lifeline is unavailable, the child falls back to polling its own
  `process.ppid` once a second on an unref'd interval. Unavailable means the descriptor cannot be
  opened (`EBADF`, `EISDIR`), or a read fails before end-of-file. The operating system reparents an
  orphan as soon as its parent exits, so a changed `ppid` means the parent is gone. That covers
  every suite that does not use fake timers. The fallback is silent unless the environment
  variable `STRYKER_BUN_RUNNER_DEBUG` is set to anything other than empty, `0` or `false` (in the
  environment Stryker runs in, or in `bun.env`); the child then writes one line to its stderr
  giving the reason.

To check the lifeline on a given machine, run `bun scripts/verify-orphan-lifeline.ts` from a clone
of this repository (see [CONTRIBUTING.md](../CONTRIBUTING.md#checking-orphan-prevention-on-a-machine)).

### Recursion containment

Each child carries its spawn depth in `__STRYKER_BUN_RUNNER_DEPTH__`, and a run at or beyond
`bun.maxSpawnDepth` (default 1) fails with a non-zero exit code and
`stryker-bun-runner: refusing to spawn \`bun test\` at nesting depth <N> (maxSpawnDepth=<M>)` on
stderr instead of spawning. The failure this prevents is real and not survivable:

- The runner can spawn `bun test` from inside a `bun test` it spawned.
- If a nested run falls back to auto-discovery while its working directory is the project root, it
  picks up the project's entire suite, including the test that spawned it.
- That test spawns again, and so on, a new generation roughly every second. Each generation leads
  its own process group, so killing one does not stop the chain.

Under mutation testing this is reachable through ordinary mutants: anything that defeats a
`bun.testFiles` override puts a nested run back on auto-discovery. The depth ceiling turns that into
one loud failure. The default allows the runner's own children and nothing deeper, which is right
for every project whose tests do not themselves drive this runner. If yours do (a test runs
`stryker run` on a fixture project, or creates a `BunTestRunner`), raise it to `2` on the runner
making the nested call, since that is where the ceiling is enforced: in the Stryker config that test
runs (`bun: { maxSpawnDepth: 2 }`), or in the options the test passes. Setting it in your own
`stryker.conf.mjs` only configures the outer run, which never reaches the ceiling.

## Memory

### Memory model

Each run's `bun test` child exits when the run ends, so its memory is fully reclaimed; there is no
accumulation across mutants in the child. What that means for planning:

- **Peak memory is roughly `concurrency` × the footprint of one run of your suite.** A suite that
  loads heavy dependencies at module scope (ML models, native bindings such as `sqlite`, document
  extractors) pays that footprint once per run, and Stryker runs `concurrency` of them at once:
  12 workers × a 2-3 GB footprint is 24-36 GB at peak, not a leak.
- **A mutant that breaks cleanup code (`dispose()`, `close()`, `finally`) still leaks within its
  own run**, and mutation testing tries every such mutant. The extra memory is held only until that
  run's process exits. Sound `afterAll`/`afterEach` cleanup in your tests keeps a single run's peak
  down; no runner option can substitute for that.
- **On a memory-constrained machine**: lower `concurrency` first (the largest, most direct effect);
  set `bun.smol: true` to shrink each child's JavaScriptCore heap at some cost to speed; set
  `bun.maxChildRss` as a backstop against one run growing unexpectedly; and use Stryker's
  `maxTestRunnerReuse` to recycle the Stryker worker processes themselves (a different, much
  smaller source of growth).

### Memory containment

`bun.maxChildRss` is a soft, polled ceiling: every `bun.rssCheckIntervalMs` (default 1000 ms) the
runner reads the child's resident set size (`/proc/<pid>/status` on Linux, `ps -o rss=` on macOS),
and if it exceeds the threshold, kills the child's process group and reports that run as a Timeout.
One runaway mutant then times out instead of dragging the machine into swap.

Why not a hard, kernel-enforced ceiling?

- `RLIMIT_AS` (what `ulimit -v` sets) caps virtual address space, not RSS. JavaScript engines
  reserve large virtual ranges up front (JIT code, WASM, guard pages), so a limit tight enough to
  matter for RSS stops the engine from starting.
- `RLIMIT_RSS` has not been enforced on Linux since kernel 2.4.30.
- cgroup `memory.max` is the right mechanism for a hard ceiling, but needs delegated cgroup access
  that developer machines, most CI runners and containers do not guarantee, and macOS has no
  equivalent.

If you need a hard ceiling, run Stryker itself inside a container or cgroup with a memory limit;
that composes with this runner.

## `maxTestRunnerReuse` compatibility

Stryker's [`maxTestRunnerReuse`](https://stryker-mutator.io/docs/stryker-js/configuration/#maxtestrunnerreuse-number)
disposes the test runner and kills the worker process hosting it after a set number of runs, then
forks a new worker in its place. That is the right lever for growth in the
long-lived Stryker worker, as opposed to the per-run `bun test` children, which are already
isolated. The runner tolerates recycling:

- `dispose()` removes the worker's preload script, coverage file, sanitized bunfig and registry
  temp file, and kills any run still in flight.
- A fresh runner that never ran the dry run still resolves `killedBy` names and builds exact test
  name patterns: it loads the shared dry-run registry from the run's private temp directory (see
  [Temporary files](#temporary-files)). A recycled worker is still a child of the same Stryker main
  process, so it finds the same directory, and the directory stays until that process exits.

```javascript
// stryker.conf.mjs
export default {
  appendPlugins: ['@hughescr/stryker-bun-runner'],
  testRunner: 'bun',
  concurrency: 8,              // lower this first on memory-constrained machines
  maxTestRunnerReuse: 100,     // recycle each Stryker worker after 100 runs
  bun: {
    smol: true,
    maxChildRss: 1_500_000_000, // about 1.5 GB per bun test child
  },
};
```

## Test names and coverage attribution

- **Test ids** are `<test file> > <describe path> > <test name>`, with the test file relative to
  the project. Tests are sorted by id, so Stryker's incremental mode sees the same ids on every run.
- **Duplicate titles** (two `it('same name')` calls in one `describe`, say) get a ` [N]` suffix.
  The suffix is assigned by source line, then by bun's discovery order, never by execution order,
  so it does not change with `--randomize` or `--seed`. A number that would make the id of another
  test (one titled `same name [0]`) is skipped.
- **Empty titles.** A test with an empty title is `(unnamed)` in its id.
- **Eager imports.** In the dry run, the preload imports the mutated files the tests load
  ([which ones](#which-mutated-files-are-imported-first)) before any test file runs, so module-level
  code runs outside any test and its mutants are recorded as static, the same on every run. A file
  that no test loads is not imported, and a mutant there that no test reaches is NoCoverage. Where
  module-level code reads what such a file sets, its mutants can be credited to another test than
  when every file was imported first; `bun.alwaysImport` for that file restores the earlier
  attribution. As a consequence of the eager imports, a `mock.module()` of one of those
  mutated files that runs after it was imported (at the top of a test file, or in `beforeAll`) has
  no effect on the binding already resolved: the test sees the real module. Use dependency
  injection, a test-local wrapper, or `mock.fn()`/`spyOn` on the methods instead of replacing the
  whole module. `mock.module()` of modules outside `mutate` (`node:fs`, third-party packages,
  utilities you do not mutate) is unaffected.
- **Concurrent tests.** `describe.concurrent()`, `test.concurrent()` and `it.concurrent()` run
  sequentially under the runner, with no change to your tests; ordinary `bun test` runs still run
  them concurrently. With concurrency, coverage would be recorded for whichever test was running
  when a mutant executed, which is not reliably the test that caused it.
