import { defineBoundaries } from '@hughescr/oxlint-config-default';

/**
 * Module boundary policy for src/: the live-code fence, and the runner side's layers.
 *
 * The live-code fence. Most of src/ runs in the Stryker process. These modules do not: they run inside
 * processes the runner starts, and stryker.conf.mjs excludes them from mutation because, instrumented,
 * they would record their own mutants as covered by whatever test is running (phantom coverage, the
 * failure that "mis-presents as a random-seed flake"):
 *
 * - preload:    src/templates/coverage-preload.ts, src/coverage/preload-logic.ts and
 *               src/coverage/load-sensors.ts, bundled by scripts/build-preload.ts into the coverage
 *               preload that every `bun test` child loads.
 * - importScan: src/coverage/import-scan.ts, the helper the runner starts as a plain `bun` process
 *               (src/coverage/import-scan-runner.ts).
 * - codeFiles:  src/utils/code-files.ts, which import-scan.ts imports, so it runs in that process too.
 *
 * Any other local file one of them imported would run live as well: instrumented in this repo's own
 * mutation runs, and pulled into the shipped bundles. So they may import no other local runtime code;
 * type-only imports are erased and allowed from anywhere. To add an edge out of them, also add the
 * target to the mutate exclusions in stryker.conf.mjs (tests/unit/boundaries-config.test.ts checks
 * that every live module is excluded) and check the bundle in scripts/build-preload.ts. Package imports
 * are outside this plugin's reach; the live-code override in oxlint.config.ts keeps these files to
 * node:* and bun:test.
 *
 * The runner side's layers, leaf first: each module may import only those below it.
 *
 *   codeFiles <- utils <- parsers, inspector, coverage <- runner <- main;  utils <- checker <- main
 *
 * Every file under src/ is in a module; a new top-level file needs one. Barrels are not enforced
 * (entry: false): an index.ts barrel loads every file it re-exports, which would drag `ws`,
 * `smol-toml` and the rest of utils into whatever imports it, and widen what each test loads (the very
 * thing this runner's import scan measures). Files import the one file they need.
 */

/** The modules that run live in a process the runner starts (see above), by module name. */
export const liveModules = {
    preload:    ['src/templates/coverage-preload.ts', 'src/coverage/preload-logic.ts', 'src/coverage/load-sensors.ts'],
    importScan: ['src/coverage/import-scan.ts'],
    codeFiles:  ['src/utils/code-files.ts'],
};

export default defineBoundaries({
    root:    import.meta.dirname,
    include: ['src/**'],
    ignore:  ['src/**/*.d.ts'],
    entry:   false,
    modules: {
        // Live code (runs inside processes the runner starts)
        ...liveModules,
        // The runner side (runs in the Stryker process)
        utils:     'src/utils',
        inspector: 'src/inspector',
        parsers:   'src/parsers',
        coverage:  'src/coverage',
        runner:    ['src/bun-test-runner.ts', 'src/process-runner.ts', 'src/run-profile.ts', 'src/dry-run-completeness.ts', 'src/drain-handshake.ts', 'src/load-failure-killers.ts', 'src/options.ts'],
        checker:   ['src/checker-tsconfig.ts', 'src/checker-compiler.ts'],
        main:      'src/index.ts',
    },
    allow: {
        importScan: ['codeFiles'],
        utils:      ['codeFiles'],
        parsers:    ['utils'],
        coverage:   ['utils', 'codeFiles', 'preload'],
        runner:     ['utils', 'codeFiles', 'inspector', 'parsers', 'coverage', 'preload'],
        checker:    ['utils'],
        main:       ['runner', 'checker', 'utils'],
    },
    allowTypeOnly: {
        // Type imports are erased, so they cannot pull code into a live process.
        preload:    '*',
        importScan: '*',
        coverage:   ['inspector'],
    },
});
