import path from 'node:path';
import { fileURLToPath } from 'node:url';
// The built plugin (run `bun run build` first, as `plugins` below needs it too).
import { withTestFilesExcludedFromTypeCheck } from './dist/index.js';

const isCI = Boolean(process.env.GITHUB_SHA);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
const config = {
    testRunner:        'bun',
    // alwaysImport 'all': the dry run imports every mutated file before the tests, in one
    // run. The import scan cannot settle this repo's imports: tests/leak-guard.ts, which
    // tests/test-preload.ts loads, installs a Bun.plugin (it rewrites every test file to add
    // the guard's per-file hooks and point its bun:test import at the guard's shim) and reads
    // require.cache to name spied-on modules. Either makes the scan's answer dynamic, which
    // would cost a plain run of the whole suite before the run that publishes results. The
    // tests load every mutated file that has runtime code anyway, so importing all of them
    // first changes nothing else.
    bun:               { timeout: 60_000, alwaysImport: 'all' },
    checkers:          ['typescript'],
    // TypeScript 7's native compiler (the @typescript/native devDependency); experimental upstream.
    typescriptChecker: { experimentalNativePreview: true },
    incremental:       !isCI,
    plugins:           [
        path.resolve(__dirname, 'dist/index.js'),
        '@stryker-mutator/typescript-checker',
    ],
    // src/templates/**/*.ts and src/coverage/preload-logic.ts are excluded because both
    // execute LIVE inside every spawned `bun test` child (as the coverage-preload script
    // and the pure-logic module it imports via __PRELOAD_LOGIC_PATH__ — see
    // src/templates/coverage-preload.ts; the built package ships both pre-bundled
    // into one JS file by scripts/build-preload.ts). Instrumenting preload-logic.ts causes a
    // self-referential false positive: detectGapWindowBleed's own instrumented body
    // increments globalThis.__stryker__.mutantCoverage.static for ITS OWN mutant IDs as a
    // side effect of merely being called, and since it reads that same `static` object
    // (by reference, not a clone) as `staticCoverageNow`, every invocation observes its
    // own just-incremented counters as a "count increase" — deterministically flagging a
    // false coverage-bleed on every multi-test file, even a clean one with no real leak
    // (reproduced via `bun run mutate`; see tests/00-integration/inspector-integration.test.ts's
    // "reports no coverage-bleed lateHits for a clean two-test file" test history). Excluding
    // the file from instrumentation removes the self-reference entirely; it is still fully
    // covered by ordinary (non-mutation) unit tests in tests/unit/preload-logic.test.ts.
    // src/coverage/load-sensors.ts is excluded for the same reason: preload-logic.ts re-exports
    // it, so it runs live in every child, and its accessor on globalThis.__stryker__ is read by
    // every instrumented file's header; instrumented, it would record its own mutants as hits
    // of whatever test is running (phantom coverage). It is covered by tests/unit/load-sensors.test.ts
    // with injected stand-ins and by tests/00-integration/load-sensors-integration.test.ts.
    // src/coverage/import-scan.ts is the other bun-side file: the import scan helper, which
    // the runner starts as a plain `bun` process of its own (src/coverage/import-scan-runner.ts),
    // never inside a test. Its code runs live in that process, which reports no coverage to
    // Stryker and would read the active mutant from the environment it inherits, so its mutants
    // could only be NoCoverage, or Killed through a process Stryker never saw. It is covered by
    // tests/unit/import-scan.test.ts in-process and tests/00-integration/import-scan-integration.test.ts
    // through real helper processes. src/utils/code-files.ts (which file extensions are code) is
    // excluded for the same reason: import-scan.ts imports it, so it runs live in that process too.
    // It is covered by tests/unit/code-files.test.ts. Declaration files (src/types) hold no code to mutate.
    // boundaries.config.mjs fences these live files off from the rest of src/ (a lint error for any
    // local import that would make another file live), and tests/unit/boundaries-config.test.ts fails
    // if a file of a live module there is missing from the exclusions here.
    mutate:           ['src/**/*.ts', '!src/templates/**/*.ts', '!src/coverage/preload-logic.ts', '!src/coverage/load-sensors.ts', '!src/coverage/import-scan.ts', '!src/utils/code-files.ts', '!src/**/*.d.ts'],
    // Only copy into the sandbox what the tests and checker need: sources, tests, their configs, and
    // package.json (tests/unit/bun-version.test.ts reads it to check MIN_BUN_VERSION against engines.bun).
    ignorePatterns:   ['**', '!src/**/*.ts', '!tests/**/*.ts', '!scripts/**/*.ts', '!bunfig.toml', '!tsconfig.json', '!*.mjs', '!package.json'],
    thresholds:       { high: 100, low: 100, 'break': 100 },
    coverageAnalysis: 'perTest',
    concurrency:      isCI ? 4 : 12,
    reporters:        isCI ? ['clear-text', 'progress', 'dashboard'] : ['progress', 'json', 'html'],
    tempDirName:      '.stryker-tmp',
};

// Type-check mutants against src only: writes tsconfig.stryker-checker.json (tsconfig.json
// minus the tests, test-preload.ts and the helpers only tests import), points tsconfigFile
// at it and appends its negation to ignorePatterns.
export default await withTestFilesExcludedFromTypeCheck(config);
