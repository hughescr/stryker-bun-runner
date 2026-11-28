/**
 * Unit tests for utils/code-files: the one definition of which file extensions
 * are code. stryker.conf.mjs excludes the module from mutation (the import scan
 * helper runs it live), so these tests are what holds it in place.
 */

import { createRequire } from 'node:module';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import { CODE_EXTENSION_PATTERN, CODE_FILE_RE, DECLARATION_FILE_RE } from '../../src/utils/code-files.js';

/** Every extension Stryker's instrumenter parses as JavaScript or TypeScript. */
const CODE_EXTENSIONS = ['js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts'];

describe('CODE_EXTENSION_PATTERN', () => {
    it('is exactly the eight code extensions, as a group that can be embedded', () => {
        const whole = new RegExp(`^${CODE_EXTENSION_PATTERN}$`);
        expect(CODE_EXTENSIONS.filter(ext => whole.test(ext))).toEqual(CODE_EXTENSIONS);
        for(const other of ['', 'j', 't', 'jx', 'tx', 'mtsx', 'ctsx', 'mjsx', 'jss', 'tss', 'json', 'vue', 'svelte', 'html', 'htm', 'xts', 'ms', 'd.ts']) {
            expect({ other, matches: whole.test(other) }).toEqual({ other, matches: false });
        }
        // A group: what is written around it applies to every alternative.
        const embedded = new RegExp(String.raw`^a\.${CODE_EXTENSION_PATTERN}$`);
        expect(['a.ts', 'a.cjs'].map(name => embedded.test(name))).toEqual([true, true]);
        expect(['b.cjs', 'a.tsfoo', 'a.jsx.map'].map(name => embedded.test(name))).toEqual([false, false, false]);
    });
});

describe('CODE_FILE_RE', () => {
    it('matches a file name or path ending in each code extension', () => {
        for(const ext of CODE_EXTENSIONS) {
            expect({ ext, name: CODE_FILE_RE.test(`a.${ext}`), path: CODE_FILE_RE.test(`/p/src/a.b.${ext}`) }).toEqual({ ext, name: true, path: true });
        }
        // Only the extension's case counts: an upper-case D is part of the stem, so this is a .ts file.
        expect(CODE_FILE_RE.test('a.D.ts')).toBe(true);
    });

    it('needs the dot, the end of the name, and the extension in lower case', () => {
        // a.ts\n.bak: the end of the name is the end of the string, not a line end.
        for(const other of ['a.json', 'ats', 'a-ts', 'a.ts.map', 'a.tsx.bak', 'a.ts\n.bak', 'a.mts/', 'a.vue', 'a.svelte', 'a.html', 'a.TS', 'a.Jsx', 'a.MTS', 'a.d']) {
            expect({ other, matches: CODE_FILE_RE.test(other) }).toEqual({ other, matches: false });
        }
    });

    it('agrees with the installed Stryker instrumenter on every JavaScript and TypeScript extension it parses', async () => {
        const core = createRequire(import.meta.url).resolve('@stryker-mutator/core');
        const parserFile = path.join(path.dirname(await Bun.resolve('@stryker-mutator/instrumenter', path.dirname(core))), 'parsers', 'create-parser.js');
        // ast-grep-ignore: no-test-dynamic-await-import -- a file of core's own copy of the instrumenter, a nested dependency found only by path
        const { getFormat } = await import(parserFile) as { getFormat: (fileName: string) => string | undefined };
        const scriptFormats = new Set(['js', 'ts', 'tsx']);
        // Its other formats (html for .vue/.html/.htm, svelte) are not code here: bun does not execute them as JavaScript or TypeScript modules.
        const candidates = [...CODE_EXTENSIONS, 'json', 'vue', 'html', 'htm', 'svelte', 'mdx', 'es6'];
        expect(candidates.filter(ext => scriptFormats.has(getFormat(`a.${ext}`) ?? ''))).toEqual(CODE_EXTENSIONS);
        expect(candidates.filter(ext => CODE_FILE_RE.test(`a.${ext}`))).toEqual(CODE_EXTENSIONS);
    });
});

describe('DECLARATION_FILE_RE', () => {
    it('matches .d.ts, .d.mts and .d.cts, names and paths', () => {
        for(const name of ['a.d.ts', 'a.d.mts', 'a.d.cts', '/p/src/types/x.y.d.mts']) {
            expect({ name, matches: DECLARATION_FILE_RE.test(name) }).toEqual({ name, matches: true });
        }
    });

    it('does not match code files or other names with a .d. in them', () => {
        // a.D.ts is a code file (the .d is lower case in a declaration file); a.d.ts\n.bak does not end in .d.ts.
        for(const name of ['a.ts', 'a.mts', 'a.cts', 'a.d.tsx', 'a.d.js', 'a.d.mjs', 'a.d.xts', 'ad.ts', 'a.d.ts.map', 'a-d.ts', 'a.d.jsx', 'a.D.ts', 'a.d.ts\n.bak']) {
            expect({ name, matches: DECLARATION_FILE_RE.test(name) }).toEqual({ name, matches: false });
        }
    });
});
