/**
 * The fixture projects of the issue #3 design's experiments, in minimal form, as
 * data: the option-A parity and guard set, the sensor and identity sets, the
 * discovery-acceptance set, the reviewer's gate / flag / probe-adapter
 * counterexample and its variants, and the issue's own shape. Sources are
 * written through Stryker's real instrumenter (so the mutant ids are its own,
 * not the experiments' hand-placed names); `files` are written as they are, so a
 * file under `src/` there is matched by `mutate` but has no instrumentation
 * header.
 *
 * Kept as a TypeScript module rather than as files on disk: `bun test` would
 * discover the fixtures' own test files under `tests/`, and the mutation run's
 * sandbox copies only `tests/**\/*.ts`.
 */

import type { Fixture } from '../helpers/dry-run-project.js';

const T = 'import { expect, test } from \'bun:test\';\n';

/** A test file: bun:test's imports, then `body`, one entry per line. */
const lines = (...body: string[]): string => `${T}${body.join('\n')}\n`;

// ---- parity and guard fixtures (exp11-option-a) ------------------------------------------------------------------

/** pick: the reviewer's equal-count counterexample. Both tests name lazy.js, so nothing is left out. */
export const PICK: Fixture = {
    sources: { 'src/lazy.js': 'function pick() {\n  return true;\n}\nconst early = !globalThis.testStarted;\nexport const value = pick();\nexport function warm() {\n  if (early) pick();\n}\n' },
    files:   {
        'a.test.js': lines('test(\'A\', async () => { globalThis.testStarted = true; const m = await import(\'./src/lazy.js\'); m.warm(); });'),
        'b.test.js': lines('test(\'B\', async () => { const m = await import(\'./src/lazy.js\'); expect(m.value).toBe(true); });'),
    },
};

/** mbr: a file outside mutate (lib/bridge.js, no header) between two mutated files the tests import. */
export const MBR: Fixture = {
    sources: {
        'src/m.js': 'export const mTop = \'m\';\nexport function pick() {\n  return true;\n}\n',
        'src/r.js': 'export const rTop = \'r\';\nexport * from \'../lib/bridge.js\';\n',
    },
    files: {
        'lib/bridge.js': 'import { pick } from \'../src/m.js\';\nexport const value = pick();\n',
        'a.test.js':     lines('import \'./src/m.js\';', 'test(\'A\', async () => { await import(\'./lib/bridge.js\'); });'),
        'b.test.js':     lines('import { value } from \'./src/r.js\';', 'test(\'B\', () => { expect(value).toBe(true); });'),
    },
};

/** micro: both files statically imported; the awaited eager import lets a queued microtask run between them. */
export const MICRO: Fixture = {
    sources: {
        'src/a.js': 'queueMicrotask(() => {\n  globalThis.x = 1;\n});\nexport const a = 1;\n',
        'src/b.js': 'function f() {\n  return 1;\n}\nexport const bTop = \'b\';\nexport const v = globalThis.x ? f() : 0;\n',
    },
    files: { 'a.test.js': lines('import { a } from \'./src/a.js\';', 'import { v } from \'./src/b.js\';', 'test(\'T\', () => { expect(a + (v >= 0 ? 0 : 1)).toBe(1); });') },
};

/** noise: a branch that a variable of the environment selects (unset here, so the same on every run). */
export const NOISE: Fixture = {
    sources: { 'src/rand.js': 'export function f() {\n  return \'f\';\n}\nexport function g() {\n  return \'g\';\n}\n' },
    files:   { 'a.test.js': lines('import { f, g } from \'./src/rand.js\';', 'test(\'R\', () => { (process.env.X_FLIP === \'1\' ? f : g)(); });', 'test(\'named \' + process.env.X_FLIP, () => { g(); });') },
};

/** entry-late: importing lazy.js first makes the test load entry.js; both are named, so nothing is left out. */
export const ENTRY_LATE: Fixture = {
    sources: {
        'src/entry.js': 'globalThis.entryRan = \'entry\';\n',
        'src/lazy.js':  'export const lazyTop = \'lazy\';\nglobalThis.early = !globalThis.testStarted;\nexport const x = 1;\n',
    },
    files: { 'a.test.js': lines('test(\'A\', async () => { globalThis.testStarted = true; await import(\'./src/lazy.js\'); if (globalThis.early) { await import(\'./src/entry.js\'); } });') },
};

