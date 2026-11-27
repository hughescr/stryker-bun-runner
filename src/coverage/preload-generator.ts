/**
 * Preload script generator
 * Generates the preload script for coverage collection
 */

import { unlink, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { glob } from 'tinyglobby';
import { CODE_FILE_RE, DECLARATION_FILE_RE } from '../utils/code-files.js';
import { ensurePrivateDir, writePrivateFile } from '../utils/private-temp-dir.js';
import { TEST_FILE_SUFFIX_RE } from '../utils/test-name-pattern.js';
import type { DryRunPlan } from './dry-run-plan.js';

export interface PreloadOptions {
    /**
   * Directory to write the preload script to. Created if absent and verified to be
   * private to the current user (see {@link ensurePrivateDir}); an unsafe directory is refused.
   */
    tempDir: string

    /**
   * Path where coverage data will be written
   */
    coverageFile: string

    /**
   * The dry run's plan (which files of the eager list to import before the
   * tests, see {@link DryRunPlan}), written with {@link writeDryRunPlan} to
   * {@link dryRunPlanFileFor} the generated preload. The dry-run child is given
   * that path in `DRY_RUN_PLAN_ENV`. When omitted, no plan is written.
   *
   * Derive the eager list from StrykerOptions.mutate using {@link resolveEagerModulesFromGlobs}.
   */
    dryRunPlan?: DryRunPlan
}

/**
 * Resolve Stryker's `mutate` glob patterns into a sorted list of absolute paths.
 *
 * This is the authoritative source for "which files to eager-import" because it
 * exactly matches what Stryker will instrument.  Patterns that start with `!` are
 * treated as exclusions (tinyglobby supports them natively).
 *
 * Results are:
 * - Filtered to code files (`.js`, `.jsx`, `.mjs`, `.cjs`, `.ts`, `.tsx`, `.mts`, `.cts`;
 *   see src/utils/code-files.ts), without declaration files (`.d.ts`, `.d.mts`, `.d.cts`)
 *   and test files
 * - Sorted ascending by absolute path for determinism
 *
 * @param mutateGlobs - The `StrykerOptions.mutate` array (may contain `!`-prefixed exclusions)
 * @param cwd - Root directory for resolving relative globs (defaults to process.cwd())
 */
export async function resolveEagerModulesFromGlobs(
    mutateGlobs: readonly string[],
    cwd: string = process.cwd()
): Promise<string[]> {
    // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent mutant — empty globs yield no positive patterns, caught by positivePatterns.length === 0 below
    if(mutateGlobs.length === 0) {
        return [];
    }

    // Separate positive patterns from negation patterns.
    // tinyglobby accepts negations inline when they start with '!', but we pass
    // them through the `ignore` option for clarity and to support both forms.
    // Stryker disable next-line ArrayDeclaration: equivalent mutant — extra "Stryker was here" initial element never matches real paths, so glob result is unchanged
    const positivePatterns: string[] = [];
    // Stryker disable next-line ArrayDeclaration: equivalent mutant — "Stryker was here" never matches real files so no legitimate path is excluded
    const negativePatterns: string[] = [];
    for(const p of mutateGlobs) {
        // Stryker disable next-line ConditionalExpression,MethodExpression: negation-pattern detection; tests verify excluded files do not appear in results
        if(p.startsWith('!')) {
            negativePatterns.push(p.slice(1));
        } else {
            // Strip any Stryker mutation-range suffix (e.g. "src/foo.ts:1:3-2:5")
            // before passing to the glob engine.
            // Stryker disable next-line Regex: mutation range suffix stripper is defensive
            positivePatterns.push(p.replace(/:\d.*$/, ''));
        }
    }

    // Stryker disable next-line ConditionalExpression,BlockStatement: equivalent mutant — glob([]) returns [] so skipping this check yields the same result
    if(positivePatterns.length === 0) {
        return [];
    }

    const paths = await glob(positivePatterns, {
        cwd,
        absolute:          true,
        ignore:            negativePatterns,
        // Do not expand plain directory patterns — the user's globs already name files.
        // Stryker disable next-line BooleanLiteral: existing tests only use file-glob patterns (not bare directories), so expandDirectories: true vs false is unobservable
        expandDirectories: false,
    });

    // Code files only (src/utils/code-files.ts), without TypeScript declaration files.
    // Test files are never eager-imported, whatever the mutate globs say.
    // The preload runs before bun registers a test file in its own context, so
    // importing a spec from here loads its describe/it calls outside that
    // context and corrupts bun's registration: observed on a real project as a
    // third of the suite vanishing, with unattributable failures. Reachable without
    // any config mistake — a CLI `--mutate "src/**/*.ts"` REPLACES the config's
    // mutate array, silently dropping its `!**/*.spec.ts` negations — so the
    // guard belongs here rather than in the caller's globs.
    const filtered = paths.filter(p => CODE_FILE_RE.test(p) && !DECLARATION_FILE_RE.test(p) && !TEST_FILE_SUFFIX_RE.test(p));

    // Resolve to absolute paths (glob returns absolute when absolute: true, but
    // be defensive in case cwd is relative).
    const resolved = filtered.map(p => path.resolve(p));

    resolved.sort((a, b) => a.localeCompare(b));
    return resolved;
}

/** E split by the dry run's test-file selection: see {@link withoutSelectedTestFiles}. */
export interface TestFileSplit {
    /** The files of E that are not test files the dry run runs, as E's own strings in E's order. */
    readonly kept:    string[]
    /** The files of E that are, in E's order. */
    readonly removed: string[]
}

/**
 * Take out of E the files the dry run runs as tests. {@link resolveEagerModulesFromGlobs}
 * already leaves out every file with a test suffix; a file the user selects as a test
 * without one (bun.testFiles or Stryker's testFiles naming `src/checks.mts`) is still a
 * test file to bun, and importing it from the preload registers its tests outside bun's
 * test context (bun: "Cannot use test during preload"). So no such file is ever imported
 * before the tests, whatever its extension.
 *
 * A file of E is taken out when its path, or its realpath, is the path or the realpath of
 * one of `testFiles` (absolute paths): the load sensors match a file under either spelling
 * too. All the realpaths are resolved at once; a path that cannot be resolved is its own.
 *
 * @param eager - E
 * @param testFiles - The test files the dry run hands bun, directory entries expanded
 * @param resolve - The realpath function; defaults to `fs.promises.realpath`
 */
export async function withoutSelectedTestFiles(eager: readonly string[], testFiles: readonly string[], resolve: (path: string) => Promise<string> = realpath): Promise<TestFileSplit> {
    if(testFiles.length === 0) {
        return { kept: [...eager], removed: [] };
    }
    const real = async (files: readonly string[]): Promise<string[]> => Promise.all(files.map(async file => resolve(file).catch(() => file)));
    const [eagerReal, testReal] = await Promise.all([real(eager), real(testFiles)]);
    const tests = new Set([...testFiles, ...testReal]);
    const isTest = eager.map((file, index) => tests.has(file) || tests.has(eagerReal[index]));
    return {
        kept:    eager.filter((_file, index) => !isTest[index]),
        removed: eager.filter((_file, index) => isTest[index]),
    };
}

/** Where the preload template lives and how the generated copy is named. */
export interface PreloadTemplateLocation {
    /** Absolute path of the template to read. */
    templatePath:     string
    /** Absolute path the template's `__PRELOAD_LOGIC_PATH__` import is pointed at, or undefined when the template is a bundle with the logic inlined. */
    preloadLogicPath: string | undefined
    /** Extension of the generated preload: `ts` for the source template, `js` for the prebuilt bundle. */
    extension:        'ts' | 'js'
}

/**
 * Locate the preload template for the module directory this code runs from.
 *
 * - Bundled (this code is in dist/): templates/coverage-preload.js, which
 *   scripts/build-preload.ts emitted as ONE plain-JavaScript file with the logic
 *   inlined, so a `bun test` child loads one file and transpiles nothing.
 * - Source (this code is in src/coverage/): the TypeScript template, which imports
 *   the TypeScript logic module by absolute path.
 *
 * @param moduleDir - Directory of this module (`import.meta.url`'s directory)
 */
export function resolvePreloadTemplate(moduleDir: string): PreloadTemplateLocation {
    // Detect if running from bundled dist (has templates/ subdirectory) or source
    // Stryker disable next-line ConditionalExpression,LogicalOperator,MethodExpression: a real checkout directory is never named dist, so the source branch cannot be told from a bundled one without an actual dist build; tests/unit/preload-generator.test.ts covers both outcomes through explicit directories
    const isBundled = moduleDir.endsWith('dist') || moduleDir.includes('dist/');
    if(isBundled) {
        return {
            templatePath:     path.join(moduleDir, 'templates/coverage-preload.js'),
            preloadLogicPath: undefined,
            extension:        'js',
        };
    }
    return {
        templatePath:     path.join(moduleDir, '../templates/coverage-preload.ts'),
        preloadLogicPath: path.join(moduleDir, 'preload-logic.ts'),
        extension:        'ts',
    };
}

/**
 * Generate the coverage preload script
 *
 * The preload script is copied from the templates directory to a temp location
 * so it can be used with Bun's --preload flag.
 *
 * Every `bun test` child EXECUTES this file, so it is only ever written into a
 * directory verified private to the current user, as a fresh owner-only file
 * that replaces (never writes through) whatever was at the path.
 *
 * @param options - See {@link PreloadOptions}
 * @param moduleDir - Directory this module runs from; only tests pass it, to exercise the bundled layout
 * @returns Path to the generated preload script
 */
export async function generatePreloadScript(
    options: PreloadOptions,
    moduleDir: string = path.dirname(fileURLToPath(import.meta.url))
): Promise<string> {
    await ensurePrivateDir(options.tempDir);

    const { templatePath, preloadLogicPath, extension } = resolvePreloadTemplate(moduleDir);
    const preloadPath = path.join(options.tempDir, `stryker-coverage-preload-${process.pid}.${extension}`);

    // Read the template
    const template = await readFile(templatePath, 'utf8');

    // The prebuilt bundle has the logic inlined, so only the source template has a logic path to fill in.
    // A replacer function, not a replacement string: a path holding `$&`, `` $` `` or `$'` would otherwise be expanded as a pattern.
    const content = preloadLogicPath === undefined ? template : template.replace('__PRELOAD_LOGIC_PATH__', () => preloadLogicPath);

    // Write the template to the temp location
    await writePrivateFile(preloadPath, content);
    // The plan goes in a file of its own, which only the dry run reads: every
    // `bun test` child parses the preload, and inlined as an array literal the
    // list cost each mutant run ~1.4 µs per mutated file (bun 1.4.2; 7 ms per
    // child at 5,000 files) for imports only the dry run makes.
    if(options.dryRunPlan !== undefined) {
        await writeDryRunPlan(dryRunPlanFileFor(preloadPath), options.dryRunPlan);
    }

    return preloadPath;
}

/**
 * Write a dry-run plan as JSON for the coverage preload's `readDryRunPlan`.
 * The dry run imports every path in it, so it is written as privately as the
 * preload itself: a fresh owner-only file that replaces whatever was at the path.
 */
export async function writeDryRunPlan(file: string, plan: DryRunPlan): Promise<void> {
    await writePrivateFile(file, JSON.stringify(plan));
}

/**
 * Write a mutant run's watch list (the files the witness looks for, see
 * `setUpWitness` in preload-logic.ts): a JSON array of `{ file, realpath }`
 * entries (`WatchedFile`), in the order of `paths`. JSON keeps tabs and
 * newlines in paths intact. Owner-only, like the plan.
 *
 * Each path's realpath is resolved here, all at once, so that the mutant runs,
 * which all read the list, do not resolve them again each; a path that cannot
 * be resolved is its own realpath (the witness then looks it up under that
 * spelling only).
 *
 * @param resolve - The realpath function; defaults to `fs.promises.realpath`
 */
export async function writeWatchList(file: string, paths: readonly string[], resolve: (path: string) => Promise<string> = realpath): Promise<void> {
    const entries = await Promise.all(paths.map(async watched => ({ file: watched, realpath: await resolve(watched).catch(() => watched) })));
    await writePrivateFile(file, JSON.stringify(entries));
}

/**
 * The file holding the dry-run plan of the preload at `preloadPath`: beside it,
 * in the same private directory, named after it.
 */
export function dryRunPlanFileFor(preloadPath: string): string {
    return `${preloadPath.replace(/\.[jt]s$/, '')}.dry-run-plan.json`;
}

/**
 * Clean up generated preload script, and the dry-run plan beside it
 */
export async function cleanupPreloadScript(preloadPath: string): Promise<void> {
    for(const file of [preloadPath, dryRunPlanFileFor(preloadPath)]) {
        try {
            // eslint-disable-next-line no-await-in-loop -- two unlinks; order does not matter, and each failure is ignored on its own
            await unlink(file);
        } catch{
            // Ignore errors - file may not exist (no plan was written) or may have already been deleted
        }
    }
}
