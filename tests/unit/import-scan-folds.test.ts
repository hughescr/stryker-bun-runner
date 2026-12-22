/**
 * The constants bun's transpiler folds at the import scan's options. A condition
 * on a folded expression is a constant, and the branch it rules out is dropped
 * with every load in it, so a fold whose value a `bun test` child does not share
 * would hide a load the tests make. The scan keeps the folds that differ from
 * the child unfolded (SCAN_DEFINE in src/coverage/import-scan.ts); these tests
 * pin the list, and fail when a bun starts folding another probed expression.
 */

/* eslint-disable n/no-sync -- bun's transpiler, called the way the scan calls it */

import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { SCAN_DEFINE, scanImports } from '../../src/coverage/import-scan.js';
import { resetFsMocks } from '../test-preload.js';

/**
 * Expressions a guard can test that a transpiler could settle from its target or
 * from its own environment, spelled as bun prints them. Measured on bun 1.5.0:
 * without SCAN_DEFINE, bun folds the first two groups' env and browser keys too.
 */
const PROBED = [
    'process.env.NODE_ENV', 'process.env.BUN_ENV', 'process.browser', '!process.browser', 'process.env.NODE_ENV === "test"',
    'process.env.NODE_ENV !== "production"', 'process.env.BUN_ENV === "development"', 'process.env["NODE_ENV"]', 'process.env.FOO', 'process.env.CI',
    'process.env.JEST_WORKER_ID', 'process.env.VITEST', 'process.platform', 'process.arch', 'process.version', 'process.versions.bun', 'process.versions.node',
    'process.release.name', 'process.isBun', 'process.type', 'process.title', 'process.argv', 'process.env', 'process', 'process?.env?.NODE_ENV',
    'process.env?.NODE_ENV', 'process?.browser', 'globalThis.process?.env?.NODE_ENV', 'globalThis.process.env.NODE_ENV',
    'typeof window', 'typeof document', 'typeof process', 'typeof globalThis', 'typeof self', 'typeof global', 'typeof navigator', 'typeof module',
    'typeof exports', 'typeof Bun', 'typeof Deno', 'typeof define', 'typeof importScripts', 'typeof WorkerGlobalScope', 'typeof location',
    'typeof globalThis.Bun', 'typeof globalThis.window', 'typeof window === "undefined"', 'typeof document !== "undefined"',
    'typeof process === "undefined"', 'typeof module === "object"', 'typeof Bun !== "undefined"', 'window', 'document', 'global', 'self', 'navigator',
    'globalThis.window', 'globalThis.process', 'globalThis.Bun', 'import.meta.main', 'import.meta.env', 'import.meta.env.NODE_ENV', 'import.meta.env.MODE',
    'import.meta.env.DEV', 'import.meta.env.PROD', 'import.meta.env.SSR', 'import.meta.env?.DEV', 'import.meta.dir', 'import.meta.path', 'import.meta.url',
    'import.meta.file', 'import.meta.dirname', 'import.meta.filename', 'Bun.env.NODE_ENV', 'Bun.env.BUN_ENV', 'Bun.env', 'Bun.main', 'Bun.isMainThread',
    'Bun.version', 'Bun', 'require.main', 'module.hot', 'module.id', 'module.parent', '__DEV__', 'DEBUG', 'NODE_ENV',
    'typeof require', 'import.meta.hot', 'import.meta.hot.data', 'import.meta.hot?.data', 'require.main === module',
];

/**
 * What bun 1.5.0 still prints differently at the scan's options: the value every
 * `bun test` child has (asserted below in this process, itself a `bun test`
 * child), and rewrites that keep the test. Another spelling of a key SCAN_DEFINE
 * keeps is printed as that key, and so is not a constant either.
 */
const KNOWN_FOLDS: Record<string, string> = {
    'typeof require':          '"function"',
    'import.meta.hot':         'undefined',
    'import.meta.hot.data':    '{}',
    'import.meta.hot?.data':   'undefined?.data',
    'require.main === module': 'import.meta.main',
    'process.env["NODE_ENV"]': 'process.env.NODE_ENV',
    'process?.env?.NODE_ENV':  'process.env.NODE_ENV',
    'process.env?.NODE_ENV':   'process.env.NODE_ENV',
    'process?.browser':        'process.browser',
};

/** How the scan's transpiler for `loader` prints `expression`. */
function printed(loader: 'js' | 'ts' | 'tsx', expression: string): string {
    const output = new Bun.Transpiler({ loader, trimUnusedImports: loader !== 'js', autoImportJSX: true, define: SCAN_DEFINE }).transformSync(`export const x = ${expression};\n`);
    return /export const x = (?<value>.*);\s*$/s.exec(output)?.groups?.value ?? output;
}

describe('the expressions bun\'s transpiler folds at the scan\'s options', () => {
    it.each(['js', 'ts', 'tsx'] as const)('%s: only the known folds, and none of the keys SCAN_DEFINE keeps', (loader) => {
        const folds = Object.fromEntries(PROBED.map(expression => [expression, printed(loader, expression)]).filter(([expression, value]) => value !== expression));

        expect(folds).toEqual(KNOWN_FOLDS);
    });

    it('folds each known one to the value this bun test child has', () => {
        // eslint-disable-next-line unicorn/prefer-module -- the CommonJS name bun gives every module, whose type the scan's transpiler folds
        expect(typeof require).toBe('function');
        expect(import.meta.hot).toBeUndefined();
        expect((import.meta as unknown as { hot?: { data: unknown } }).hot?.data).toBeUndefined();
        expect((import.meta as unknown as { hot: { data: unknown } }).hot.data).toEqual({});
    });

    it('would fold the keys SCAN_DEFINE keeps, without it', () => {
        const transpiler = new Bun.Transpiler({ loader: 'js' });

        for(const key of Object.keys(SCAN_DEFINE)) {
            expect(transpiler.transformSync(`export const x = ${key};`)).not.toContain(key);
        }
    });
});