/** entry-eager: lazy.js loads entry.js only when it is imported before the test sets `ready`. */
export const ENTRY_EAGER: Fixture = {
    sources: {
        'src/entry.js': 'globalThis.entryRan = \'entry\';\n',
        'src/lazy.js':  'export const lazyTop = \'lazy\';\nif (!globalThis.ready) {\n  await import(\'./entry.js\');\n}\nexport const x = 1;\n',
    },
    files: { 'a.test.js': lines('test(\'A\', async () => { globalThis.ready = true; await import(\'./src/lazy.js\'); });') },
};

/** The seed of the seed fixtures: a file no test loads that sets what 10-lazy.js reads at load. */
const SEED = 'globalThis.ready = true;\n';

/** seed1: pick runs at load when `ready` is set; only the test sets it in a natural run. */
export const SEED1: Fixture = {
    sources: { 'src/00-seed.js': SEED, 'src/10-lazy.js': 'function pick() {\n  return true;\n}\nexport const value = globalThis.ready ? pick() : true;\nexport function warm() {}\n' },
    files:   {
        'a.test.js': lines('test(\'A\', async () => { globalThis.ready = true; const m = await import(\'./src/10-lazy.js\'); m.warm(); });'),
        'b.test.js': lines('test(\'B\', async () => { const m = await import(\'./src/10-lazy.js\'); expect(m.value).toBe(true); });'),
    },
};

/** seed1b: seed1 with both test files setting `ready` themselves. */
export const SEED1B: Fixture = {
    sources: { 'src/00-seed.js': SEED, 'src/10-lazy.js': 'function pick() {\n  return true;\n}\nexport const value = globalThis.ready ? pick() : true;\n' },
    files:   {
        'a.test.js': lines('test(\'A\', async () => { globalThis.ready = true; await import(\'./src/10-lazy.js\'); });'),
        'b.test.js': lines('test(\'B\', async () => { globalThis.ready = true; const m = await import(\'./src/10-lazy.js\'); expect(m.value).toBe(true); });'),
    },
};

/** seed1fn: `ready` at load selects the branch in which the test body calls pick(). */
export const SEED1FN: Fixture = {
    sources: { 'src/00-seed.js': SEED, 'src/10-lazy.js': 'function pick() {\n  return true;\n}\nconst mode = globalThis.ready ? \'fn\' : \'none\';\nexport function run() {\n  return mode === \'fn\' ? pick() : true;\n}\n' },
    files:   { 'a.test.js': lines('test(\'A\', async () => { globalThis.ready = true; const m = await import(\'./src/10-lazy.js\'); expect(m.run()).toBe(true); });') },
};

/** seed2: both runs reach pick, at load in one and in test A in the other (the owner changes). */
export const SEED2: Fixture = {
    sources: { 'src/00-seed.js': SEED, 'src/10-lazy.js': 'function pick() {\n  return true;\n}\nconst early = !globalThis.ready;\nexport const value = early ? true : pick();\nexport function warm() {\n  if (early) pick();\n}\n' },
    files:   {
        'a.test.js': lines('test(\'A\', async () => { globalThis.ready = true; const m = await import(\'./src/10-lazy.js\'); m.warm(); });'),
        'b.test.js': lines('test(\'B\', async () => { const m = await import(\'./src/10-lazy.js\'); expect(m.value).toBe(true); });'),
    },
};

/** The body of an eagerfail file: it throws at load unless the test prepared the environment first. */
const EAGERFAIL = 'if (!globalThis.dom) {\n  throw new Error(\'no dom\');\n}\n';

/** eagerfail-esm: importing e.js first throws, and the failed evaluation is cached, so the test fails too. */
export const EAGERFAIL_ESM: Fixture = {
    sources: { 'src/e.js': `${EAGERFAIL}export const v = 1;\n` },
    files:   { 'a.test.js': lines('test(\'A\', async () => { globalThis.dom = true; expect((await import(\'./src/e.js\')).v).toBe(1); });') },
};

/** eagerfail-cjs: the same as CommonJS, loaded by require(). */
export const EAGERFAIL_CJS: Fixture = {
    sources: { 'src/e.cjs': `${EAGERFAIL}module.exports = { v: 1 };\n` },
    files:   { 'a.test.js': lines('test(\'A\', () => { globalThis.dom = true; expect(require(\'./src/e.cjs\').v).toBe(1); });') },
};

// ---- identity and sensors ------------------------------------------------------------------------------------------

/** A source that records that its body ran. */
const ran = (name: string): string => `globalThis.ran = { ...globalThis.ran, ${JSON.stringify(name)}: 'yes' };\n`;

