/**
 * Which file names are code: the one definition of the extensions that bun runs
 * as JavaScript or TypeScript modules and that Stryker's instrumenter mutates as
 * JavaScript or TypeScript: `js`, `jsx`, `mjs`, `cjs`, `ts`, `tsx`, `mts` and
 * `cts` (`getFormat` in @stryker-mutator/instrumenter's parsers/create-parser.js).
 * Its `.vue`, `.html`, `.htm` and `.svelte` files are not code here: bun imports
 * them as assets and does not execute them as JavaScript or TypeScript modules.
 *
 * Shared by the runner's list of the files `mutate` matches
 * (src/coverage/preload-generator.ts), the test-file suffix bun runs
 * (src/utils/test-name-pattern.ts) and the import scan's test of a followed
 * target (src/coverage/import-scan.ts), so the three cannot drift apart.
 *
 * It imports nothing, and stryker.conf.mjs excludes it from this repository's
 * own mutation run: the import scan helper imports it, and runs live in a
 * process of its own that reports no coverage to Stryker.
 */

/** The code extensions, without the dot, as a regular-expression group: ts/tsx/js/jsx/mts/mjs/cts/cjs. */
export const CODE_EXTENSION_PATTERN = String.raw`(?:[jt]sx?|[mc][jt]s)`;

/**
 * A file name or path that ends in a code extension. Case-sensitive: bun and
 * Stryker also take an upper-case extension (`a.TS`) for code, and the runner
 * leaves such a file out of its list of mutated files.
 */
export const CODE_FILE_RE = new RegExp(String.raw`\.${CODE_EXTENSION_PATTERN}$`);

/** A TypeScript declaration file (`.d.ts`, `.d.mts`, `.d.cts`): it holds no code to import. */
export const DECLARATION_FILE_RE = /\.d\.[mc]?ts$/;