let root: string;

beforeAll(async () => {
    // Resolved (macOS: /var -> /private/var), so the scan's real paths and the test's paths agree.
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-folds-')));
    // A node_modules directory above every fixture: without one, bun's resolver in this process would try to install what it cannot find.
    await mkdir(path.join(root, 'node_modules'));
});

afterEach(() => {
    // The fixtures are written through the preload's shared fs mocks, which record every call.
    resetFsMocks();
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    resetFsMocks();
});

let projects = 0;

/** Write `files` (path -> content) under a new directory of `root`, with src/a.js and src/b.js, and scan it from a.test.js. */
async function scanProject(files: Record<string, string>): Promise<ReturnType<typeof scanImports> & { readonly dir: string }> {
    projects += 1;
    const dir = path.join(root, `p${projects}`);
    const all = { 'package.json': '{ "type": "module" }', 'src/a.js': 'export const a = 1;\n', 'src/b.js': 'export const b = 2;\n', ...files };
    for(const [rel, content] of Object.entries(all)) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        // eslint-disable-next-line no-await-in-loop -- as above
        await writeFile(path.join(dir, rel), content);
    }
    const result = scanImports({ eager: ['src/a.js', 'src/b.js'].map(file => path.join(dir, file)), roots: [path.join(dir, 'a.test.js')], tests: [path.join(dir, 'a.test.js')], always: [], tsconfig: null, projectDir: dir });
    return { ...result, dir };
}

const rel = (dir: string, files: readonly string[]): string[] => files.map(file => path.relative(dir, file));

/** A literal load of `specifier` that only `condition` lets run, in each form the scan reads. */
const LOADS: [string, (condition: string, specifier: string) => string][] = [
    ['require', (condition, specifier) => `if (${condition}) { require(${JSON.stringify(specifier)}); }\n`],
    ['import()', (condition, specifier) => `export const load = () => ${condition} ? import(${JSON.stringify(specifier)}) : null;\n`],
];

/** Guards on the keys SCAN_DEFINE keeps, each with its negation: one of the two is a constant to the transpiler without SCAN_DEFINE. */
const KEPT_GUARDS = [
    'process.env.NODE_ENV === "test"', 'process.env.NODE_ENV === "production"', 'process.env.BUN_ENV', 'process.browser',
    'process?.env?.NODE_ENV === "production"', 'process.env["NODE_ENV"] === "production"', 'process.env?.BUN_ENV', 'process?.browser',
]
    .flatMap(guard => [`(${guard})`, `!(${guard})`]);

const cases = (guards: readonly string[]): [string, string, (condition: string, specifier: string) => string][] => guards.flatMap(guard => LOADS.map(([form, load]): [string, string, typeof load] => [guard, form, load]));

describe('a load behind a guard on a key the scan keeps unfolded', () => {
    it.each(cases(KEPT_GUARDS))('%s, %s in a test file: named, so the file is imported first', async (guard, _form, load) => {
        const { dir, ...result } = await scanProject({ 'a.test.js': `import "./src/b.js";\n${load(guard, './src/a.js')}` });

        expect({ answer: result.answer, mandatory: rel(dir, result.mandatory), named: rel(dir, result.named), reasons: result.reasons }).toEqual({
            answer: 'full', mandatory: ['src/b.js'], named: ['src/a.js'], reasons: [],
        });
    });

    it.each(cases(KEPT_GUARDS))('%s, %s in other project code: a possible load of a left-out file, so a reason', async (guard, _form, load) => {
        const { dir, ...result } = await scanProject({ 'a.test.js': 'import "./src/b.js";\nimport "./helper.js";\n', 'helper.js': load(guard, './src/a.js') });

        expect({ answer: result.answer, mandatory: rel(dir, result.mandatory), named: rel(dir, result.named), reasons: result.reasons }).toEqual({
            answer:    'dynamic',
            mandatory: ['src/b.js'],
            named:     [],
            reasons:   ['project code can load src/a.js through a literal import() or require() outside the test files and preloads (from helper.js)'],
        });
    });
});

describe('a load behind a guard on a fold every bun test child shares', () => {
    it.each(cases(['typeof require === "function"', '!import.meta.hot']))('%s, %s: kept, as the child runs it', async (guard, _form, load) => {
        const inRoot = await scanProject({ 'a.test.js': `import "./src/b.js";\n${load(guard, './src/a.js')}` });
        const elsewhere = await scanProject({ 'a.test.js': 'import "./src/b.js";\nimport "./helper.js";\n', 'helper.js': load(guard, './src/a.js') });

        expect([inRoot.answer, rel(inRoot.dir, inRoot.named)]).toEqual(['full', ['src/a.js']]);
        expect([elsewhere.answer, elsewhere.reasons]).toEqual(['dynamic', [expect.stringContaining('can load src/a.js') as unknown as string]]);
    });

    it.each(cases(['typeof require === "undefined"', 'import.meta.hot']))('%s, %s: dropped, as the child never runs it', async (guard, _form, load) => {
        const inRoot = await scanProject({ 'a.test.js': `import "./src/b.js";\n${load(guard, './src/a.js')}` });
        const elsewhere = await scanProject({ 'a.test.js': 'import "./src/b.js";\nimport "./helper.js";\n', 'helper.js': load(guard, './src/a.js') });

        expect([inRoot.answer, inRoot.named, inRoot.reasons]).toEqual(['static', [], []]);
        expect([elsewhere.answer, elsewhere.reasons]).toEqual(['static', []]);
    });
});
