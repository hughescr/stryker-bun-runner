/**
 * The import scan helper (src/coverage/import-scan.ts) through real `bun`
 * processes, launched by runImportScan exactly as the runner launches it, over
 * fixture projects: every row of the design's scan fixture table, the reviewer's
 * counterexample and its variants, the unknown loaders the amendments add, the
 * require() forms, and Stryker's real instrumentation header. Each fixture's
 * expected answer is the measured one (what a natural `bun test` run of the
 * fixture loads), with `s-verbatim` corrected: bun drops an import used only as a
 * type even under verbatimModuleSyntax.
 */

/* eslint-disable n/no-sync -- bun's resolver and transpiler, called the way the helper calls them */

import { mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test';
import { buildImportScanBundle } from '../../scripts/build-preload.js';
import type { ImportScanInput, ImportScanResult } from '../../src/coverage/dry-run-plan.js';
import { runImportScan } from '../../src/coverage/import-scan-runner.js';
import { INSTRUMENTER_GLOBAL_IDIOM, scanImports } from '../../src/coverage/import-scan.js';
import { resetChildProcessMocks, resetFsMocks } from '../test-preload.js';

/** The installed Stryker instrumenter, as Stryker's core resolves it. */
interface InstrumenterModule {
    Instrumenter: new (logger: unknown) => {
        instrument(files: { name: string, mutate: boolean, content: string }[], options: unknown): Promise<{ files: { name: string, content: string }[] }>
    }
}

const SILENT_LOGGER = {
    debug:          () => undefined,
    info:           () => undefined,
    warn:           () => undefined,
    error:          () => undefined,
    trace:          () => undefined,
    fatal:          () => undefined,
    isDebugEnabled: () => false,
    isTraceEnabled: () => false,
    isInfoEnabled:  () => false,
    isWarnEnabled:  () => false,
    isErrorEnabled: () => false,
    isFatalEnabled: () => false,
};

/** Instrument `sources` (name -> content) with the instrumenter Stryker's core uses. */
async function instrument(sources: Record<string, string>): Promise<Record<string, string>> {
    const core = Bun.resolveSync('@stryker-mutator/core', import.meta.dir);
    // ast-grep-ignore: no-test-dynamic-await-import -- core's own copy of the instrumenter, a nested dependency found only by path
    const { Instrumenter } = await import(Bun.resolveSync('@stryker-mutator/instrumenter', path.dirname(core))) as InstrumenterModule;
    const files = Object.entries(sources).map(([name, content]) => ({ name, mutate: true, content }));
    const result = await new Instrumenter(SILENT_LOGGER).instrument(files, { plugins: null, excludedMutations: [], ignorers: [], noHeader: false });
    return Object.fromEntries(result.files.map(file => [file.name, file.content]));
}

const T = "import { expect, test } from 'bun:test';\n";
/** An instrumented candidate's body after the header. */
const C = (name: string): string => `\nstryCov_9fa48(${JSON.stringify(name)});\nexport const v = 1;\n`;

interface FixtureSpec {
    /** Project files (path -> content); the candidates among them get the instrumentation header. */
    files:      Record<string, string>
    /** E, as project-relative paths. */
    candidates: string[]
    /** Test files (roots), in order. */
    tests:      Record<string, string>
    /** Further roots (project preloads). */
    roots?:     string[]
    /** K, as project-relative paths. */
    always?:    string[]
    /** Symbolic links: link path -> target. */
    links?:     Record<string, string>
    /** tsconfig.json content; passed as the applicable tsconfig. */
    tsconfig?:  unknown
    /** package.json content (default: an ES module package). */
    pkg?:       unknown
}

interface Expected {
    answer:    ImportScanResult['answer']
    mandatory: string[]
    named:     string[]
    /** A fragment the first reason must contain (dynamic answers). */
    reason?:   string
}

interface Fixture {
    readonly name:   string
    readonly dir:    string
    readonly input:  ImportScanInput
    readonly expect: Expected
}

let root: string;
let header: string;
let workDir: string;
const fixtures = new Map<string, Fixture>();

/** The fixtures, as data; written to disk once in beforeAll. */
const SPECS: [string, FixtureSpec, Expected][] = [];
const fixture = (name: string, spec: FixtureSpec, expected: Expected): void => {
    SPECS.push([name, spec, expected]);
};

// ---- edges (round 8 table) -------------------------------------------------------------------------------------
fixture('s-static', {
    files:      { 'src/a.js': `\nimport './b.js';${C('a')}`, 'src/b.js': C('b'), 'src/c.js': C('c') },
    candidates: ['src/a.js', 'src/b.js', 'src/c.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/a.js', 'src/b.js'], named: [] });
fixture('s-full', {
    files:      { 'src/a.js': `\nexport * from './b.js';${C('a')}`, 'src/b.js': C('b') },
    candidates: ['src/a.js', 'src/b.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => {});\n` },
}, { answer: 'full', mandatory: ['src/a.js', 'src/b.js'], named: [] });
const tsFiles = {
    'src/t.ts': '\nstryCov_9fa48("t");\nexport type T = number;\nexport const t = 1;\n',
    'src/u.ts': '\nstryCov_9fa48("u");\nexport type U = number;\nexport const u = 1;\n',
    'src/v.ts': '\nstryCov_9fa48("v");\nexport const v = 1;\n',
    'src/w.ts': '\nstryCov_9fa48("w");\nexport const w = 1;\n',
};
const tsTest = `${T}import type { T } from './src/t.ts';\nimport { U } from './src/u.ts';\nimport { v } from './src/v.ts';\nconst x: T = 1; const y: U = 2;\ntest('t', () => { expect(x + y + v).toBe(4); });\n`;
fixture('s-type', { files: tsFiles, candidates: Object.keys(tsFiles), tests: { 'a.test.ts': tsTest } }, { answer: 'static', mandatory: ['src/v.ts'], named: [] });
fixture('s-verbatim', {
    files: tsFiles, candidates: Object.keys(tsFiles), tests: { 'a.test.ts': tsTest }, tsconfig: { compilerOptions: { verbatimModuleSyntax: true } },
}, { answer: 'static', mandatory: ['src/v.ts'], named: [] });
// bun keeps an unused import in JavaScript and drops it in TypeScript (measured on bun 1.4.5): the scan must do the same.
fixture('s-unused-js', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z') },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import { v } from './src/a.js';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });
fixture('s-unused-ts', {
    files:      { 'src/a.ts': C('a'), 'src/b.ts': C('b'), 'src/z.ts': C('z') },
    candidates: ['src/a.ts', 'src/b.ts', 'src/z.ts'],
    tests:      { 'a.test.ts': `${T}import { v } from './src/a.ts';\nimport './src/b.ts';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/b.ts'], named: [] });
fixture('ob-test-literal', {
    files:      { 'src/a.js': C('a'), 'src/b.cjs': '\nstryCov_9fa48("b");\nmodule.exports = { v: 1 };\n', 'src/dead.js': C('dead'), 'src/z.js': C('z') },
    candidates: ['src/a.js', 'src/b.cjs', 'src/dead.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}test('t', async () => { await import('./src/a.js'); require('./src/b.cjs'); if (globalThis.never) { await import('./src/dead.js'); } });\n` },
}, { answer: 'static', mandatory: [], named: ['src/a.js', 'src/b.cjs', 'src/dead.js'] });
fixture('ob-preload-literal', {
    files:      { 'src/p.js': C('p'), 'src/z.js': C('z'), 'setup.mjs': "await import('./src/p.js');\n" },
    candidates: ['src/p.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}test('t', () => {});\n` },
    roots:      ['setup.mjs'],
}, { answer: 'static', mandatory: [], named: ['src/p.js'] });
const lazy = { 'src/app.js': `\nexport const page = () => import('./page.js');${C('app')}`, 'src/page.js': C('page'), 'src/z.js': C('z') };
fixture('dyn-source-literal', {
    files: lazy, candidates: Object.keys(lazy), tests: { 'a.test.js': `${T}import './src/app.js';\ntest('t', () => {});\n` },
}, { answer: 'dynamic', mandatory: ['src/app.js'], named: [], reason: 'can load src/page.js through a literal import() or require() outside the test files and preloads (from src/app.js)' });
fixture('dyn-source-literal-k', {
    files: lazy, candidates: Object.keys(lazy), always: ['src/page.js'], tests: { 'a.test.js': `${T}import './src/app.js';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/app.js'], named: [] });
fixture('dyn-covered-literal', {
    files:      { 'src/app.js': `\nimport './page.js';\nexport const page = () => import('./page.js');${C('app')}`, 'src/page.js': C('page'), 'src/z.js': C('z') },
    candidates: ['src/app.js', 'src/page.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/app.js';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/app.js', 'src/page.js'], named: [] });
fixture('cjs-source', {
    files: {
        'src/a.cjs': "\nconst b = require('./b.cjs');\nstryCov_9fa48(\"a\");\nmodule.exports = { b };\n",
        'src/b.cjs': '\nstryCov_9fa48("b");\nmodule.exports = {};\n',
        'src/z.cjs': '\nstryCov_9fa48("z");\nmodule.exports = {};\n',
    },
    candidates: ['src/a.cjs', 'src/b.cjs', 'src/z.cjs'],
    tests:      { 'a.test.js': `${T}test('t', () => { expect(require('./src/a.cjs').b).toEqual({}); });\n` },
}, { answer: 'dynamic', mandatory: [], named: ['src/a.cjs'], reason: 'can load src/b.cjs' });
fixture('p-resolve', {
    files:      { 'src/a.js': C('a'), 'src/x.cjs': '\nstryCov_9fa48("x");\nmodule.exports = {};\n', 'helper.js': "export const where = () => require.resolve('./src/x.cjs');\n" },
    candidates: ['src/a.js', 'src/x.cjs'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nimport { where } from './helper.js';\ntest('t', () => { expect(where()).toContain('x.cjs'); });\n` },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'can load src/x.cjs' });

// ---- unknowns: anything outside the recognised subset -------------------------------------------------------------
const unknown = (name: string, helper: string, reason = 'helper.js'): void => fixture(name, {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z'), 'src/x.cjs': '\nstryCov_9fa48("x");\nmodule.exports = {};\n', 'helper.js': helper },
    candidates: ['src/a.js', 'src/x.cjs', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nimport { load } from './helper.js';\ntest('t', async () => { await load(); });\n` },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason });
unknown('u-computed', "const name = './src/x.cjs';\nexport const load = () => import(name);\n");
unknown('u-alias-require', "const r = require;\nexport const load = () => r('./src/x.cjs');\n");
// bun's printer turns module['require'](…) into a plain require(…): a literal load from project code.
unknown('u-module-require', "export const load = () => { try { return module['require']('./src/x.cjs'); } catch { return undefined; } };\n");
unknown('u-meta-require', "export const load = () => import.meta.require('./src/x.cjs');\n");
unknown('u-create-require', "import { createRequire } from 'node:module';\nexport const load = () => createRequire(import.meta.url)('./src/x.cjs');\n");
unknown('u-eval', "export const load = () => (0, eval)(\"import('\" + new URL('./src/x.cjs', import.meta.url).href + \"')\");\n");
unknown('u-function', "export const load = () => new Function('p', 'return import(p)')(new URL('./src/x.cjs', import.meta.url).href);\n");
unknown('u-string', "export const load = async () => 'this text says require and nothing loads';\n");
unknown('r-unresolved-rel', "export const load = async () => { try { await import('./missing.js'); } catch {} };\n", 'cannot resolve ./missing.js from helper.js');
unknown('r-unresolved-bare', "export const load = async () => { try { require('not-installed-anywhere'); } catch {} };\n", 'cannot resolve not-installed-anywhere from helper.js');
// Added by the amendments (section G), and the require() forms of B.2.
unknown('g-module-computed', "export const load = (key) => module[key]('./src/x.cjs');\n", 'a computed member access on module in helper.js');
unknown('g-module-constructor-load', "export const load = () => module.constructor._load('./src/x.cjs');\n", 'in helper.js');
unknown('g-function-alias', "const F = Function;\nexport const load = () => new F('return 1')();\n", 'the Function constructor is used in helper.js');
unknown('g-function-passed', "export const load = (make = Function) => make('return 1')();\n", 'the Function constructor is used in helper.js');
unknown('g-meta-computed', "export const load = (key) => import.meta[key]('./src/x.cjs');\n", 'import.meta used other than through a named property in helper.js');
// A string key that names a loader on a global object: the word rules catch it.
unknown('g-global-literal-require', "export const load = () => globalThis['require']('./src/x.cjs');\n", 'the word require appears outside code (in a string, a template or a regular expression) in helper.js');
unknown('g-global-literal-eval', "export const load = () => globalThis['eval']('1');\n", 'eval is used in helper.js');
// A call through a computed key on a global object can reach a loader the scan does not see.
unknown('g-global-computed-call', "export const load = () => globalThis[process.env.TEST_MODULE_LOADER](new URL('./src/x.cjs', import.meta.url).pathname);\n", 'a call through a computed key on globalThis in helper.js');
unknown('g-global-computed-optional-call', "export const load = (key) => window[key]?.('./src/x.cjs');\n", 'a call through a computed key on window in helper.js');
// bun's printer keeps the grouping parentheses around an optional computed member.
unknown('g-global-computed-grouped-optional-call', "export const load = (key) => (globalThis?.[key])('./src/x.cjs');\n", 'a call through a computed key on globalThis in helper.js');
// A computed key on a global object that is only read, written or deleted loads nothing (copying globals).
fixture('g-global-computed', {
    files: {
        'src/a.js':  C('a'),
        'src/z.js':  C('z'),
        'helper.js': [
            'export const load = async (key) => [globalThis[key], window[key], self[key], global[key]];',
            'export const copy = (keys, window) => { for (const k of keys) { globalThis[k] = window[k]; delete self[k]; } };',
            'export const define = (k, window) => Object.defineProperty(globalThis, k, { get: () => window[k] });',
            '',
        ].join('\n'),
    },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nimport { load } from './helper.js';\ntest('t', async () => { await load('x'); });\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });
// Issue #3: a [test].preload that copies jsdom's globals.
fixture('g-issue3-dom-preload', {
    files: {
        'src/a.ts':              C('a'),
        'src/z.ts':              C('z'),
        'src/editor/testdom.ts': [
            'const dom = { window: { document: {}, navigator: {} } };',
            'const { window } = dom;',
            'const g = globalThis as unknown as Record<string, unknown>;',
            'for (const key of Object.keys(window)) {',
            '    if (!(key in g)) {',
            '        g[key] = (window as unknown as Record<string, unknown>)[key];',
            '    }',
            '}',
            '',
        ].join('\n'),
    },
    candidates: ['src/a.ts', 'src/z.ts'],
    tests:      { 'a.test.ts': `${T}import './src/a.ts';\ntest('t', () => {});\n` },
    roots:      ['src/editor/testdom.ts'],
}, { answer: 'static', mandatory: ['src/a.ts'], named: [] });
unknown('req-passed', "const call = (fn, x) => fn(x);\nexport const load = () => call(require, './src/x.cjs');\n", 'a computed, aliased or passed require in helper.js');
unknown('req-computed', "export const load = (key) => require[key]('./src/x.cjs');\n", 'in helper.js');
unknown('req-member', "export const load = () => globalThis.require('./src/x.cjs');\n", 'a require reached through a member access (x.require) in helper.js');
unknown('req-variable', "const name = './src/x.cjs';\nexport const load = () => require(name);\n", 'a computed, aliased or passed require in helper.js');
unknown('req-template', 'export const load = () => require(`./src/x.cjs`);\n', 'a computed, aliased or passed require in helper.js');
unknown('req-two-arguments', "export const load = () => require('./src/x.cjs', {});\n", 'a computed, aliased or passed require in helper.js');
unknown('req-source-literal', "export const load = () => require('./src/x.cjs');\n", 'can load src/x.cjs through a literal import() or require() outside the test files and preloads (from helper.js)');
fixture('req-typeof', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z'), 'helper.js': "export const load = async () => typeof require === 'function' && typeof module === 'object';\n" },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nimport { load } from './helper.js';\ntest('t', async () => { await load(); });\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });
fixture('c-comment', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z'), 'helper.js': "// we require( this to stay a comment\n/* import('./src/z.js') */\nexport const load = async () => 1;\n" },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nimport { load } from './helper.js';\ntest('t', async () => { await load(); });\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });

// ---- resolution -----------------------------------------------------------------------------------------------------
const aliasFiles = { 'src/a.ts': '\nstryCov_9fa48("a");\nexport const a = 1;\n', 'src/z.ts': '\nstryCov_9fa48("z");\nexport const z = 1;\n' };
const aliasTest = { 'a.test.ts': `${T}import { a } from '@app/a.ts';\ntest('t', () => { expect(a).toBe(1); });\n` };
fixture('r-tsconfig-alias', {
    files: aliasFiles, candidates: ['src/a.ts', 'src/z.ts'], tests: aliasTest, tsconfig: { compilerOptions: { baseUrl: '.', paths: { '@app/*': ['./src/*'] } } },
}, { answer: 'static', mandatory: ['src/a.ts'], named: [] });
fixture('r-tsconfig-extends', {
    files:      { ...aliasFiles, 'tsconfig.base.json': '{ // a comment\n "compilerOptions": { "baseUrl": ".", "paths": { "@app/*": ["./src/*"] }, }, }\n' },
    candidates: ['src/a.ts', 'src/z.ts'],
    tests:      aliasTest,
    tsconfig:   { 'extends': './tsconfig.base.json', compilerOptions: { strict: true } },
}, { answer: 'static', mandatory: ['src/a.ts'], named: [] });
fixture('r-hash-imports', {
    files:      { 'src/esm.js': C('esm'), 'src/cjs.cjs': '\nstryCov_9fa48("cjs");\nmodule.exports = {};\n', 'src/z.js': C('z') },
    candidates: ['src/cjs.cjs', 'src/esm.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import '#dep';\ntest('t', () => {});\n` },
    pkg:        { type: 'module', imports: { '#dep': { 'import': './src/esm.js', require: './src/cjs.cjs' } } },
}, { answer: 'dynamic', mandatory: [], named: [], reason: '#dep from a.test.js resolves differently for import and require' });
const adapter = "export const loadFlag = () => import('../../src/flag.js');\n";
const adapterTest = `${T}import './src/a.js';\nimport { loadFlag } from 'probe-adapter';\ntest('t', async () => { expect((await loadFlag()).v).toBe(1); });\n`;
const adapterPackage = '{ "name": "probe-adapter", "type": "module", "main": "index.mjs" }\n';
fixture('r-workspace', {
    files:      { 'src/a.js': C('a'), 'src/flag.js': C('flag'), 'packages/probe-adapter/index.mjs': adapter, 'packages/probe-adapter/package.json': adapterPackage },
    candidates: ['src/a.js', 'src/flag.js'],
    tests:      { 'a.test.js': adapterTest },
    links:      { 'node_modules/probe-adapter': '../packages/probe-adapter' },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'can load src/flag.js through a literal import() or require() outside the test files and preloads (from packages/probe-adapter/index.mjs)' });
fixture('r-package', {
    files:      { 'src/a.js': C('a'), 'src/flag.js': C('flag'), 'node_modules/probe-adapter/index.mjs': adapter, 'node_modules/probe-adapter/package.json': adapterPackage },
    candidates: ['src/a.js', 'src/flag.js'],
    tests:      { 'a.test.js': adapterTest },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });
fixture('i-shared-realpath', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z') },
    candidates: ['src/a.js', 'src/alias-a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => {});\n` },
    links:      { 'src/alias-a.js': 'a.js' },
}, { answer: 'static', mandatory: ['src/a.js', 'src/alias-a.js'], named: [] });

// ---- the helper must execute nothing of the project ---------------------------------------------------------------
const sentinel = (file: string): string => `import { writeFileSync } from 'node:fs';\nwriteFileSync(new URL('./${file}', import.meta.url), 'ran');\n`;
fixture('m-macro', {
    files: {
        'src/a.js': `\nimport { m } from '../macro.js' with { type: 'macro' };\nexport const built = m();${C('a')}`,
        'src/z.js': C('z'),
        'macro.js': `${sentinel('MACRO-RAN')}export function m() { return 1; }\n`,
    },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}test('t', async () => { await import('./src/a.js'); });\n` },
}, { answer: 'dynamic', mandatory: [], named: ['src/a.js'], reason: 'a macro import in src/a.js' });
fixture('b-bunfig', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z'), 'boom.js': sentinel('PRELOAD-RAN'), 'bunfig.toml': 'preload = ["./boom.js"]\n' },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: [] });

// ---- the eager-import failures of the design's cost table: named, so nothing is left out -----------------------------
fixture('eagerfail-cjs', {
    files:      { 'src/e.cjs': "\nstryCov_9fa48(\"e.top\");\nif (!globalThis.dom) { throw new Error('no dom'); }\nmodule.exports = { v: 1 };\n" },
    candidates: ['src/e.cjs'],
    tests:      { 'a.test.js': `${T}test('A', () => { globalThis.dom = true; expect(require('./src/e.cjs').v).toBe(1); });\n` },
}, { answer: 'full', mandatory: [], named: ['src/e.cjs'] });
fixture('eagerfail-esm', {
    files:      { 'src/e.js': "\nstryCov_9fa48(\"e.top\");\nif (!globalThis.dom) { throw new Error('no dom'); }\nexport const v = 1;\n" },
    candidates: ['src/e.js'],
    tests:      { 'a.test.js': `${T}test('A', async () => { globalThis.dom = true; expect((await import('./src/e.js')).v).toBe(1); });\n` },
}, { answer: 'full', mandatory: [], named: ['src/e.js'] });

// ---- the reviewer's counterexample (gate / flag / probe-adapter) and its variants ----------------------------------
const gateFiles = {
    'setup.js':    'globalThis.featureReady = true;\n',
    'src/gate.js': '\nstryCov_9fa48("gate.enabled");\nexport const enabled = globalThis.featureReady === true;\n',
    'src/flag.js': '\nstryCov_9fa48("flag.value");\nexport const value = true;\n',
};
const gateTest = (importLine: string): Record<string, string> => ({
    'a.test.js': `${T}import './setup.js';\nimport { enabled } from './src/gate.js';\n${importLine}\ntest('T', async () => { expect(enabled ? (await loadFlag()).value : true).toBe(true); });\n`,
});
const gateAdapter = "export const loadFlag = () => import('../../src/flag.js');\n";
const gate = (name: string, spec: Omit<FixtureSpec, 'candidates' | 'tests'> & { importLine: string }, expected: Expected): void => fixture(name, {
    ...spec, files: { ...gateFiles, ...spec.files }, candidates: ['src/flag.js', 'src/gate.js'], tests: gateTest(spec.importLine),
}, expected);
gate('gate-base', {
    files:      { 'node_modules/probe-adapter/package.json': adapterPackage, 'node_modules/probe-adapter/index.mjs': gateAdapter },
    importLine: "import { loadFlag } from 'probe-adapter';",
}, { answer: 'static', mandatory: ['src/gate.js'], named: [] });
gate('gate-ws-symlink', {
    files:      { 'packages/probe-adapter/package.json': adapterPackage, 'packages/probe-adapter/index.mjs': gateAdapter },
    links:      { 'node_modules/probe-adapter': '../packages/probe-adapter' },
    importLine: "import { loadFlag } from 'probe-adapter';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: 'can load src/flag.js' });
gate('gate-alias-loader', {
    files:      { 'helpers/loader.js': "const r = require;\nexport const loadFlag = async () => r('../src/flag.js');\n" },
    importLine: "import { loadFlag } from './helpers/loader.js';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: 'a computed, aliased or passed require in helpers/loader.js' });
gate('gate-cond-exports', {
    files:      { 'helpers/loader.js': "export const loadFlag = () => import('#flag');\n", 'src/stub.cjs': 'module.exports = { value: true };\n' },
    pkg:        { type: 'module', imports: { '#flag': { 'import': './src/flag.js', require: './src/stub.cjs' } } },
    importLine: "import { loadFlag } from './helpers/loader.js';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: '#flag from helpers/loader.js resolves differently for import and require' });
gate('gate-ts-alias', {
    files:      { 'helpers/loader.js': "export const loadFlag = () => import('@flag');\n" },
    tsconfig:   { compilerOptions: { baseUrl: '.', paths: { '@flag': ['./src/flag.js'] } } },
    importLine: "import { loadFlag } from './helpers/loader.js';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: 'can load src/flag.js' });
// The loader guarded by a value that bun's transpiler folds differently from `bun test` (NODE_ENV "development" or the
// runner's own; process.browser true): read folded, the guarded import() vanished and the scan answered static. This
// process has NODE_ENV "test", which the helper inherits; the test after the table runs the first under other values.
gate('gate-node-env-test', {
    files:      { 'helpers/loader.js': "export const loadFlag = () => process.env.NODE_ENV === 'test' ? import('../src/flag.js') : Promise.resolve({ value: true });\n" },
    importLine: "import { loadFlag } from './helpers/loader.js';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: 'can load src/flag.js' });
gate('gate-not-browser', {
    files:      { 'helpers/loader.js': "export const loadFlag = () => !process.browser ? import('../src/flag.js') : Promise.resolve({ value: true });\n" },
    importLine: "import { loadFlag } from './helpers/loader.js';",
}, { answer: 'dynamic', mandatory: ['src/gate.js'], named: [], reason: 'can load src/flag.js' });
gate('gate-cli-preload', {
    files:      { 'pre.mjs': "globalThis.loadFlag = () => import('./src/flag.js');\n" },
    roots:      ['pre.mjs'],
    importLine: 'const loadFlag = () => globalThis.loadFlag();',
}, { answer: 'full', mandatory: ['src/gate.js'], named: ['src/flag.js'] });
gate('gate-preload-mock', {
    files: {
        'node_modules/probe-adapter/package.json': adapterPackage,
        'node_modules/probe-adapter/index.mjs':    'export const loadFlag = async () => ({ value: true });\n',
        'pre.mjs':                                 "import { mock } from 'bun:test';\nmock.module('probe-adapter', () => ({ loadFlag: () => import('./src/flag.js') }));\n",
    },
    roots:      ['pre.mjs'],
    importLine: "import { loadFlag } from 'probe-adapter';",
}, { answer: 'full', mandatory: ['src/gate.js'], named: ['src/flag.js'] });

// ---- an unusable applicable tsconfig (amendments B.4, G) -------------------------------------------------------------
const plainFiles = { 'src/a.js': C('a'), 'src/z.js': C('z') };
const plainTest = { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => {});\n` };
fixture('t-tsconfig-unparseable', {
    files: plainFiles, candidates: ['src/a.js', 'src/z.js'], tests: plainTest, tsconfig: '{ "compilerOptions": { bad',
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'cannot be read' });
fixture('t-tsconfig-extends-missing', {
    files: plainFiles, candidates: ['src/a.js', 'src/z.js'], tests: plainTest, tsconfig: { 'extends': './nowhere.json' },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'the tsconfig base ./nowhere.json cannot be found' });
fixture('t-tsconfig-unparseable-full', {
    files: plainFiles, candidates: ['src/a.js'], tests: plainTest, tsconfig: '{ "compilerOptions": { bad',
}, { answer: 'full', mandatory: ['src/a.js'], named: [] });

// ---- code review fixes: the reviewers' triggers -------------------------------------------------------------------
// typeof evaluates its operand: `typeof require('…')` loads the file.
unknown('req-typeof-call', "export const load = async () => typeof require('./src/x.cjs');\n", 'can load src/x.cjs through a literal import() or require() outside the test files and preloads (from helper.js)');
fixture('req-typeof-call-root', {
    files:      { 'src/a.js': C('a'), 'src/x.cjs': '\nstryCov_9fa48("x");\nmodule.exports = {};\n', 'src/z.js': C('z') },
    candidates: ['src/a.js', 'src/x.cjs', 'src/z.js'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\ntest('t', () => { expect(typeof require('./src/x.cjs')).toBe('object'); });\n` },
}, { answer: 'static', mandatory: ['src/a.js'], named: ['src/x.cjs'] });
// A loader reached through process.getBuiltinModule, with the module and the method names computed.
unknown('u-get-builtin-module', "export const load = () => {\n  const getter = process.getBuiltinModule;\n  const mod = getter('module');\n  const req = mod['create' + 'Require'](import.meta.url);\n  return req('./src/x.cjs');\n};\n", 'getBuiltinModule is used in helper.js');
// A parameter that shadows require: its call proves nothing, so it cannot complete `full`.
fixture('req-shadowed-root', {
    files:      { 'src/a.js': C('a'), 'src/x.cjs': '\nstryCov_9fa48("x");\nmodule.exports = {};\n' },
    candidates: ['src/a.js', 'src/x.cjs'],
    tests:      { 'a.test.js': `${T}import './src/a.js';\nfunction f(require) { return require('./src/x.cjs'); }\ntest('t', () => { expect(f(() => 1)).toBe(1); });\n` },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'a computed, aliased or passed require in a.test.js' });
// The automatic JSX runtime: bun imports <jsxImportSource>/jsx-dev-runtime (or jsx-runtime) into every file with JSX.
// Which of the two a `bun test` child loads can differ from the one the scan's transpiler prints, so the generated
// import is never followed: ignored while both runtimes are package code, a reason once either is project code.
const runtimeFiles = {
    'jsx-runtime.js':     'export const jsx = (type, props) => ({ type, props });\nexport const jsxs = jsx;\nexport const Fragment = "F";\n',
    'jsx-dev-runtime.js': 'export const jsxDEV = (type, props) => ({ type, props });\nexport const Fragment = "F";\n',
};
const runtimePackage = (name: string, only?: keyof typeof runtimeFiles): Record<string, string> => {
    const files = only === undefined ? runtimeFiles : { [only]: runtimeFiles[only] };
    const exports = Object.fromEntries(Object.keys(files).map(file => [`./${file.replace(/\.js$/, '')}`, `./${file}`]));
    return { 'package.json': JSON.stringify({ name, type: 'module', exports }), ...files };
};
const under = (dir: string, files: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(files).map(([rel, text]) => [`${dir}/${rel}`, text]));
const jsxApp = { 'src/app.tsx': '\nstryCov_9fa48("app");\nexport const App = () => <div>app</div>;\n', 'src/z.tsx': C('z') };
const jsxTest = { 'a.test.tsx': `${T}import { App } from './src/app.tsx';\ntest('t', () => { expect(<App />).toBeDefined(); });\n` };
const jsxReason = (source: string): string => `the JSX runtime that bun adds to a.test.tsx (${source}/jsx-dev-runtime or ${source}/jsx-runtime) is project code or a mutated file, and the scan cannot tell which of the two the tests load`;
fixture('jsx-real-react', {
    files: { ...jsxApp, ...under('node_modules/react', runtimePackage('react')) }, candidates: ['src/app.tsx', 'src/z.tsx'], tests: jsxTest,
}, { answer: 'static', mandatory: ['src/app.tsx'], named: [] });
fixture('jsx-package-dev-runtime-only', {
    files: { ...jsxApp, ...under('node_modules/react', runtimePackage('react', 'jsx-dev-runtime.js')) }, candidates: ['src/app.tsx', 'src/z.tsx'], tests: jsxTest,
}, { answer: 'static', mandatory: ['src/app.tsx'], named: [] });
fixture('jsx-package-runtime-only', {
    files: { ...jsxApp, ...under('node_modules/react', runtimePackage('react', 'jsx-runtime.js')) }, candidates: ['src/app.tsx', 'src/z.tsx'], tests: jsxTest,
}, { answer: 'static', mandatory: ['src/app.tsx'], named: [] });
fixture('jsx-workspace-react', {
    files:      { ...jsxApp, ...under('packages/react', runtimePackage('react')), 'packages/react/jsx-dev-runtime.js': `\nstryCov_9fa48("rt");\n${runtimeFiles['jsx-dev-runtime.js']}` },
    candidates: ['packages/react/jsx-dev-runtime.js', 'src/app.tsx', 'src/z.tsx'],
    tests:      jsxTest,
    links:      { 'node_modules/react': '../packages/react' },
}, { answer: 'dynamic', mandatory: ['src/app.tsx'], named: [], reason: jsxReason('react') });
fixture('jsx-import-source', {
    files: {
        ...jsxApp, ...under('node_modules/react', runtimePackage('react')), ...under('packages/mini', runtimePackage('mini')),
        'packages/mini/jsx-runtime.js': `\nstryCov_9fa48("mini");\n${runtimeFiles['jsx-runtime.js']}`,
    },
    candidates: ['packages/mini/jsx-runtime.js', 'src/app.tsx', 'src/z.tsx'],
    tests:      jsxTest,
    links:      { 'node_modules/mini': '../packages/mini' },
    tsconfig:   { compilerOptions: { jsxImportSource: 'mini' } },
}, { answer: 'dynamic', mandatory: ['src/app.tsx'], named: [], reason: jsxReason('mini') });
// The reviewer's case (b): both runtimes of a workspace import source are mutated; only one of them is loaded.
fixture('jsx-import-source-both-runtimes', {
    files: {
        ...jsxApp, ...under('packages/mini', runtimePackage('mini')),
        'packages/mini/jsx-runtime.js':     `\nstryCov_9fa48("mini");\n${runtimeFiles['jsx-runtime.js']}`,
        'packages/mini/jsx-dev-runtime.js': `\nstryCov_9fa48("minidev");\n${runtimeFiles['jsx-dev-runtime.js']}`,
    },
    candidates: ['packages/mini/jsx-dev-runtime.js', 'packages/mini/jsx-runtime.js', 'src/app.tsx', 'src/z.tsx'],
    tests:      jsxTest,
    links:      { 'node_modules/mini': '../packages/mini' },
    tsconfig:   { compilerOptions: { jsxImportSource: 'mini' } },
}, { answer: 'dynamic', mandatory: ['src/app.tsx'], named: [], reason: jsxReason('mini') });
// A project import source whose runtimes have no extension: project code by their real path, whatever their name.
fixture('jsx-import-source-extensionless', {
    files: {
        'src/app.tsx':           '/** @jsxImportSource ../local */\nstryCov_9fa48("app");\nexport const App = () => <div>app</div>;\n',
        'src/z.tsx':             C('z'),
        'local/jsx-runtime':     runtimeFiles['jsx-runtime.js'],
        'local/jsx-dev-runtime': runtimeFiles['jsx-dev-runtime.js'],
    },
    candidates: ['src/app.tsx', 'src/z.tsx'],
    tests:      { 'a.test.ts': `${T}import { App } from './src/app.tsx';\ntest('t', () => { expect(App()).toBeDefined(); });\n` },
}, {
    answer:    'dynamic',
    mandatory: ['src/app.tsx'],
    named:     [],
    reason:    'the JSX runtime that bun adds to src/app.tsx (../local/jsx-dev-runtime or ../local/jsx-runtime) is project code or a mutated file, and the scan cannot tell which of the two the tests load',
});
// The reviewer's case (a): an import written in a file without JSX is an ordinary import, with no sibling.
fixture('jsx-runtime-written-import', {
    files:      { 'src/jsx-dev-runtime.js': C('dev'), 'src/jsx-runtime.js': C('prod') },
    candidates: ['src/jsx-dev-runtime.js', 'src/jsx-runtime.js'],
    tests:      { 'a.test.js': `${T}import './src/jsx-dev-runtime';\ntest('t', () => {});\n` },
}, { answer: 'static', mandatory: ['src/jsx-dev-runtime.js'], named: [] });
fixture('jsx-classic', {
    files:      { 'src/app.tsx': '\nstryCov_9fa48("app");\nconst React = { createElement: (type: string) => type };\nexport const App = () => <div>app</div>;\n', 'src/z.tsx': C('z') },
    candidates: ['src/app.tsx', 'src/z.tsx'],
    tests:      { 'a.test.tsx': `${T}import { App } from './src/app.tsx';\ntest('t', () => { expect(App()).toBe('div'); });\n` },
    tsconfig:   { compilerOptions: { jsx: 'react' } },
}, { answer: 'static', mandatory: ['src/app.tsx'], named: [] });
fixture('jsx-no-runtime', {
    files: jsxApp, candidates: ['src/app.tsx', 'src/z.tsx'], tests: jsxTest,
}, { answer: 'dynamic', mandatory: ['src/app.tsx'], named: [], reason: 'cannot resolve react/jsx-dev-runtime from a.test.tsx' });
// A .jsx file is read like a .tsx one: the runtime import bun adds to it is ignored while package code, a reason once project code.
const jsxFileApp = { 'src/app.jsx': '\nstryCov_9fa48("app");\nexport const App = () => <div>app</div>;\n', 'src/z.jsx': C('z') };
const jsxFileTest = { 'a.test.js': `${T}import { App } from './src/app.jsx';\ntest('t', () => { expect(App()).toBeDefined(); });\n` };
fixture('jsx-file-real-react', {
    files: { ...jsxFileApp, ...under('node_modules/react', runtimePackage('react')) }, candidates: ['src/app.jsx', 'src/z.jsx'], tests: jsxFileTest,
}, { answer: 'static', mandatory: ['src/app.jsx'], named: [] });
fixture('jsx-file-workspace-react', {
    files:      { ...jsxFileApp, ...under('packages/react', runtimePackage('react')), 'packages/react/jsx-dev-runtime.js': `\nstryCov_9fa48("rt");\n${runtimeFiles['jsx-dev-runtime.js']}` },
    candidates: ['packages/react/jsx-dev-runtime.js', 'src/app.jsx', 'src/z.jsx'],
    tests:      jsxFileTest,
    links:      { 'node_modules/react': '../packages/react' },
}, {
    answer:    'dynamic',
    mandatory: ['src/app.jsx'],
    named:     [],
    reason:    'the JSX runtime that bun adds to src/app.jsx (react/jsx-dev-runtime or react/jsx-runtime) is project code or a mutated file, and the scan cannot tell which of the two the tests load',
});
fixture('jsx-file-no-runtime', {
    files: jsxFileApp, candidates: ['src/app.jsx', 'src/z.jsx'], tests: jsxFileTest,
}, { answer: 'dynamic', mandatory: ['src/app.jsx'], named: [], reason: 'cannot resolve react/jsx-dev-runtime from src/app.jsx' });
// .mts is an ES module and .cts CommonJS: an import of either, from either, is a static edge, and a test's literal require() a named one.
fixture('ext-mts-cts', {
    files: {
        'src/a.mts': `\nimport { c } from './c.cts';\nstryCov_9fa48("a");\nexport const a: number = c;\n`,
        'src/b.cts': '\nstryCov_9fa48("b");\nconst b: number = 2;\nmodule.exports = { b };\n',
        'src/c.cts': '\nstryCov_9fa48("c");\nmodule.exports = { c: 1 };\n',
        'src/z.mts': C('z'),
    },
    candidates: ['src/a.mts', 'src/b.cts', 'src/c.cts', 'src/z.mts'],
    tests:      { 'a.test.ts': `${T}import { a } from './src/a.mts';\ntest('t', () => { expect(a + require('./src/b.cts').b).toBe(3); });\n` },
}, { answer: 'static', mandatory: ['src/a.mts', 'src/c.cts'], named: ['src/b.cts'] });
// A dual package: ignored while both targets are package code; compared once one of them is a candidate.
const dualFiles = {
    'node_modules/dual/package.json': JSON.stringify({ name: 'dual', type: 'module', exports: { '.': { 'import': './esm.js', require: './cjs.cjs' } } }),
    'node_modules/dual/esm.js':       C('esm'),
    'node_modules/dual/cjs.cjs':      'module.exports = {};\n',
    'src/a.js':                       C('a'),
    'src/z.js':                       C('z'),
};
const dualTest = { 'a.test.js': `${T}import './src/a.js';\nimport 'dual';\ntest('t', () => {});\n` };
fixture('r-dual-package', { files: dualFiles, candidates: ['src/a.js', 'src/z.js'], tests: dualTest }, { answer: 'static', mandatory: ['src/a.js'], named: [] });
fixture('r-dual-package-candidate', {
    files: dualFiles, candidates: ['node_modules/dual/esm.js', 'src/a.js', 'src/z.js'], tests: dualTest,
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'dual from a.test.js resolves differently for import and require' });
// A nested tsconfig.json that bun reads beside a test file must parse.
fixture('t-nested-tsconfig-unparseable', {
    files:      { 'src/a.js': C('a'), 'src/z.js': C('z'), 'pkg/tsconfig.json': '{ "compilerOptions": { bad' },
    candidates: ['src/a.js', 'src/z.js'],
    tests:      { 'pkg/a.test.js': `${T}import '../src/a.js';\ntest('t', () => {});\n` },
}, { answer: 'dynamic', mandatory: ['src/a.js'], named: [], reason: 'the tsconfig.json pkg/tsconfig.json cannot be parsed' });

/** Write one fixture project and return its scan input. */
async function writeFixture(name: string, spec: FixtureSpec): Promise<{ dir: string, input: ImportScanInput }> {
    const dir = path.join(root, name);
    const abs = (rel: string): string => path.join(dir, rel);
    const write = async (rel: string, text: string): Promise<void> => {
        await mkdir(path.dirname(abs(rel)), { recursive: true });
        await writeFile(abs(rel), text);
    };
    await write('package.json', JSON.stringify(spec.pkg ?? { type: 'module' }));
    const candidates = new Set(spec.candidates);
    await Promise.all(Object.entries({ ...spec.files, ...spec.tests }).map(([rel, text]) => write(rel, candidates.has(rel) ? header + text : text)));
    for(const [link, target] of Object.entries(spec.links ?? {})) {
        // eslint-disable-next-line no-await-in-loop -- at most one link per fixture, and its directory must exist before it
        await mkdir(path.dirname(abs(link)), { recursive: true });
        // eslint-disable-next-line no-await-in-loop -- at most one link per fixture
        await symlink(target, abs(link));
    }
    let tsconfig: string | null = null;
    if(spec.tsconfig !== undefined) {
        tsconfig = abs('tsconfig.json');
        await write('tsconfig.json', typeof spec.tsconfig === 'string' ? spec.tsconfig : JSON.stringify(spec.tsconfig));
    }
    return {
        dir,
        input: {
            eager:      spec.candidates.map(rel => abs(rel)).toSorted((a, b) => a.localeCompare(b)),
            roots:      [...Object.keys(spec.tests), ...spec.roots ?? []].map(rel => abs(rel)),
            tests:      Object.keys(spec.tests).map(rel => abs(rel)),
            always:     (spec.always ?? []).map(rel => abs(rel)),
            tsconfig,
            projectDir: dir,
        },
    };
}

/** The scan's answer with paths made relative to the fixture, for comparison with the table. */
function relative(dir: string, result: ImportScanResult): Expected & { reasons: readonly string[] } {
    const rel = (file: string): string => path.relative(dir, file);
    return { answer: result.answer, mandatory: result.mandatory.map(file => rel(file)), named: result.named.map(file => rel(file)), reasons: result.reasons };
}

/** Babel, inside the instrumenter, warns on stderr about the age of its browser data unless told not to. */
const BROWSERSLIST_QUIET = 'BROWSERSLIST_IGNORE_OLD_DATA';
const browserslistQuiet = process.env[BROWSERSLIST_QUIET];

beforeAll(async () => {
    process.env[BROWSERSLIST_QUIET] = '1';
    // Resolved (macOS: /var -> /private/var): the private directory check refuses a symlinked ancestor.
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-')));
    workDir = path.join(root, '.work');
    // The real header of the installed instrumenter: everything it puts before the first statement of a file.
    const probeFile = path.join(root, 'probe.js');
    const instrumented = await instrument({ [probeFile]: 'export const n = 1 + 2;\n' });
    header = instrumented[probeFile].slice(0, instrumented[probeFile].indexOf('export const n'));
    for(const [name, spec, expected] of SPECS) {
        // eslint-disable-next-line no-await-in-loop -- fixtures are written one after another; together they take a few milliseconds
        const { dir, input } = await writeFixture(name, spec);
        fixtures.set(name, { name, dir, input, expect: expected });
    }
});

/** Put an environment variable back as it was. */
function restoreEnv(name: string, value: string | undefined): void {
    if(value === undefined) {
        delete process.env[name];
    } else {
        process.env[name] = value;
    }
}

afterEach(() => {
    // runImportScan spawns and writes through the preload's shared mocks, which record every call.
    resetChildProcessMocks();
    resetFsMocks();
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    restoreEnv(BROWSERSLIST_QUIET, browserslistQuiet);
});

describe('the import scan helper on the fixture table (real bun, launched as the runner launches it)', () => {
    it.each(SPECS.map(([name]) => name))('%s', async (name) => {
        const { dir, input, expect: expected } = fixtures.get(name)!;
        const report = await runImportScan(input, { bunPath: process.execPath, workDir });

        expect(report.failure).toBeNull();
        const got = relative(dir, report.result);
        expect({ answer: got.answer, mandatory: got.mandatory, named: got.named }).toEqual({ answer: expected.answer, mandatory: expected.mandatory, named: expected.named });
        if(expected.answer === 'dynamic') {
            expect(got.reasons).toHaveLength(1);
            expect(got.reasons[0]).toContain(expected.reason ?? '');
        } else {
            expect(got.reasons).toEqual([]);
        }
    });

    it('runs no macro of the project (m-macro) and reads no bunfig of the project (b-bunfig), even through BUN_OPTIONS', async () => {
        const macro = fixtures.get('m-macro')!;
        const bunfig = fixtures.get('b-bunfig')!;
        const saved = process.env.BUN_OPTIONS;
        process.env.BUN_OPTIONS = `--preload ${path.join(bunfig.dir, 'boom.js')}`;
        try {
            const macroReport = await runImportScan(macro.input, { bunPath: process.execPath, workDir });
            expect(macroReport.failure).toBeNull();
            const bunfigReport = await runImportScan(bunfig.input, { bunPath: process.execPath, workDir });
            expect(bunfigReport.failure).toBeNull();
        } finally {
            restoreEnv('BUN_OPTIONS', saved);
        }

        await expect(readFile(path.join(macro.dir, 'MACRO-RAN'), 'utf8')).rejects.toThrow('ENOENT');
        await expect(readFile(path.join(bunfig.dir, 'PRELOAD-RAN'), 'utf8')).rejects.toThrow('ENOENT');
    });

    it('keeps the NODE_ENV guard (gate-node-env-test) whatever NODE_ENV and BUN_ENV the runner has, which bun\'s transpiler would fold it to', async () => {
        const { dir, input } = fixtures.get('gate-node-env-test')!;
        const saved = { NODE_ENV: process.env.NODE_ENV, BUN_ENV: process.env.BUN_ENV };
        const answers: string[][] = [];
        try {
            for(const env of [{}, { NODE_ENV: 'test' }, { NODE_ENV: 'production' }, { NODE_ENV: 'test', BUN_ENV: 'production' }]) {
                delete process.env.NODE_ENV;
                delete process.env.BUN_ENV;
                Object.assign(process.env, env);
                // eslint-disable-next-line no-await-in-loop -- one environment after another
                const report = await runImportScan(input, { bunPath: process.execPath, workDir });
                answers.push([relative(dir, report.result).answer, ...report.result.reasons]);
            }
        } finally {
            restoreEnv('NODE_ENV', saved.NODE_ENV);
            restoreEnv('BUN_ENV', saved.BUN_ENV);
        }

        const expected = ['dynamic', 'project code can load src/flag.js through a literal import() or require() outside the test files and preloads (from helpers/loader.js)'];
        expect(answers).toEqual([expected, expected, expected, expected]);
    });

    it('the control: bun run from the project directory does run its bunfig preload, so the b-bunfig sentinel works', async () => {
        const bunfig = fixtures.get('b-bunfig')!;
        const child = Bun.spawn([process.execPath, path.join(bunfig.dir, 'src/z.js')], { cwd: bunfig.dir, env: process.env, stdout: 'ignore', stderr: 'ignore' });
        await child.exited;

        expect(await readFile(path.join(bunfig.dir, 'PRELOAD-RAN'), 'utf8')).toBe('ran');
        await rm(path.join(bunfig.dir, 'PRELOAD-RAN'));
    });

    it('removes its input file and empty bunfig from the work directory', async () => {
        const { input } = fixtures.get('s-static')!;
        await runImportScan(input, { bunPath: process.execPath, workDir });

        const left = await readdir(workDir);
        expect(left.filter(name => name.startsWith('import-scan-'))).toEqual([]);
    });

    it('starts a relative bun path from the worker\'s cwd, as the test child would', async () => {
        const { dir, input } = fixtures.get('s-static')!;
        const relativeBun = path.relative(process.cwd(), process.execPath);
        expect(path.isAbsolute(relativeBun)).toBe(false);

        const report = await runImportScan(input, { bunPath: relativeBun.includes('/') ? relativeBun : `./${relativeBun}`, workDir });

        expect(report.failure).toBeNull();
        expect(relative(dir, report.result).answer).toBe('static');
    });
});

describe('the instrumentation header of the installed @stryker-mutator/instrumenter', () => {
    it('contains the one Function-constructor idiom the scan accepts, exactly once', () => {
        const bunOutput = new Bun.Transpiler({ loader: 'js', trimUnusedImports: true }).transformSync(header);

        expect(bunOutput.split(INSTRUMENTER_GLOBAL_IDIOM)).toHaveLength(2);
    });

    it('leaves a really instrumented project static, with no reason, and names what the tests load', async () => {
        const dir = path.join(root, 'real-instrumented');
        const sources = {
            [path.join(dir, 'src/a.ts')]:    "import type { B } from './b.ts';\nimport { c } from './c.ts';\nexport const a = (b: B): number => (b.n > 1 ? c : 0) + 1;\n",
            [path.join(dir, 'src/b.ts')]:    'export interface B { n: number }\nexport const make = (n: number): B => ({ n: n * 2 });\n',
            [path.join(dir, 'src/c.ts')]:    "export const c = 'value'.length;\n",
            [path.join(dir, 'src/lazy.js')]: "export const route = () => 'page' + 1;\n",
            [path.join(dir, 'src/main.ts')]: "import { a } from './a.ts';\nconsole.log(a({ n: 3 }));\n",
        };
        const instrumented = await instrument(sources);
        for(const [file, content] of Object.entries(instrumented)) {
            // eslint-disable-next-line no-await-in-loop -- five small files
            await mkdir(path.dirname(file), { recursive: true });
            // eslint-disable-next-line no-await-in-loop -- as above
            await writeFile(file, content);
        }
        await writeFile(path.join(dir, 'package.json'), '{ "type": "module" }');
        await writeFile(path.join(dir, 'a.test.ts'), `${T}import { a } from './src/a.ts';\ntest('a', async () => { await import('./src/lazy.js'); expect(a({ n: 1 })).toBe(1); });\n`);
        const eager = Object.keys(sources).toSorted((x, y) => x.localeCompare(y));

        const report = await runImportScan({ eager, roots: [path.join(dir, 'a.test.ts')], tests: [path.join(dir, 'a.test.ts')], always: [], tsconfig: null, projectDir: dir }, { bunPath: process.execPath, workDir });

        expect(report.failure).toBeNull();
        expect(relative(dir, report.result)).toEqual({ answer: 'static', mandatory: ['src/a.ts', 'src/c.ts'], named: ['src/lazy.js'], reasons: [] });
    });
});

describe('the built helper (scripts/build-preload.ts)', () => {
    it('is one JavaScript file that gives the same answer as the source', async () => {
        const bundle = await buildImportScanBundle(path.join(root, 'dist', 'templates'));
        const { dir, input } = fixtures.get('dyn-source-literal')!;

        const report = await runImportScan(input, { bunPath: process.execPath, workDir, scriptPath: bundle });

        expect(bundle).toBe(path.join(root, 'dist', 'templates', 'import-scan.js'));
        expect(report.failure).toBeNull();
        expect(relative(dir, report.result)).toEqual(relative(dir, scanImports(input)));
    });
});