/** ident: spellings of a candidate's path that the sensors must map. The encoded import is computed: `dynamic`. */
export const IDENT: Fixture = {
    sources: {
        'src/dir with (parens) and space/h-space.js': ran('h-space'),
        'src/.hidden/h-dot.js':                       ran('h-dot'),
        'src/h-enc.js':                               ran('h-enc'),
        'src/h-other.js':                             ran('h-other'),
    },
    files: {
        'src/0-other.js': 'export const v = 1;\n',
        'a.test.js':      lines(
            'test(\'space and parentheses\', async () => { await import(\'./src/dir with (parens) and space/h-space.js\'); });',
            'test(\'dot directory\', async () => { await import(\'./src/.hidden/h-dot.js\'); });',
            'test(\'encoded file URL with a query\', async () => { await import(new URL(\'./src/h-enc.js\', import.meta.url).href + \'?x=%20y\'); });',
            'test(\'symlink with another name, instrumented\', async () => { await import(\'./src/alias-h.js\'); });',
            'test(\'symlink with another name, no header\', async () => { await import(\'./src/alias-0.js\'); });'
        ),
    },
    links: { 'src/alias-h.js': 'h-other.js', 'src/alias-0.js': '0-other.js' },
};

/** The mutate globs of {@link IDENT}: the dot directory named, the two links left out (they are other names of E's files). */
export const IDENT_MUTATE = ['src/**/*.js', 'src/.hidden/*.js', '!src/alias-*.js'];

/** sensors: every way of loading a candidate the sensors must see, and the documented residue they cannot. */
export const SENSORS: Fixture = {
    sources: {
        'src/h-plain.js':      ran('h-plain'),
        'src/h-throw.js':      `${ran('h-throw')}throw new Error('h-throw');\n`,
        'src/h-evict.cjs':     ran('h-evict'),
        'src/h-dep-parent.js': `import './0-dep-throws.js';\n${ran('h-dep-parent')}`,
        'src/h-query.js':      ran('h-query'),
        'src/h-linked.js':     ran('h-linked'),
        'src/h-worker.js':     'postMessage(\'evaluated\');\n',
        'src/h-child.js':      'console.log(\'evaluated\');\n',
        'src/h-never.js':      `${ran('h-never')}throw new Error('h-never.js must not run');\n`,
    },
    files: {
        'src/0-dep-throws.js':         'throw new Error(\'0-dep-throws\');\n',
        'src/0-plain.js':              'export const v = 1;\n',
        'src/0-throw.mjs':             'throw new Error(\'0-throw.mjs\');\n',
        'src/0-throw.cjs':             'throw new Error(\'0-throw.cjs\');\n',
        'src/0-evict.cjs':             'module.exports = {};\n',
        'src/0-evict-esm.js':          'export const v = 1;\n',
        'src/0-create-require.cjs':    'module.exports = {};\n',
        'src/0-pending.js':            'await new Promise(() => {});\n',
        'src/0-slow.js':               'await new Promise(resolve => setTimeout(resolve, 50));\nexport const v = 1;\n',
        'src/0-evict-hook.js':         'export const v = 1;\n',
        'src/0-preload-kept.js':       'export const v = 1;\n',
        'src/0-preload-transient.cjs': 'module.exports = {};\n',
        'bunfig.toml':                 '[test]\npreload = ["./project-preload.mjs"]\n',
        // A project preload: one candidate stays loaded, one is loaded and evicted before the runner's preload runs.
        'project-preload.mjs':         [
            'import { createRequire } from \'node:module\';',
            'const r = createRequire(import.meta.url);',
            'await import(\'./src/0-preload-kept.js\');',
            'r(\'./src/0-preload-transient.cjs\');',
            'delete r.cache[r.resolve(\'./src/0-preload-transient.cjs\')];',
            '',
        ].join('\n'),
        'a.test.js': lines(
            'import { createRequire } from \'node:module\';',
            'const quiet = async (load) => { try { await load(); } catch {} };',
            'test(\'h-plain\', async () => { await import(\'./src/h-plain.js\'); });',
            'test(\'h-throw\', async () => { await quiet(() => import(\'./src/h-throw.js\')); });',
            'test(\'h-evict\', () => { require(\'./src/h-evict.cjs\'); delete require.cache[require.resolve(\'./src/h-evict.cjs\')]; });',
            'test(\'h-dep-parent\', async () => { await quiet(() => import(\'./src/h-dep-parent.js\')); });',
            'test(\'h-query\', async () => { await import(\'./src/h-query.js?v=1\'); });',
            'test(\'h-linked\', async () => { await import(\'./src/link-to-h-linked.js\'); });',
            'test(\'h-worker\', async () => {',
            '    const worker = new Worker(new URL(\'./src/h-worker.js\', import.meta.url).href);',
            '    await new Promise((resolve) => { worker.onmessage = resolve; });',
            '    worker.terminate();',
            '});',
            'test(\'h-child\', () => { expect(Bun.spawnSync([process.execPath, new URL(\'./src/h-child.js\', import.meta.url).pathname]).stdout.toString()).toContain(\'evaluated\'); });',
            'test(\'0-plain\', async () => { await import(\'./src/0-plain.js\'); });',
            'test(\'0-throw-mjs\', async () => { await quiet(() => import(\'./src/0-throw.mjs\')); });',
            'test(\'0-throw-cjs\', () => { try { require(\'./src/0-throw.cjs\'); } catch {} });',
            'test(\'0-evict-cjs\', () => { require(\'./src/0-evict.cjs\'); delete require.cache[require.resolve(\'./src/0-evict.cjs\')]; });',
            'test(\'0-evict-esm\', async () => { await import(\'./src/0-evict-esm.js\'); delete require.cache[require.resolve(\'./src/0-evict-esm.js\')]; });',
            'test(\'0-create-require\', () => { createRequire(import.meta.url)(\'./src/0-create-require.cjs\'); });',
            'test(\'0-slow started, not awaited\', () => { void import(\'./src/0-slow.js\'); });',
            'test(\'0-slow settles during this test\', async () => { await new Promise(resolve => setTimeout(resolve, 150)); });',
            'test(\'0-pending started, never settles\', () => { void import(\'./src/0-pending.js\').catch(() => {}); });',
            'test(\'h-never did not run\', () => { expect(globalThis.ran?.[\'h-never\']).toBeUndefined(); });'
        ),
        // Is the runner's afterEach check earlier or later than a test file's own afterEach?
        'b.test.js': [
            'import { afterEach, test } from \'bun:test\';',
            'afterEach(() => { delete require.cache[require.resolve(\'./src/0-evict-hook.js\')]; });',
            'test(\'0-evict-hook\', async () => { await import(\'./src/0-evict-hook.js\'); });',
            '',
        ].join('\n'),
    },
    links: { 'src/link-to-h-linked.js': 'h-linked.js' },
};

