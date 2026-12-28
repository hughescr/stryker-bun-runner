/**
 * Unit tests for coverage/import-scan, in this process: the tokenizer, the
 * recognition of loading constructs in bun's output, the tsconfig reader, the
 * input check, and the branches of the scan that the fixture table of
 * tests/00-integration/import-scan-integration.test.ts does not reach.
 */

import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, mock } from 'bun:test';
import type { ImportScanInput } from '../../src/coverage/dry-run-plan.js';
import {
    analyseOutput, generatedJsxResolution, generatedJsxRuntimes, INSTRUMENTER_GLOBAL_IDIOM, jsxRuntimeSibling, MACRO_ATTRIBUTE, parseScanInput, readCompilerOptions, type ScannedImport, scanImports, ScanProblem, tokenize
} from '../../src/coverage/import-scan.js';
import { resetFsMocks } from '../test-preload.js';

const texts = (code: string): string[] => tokenize(code).map(token => token.text);
const kinds = (code: string): string[] => tokenize(code).map(token => token.kind);

describe('tokenize', () => {
    it('splits names, punctuators, numbers and strings, skipping comments and white space', () => {
        expect(texts('const a = 1; // note\n/* block */ b += "x";')).toEqual(['const', 'a', '=', '1', ';', 'b', '+', '=', '"x"', ';']);
        expect(kinds('a "s" 1 /r/')).toEqual(['name', 'string', 'number', 'punct', 'name', 'punct']);
    });

    it('reads multi-character punctuators as one token', () => {
        expect(texts('a?.b ?.5 ...c => d++ e--')).toEqual(['a', '?.', 'b', '?', '.5', '...', 'c', '=>', 'd', '++', 'e', '--']);
    });

    it('reads numbers with exponents and hexadecimal digits', () => {
        expect(texts('1e-5 2E+3 0x1e-1 .5 1_000n')).toEqual(['1e-5', '2E+3', '0x1e', '-', '1', '.5', '1_000n']);
    });

    it('decodes plain string literals, and double-quoted ones with escapes as JSON does', () => {
        expect(tokenize(String.raw`"a" 'b' "c\u0041\"" 'd\'' "\x41"`).map(token => token.value)).toEqual(['a', 'b', 'cA"', undefined, undefined]);
    });

    it('reads template literals in chunks around their substitutions, with the code inside tokenized', () => {
        // eslint-disable-next-line no-template-curly-in-string -- JavaScript source with template literals, as the tokenizer reads it
        expect(tokenize('`a${ require("x") }b${c}d` + `e`').map(token => [token.kind, token.text])).toEqual([
            ['template', '`a'], ['punct', '${'], ['name', 'require'], ['punct', '('], ['string', '"x"'], ['punct', ')'], ['punct', '}'],
            ['template', '}b'], ['punct', '${'], ['name', 'c'], ['punct', '}'], ['template', '}d`'], ['punct', '+'], ['template', '`e`'],
        ]);
        // eslint-disable-next-line no-template-curly-in-string -- JavaScript source with template literals, as the tokenizer reads it
        expect(texts('`a\\`b` `${ {} }`')).toEqual(['`a\\`b`', '`', '${', '{', '}', '}', '}`']);
    });

    it('starts a regular expression where an expression starts, and divides after a value', () => {
        expect(kinds('x = /a[/]b/g')).toEqual(['name', 'punct', 'regex']);
        expect(texts('x = /a[/]b/g')[2]).toBe('/a[/]b/g');
        expect(kinds('/re/.test(s)')[0]).toBe('regex');
        expect(kinds(String.raw`return /\//`)).toEqual(['name', 'regex']);
        expect(kinds('a / b / c')).toEqual(['name', 'punct', 'name', 'punct', 'name']);
        expect(kinds('f(x) / 2')).toEqual(['name', 'punct', 'name', 'punct', 'punct', 'number']);
        expect(kinds('a[0] / 2')).toEqual(['name', 'punct', 'number', 'punct', 'punct', 'number']);
        expect(kinds('i++ / 2')).toEqual(['name', 'punct', 'punct', 'number']);
        expect(kinds('i-- / 2')).toEqual(['name', 'punct', 'punct', 'number']);
        expect(kinds('"s" / 2')).toEqual(['string', 'punct', 'number']);
        expect(kinds('{}\n/re/')).toEqual(['punct', 'punct', 'regex']);
    });

    it('starts a regular expression after the head of if, while, for and with, not after another call', () => {
        for(const keyword of ['if', 'while', 'for', 'with']) {
            expect(kinds(`${keyword} (x)\n  /'/.test(s);`)[4]).toBe('regex');
        }
        expect(kinds('g(x) /2/ 1')[4]).toBe('punct');
    });

    it('skips a hashbang line and reads private names', () => {
        expect(texts('#!/usr/bin/env bun\nthis.#x = 1')).toEqual(['this', '.', '#x', '=', '1']);
    });

    it('throws a ScanProblem on what it cannot follow', () => {
        const problems: [string, string][] = [
            ['"abc', 'an unterminated string literal'],
            ['"a\nb"', 'an unterminated string literal'],
            ['\'a\rb\'', 'an unterminated string literal'],
            ['`abc', 'an unterminated template literal'],
            ['x = /abc', 'an unterminated regular expression'],
            ['x = /a\nb/', 'an unterminated regular expression'],
            ['/* abc', 'an unterminated comment'],
            ['a }', 'an unbalanced }'],
            ['a )', 'an unbalanced )'],
            ['{ (', 'unbalanced brackets'],
            [String.raw`requ\u0069re`, 'an escape sequence in a name'],
            [String.raw`\u0061`, 'an escape sequence in a name'],
        ];
        for(const [code, message] of problems) {
            expect(() => tokenize(code)).toThrow(new ScanProblem(message));
        }
        expect(new ScanProblem('x').name).toBe('ScanProblem');
    });

    it('treats non-ASCII white space as white space and other non-ASCII characters as name characters', () => {
        const spaces = [0xA0, 0x20_28, 0xFE_FF, 0x30_00, 0x20_0A, 0x20].map(point => String.fromCodePoint(point));
        const letter = String.fromCodePoint(0xE9);

        expect(texts(['a', 'b', 'c', 'd', 'e', 'f'].map((name, index) => name + spaces[index]).join('') + letter)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', letter]);
    });
});

/** analyseOutput over `code` as bun's scanner reads it. */
const facts = (code: string): ReturnType<typeof analyseOutput> => analyseOutput(code, new Bun.Transpiler({ loader: 'js' }).scan(code).imports);

describe('analyseOutput', () => {
    it('records static imports, literal import() and require() calls, and literal resolves', () => {
        const result = facts('import a from "./a.js";\nexport * from "./b.js";\nconst c = require("./c.cjs");\nconst d = await import("./d.js");\nrequire.resolve("./e.js");\nimport.meta.resolve("./f.js");\n');

        expect(result).toEqual({
            records: [
                { kind: 'static', specifier: './a.js' }, { kind: 'static', specifier: './b.js' },
                { kind: 'call', specifier: './d.js' }, { kind: 'call', specifier: './c.cjs' },
                { kind: 'resolve', specifier: './e.js' }, { kind: 'resolve', specifier: './f.js' },
            ],
            unknown: undefined,
        });
    });

    it('accepts what loads nothing: typeof checks, plain module properties, import.meta properties, member names, ordinary computed access', () => {
        const code = [
            'if (typeof require === "function" && typeof module === "object") { module.exports = {}; }',
            'module.id; module.filename; module.loaded; module.path; module.paths;',
            'const u = import.meta.url, dir = import.meta.dir; import.meta.resolve(name);',
            'mock.module("x", () => ({})); obj.import(1); x.module; Bun.file("a"); globalThis.x = 1;',
            'const list = [1, 2]; list[0]; obj[key]; process.env[key];',
            'const plugin = 1;',
        ].join('\n');

        expect(facts(code)).toEqual({ records: [], unknown: undefined });
    });

    it('accepts a computed key on a global object that is read, written, deleted, tested or called with a literal key', () => {
        for(const code of [
            'window[k];', 'self[k];', 'global[k];', 'globalThis?.[k];',
            'g[k] = window[k]; delete globalThis[k];',
            'for (const k of keys) { globalThis[k] = window[k]; }',
            'Object.defineProperty(globalThis, k, { get: () => window[k] });',
            'typeof globalThis[k] === "function"; k in globalThis; if (globalThis[k]) {}',
            'globalThis[k].x; globalThis[k] + 1; f(globalThis[k], 1); [globalThis[k]];',
            'globalThis["foo"](1); window[0](1); self[`bar`](1); new globalThis["Map"]();',
            'window[true](); window[false](); window[null](); new self[null]();',
            'globalThis[a[b]] = 1;',
            // Parentheses that are not grouping exactly the member: a call's, an optional call's, an if head's, a sequence's.
            'f(globalThis[k])(p); f((globalThis[k]))(p); g()(globalThis[k])(p); a[0](globalThis[k])(p); a?.(globalThis[k])(p);',
            '"s"(globalThis[k])(p); `t`(globalThis[k])(p); 1(globalThis[k])(p); this(globalThis[k])(p);',
            'if (globalThis[k]) (p); while (window[k]) (p); (globalThis[k], f)(p); (globalThis[k]); ((window[k]));',
            // The computed member is the base of what new constructs, not the constructor.
            'new globalThis[k].C(p); new window[k][j](p); new (globalThis[k]).C(p); new self[k].C;',
        ]) {
            expect({ code, ...facts(code) }).toEqual({ code, records: [], unknown: undefined });
        }
    });

    it('names a call through a computed key on a global object as unknown', () => {
        const cases: [string, string][] = [
            ['globalThis[k]("1");', 'a call through a computed key on globalThis'],
            ['globalThis[process.env.TEST_MODULE_LOADER](absolutePluginPath);', 'a call through a computed key on globalThis'],
            ['window[k]?.(p);', 'a call through a computed key on window'],
            ['self?.[k](p);', 'a call through a computed key on self'],
            ['global["a" + b](p);', 'a call through a computed key on global'],
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template key with a substitution
            ['globalThis[`${a}`](p);', 'a call through a computed key on globalThis'],
            ['globalThis[a[b]](p);', 'a call through a computed key on globalThis'],
            ['new globalThis[k](p);', 'a call through a computed key on globalThis'],
            ['new window[k];', 'a call through a computed key on window'],
            ['globalThis[k]`p`;', 'a call through a computed key on globalThis'],
            ['window[undefined](p);', 'a call through a computed key on window'],
            // Grouping parentheses around exactly the member, at any depth, as bun's printer keeps them.
            ['(globalThis?.[key])(file);', 'a call through a computed key on globalThis'],
            ['((window[k]))(p);', 'a call through a computed key on window'],
            ['x = (self[k])?.(p);', 'a call through a computed key on self'],
            ['(global[k])`p`;', 'a call through a computed key on global'],
            ['f((globalThis[k])(p));', 'a call through a computed key on globalThis'],
            ['const load = (key) => (globalThis?.[key])(file);', 'a call through a computed key on globalThis'],
            ['function f() { return (globalThis[k])(p); }', 'a call through a computed key on globalThis'],
            ['if (a) (window[k])(p);', 'a call through a computed key on window'],
            ['new (globalThis[k])(p);', 'a call through a computed key on globalThis'],
            ['new ((window[k]));', 'a call through a computed key on window'],
        ];
        for(const [code, reason] of cases) {
            expect({ code, unknown: facts(code).unknown }).toEqual({ code, unknown: reason });
        }
    });

    it('accepts the jsdom global copy of issue #3, as bun transpiles it', () => {
        const transpiler = new Bun.Transpiler({ loader: 'ts' });
        // eslint-disable-next-line n/no-sync -- bun's transpiler, called the way the helper calls it
        const output = transpiler.transformSync('const g = globalThis as unknown as Record<string, unknown>;\nfor (const key of Object.keys(window)) {\n    g[key] = (window as unknown as Record<string, unknown>)[key];\n}\n');

        expect(analyseOutput(output, transpiler.scan(output).imports)).toEqual({ records: [], unknown: undefined });
    });

    it('accepts the instrumentation header\'s Function idiom, once per occurrence', () => {
        expect(facts(`var g = ${INSTRUMENTER_GLOBAL_IDIOM};\nvar h = ${INSTRUMENTER_GLOBAL_IDIOM};`).unknown).toBeUndefined();
        expect(facts(`var g = ${INSTRUMENTER_GLOBAL_IDIOM};\nnew Function("x")();`).unknown).toBe('the Function constructor is used');
    });

    it('names the first construct outside the recognised subset', () => {
        const cases: [string, string][] = [
            ['const r = require;', 'a computed, aliased or passed require'],
            ['require(name);', 'a computed, aliased or passed require'],
            ['require("a" + b);', 'a computed, aliased or passed require'],
            ['require("a", {});', 'a computed, aliased or passed require'],
            ['require(`./a.js`);', 'a computed, aliased or passed require'],
            ['require.resolve(name);', 'a computed, aliased or passed require'],
            ['require.cache[k];', 'a computed, aliased or passed require'],
            ['require[k]("./a");', 'a computed, aliased or passed require'],
            ['globalThis.require("./a");', 'a require reached through a member access (x.require)'],
            ['x?.require("./a");', 'a require reached through a member access (x.require)'],
            ['import(name);', 'a computed import()'],
            ['import("./a.json", { with: { type: "json" } });', 'a computed import()'],
            ['const m = import.meta;', 'import.meta used other than through a named property'],
            ['import.meta[k];', 'import.meta used other than through a named property'],
            ['f(import.meta);', 'import.meta used other than through a named property'],
            ['module.children;', 'module used other than through module.exports or another plain property'],
            ['const { exports } = module;', 'module used other than through module.exports or another plain property'],
            ['module[k]("./a");', 'a computed member access on module'],
            ['Bun[k];', 'a computed member access on Bun'],
            // A string key that names a loader on a global object is caught by the word rules.
            ['globalThis["require"]("./x.cjs");', 'the word require appears outside code (in a string, a template or a regular expression)'],
            ['self["require"]("./x.cjs");', 'the word require appears outside code (in a string, a template or a regular expression)'],
            ['globalThis["eval"]("1");', 'eval is used'],
            ['window["Function"]("return 1")();', 'the Function constructor is used'],
            ['global["getBuiltinModule"];', 'getBuiltinModule is used'],
            ['Bun.plugin({});', 'a bun plugin is installed'],
            ['import { plugin } from "bun";\nplugin({});', 'a bun plugin may be installed (plugin from bun)'],
            ['eval("1");', 'eval is used'],
            ['x.createRequire;', 'createRequire is used'],
            ['process.mainModule;', 'mainModule is used'],
            ['registerHooks();', 'registerHooks is used'],
            ['m._load("./a");', '_load is used'],
            ['const getter = process.getBuiltinModule; getter("module");', 'getBuiltinModule is used'],
            ['process.getBuiltinModule("node:module").createRequire(import.meta.url)("./a");', 'getBuiltinModule is used'],
            ['typeof require?.("./a");', 'a computed, aliased or passed require'],
            ['typeof require.call(null, "./a");', 'a computed, aliased or passed require'],
            ['typeof require[k];', 'a computed, aliased or passed require'],
            ['typeof require`./a`;', 'a computed, aliased or passed require'],
            ['const F = Function;', 'the Function constructor is used'],
            ['const s = "says require";', 'the word require appears outside code (in a string, a template or a regular expression)'],
            ['const s = /require/;', 'the word require appears outside code (in a string, a template or a regular expression)'],
            ['const s = "calls import(x)";', 'import( appears outside code (in a string, a template or a regular expression)'],
            ['import vm from "node:vm";', 'node:vm is imported'],
            ['require("module");', 'module is imported'],
            ['import("vm");', 'vm is imported'],
        ];
        for(const [code, reason] of cases) {
            expect({ code, unknown: facts(code).unknown }).toEqual({ code, unknown: reason });
        }
    });

    it('takes a CommonJS main guard for an unknown, as any other use of require.main or module, and keeps its literal requires for H\'s walk alone (the reviewer\'s primary-write)', () => {
        for(const code of [
            'const { value } = require("./src/lib.cjs");\nif (require.main === module) console.log(value());',
            'if (module === require.main) main();\nrequire("./src/lib.cjs");',
            'if (require.main !== module) {}\nrequire("./src/lib.cjs");',
            'const where = require.main.filename;\nrequire("./src/lib.cjs");',
        ]) {
            const { records, unknown, unprovenCalls } = facts(code);
            expect({ code, records, unknown: typeof unknown, unprovenCalls }).toEqual({ code, records: [], unknown: 'string', unprovenCalls: ['./src/lib.cjs'] });
        }
        // import.meta.main is a named property of import.meta.
        expect(facts('if (import.meta.main) { await import("./run.js"); }')).toEqual({ records: [{ kind: 'call', specifier: './run.js' }], unknown: undefined });
    });

    it('treats a require call after typeof as the call it is: typeof evaluates its operand', () => {
        expect(facts('const t = typeof require("./flag.cjs");')).toEqual({ records: [{ kind: 'call', specifier: './flag.cjs' }], unknown: undefined });
        expect(facts('const t = typeof require.resolve("./flag.cjs");')).toEqual({ records: [{ kind: 'resolve', specifier: './flag.cjs' }], unknown: undefined });
        expect(facts('const t = typeof require; const u = (typeof require) === "function";')).toEqual({ records: [], unknown: undefined });
    });

    it('takes no require edges from a file where some require is not the plain one (a shadowing parameter), and keeps its literal requires apart for H\'s walk', () => {
        expect(facts('function f(require) { return require("./flag.cjs"); }\nimport("./a.js");')).toEqual({
            records:       [{ kind: 'call', specifier: './a.js' }],
            unknown:       'a computed, aliased or passed require',
            unprovenCalls: ['./flag.cjs'],
        });
        expect(facts('require(process.argv[2]);\nconst { value } = require("./src/lib.cjs");')).toEqual({ records: [], unknown: 'a computed, aliased or passed require', unprovenCalls: ['./src/lib.cjs'] });
        expect(facts('globalThis.require("./x.cjs"); require("./flag.cjs");').records).toEqual([]);
        // An unknown that is not about require leaves the require edges in place.
        expect(facts('eval("1"); require("./flag.cjs");')).toEqual({ records: [{ kind: 'call', specifier: './flag.cjs' }], unknown: 'eval is used' });
    });

    it('keeps the first reason when there are several', () => {
        expect(facts('eval("1"); const r = require;').unknown).toBe('a computed, aliased or passed require');
    });

    it('cross-checks the tokens against bun\'s scanner', () => {
        const disagreement = 'bun\'s scanner and the scan read the file\'s import(), require() or require.resolve() calls differently';

        expect(analyseOutput('import("./a.js");', [{ kind: 'dynamic-import', path: './b.js' }]).unknown).toBe(disagreement);
        expect(analyseOutput('import("./a.js");', []).unknown).toBe(disagreement);
        expect(analyseOutput('require.resolve("./a.js");', []).unknown).toBe(disagreement);
        expect(analyseOutput('require("./a.js");', [{ kind: 'require-call', path: './b.js' }]).unknown).toBe(disagreement);
        expect(analyseOutput('require("./a.js");', [{ kind: 'require-call', path: './a.js' }]).unknown).toBeUndefined();
        expect(analyseOutput('require("./a.js");', []).unknown).toBeUndefined();
    });

    it('makes a file it cannot tokenize unknown, keeping the static records bun\'s scanner gave', () => {
        expect(analyseOutput('"open', [{ kind: 'import-statement', path: './a.js' }])).toEqual({
            records: [{ kind: 'static', specifier: './a.js' }],
            unknown: 'bun\'s output could not be read (an unterminated string literal)',
        });
    });

    it('names the other JSX runtime of a source', () => {
        expect(jsxRuntimeSibling('react/jsx-dev-runtime')).toBe('react/jsx-runtime');
        expect(jsxRuntimeSibling('react/jsx-runtime')).toBe('react/jsx-dev-runtime');
        expect(jsxRuntimeSibling('@emotion/react/jsx-runtime')).toBe('@emotion/react/jsx-dev-runtime');
        expect(jsxRuntimeSibling('./src/jsx-dev-runtime')).toBe('./src/jsx-runtime');
    });

    /** Static import records, as bun's scanner reports them. */
    const statics = (...paths: string[]): ScannedImport[] => paths.map(entry => ({ kind: 'import-statement', path: entry }));

    it('takes as generated only the JSX runtime imports that the source does not write, counted one by one', () => {
        const written = (list: ScannedImport[]) => (): ScannedImport[] => list;

        expect(generatedJsxRuntimes(statics('./a.js', 'react/jsx-dev-runtime'), written(statics('./a.js')))).toEqual(['react/jsx-dev-runtime']);
        // A source that writes the runtime bun also adds: one of the two is generated.
        expect(generatedJsxRuntimes(statics('react/jsx-runtime', 'react/jsx-runtime'), written(statics('react/jsx-runtime')))).toEqual(['react/jsx-runtime']);
        expect(generatedJsxRuntimes(statics('react/jsx-dev-runtime', 'react/jsx-runtime'), written(statics('react/jsx-runtime')))).toEqual(['react/jsx-dev-runtime']);
        expect(generatedJsxRuntimes(statics('a/jsx-runtime', 'a/jsx-runtime', 'a/jsx-runtime'), written(statics('a/jsx-runtime', 'a/jsx-runtime')))).toEqual(['a/jsx-runtime']);
        // An explicit import in a file without JSX: nothing is generated.
        expect(generatedJsxRuntimes(statics('./jsx-dev-runtime'), written(statics('./jsx-dev-runtime')))).toEqual([]);
        // Only JSX runtimes count, whatever else differs.
        expect(generatedJsxRuntimes(statics('./a.js', 'preact/jsx-runtime'), written([]))).toEqual(['preact/jsx-runtime']);
    });

    it('counts only static import records: a written require() or import() of the runtime accounts for no generated import', () => {
        const written = (): ScannedImport[] => [{ kind: 'require-call', path: 'react/jsx-runtime' }, { kind: 'dynamic-import', path: 'react/jsx-runtime' }];

        expect(generatedJsxRuntimes(statics('react/jsx-runtime'), written)).toEqual(['react/jsx-runtime']);
    });

    it('transpiles a second time only for a file whose output has a static import record of a JSX runtime', () => {
        const written = mock((): ScannedImport[] => []);

        expect(generatedJsxRuntimes(statics('./a.js', 'jsx-runtime', 'react/jsx-runtime-x'), written)).toEqual([]);
        expect(generatedJsxRuntimes([{ kind: 'require-call', path: 'react/jsx-runtime' }, { kind: 'dynamic-import', path: 'react/jsx-dev-runtime' }], written)).toEqual([]);
        expect(written).not.toHaveBeenCalled();
        expect(generatedJsxRuntimes(statics('./a.js', 'react/jsx-runtime'), written)).toEqual(['react/jsx-runtime']);
        expect(written).toHaveBeenCalledTimes(1);
    });

    it('ignores a generated JSX runtime whose targets are package code, and makes one that is project code a reason', () => {
        const ignore = { kind: 'ignore' } as const;
        const missing = (name: string) => ({ kind: 'missing', reason: `cannot resolve ${name}` }) as const;
        const follow = { kind: 'follow', file: '/p/rt.js' } as const;
        const unknown = { kind: 'unknown', reason: 'x resolves differently for import and require' } as const;
        const reason = 'the JSX runtime is project code';

        expect(generatedJsxResolution([ignore, ignore], reason)).toEqual(ignore);
        // A package that exports one of the two runtimes, whichever.
        expect(generatedJsxResolution([ignore, missing('sibling')], reason)).toEqual(ignore);
        expect(generatedJsxResolution([missing('generated'), ignore], reason)).toEqual(ignore);
        // Neither resolves: the generated one's failure stands.
        expect(generatedJsxResolution([missing('generated'), missing('sibling')], reason)).toEqual(missing('generated'));
        expect(generatedJsxResolution([follow, ignore], reason)).toEqual({ kind: 'unknown', reason });
        expect(generatedJsxResolution([ignore, follow], reason)).toEqual({ kind: 'unknown', reason });
        expect(generatedJsxResolution([missing('generated'), follow], reason)).toEqual({ kind: 'unknown', reason });
        expect(generatedJsxResolution([unknown, missing('sibling')], reason)).toEqual({ kind: 'unknown', reason });
    });

    it('makes a generated JSX runtime that is a project file without a code extension a reason', () => {
        const ignore = { kind: 'ignore' } as const;
        const projectFile = { kind: 'ignore', projectFile: true } as const;
        const missing = { kind: 'missing', reason: 'cannot resolve sibling' } as const;
        const reason = 'the JSX runtime is project code';

        expect(generatedJsxResolution([projectFile, projectFile], reason)).toEqual({ kind: 'unknown', reason });
        expect(generatedJsxResolution([projectFile, missing], reason)).toEqual({ kind: 'unknown', reason });
        expect(generatedJsxResolution([ignore, projectFile], reason)).toEqual({ kind: 'unknown', reason });
    });

    it('recognises a macro import attribute', () => {
        expect(MACRO_ATTRIBUTE.test('import { m } from "./m.js" with { type: \'macro\' };')).toBe(true);
        expect(MACRO_ATTRIBUTE.test('import { m } from "./m.js" with { type: "json" };')).toBe(false);
    });
});

let root: string;

beforeAll(async () => {
    // Resolved (macOS: /var -> /private/var), so the scan's real paths and the test's paths agree.
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-unit-')));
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

/** Write `files` (path -> content) under a new directory of `root` and return its path. */
async function project(name: string, files: Record<string, string>): Promise<string> {
    const dir = path.join(root, name);
    for(const [rel, content] of Object.entries({ 'package.json': '{ "type": "module" }', ...files })) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        // eslint-disable-next-line no-await-in-loop -- as above
        await writeFile(path.join(dir, rel), content);
    }
    return dir;
}

/** A third-party `react` with both JSX runtimes, as a real install has them. */
const REACT_STAND_IN: Record<string, string> = {
    'node_modules/react/package.json':       '{ "name": "react", "exports": { "./jsx-runtime": "./jsx-runtime.js", "./jsx-dev-runtime": "./jsx-dev-runtime.js" } }',
    'node_modules/react/jsx-runtime.js':     'exports.jsx = () => null;',
    'node_modules/react/jsx-dev-runtime.js': 'exports.jsxDEV = () => null;',
};

describe('readCompilerOptions', () => {
    it('reads the compiler options of a tsconfig with comments and trailing commas', async () => {
        const dir = await project('tsc-own', { 'tsconfig.json': '{ // c\n "compilerOptions": { "strict": true, }, }' });

        expect(readCompilerOptions(path.join(dir, 'tsconfig.json'))).toEqual({ strict: true });
    });

    it('is empty for a tsconfig without compiler options', async () => {
        const dir = await project('tsc-none', { 'tsconfig.json': '{}' });

        expect(readCompilerOptions(path.join(dir, 'tsconfig.json'))).toEqual({});
    });

    it('applies an extends chain, the file over its bases and a later base over an earlier one', async () => {
        const dir = await project('tsc-chain', {
            'base1.json':                        '{ "compilerOptions": { "a": 1, "b": 1, "c": 1 } }',
            'base2.json':                        '{ "extends": "./base1", "compilerOptions": { "b": 2, "f": 1 } }',
            'node_modules/@cfg/x/tsconfig.json': '{ "compilerOptions": { "d": "pkg", "f": 2 } }',
            'node_modules/@cfg/y/base.json':     '{ "compilerOptions": { "e": "pkg file" } }',
            'tsconfig.json':                     '{ "extends": ["./base2.json", "@cfg/x", "@cfg/y/base"], "compilerOptions": { "c": 3 } }',
        });

        expect(readCompilerOptions(path.join(dir, 'tsconfig.json'))).toEqual({ a: 1, b: 2, c: 3, d: 'pkg', e: 'pkg file', f: 2 });
    });

    it('throws a ScanProblem for a file it cannot read, parse or use', async () => {
        const dir = await project('tsc-bad', {
            'unparseable.json':   '{ "compilerOptions": ',
            'array.json':         '[]',
            'options-array.json': '{ "compilerOptions": [] }',
            'bad-extends.json':   '{ "extends": [1] }',
            'missing-base.json':  '{ "extends": "./nowhere.json" }',
            'missing-pkg.json':   '{ "extends": "@nowhere/tsconfig" }',
            'cycle.json':         '{ "extends": "./cycle.json" }',
        });
        const at = (file: string): string => path.join(dir, file);

        expect(() => readCompilerOptions(at('absent.json'))).toThrow(`the tsconfig ${at('absent.json')} cannot be read (`);
        expect(() => readCompilerOptions(at('unparseable.json'))).toThrow(`the tsconfig ${at('unparseable.json')} cannot be read (`);
        expect(() => readCompilerOptions(at('array.json'))).toThrow(new ScanProblem(`the tsconfig ${at('array.json')} is not an object`));
        expect(() => readCompilerOptions(at('options-array.json'))).toThrow(new ScanProblem(`the compilerOptions of the tsconfig ${at('options-array.json')} are not an object`));
        expect(() => readCompilerOptions(at('bad-extends.json'))).toThrow(new ScanProblem(`the tsconfig ${at('bad-extends.json')} has an extends entry that is not a string`));
        expect(() => readCompilerOptions(at('missing-base.json'))).toThrow(new ScanProblem(`the tsconfig base ./nowhere.json cannot be found from ${dir}`));
        expect(() => readCompilerOptions(at('missing-pkg.json'))).toThrow(new ScanProblem(`the tsconfig base @nowhere/tsconfig cannot be found from ${dir}`));
        expect(() => readCompilerOptions(at('cycle.json'))).toThrow(new ScanProblem(`the tsconfig extends chain at ${at('cycle.json')} is longer than 32 (a cycle?)`));
    });
});

describe('parseScanInput', () => {
    const valid: ImportScanInput = { eager: ['/p/a.ts'], roots: ['/p/a.test.ts', '/p/setup.ts'], tests: ['/p/a.test.ts'], always: [], tsconfig: null, projectDir: '/p' };
    const text = (fields: Record<string, unknown>): string => JSON.stringify({ ...valid, ...fields });

    it('reads a valid input, with or without a tsconfig', () => {
        expect(parseScanInput(text({}))).toEqual(valid);
        expect(parseScanInput(text({ tsconfig: '/p/tsconfig.json' }))).toEqual({ ...valid, tsconfig: '/p/tsconfig.json' });
    });

    it('reads the files of bun.ignoreUnreadableLaunches when the input has them, and leaves them out when it has none', () => {
        expect(parseScanInput(text({ ignoredFiles: ['/p/setup.ts'] }))).toEqual({ ...valid, ignoredFiles: ['/p/setup.ts'] });
        expect('ignoredFiles' in parseScanInput(text({}))).toBe(false);
    });

    it('refuses anything else', () => {
        expect(() => parseScanInput('[]')).toThrow('the input is not a JSON object');
        expect(() => parseScanInput(text({ eager: 'a' }))).toThrow('eager must be an array of absolute paths');
        expect(() => parseScanInput(text({ roots: ['relative.ts'] }))).toThrow('roots must be an array of absolute paths');
        expect(() => parseScanInput(text({ tests: undefined }))).toThrow('tests must be an array of absolute paths');
        expect(() => parseScanInput(text({ tests: ['a.test.ts'] }))).toThrow('tests must be an array of absolute paths');
        expect(() => parseScanInput(text({ tests: ['/p/a.test.ts', '/p/b.test.ts'] }))).toThrow('tests must be roots');
        expect(() => parseScanInput(text({ always: [1] }))).toThrow('always must be an array of absolute paths');
        expect(() => parseScanInput(text({ ignoredFiles: ['setup.ts'] }))).toThrow('ignoredFiles must be an array of absolute paths');
        expect(() => parseScanInput(text({ ignoredFiles: null }))).toThrow('ignoredFiles must be an array of absolute paths');
        expect(() => parseScanInput(text({ tsconfig: 'tsconfig.json' }))).toThrow('tsconfig must be an absolute path or null');
        expect(() => parseScanInput(text({ tsconfig: undefined }))).toThrow('tsconfig must be an absolute path or null');
        expect(() => parseScanInput(text({ projectDir: 'p' }))).toThrow('projectDir must be an absolute path');
    });
});

describe('scanImports, in this process', () => {
    /** A hand-off budget no scan here comes near, so that a slow machine cannot run out of it. */
    const AMPLE_BUDGET = { wallMs: 60_000, files: 1000, ids: 100_000 };
    const scanOf = (dir: string, eager: string[], roots: string[], extra: Partial<ImportScanInput> = {}): ReturnType<typeof scanImports> => scanImports({
        eager: eager.map(rel => path.join(dir, rel)), roots: roots.map(rel => path.join(dir, rel)), tests: roots.map(rel => path.join(dir, rel)), always: [], tsconfig: null, projectDir: dir, handOffBudget: AMPLE_BUDGET, ...extra,
    });
    const rel = (dir: string, files: readonly string[]): string[] => files.map(file => path.relative(dir, file));

    it('makes a root it cannot read a reason, and still shows that nothing is left out when the other roots cover E', async () => {
        const dir = await project('unreadable-root', { 'src/a.js': 'export const a = 1;', 'a.test.js': 'import "./src/a.js";' });

        const missing = scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js', 'gone.test.js']);
        expect(missing.answer).toBe('dynamic');
        expect(missing.reasons).toEqual([expect.stringMatching(/^cannot scan gone\.test\.js \(/) as unknown as string]);
        expect(scanOf(dir, ['src/a.js'], ['a.test.js', 'gone.test.js'])).toMatchObject({ answer: 'full', reasons: [] });
    });

    it('gives a file with a CommonJS main guard the answer it had before hand-offs were read: unknown, with none of its literal requires imported first (the reviewer\'s primary-write and ordinary-guard)', async () => {
        // An opt-in generator that a main guard requires: importing it first would write the file the test says is absent.
        const write = await project('main-guard-write', {
            'package.json':     '{}',
            'example.test.cjs': 'const { test, expect } = require("bun:test");\nconst { existsSync } = require("node:fs");\n'
              + 'if (require.main === module && process.argv.includes("--update")) require("./src/generate.cjs");\n'
              + 'test("generation is opt in", () => expect(existsSync("generated.txt")).toBe(false));\n',
            'src/generate.cjs': 'require("node:fs").writeFileSync("generated.txt", "generated");\n',
        });
        // An ES test importing a CommonJS file with a main guard.
        const guard = await project('main-guard-import', {
            'package.json':   '{}',
            'cli.test.js':    'import { test, expect } from "bun:test";\nimport cli from "./src/cli.cjs";\ntest("library", () => expect(cli.value()).toBe("good"));\n',
            'src/cli.cjs':    'exports.value = () => "good";\nif (require.main === module) console.log(exports.value());\n',
            'src/unused.cjs': 'module.exports = "unused";\n',
        });

        const written = scanOf(write, ['src/generate.cjs'], ['example.test.cjs']);
        const imported = scanOf(guard, ['src/cli.cjs', 'src/unused.cjs'], ['cli.test.js']);

        // What the scan gave before it read hand-offs (ff4ce98), field by field.
        expect({ ...written, mandatory: rel(write, written.mandatory), elapsedMs: 0 }).toEqual({
            answer: 'dynamic', mandatory: [], named: [], handed: [], reasons: ['a computed, aliased or passed require in example.test.cjs'], notes: [], scannedFiles: 1, elapsedMs: 0,
        });
        expect({ ...imported, mandatory: rel(guard, imported.mandatory), elapsedMs: 0 }).toEqual({
            answer: 'dynamic', mandatory: ['src/cli.cjs'], named: [], handed: [], reasons: ['a computed, aliased or passed require in src/cli.cjs'], notes: [], scannedFiles: 2, elapsedMs: 0,
        });
    });

    it('gives a project whose main-guarded CLI starts a child through a require binding the answer it had before hand-offs were read, and reads the launch beside it (the reviewer\'s guardlaunch)', async () => {
        const dir = await project('main-guard-launch', {
            'package.json':    '{}',
            'strong.test.cjs': 'const { test, expect } = require("bun:test");\nconst { run } = require("./src/cli.cjs");\ntest("CLI returns a banner", () => expect(run()).toBe("ready"));\n',
            'weak.test.cjs':   'const { test, expect } = require("bun:test");\nconst { message } = require("./src/value.cjs");\ntest("message is text", () => expect(typeof message()).toBe("string"));\n',
            'src/cli.cjs':     'const { execFileSync } = require("node:child_process");\nfunction run() { return execFileSync(process.execPath, ["./src/tool.cjs"], { encoding: "utf8" }).trim(); }\n'
              + 'if (require.main === module) console.log(run());\nmodule.exports = { run };\n',
            'src/tool.cjs':  'console.log(require("./value.cjs").message());\n',
            'src/value.cjs': 'exports.message = () => "ready";\n',
        });

        const result = scanOf(dir, ['src/value.cjs'], ['strong.test.cjs', 'weak.test.cjs']);

        // What the scan gave before it read hand-offs (ff4ce98), field by field.
        const { handed, notes, ...primary } = result;
        expect({ ...primary, mandatory: rel(dir, primary.mandatory), named: rel(dir, primary.named), elapsedMs: 0 }).toEqual({
            answer: 'full', mandatory: [], named: ['src/value.cjs'], reasons: [], scannedFiles: 4, elapsedMs: 0,
        });
        expect(handed.map(entry => ({ file: path.relative(dir, entry.file), launchers: rel(dir, entry.launchers ?? []) }))).toEqual([{ file: 'src/value.cjs', launchers: ['strong.test.cjs'] }]);
        expect(notes).toEqual([expect.stringMatching(/^hand-offs read in \d+ ms over 2 files$/) as unknown as string]);
    });

    it('ignores built-ins, bun\'s own modules, assets and real packages, and strips a query before following a file', async () => {
        const dir = await project('ignored', {
            'src/a.js':                      'export const a = 1;',
            'data.json':                     '{}',
            'node_modules/pkg/package.json': '{ "name": "pkg", "main": "index.js" }',
            'node_modules/pkg/index.js':     'import("./anything-at-all.js");',
            'a.test.js':                     'import "node:fs"; import "fs"; import "bun:test"; import "bun"; import "./data.json"; import "pkg"; import "./src/a.js?x=1";',
        });

        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js'])).toMatchObject({ answer: 'static', mandatory: [path.join(dir, 'src/a.js')], reasons: [] });
    });

    it('treats a specifier that resolves only one way to project code as a reason', async () => {
        const dir = await project('one-way', {
            'package.json': JSON.stringify({ type: 'module', imports: { '#imp': { 'import': './src/a.js' }, '#req': { require: './src/a.js' } } }),
            'src/a.js':     'export const a = 1;',
            'imp.test.js':  'import "#imp";',
            'req.test.js':  'require("#req");',
        });

        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['imp.test.js']).reasons).toEqual(['#imp from imp.test.js resolves only as an import']);
        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['req.test.js']).reasons).toEqual(['#req from req.test.js resolves only as a require']);
    });

    it('follows a resolve only when it names a candidate, and a literal call from a root as named', async () => {
        const dir = await project('resolves', {
            'src/a.js':   'export const a = 1;',
            'helper.js':  'export const where = () => require.resolve("./helper2.js");',
            'helper2.js': 'import("./src/z.js");',
            'a.test.js':  'import "./helper.js"; require("./src/a.js");',
        });

        const result = scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js']);
        expect({ ...result, mandatory: rel(dir, result.mandatory), named: rel(dir, result.named), elapsedMs: 0 }).toEqual({
            answer: 'static', mandatory: [], named: ['src/a.js'], handed: [], reasons: [], notes: [], scannedFiles: 3, elapsedMs: 0,
        });
    });

    it('treats a file outside the project with no node_modules segment as project code, and judges node_modules below the project only', async () => {
        const outside = await project('outside-lib', { 'lib.js': 'import("./outside-target.js");', 'outside-target.js': '' });
        const dir = await project('inside', { 'src/a.js': 'export const a = 1;', 'a.test.js': `import "./src/a.js"; import ${JSON.stringify(path.join(outside, 'lib.js'))};` });

        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js'])).toMatchObject({ answer: 'static', reasons: [], scannedFiles: 4 });

        // A project that lies under a node_modules directory itself: its files are not package code for that.
        const nested = await project('node_modules/inside', { 'src/a.js': 'export const a = 1;', 'helper.js': 'import "./src/a.js";', 'a.test.js': 'import "./helper.js";' });

        expect(scanOf(nested, ['src/a.js'], ['a.test.js'])).toMatchObject({ answer: 'full', reasons: [], scannedFiles: 3 });
    });

    it('follows a workspace link into node_modules as project code, and marks every E string of one real file', async () => {
        const dir = await project('links', { 'packages/w/index.js': 'export * from "../../src/a.js";', 'packages/w/package.json': '{ "name": "w", "main": "index.js" }', 'src/a.js': '', 'a.test.js': 'import "w";' });
        await symlink('../packages/w', path.join(dir, 'node_modules/w')).catch(async () => {
            await mkdir(path.join(dir, 'node_modules'));
            await symlink('../packages/w', path.join(dir, 'node_modules/w'));
        });
        await symlink('a.js', path.join(dir, 'src/b.js'));

        const result = scanOf(dir, ['src/a.js', 'src/b.js', 'src/z.js'], ['a.test.js']);
        expect(rel(dir, result.mandatory)).toEqual(['src/a.js', 'src/b.js']);
    });

    it('reports K\'s files as covered and names the tsconfig it used in the notes', async () => {
        const dir = await project('k', { 'src/a.ts': 'export const a: number = 1;', 'a.test.ts': 'import "./src/a.ts";', 'tsconfig.json': '{}' });

        expect(scanOf(dir, ['src/a.ts', 'src/k.ts'], ['a.test.ts'], { always: [path.join(dir, 'src/k.ts')], tsconfig: path.join(dir, 'tsconfig.json') })).toMatchObject({
            answer: 'full', notes: [`tsconfig: ${path.join(dir, 'tsconfig.json')}`],
        });
    });

    it('gives each kind of reason, stopping the walk for possible loads at the first', async () => {
        const dir = await project('reasons', {
            'src/a.js':         'export const a = 1;',
            'src/m.js':         'import { m } from "../macro.js" with { type: "macro" };\nexport const v = m();',
            'macro.js':         'export const m = () => 1;',
            'lazy.js':          'export const later = () => import("./unknown-later.js");',
            'unknown-later.js': 'const r = require;',
            'package.json':     JSON.stringify({ type: 'module', imports: { '#two': { 'import': './src/a.js', require: './lazy.js' } } }),
            'macro.test.js':    'import "./src/m.js";',
            'missing.test.js':  'import "./nowhere.js";',
            'two.test.js':      'import "#two";',
            'later.test.js':    'import "./src/a.js"; import "./lazy.js";',
            // Outside every scanned file's directory chain, so only the input names it.
            'c/tsconfig.json':  '{ "compilerOptions": ',
        });
        const eager = ['src/a.js', 'src/m.js', 'src/z.js'];

        expect(scanOf(dir, eager, ['macro.test.js']).reasons).toEqual(['a macro import in src/m.js']);
        expect(scanOf(dir, eager, ['missing.test.js']).reasons).toEqual(['cannot resolve ./nowhere.js from missing.test.js']);
        expect(scanOf(dir, eager, ['two.test.js']).reasons).toEqual(['#two from two.test.js resolves differently for import and require']);
        expect(scanOf(dir, eager, ['later.test.js'])).toMatchObject({ answer: 'dynamic', reasons: ['a computed, aliased or passed require in unknown-later.js'], scannedFiles: 4 });
        const tsconfig = path.join(dir, 'c/tsconfig.json');
        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['later.test.js'], { tsconfig })).toMatchObject({ answer: 'dynamic', reasons: [expect.stringMatching(/^the tsconfig .*tsconfig\.json cannot be read \(/) as unknown as string], notes: [] });
        expect(scanOf(dir, ['src/a.js'], ['later.test.js'], { tsconfig })).toMatchObject({ answer: 'full', reasons: [] });
    });

    it('ignores a third-party dual package whose import and require targets differ, and compares them once either is a candidate', async () => {
        const dual = {
            'node_modules/dual/package.json': JSON.stringify({ name: 'dual', exports: { '.': { 'import': './esm.js', require: './cjs.cjs' } } }),
            'node_modules/dual/esm.js':       'export const v = 1;',
            'node_modules/dual/cjs.cjs':      'module.exports = { v: 1 };',
            'src/a.js':                       'export const a = 1;',
            'a.test.js':                      'import "./src/a.js"; import "dual"; require("dual");',
        };
        const dir = await project('dual', dual);

        expect(scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js'])).toMatchObject({ answer: 'static', reasons: [] });
        // A candidate under node_modules is project code for this rule: the two targets now matter.
        expect(scanOf(dir, ['node_modules/dual/esm.js', 'src/a.js', 'src/z.js'], ['a.test.js']).reasons).toEqual(['dual from a.test.js resolves differently for import and require']);
    });

    it('follows a package whose one target is a candidate', async () => {
        const dir = await project('single', {
            'node_modules/single/package.json': '{ "name": "single", "main": "index.js" }',
            'node_modules/single/index.js':     'module.exports = 1;',
            'a.test.js':                        'import "single";',
        });

        expect(rel(dir, scanOf(dir, ['node_modules/single/index.js', 'src/z.js'], ['a.test.js']).mandatory)).toEqual(['node_modules/single/index.js']);
    });

    describe('tsconfig.json and jsconfig.json between a scanned file and the project directory', () => {
        const files = { 'src/a.js': 'export const a = 1;', 'pkg/a.test.js': 'import "../src/a.js";' };
        const eager = ['src/a.js', 'src/z.js'];

        it('accepts readable ones that parse as bun parses them, and a dangling link (as absent)', async () => {
            const dir = await project('nested-ok', { ...files, 'pkg/tsconfig.json': '{ // c\n "compilerOptions": { "strict": true, }, }', 'src/jsconfig.json': '{}' });
            await symlink('nowhere.json', path.join(dir, 'pkg/jsconfig.json'));

            expect(scanOf(dir, eager, ['pkg/a.test.js'])).toMatchObject({ answer: 'static', reasons: [] });
        });

        it('makes a nested one that does not parse a reason', async () => {
            const dir = await project('nested-bad', { ...files, 'pkg/tsconfig.json': '{ "compilerOptions": ' });

            expect(scanOf(dir, eager, ['pkg/a.test.js']).reasons).toEqual(['the tsconfig.json pkg/tsconfig.json cannot be parsed (JSONC Parse error: Unexpected end of file)']);
        });

        it('makes a jsconfig.json beside a followed file that does not parse a reason', async () => {
            const dir = await project('nested-js', { ...files, 'src/jsconfig.json': '[' });

            expect(scanOf(dir, eager, ['pkg/a.test.js'])).toMatchObject({ answer: 'dynamic', reasons: [expect.stringMatching(/^the jsconfig\.json src\/jsconfig\.json cannot be parsed \(/) as unknown as string] });
        });

        it('makes an error other than "does not exist" a reason, in the project directory too', async () => {
            const dir = await project('nested-loop', files);
            await symlink('tsconfig.json', path.join(dir, 'tsconfig.json'));

            expect(scanOf(dir, eager, ['pkg/a.test.js'])).toMatchObject({ answer: 'dynamic', reasons: [expect.stringMatching(/^the tsconfig\.json tsconfig\.json cannot be read \(.*ELOOP/) as unknown as string] });
        });

        // Root may read a file of any mode.
        it.skipIf(process.getuid?.() === 0)('makes an unreadable one a reason', async () => {
            const dir = await project('nested-unreadable', { ...files, 'pkg/tsconfig.json': '{}' });
            await chmod(path.join(dir, 'pkg/tsconfig.json'), 0o000);
            try {
                expect(scanOf(dir, eager, ['pkg/a.test.js'])).toMatchObject({ answer: 'dynamic', reasons: [expect.stringMatching(/^the tsconfig\.json pkg\/tsconfig\.json cannot be read \(.*EACCES/) as unknown as string] });
            } finally {
                // ast-grep-ignore: file-permissions -- puts back an ordinary file mode in a private temp directory
                await chmod(path.join(dir, 'pkg/tsconfig.json'), 0o644);
            }
        });

        it('still shows that nothing is left out when the roots cover E', async () => {
            const dir = await project('nested-full', { ...files, 'pkg/tsconfig.json': '{ bad' });

            expect(scanOf(dir, ['src/a.js'], ['pkg/a.test.js'])).toMatchObject({ answer: 'full', reasons: [] });
        });

        it('checks no directory above the project directory', async () => {
            const parent = await project('nested-parent', { 'tsconfig.json': '{ bad' });
            const dir = path.join(parent, 'inner');
            await mkdir(path.join(dir, 'src'), { recursive: true });
            await mkdir(path.join(dir, 'pkg'), { recursive: true });
            await writeFile(path.join(dir, 'src/a.js'), files['src/a.js']);
            await writeFile(path.join(dir, 'pkg/a.test.js'), files['pkg/a.test.js']);

            expect(scanOf(dir, eager, ['pkg/a.test.js'])).toMatchObject({ answer: 'static', reasons: [] });
        });
    });

    it('reads every loader by extension', async () => {
        const dir = await project('loaders', {
            'a.test.ts': 'import "./src/a.tsx"; import "./src/b.mts"; import "./src/c.cts"; import "./src/d.jsx"; import "./src/e.mjs"; import "./src/f.cjs"; import "./src/g.js";',
            'src/a.tsx': 'export const A = (): JSX.Element => <div />;',
            'src/b.mts': 'export const b: number = 1;',
            'src/c.cts': 'export const c: number = 1;',
            'src/d.jsx': 'export const D = () => <div />;',
            'src/e.mjs': 'export const e = 1;',
            'src/f.cjs': 'module.exports = 1;',
            'src/g.js':  'export const G = () => <b />;',
            ...REACT_STAND_IN,
        });
        const eager = ['src/a.tsx', 'src/b.mts', 'src/c.cts', 'src/d.jsx', 'src/e.mjs', 'src/f.cjs', 'src/g.js'];

        expect(scanOf(dir, [...eager, 'src/z.js'], ['a.test.ts'])).toMatchObject({ answer: 'static', reasons: [], mandatory: eager.map(file => path.join(dir, file)) });
    });
});
