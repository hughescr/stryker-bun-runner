/**
 * Unit tests for how the import scan helper tells Stryker's real instrumentation
 * header (instrumentationHeader in coverage/import-scan) and reads the mutant ids of
 * an instrumented file from its tokens (instrumentedMutantIds), checked against the
 * installed `@stryker-mutator/instrumenter`: what it writes, run through bun's
 * transpiler at the scan's options, gives the ids of the mutants it placed, and
 * nothing else does (a comment, a string, a look-alike header, a fully disabled
 * file). The same header test decides whether the hand-off reader looks through
 * mutant switches (import-scan.hand-offs.test.ts).
 */

import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, setDefaultTimeout } from 'bun:test';
import { instrumentationHeader, instrumentationHeaderSource, instrumentedMutantIds, SCAN_DEFINE, tokenize } from '../../src/coverage/import-scan.js';
import { instrument, type Instrumented } from '../helpers/instrumenter.js';

process.env.BROWSERSLIST_IGNORE_OLD_DATA = '1';
// Each test instruments its sources with the real instrumenter (Babel), which can take seconds on a busy machine.
setDefaultTimeout(60_000);

/** The loader the scan gives a file of this name (import-scan.ts, loaderOf). */
function loaderOf(file: string): 'js' | 'jsx' | 'ts' | 'tsx' {
    if(/\.[cm]?tsx$/.test(file) || file.endsWith('.tsx')) {
        return 'tsx';
    }
    if(/\.[cm]?ts$/.test(file)) {
        return 'ts';
    }
    return file.endsWith('.jsx') ? 'jsx' : 'js';
}

/** The tokens of `content` as the scan reads the file `file`: bun's output at the scan's options. */
function tokensOf(file: string, content: string): ReturnType<typeof tokenize> {
    const loader = loaderOf(file);
    const transpiler = new Bun.Transpiler({ loader, trimUnusedImports: loader === 'ts' || loader === 'tsx', autoImportJSX: true, define: SCAN_DEFINE });
    // eslint-disable-next-line n/no-sync -- bun's transpiler, called the way the helper calls it
    return tokenize(transpiler.transformSync(content));
}

/** The ids the scan reads from `file` of `instrumented`. */
const idsRead = (instrumented: Instrumented, file: string): string[] => instrumentedMutantIds(tokensOf(file, instrumented.files[file]));

/** The ids of the mutants the instrumenter placed in `file` (an ignored one is not in the code). */
const placedIds = (instrumented: Instrumented, file: string): string[] => instrumented.mutants.filter(mutant => mutant.fileName === file && mutant.status === undefined).map(mutant => mutant.id);

const at = (name: string): string => path.join(tmpdir(), 'import-scan-header', name);

/** Mutant ids (decimal strings) in numeric order. */
const byNumber = (a: string, b: string): number => Number(a) - Number(b);

/** A template literal with a substitution, as source code: `n${x + 1}`; (built so that this file holds no `${` in a string). */
const TEMPLATE = ['`n$', '{x + 1}`;'].join('');

/** Code with many kinds of mutants and none in a branch bun's transpiler can rule out. */
const RICH = [
    'export function f(x, y) {',
    '  if (x > 1 && y !== "a") { return [x, { y }]; }',
    `  switch (x) { case 1: return "one"; default: return ${TEMPLATE} }`,
    '}',
    'export const g = (list) => list.filter(item => !item.done).map(item => item.name?.trim() ?? "none");',
    'export class C { constructor(n) { this.n = n; } get big() { return this.n >= 10 || /a+b/.test(String(this.n)); } }',
    'export async function* h(n) { for (let i = 0; i < n; i++) { yield* [i, -i]; } while (n-- > 0) { await null; } }',
    'try { JSON.parse("{"); } catch (error) { console.log("bad", error); } finally { console.log("done"); }',
].join('\n');

/** The same, in TypeScript, with what only TypeScript has. */
const RICH_TS = [
    'export enum Color { Red = "r", Green = "g" }',
    'declare const declared: string;',
    'export function f(x: number, y?: string): readonly [number, { y?: string }] | string {',
    '  if (x > 1 && y !== "a") { return [x, { y }] as const; }',
    `  return (y as string | undefined)?.toUpperCase() ?? ${TEMPLATE}`,
    '}',
    'export abstract class Base<T> { protected constructor(readonly value: T) {} abstract name(): string; is(other: T): boolean { return this.value === other; } }',
    'export const g = <T,>(list: T[]): T[] => list.filter((item): item is T => item != null).slice(0, list.length - 1);',
].join('\n');