/** The mutate globs of {@link SENSORS}: every source extension, the link left out. */
export const SENSORS_MUTATE = ['src/**/*.{js,cjs,mjs}', '!src/link-to-*.js'];

// ---- discovery acceptance (disc-*) -----------------------------------------------------------------------------------

/**
 * A disc-* fixture: x.js, which the test file imports, and y.js, which nothing
 * loads, so that the scan's answer is `static` and bun.importDiscovery 'run'
 * makes a discovery run (with x.js alone every file would be covered, `full`,
 * and there would be nothing to discover).
 */
const disc = (body: string): Fixture => ({
    sources: { 'src/x.js': 'export const x = \'x\';\n', 'src/y.js': 'export const y = \'y\';\n' },
    files:   { 'a.test.js': `${T}import './src/x.js';\n${body}` },
});

export const DISC_FAIL = disc('test(\'ok\', () => {});\ntest(\'bad\', () => { expect(1).toBe(2); });\n');
export const DISC_REG = disc('throw new Error(\'fails while the test file loads\');\n');
export const DISC_SKIP = disc('test.skip(\'s\', () => {});\ntest.todo(\'t\');\ntest(\'a\', () => {});\n');
export const DISC_RETRY = disc('let n = 0;\ntest(\'passes on the second attempt\', () => { n++; expect(n).toBe(2); }, { retry: 2 });\n');
export const DISC_EXIT = disc('test(\'a\', () => {});\ntest(\'exits\', () => { process.exit(0); });\ntest(\'never runs\', () => {});\n');

// ---- the reviewer's gate / flag / probe-adapter counterexample and its variants (exp16-gate) --------------------------

const ADAPTER_PACKAGE = '{ "name": "probe-adapter", "type": "module", "main": "index.mjs" }\n';
const ADAPTER = 'export const loadFlag = () => import(\'../../src/flag.js\');\n';

/** A gate variant: setup.js sets the feature on, gate.js reads it at load, and the test loads flag.js only when gate.js saw it on. */
const gate = (importLine: string, files: Record<string, string> = {}, links?: Record<string, string>): Fixture => ({
    sources: {
        'src/gate.js': 'export const enabled = globalThis.featureReady === true;\n',
        'src/flag.js': 'export const value = true;\n',
    },
    files: {
        'setup.js':  'globalThis.featureReady = true;\n',
        'a.test.js': lines('import \'./setup.js\';', 'import { enabled } from \'./src/gate.js\';', importLine, 'test(\'T\', async () => { expect(enabled ? (await loadFlag()).value : true).toBe(true); });'),
        ...files,
    },
    ...links === undefined ? {} : { links },
});

