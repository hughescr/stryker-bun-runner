/**
 * Builds the coverage preload, and the import scan helper, each as ONE plain-JavaScript file.
 *
 *     bun scripts/build-preload.ts <outdir>
 *
 * The import scan helper (src/coverage/import-scan.ts) is bundled the same way
 * into `<outdir>/import-scan.js`: the runner starts it with plain `bun` once per
 * dry run (see src/coverage/import-scan-runner.ts), so from a built package it
 * must be one JavaScript file that imports nothing but `node:*` built-ins.
 *
 * The source of truth stays TypeScript: src/templates/coverage-preload.ts plus the
 * logic module it imports (src/coverage/preload-logic.ts) and the load sensors that
 * module re-exports (src/coverage/load-sensors.ts). Every `bun test` child the
 * runner spawns loads the generated preload, so from a built package it must not
 * have to transpile a TypeScript template and resolve, read and transpile further
 * modules first. This bundles them into `<outdir>/coverage-preload.js` (no
 * minification, so the bundle stays readable in a user's stack trace). `bun:test`
 * and `node:*` stay as imports.
 *
 * The preload therefore still runs live inside every child, uninstrumented, for the
 * reason stryker.conf.mjs excludes its sources from mutation.
 */

/* eslint-disable no-console, n-js/no-process-exit, unicorn/no-process-exit -- a command-line script: usage goes to stderr with a non-zero exit */

import { mkdir } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '..');
const TEMPLATE_SOURCE = path.join(repoRoot, 'src/templates/coverage-preload.ts');
const LOGIC_SOURCE = path.join(repoRoot, 'src/coverage/preload-logic.ts');

/** The import specifier the template uses for the logic module; the generator fills it in for the TypeScript (source) template. */
const LOGIC_PLACEHOLDER = '__PRELOAD_LOGIC_PATH__';

/**
 * Bundle the preload into `<outdir>/coverage-preload.js`.
 * @returns the path of the bundle
 */
export async function buildPreloadBundle(outdir: string): Promise<string> {
    await mkdir(outdir, { recursive: true });
    const result = await Bun.build({
        entrypoints: [TEMPLATE_SOURCE],
        outdir,
        naming:      'coverage-preload.js',
        target:      'bun',
        format:      'esm',
        minify:      false,
        plugins:     [{
            name: 'preload-logic-placeholder',
            setup(build) {
                build.onResolve({ filter: new RegExp(`^${LOGIC_PLACEHOLDER}$`) }, () => ({ path: LOGIC_SOURCE }));
            },
        }],
    });
    if(!result.success) {
        throw new AggregateError(result.logs, 'Building the coverage preload bundle failed');
    }
    const bundlePath = path.join(outdir, 'coverage-preload.js');
    const code = await Bun.file(bundlePath).text();
    if(code.includes(LOGIC_PLACEHOLDER)) {
        throw new Error(`${LOGIC_PLACEHOLDER} was not bundled into ${bundlePath}`);
    }
    // Every child loads this bundle, inside the user's test process: nothing but bun:test and built-ins may be left to resolve.
    const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(code).map(entry => entry.path);
    const unbundled = imports.filter(specifier => specifier !== 'bun:test' && !isBuiltin(specifier));
    if(unbundled.length > 0) {
        throw new Error(`${bundlePath} imports ${unbundled.join(', ')}; only bun:test and built-in modules may remain`);
    }
    return bundlePath;
}

const IMPORT_SCAN_SOURCE = path.join(repoRoot, 'src/coverage/import-scan.ts');

/**
 * Bundle the import scan helper into `<outdir>/import-scan.js`.
 * @returns the path of the bundle
 */
export async function buildImportScanBundle(outdir: string): Promise<string> {
    await mkdir(outdir, { recursive: true });
    const result = await Bun.build({
        entrypoints: [IMPORT_SCAN_SOURCE],
        outdir,
        naming:      'import-scan.js',
        target:      'bun',
        format:      'esm',
        minify:      false,
    });
    if(!result.success) {
        throw new AggregateError(result.logs, 'Building the import scan bundle failed');
    }
    const bundlePath = path.join(outdir, 'import-scan.js');
    // The helper is started outside any package: anything but a built-in left to resolve would be resolved from the user's project.
    const imports = new Bun.Transpiler({ loader: 'js' }).scanImports(await Bun.file(bundlePath).text()).map(entry => entry.path);
    // (bun's bundler prints `node:fs` as `fs`, so built-ins are recognised by name.)
    const unbundled = imports.filter(specifier => !isBuiltin(specifier));
    if(unbundled.length > 0) {
        throw new Error(`${bundlePath} imports ${unbundled.join(', ')}; only built-in modules may remain`);
    }
    return bundlePath;
}

// eslint-disable-next-line n-js/no-unsupported-features/node-builtins -- Bun-only script
if(import.meta.main) {
    const outdir = process.argv[2];
    if(!outdir) {
        console.error('usage: bun scripts/build-preload.ts <outdir>');
        process.exit(64);
    }
    await buildPreloadBundle(path.resolve(outdir));
    await buildImportScanBundle(path.resolve(outdir));
}