describe('instrumentationHeaderSource', () => {
    it('is the header the installed instrumenter writes, token for token, as bun prints it for every loader the scan uses', async () => {
        const files = { [at('a.js')]: RICH, [at('b.mjs')]: RICH, [at('c.cjs')]: `${RICH}\nmodule.exports.z = 1;`, [at('d.ts')]: RICH_TS, [at('e.mts')]: RICH_TS, [at('f.tsx')]: `${RICH_TS}\nexport const J = () => <i>{"x"}</i>;`, [at('g.jsx')]: `${RICH}\nexport const J = () => <i>{"x"}</i>;` };
        const instrumented = await instrument(files);

        // eslint-disable-next-line n/no-sync -- bun's transpiler, called the way the helper calls it
        const length = tokenize(new Bun.Transpiler({ loader: 'js', define: SCAN_DEFINE }).transformSync(instrumentationHeaderSource('s'))).length;
        for(const file of Object.keys(files)) {
            const header = instrumentationHeader(tokensOf(file, instrumented.files[file]));
            // At the top, after what bun adds before it (the JSX runtime's import).
            expect({ file, length: header === undefined ? undefined : header.end - header.start }).toEqual({ file, length });
            expect(header!.start).toBeLessThan(10);
            // The instrumenter's own suffix, read from the file.
            expect(instrumented.files[file]).toContain(`function stryMutAct_${header!.suffix}(id)`);
        }
    });
});