/** The reviewer's fixture as written: a real directory in node_modules (package code, which the scan does not follow). */
export const GATE_BASE = gate('import { loadFlag } from \'probe-adapter\';', {
    'node_modules/probe-adapter/package.json': ADAPTER_PACKAGE,
    'node_modules/probe-adapter/index.mjs':    ADAPTER,
});

/** The adapter as a workspace package linked into node_modules: project code. */
export const GATE_WS_SYMLINK = gate('import { loadFlag } from \'probe-adapter\';', {
    'packages/probe-adapter/package.json': ADAPTER_PACKAGE,
    'packages/probe-adapter/index.mjs':    ADAPTER,
}, { 'node_modules/probe-adapter': '../packages/probe-adapter' });

/** An aliased require in project code. */
export const GATE_ALIAS_LOADER = gate('import { loadFlag } from \'./helpers/loader.js\';', {
    'helpers/loader.js': 'const r = require;\nexport const loadFlag = async () => r(\'../src/flag.js\');\n',
});

/** A package.json "imports" entry with different targets for import and require. */
export const GATE_COND_EXPORTS: Fixture = (() => {
    const fixture = gate('import { loadFlag } from \'./helpers/loader.js\';', {
        'helpers/loader.js': 'export const loadFlag = () => import(\'#flag\');\n',
        'lib/stub.cjs':      'module.exports = { value: true };\n',
    });
    return { ...fixture, files: { ...fixture.files, 'package.json': JSON.stringify({ type: 'module', imports: { '#flag': { 'import': './src/flag.js', require: './lib/stub.cjs' } } }) } };
})();

/** A tsconfig path alias used in a literal import(). */
export const GATE_TS_ALIAS = gate('import { loadFlag } from \'./helpers/loader.js\';', {
    'helpers/loader.js': 'export const loadFlag = () => import(\'@flag\');\n',
    'tsconfig.json':     JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { '@flag': ['./src/flag.js'] } } }),
});

/** The loader in project code, guarded by `process.env.NODE_ENV === 'test'`, which bun's transpiler folds to the scan process's NODE_ENV or "development". */
export const GATE_NODE_ENV = gate('import { loadFlag } from \'./helpers/loader.js\';', {
    'helpers/loader.js': 'export const loadFlag = () => process.env.NODE_ENV === \'test\' ? import(\'../src/flag.js\') : Promise.resolve({ value: true });\n',
});

/** The loader in project code, guarded by `!process.browser`, which bun's transpiler folds to false. */
export const GATE_NOT_BROWSER = gate('import { loadFlag } from \'./helpers/loader.js\';', {
    'helpers/loader.js': 'export const loadFlag = () => !process.browser ? import(\'../src/flag.js\') : Promise.resolve({ value: true });\n',
});

/** A preload the user passes in bun.bunArgs provides the loader: a root of the scan. */
export const GATE_CLI_PRELOAD = gate('const loadFlag = () => globalThis.loadFlag();', {
    'pre.mjs': 'globalThis.loadFlag = () => import(\'./src/flag.js\');\n',
});

/** A preload replaces the package with mock.module; the replacement reaches flag.js, the real package does not. */
export const GATE_PRELOAD_MOCK = gate('import { loadFlag } from \'probe-adapter\';', {
    'node_modules/probe-adapter/package.json': ADAPTER_PACKAGE,
    'node_modules/probe-adapter/index.mjs':    'export const loadFlag = async () => ({ value: true });\n',
    'pre.mjs':                                 'import { mock } from \'bun:test\';\nmock.module(\'probe-adapter\', () => ({ loadFlag: () => import(\'./src/flag.js\') }));\n',
});

/** The bun.bunArgs of the two preload variants. */
export const GATE_PRELOAD_ARGS = ['--preload', './pre.mjs'];

// ---- the issue #3 shape -------------------------------------------------------------------------------------------------

/** a.js, which the test imports, and main.js, an entry point no test loads that rejects a promise at load. */
export const ISSUE3: Fixture = {
    sources: {
        'src/a.js':    'export function inc(x) {\n  return x + 1;\n}\n',
        'src/main.js': 'globalThis.mainRan = \'main\';\nPromise.reject(new Error(\'main.js needs a browser\'));\nexport const main = 1;\n',
    },
    files: { 'a.test.js': lines('import { inc } from \'./src/a.js\';', 'test(\'inc\', () => { expect(inc(1)).toBe(2); });') },
};