describe('instrumentedMutantIds', () => {
    it('reads the ids of every mutant the installed instrumenter placed, in JavaScript, TypeScript and JSX, and no other', async () => {
        const files = { [at('a.js')]: RICH, [at('d.ts')]: RICH_TS, [at('f.tsx')]: `${RICH_TS}\nexport const J = ({ n }: { n: number }) => <div className={n > 1 ? "big" : "small"}>{n && "x"}</div>;` };
        const instrumented = await instrument(files);

        for(const file of Object.keys(files)) {
            const placed = placedIds(instrumented, file);
            expect(placed.length).toBeGreaterThan(20);
            expect({ file, ids: idsRead(instrumented, file).toSorted(byNumber) }).toEqual({ file, ids: placed.toSorted(byNumber) });
        }
    });

    it('reads no id of a mutant a disable comment turned off, which the instrumenter does not place', async () => {
        const file = at('ignored.js');
        const instrumented = await instrument({ [file]: 'export const b = "y";\n// Stryker disable next-line all\nexport const c = "z";\n' });

        expect(instrumented.mutants.filter(mutant => mutant.fileName === file).map(mutant => mutant.status)).toEqual([undefined, 'Ignored']);
        expect(idsRead(instrumented, file)).toEqual(placedIds(instrumented, file));
    });

    it('loses only the ids in a branch bun\'s transpiler rules out, a branch that is dead code wherever bun runs the file too', async () => {
        // A condition the instrumenter leaves as it is (no mutator takes it) and the transpiler folds to a constant.
        const cases: [string, string][] = [
            ['export const m = import.meta.hot ? "hot" : "cold";', '"hot"'],
            ['export const m = typeof require ? "a" : "b";', '"b"'],
            ['export const m = 0 ? "a" : "b";', '"a"'],
            ['export const m = undefined ? "a" : "b";', '"a"'],
            ['export const m = 0 && "a";', '"a"'],
            ['export const m = 1 || "a";', '"a"'],
        ];
        for(const [source, dropped] of cases) {
            const file = at('folded.js');
            // eslint-disable-next-line no-await-in-loop -- one small file after the other
            const instrumented = await instrument({ [file]: source });
            const placed = instrumented.mutants.filter(mutant => mutant.fileName === file);
            const lost = placed.filter(mutant => !idsRead(instrumented, file).includes(mutant.id));
            // The one mutant lost is the string literal of the dropped branch; a lost id only leaves its mutant NoCoverage.
            expect({ source, lost: lost.map(mutant => [mutant.mutatorName, mutant.replacement]) }).toEqual({ source, lost: [['StringLiteral', '""']] });
            expect(instrumented.files[file]).toContain(`(stryCov_9fa48("${lost[0].id}"), ${dropped})`);
        }
    });

    it('reads no id from a comment of an instrumented file (the reviewer\'s documentation comment naming another file\'s id)', async () => {
        const [a, b] = [at('a.js'), at('b.js')];
        const instrumented = await instrument({ [a]: 'export const a = "a";', [b]: 'export const b = "b";' });
        const idOfA = placedIds(instrumented, a)[0];
        const withComment = instrumented.files[b].replace('export const b', `// documentation: stryMutAct_9fa48("${idOfA}")\n/* stryCov_9fa48("${idOfA}") */\nexport const b`);
        expect(withComment).toContain(`stryMutAct_9fa48("${idOfA}")`);

        expect(instrumentedMutantIds(tokensOf(b, withComment))).toEqual(placedIds(instrumented, b));
        expect(instrumentedMutantIds(tokensOf(b, withComment))).not.toContain(idOfA);
    });

    it('reads no id from a fully disabled file whose comments declare and call look-alike helpers (the reviewer\'s id 99)', async () => {
        const file = at('disabled.js');
        const source = '// Stryker disable all\n// function stryMutAct_x(id) {} function stryCov_x() {}\n// stryMutAct_x("99"); stryCov_x("99");\nexport const a = "x";\n';
        const instrumented = await instrument({ [file]: source });

        // The instrumenter writes no header in a file where it places no mutant.
        expect(instrumented.files[file]).not.toContain('stryNS_');
        expect(idsRead(instrumented, file)).toEqual([]);
        // Nor would the same calls in code count: no real header declares their helpers.
        expect(instrumentedMutantIds(tokensOf(file, 'function stryMutAct_x(id) {} function stryCov_x() {}\nstryMutAct_x("99"); stryCov_x("99");'))).toEqual([]);
    });

    it('reads no id in a file without the real header: a look-alike, the real names alone, or a header with one token changed', () => {
        const calls = 'x = stryMutAct_9fa48("1") ? 0 : (stryCov_9fa48("1", "2"), 1);';
        const header = instrumentationHeaderSource('9fa48');
        expect(instrumentedMutantIds(tokensOf('/p/a.js', `${header}\n${calls}`))).toEqual(['1', '2']);
        for(const source of [
            calls,
            `function stryNS_9fa48() {}\nfunction stryCov_9fa48() {}\nfunction stryMutAct_9fa48(id) { return true; }\n${calls}`,
            `${header.replace('return false;', 'return true;')}\n${calls}`,
            `${header.replace('ns.activeMutant === id', 'ns.activeMutant == id')}\n${calls}`,
            // Not at the top level.
            `{ ${header} }\n${calls}`,
            // Its helpers declared or rebound elsewhere.
            `${header}\n{ function stryCov_9fa48() {} }\n${calls}`,
            `${header}\nstryCov_9fa48 = () => undefined;\n${calls}`,
        ]) {
            expect({ source, ids: instrumentedMutantIds(tokensOf('/p/a.js', source)) }).toEqual({ source, ids: [] });
        }
    });

    it('reads only direct calls with string literals: not a string, a member, a method, or a call with another argument', () => {
        const header = instrumentationHeaderSource('9fa48');
        const source = [
            String.raw`const s = "stryMutAct_9fa48(\"5\")";`,
            'o.stryMutAct_9fa48("6"); o?.stryCov_9fa48("7");',
            'const m = { stryCov_9fa48(id) { return id; } };',
            'stryMutAct_9fa48(id); stryMutAct_9fa48("8", "9"); stryCov_9fa48("10", n); stryCov_9fa48(); stryMutAct_9fa48(11);',
            `stryCov_9fa48("${'x'.repeat(33)}"); stryCov_9fa48("");`,
            `const t = ${['`$', '{stryCov_9fa48("12")}`'].join('')}; stryMutAct_9fa48("13") ? 1 : (stryCov_9fa48("13", "14"), 2); stryCov_9fa48("12");`,
        ].join('\n');

        expect(instrumentedMutantIds(tokensOf('/p/a.js', `${header}\n${source}`))).toEqual(['12', '13', '14']);
    });
});
