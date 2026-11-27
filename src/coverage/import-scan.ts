/**
 * The static import scan: which files of the eager list E the tests import, and
 * whether project code has any other way to load the rest.
 *
 *     bun --no-macros --no-install --config=<an empty file> import-scan.js <input.json>
 *
 * It runs in a short-lived `bun` process that the runner starts from its private
 * directory (see import-scan-runner.ts), because it needs bun's own transpiler and
 * resolver and the runner itself runs under Node. It reads project files and
 * executes none of them: `--no-macros` and an empty `--config` keep the project's
 * macros and bunfig (whose top-level `preload` plain `bun` honours) out of the
 * process, a file with a macro import is never transpiled, and `--no-install`
 * stops bun's resolver from installing what it cannot find. The input is an
 * {@link ImportScanInput}; the result, an {@link ImportScanResult}, is printed on
 * stdout as one line of JSON. A failure prints a message on stderr and exits
 * non-zero, which the runner treats as `dynamic`.
 *
 * For each project-code file it reads (a file whose real path has no
 * `node_modules` segment below the project directory; a workspace package linked
 * into `node_modules` is project code), it takes bun's own transpiled output
 * (types and comments removed, imports used only as types dropped as bun drops
 * them at run time) and recognises a subset of loading syntax in it:
 *
 * - `import` and `export ... from` statements (bun's scanner): static edges,
 *   except the import of the automatic JSX runtime that bun adds to a file with
 *   JSX, which is never one: `bun test` may load the other runtime of its source,
 *   so it is ignored while both resolve to package code and is a reason once
 *   either is project code (see {@link generatedJsxResolution});
 * - `import("…")` and `require("…")` with exactly one string literal: named edges
 *   in a root file (a test file or a project preload), possible edges elsewhere;
 *   a file where some `require` is not the plain one gives no `require` edges;
 * - `require.resolve("…")` and `import.meta.resolve("…")` of a file of E: possible edges.
 *
 * Anything outside that subset that could load code is "unknown" and makes the
 * answer `dynamic`, unless nothing is left out anyway: a computed, aliased,
 * passed or member-accessed `require` (only a bare `typeof require` is exempt); a
 * computed `import()`; `module` used other than through a plain property such as
 * `module.exports`; computed member access on `module`, `require`, `import.meta`
 * or `Bun`; a call through a computed key that is not a literal on `globalThis`,
 * `global`, `self` or `window` (`globalThis[k](…)`, `window[k]?.(…)`,
 * `new globalThis[k](…)`; a read, a write, a `delete`, a `typeof` or an `in` test of
 * such a key loads nothing, so that copying globals stays neutral);
 * `createRequire`; `getBuiltinModule`; `mainModule`;
 * `_load`; `eval`; any use of the `Function` constructor other than the
 * instrumentation header's own `new Function("return this")()`; `Bun.plugin`;
 * an import of `node:module` or `node:vm`; a macro import. A loader word that
 * appears outside code (in a string, a template or a regular expression) is
 * unknown too: over-cautious on purpose, so that a misread of the output can only
 * ever add a reason. Unreadable files, a transpiler error, an unusable tsconfig, a
 * tsconfig.json or jsconfig.json between a scanned file and the project directory
 * that cannot be read or parsed, and every failed or ambiguous resolution of a
 * specifier that is not a built-in or a real third-party package are unknown as well.
 *
 * What is not covered: package code (not followed: the runner's sensors and
 * mutant-run witness watch for it), a loader read through a computed key on a
 * global object and called elsewhere (an alias such as `const f = globalThis[k]; f(p)`,
 * which is not followed, or `globalThis[k].call(null, p)`), and a computed key on an
 * alias of the global object (`const g = globalThis; g[k](p)`): a string key that names
 * a loader (`globalThis["require"]`) is still caught by the word rules.
 */

/* eslint-disable n/no-sync -- a one-shot command-line process: synchronous reads and resolution are the cheapest way through one dependency graph */

import { readFileSync, realpathSync, statSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
// Not instrumented in this repository's mutation run either (stryker.conf.mjs), so the helper process runs no mutant.
import { CODE_FILE_RE } from '../utils/code-files.js';
import type { ImportScanAnswer, ImportScanInput, ImportScanResult } from './dry-run-plan.js';

/**
 * The bootstrap idiom of the instrumentation header of `@stryker-mutator/instrumenter`,
 * as bun prints it: the only use of the `Function` constructor the scan accepts.
 * Every instrumented file contains it once. tests/00-integration/import-scan-integration.test.ts
 * feeds the installed instrumenter's real output through the scan, so a change to
 * the header fails a test instead of silently sending every project to two runs.
 */
export const INSTRUMENTER_GLOBAL_IDIOM = 'globalThis.Math === Math && globalThis || new Function("return this")()';

/** Thrown by the tokenizer and the tsconfig reader; caught where it becomes a reason for `dynamic`. */
export class ScanProblem extends Error {
    override name = 'ScanProblem';
}

/** One token of bun's transpiled output. */
export interface Token {
    readonly kind:        'name' | 'string' | 'template' | 'number' | 'regex' | 'punct'
    readonly text:        string
    /** A string literal's value, or undefined when it holds an escape the scan does not decode. */
    readonly value?:      string
    /** On `)`: it closes the head of `if`, `while`, `for` or `with`, so a `/` after it starts a regular expression. */
    readonly closesHead?: boolean
}

/** Names after which a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await', 'extends']);
/** Statements whose parenthesised head can be followed by a regular expression. */
const HEAD_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
/** Punctuators after which a `/` is a division. */
const BEFORE_DIVISION = new Set([']', '++', '--']);
/** White space and line terminators outside ASCII, as JavaScript defines them. */
const OTHER_WHITESPACE = new Set([0xA0, 0x16_80, 0x20_28, 0x20_29, 0x20_2F, 0x20_5F, 0x30_00, 0xFE_FF]);
const LINE_TERMINATORS = new Set([0x0A, 0x0D, 0x20_28, 0x20_29]);

const isWhitespace = (c: number): boolean => c === 0x20 || (c >= 0x09 && c <= 0x0D) || (c >= 0x20_00 && c <= 0x20_0A) || OTHER_WHITESPACE.has(c);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isAsciiLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A);
const isNameStart = (c: number): boolean => isAsciiLetter(c) || c === 0x5F || c === 0x24 || (c >= 0x80 && !isWhitespace(c));
const isNamePart = (c: number): boolean => isNameStart(c) || isDigit(c);

/** The value of a double-quoted literal with escapes, when JSON reads it the same way JavaScript does; otherwise undefined. */
function decodeEscaped(text: string): string | undefined {
    if(!text.startsWith('"')) {
        return undefined;
    }
    try {
        return JSON.parse(text) as string;
    } catch{
        return undefined;
    }
}

/**
 * Splits JavaScript into tokens: names, string literals (with their value when it
 * can be read), template chunks, numbers, regular expressions and punctuators
 * (`?.`, `...`, `++`, `--`, `=>` and `${` as one token, every other punctuator one
 * character). Comments are skipped. Throws a {@link ScanProblem} on anything it
 * cannot follow (an unterminated literal, a line break inside a string, unbalanced
 * brackets, an escape in a name), so that a misread can only make the file unknown.
 *
 * A `/` starts a regular expression at the start, after a punctuator other than
 * `)`, `]`, `++` and `--`, after a name in {@link BEFORE_EXPRESSION}, and after the
 * `)` that closes the head of `if`, `while`, `for` or `with`.
 */
class Tokenizer {
    private readonly tokens: Token[] = [];
    /** One entry per open `{` or `${`: whether its `}` resumes a template. */
    private readonly braces: boolean[] = [];
    /** One entry per open `(`: whether it opened the head of `if`, `while`, `for` or `with`. */
    private readonly parens: boolean[] = [];
    private i = 0;

    constructor(private readonly code: string) {}

    run(): Token[] {
        if(this.code.startsWith('#!')) {
            this.skipLine();
        }
        while(this.i < this.code.length) {
            this.step();
        }
        if(this.braces.length > 0 || this.parens.length > 0) {
            throw new ScanProblem('unbalanced brackets');
        }
        return this.tokens;
    }

    private at(offset = 0): number {
        return this.code.codePointAt(this.i + offset) ?? -1;
    }

    private step(): void {
        const c = this.at();
        const ch = this.code[this.i];
        switch(ch) {
            case '/': {
                this.slash();
                break;
            }
            case '"':
            case '\'': {
                this.string(ch);
                break;
            }
            case '`': {
                this.i = this.template(this.i + 1);
                break;
            }
            default: {
                this.other(c, ch);
            }
        }
    }

    private other(c: number, ch: string): void {
        if(isWhitespace(c)) {
            this.i++;
        } else if(isNameStart(c) || (ch === '#' && isNameStart(this.at(1)))) {
            this.name();
        } else if(isDigit(c) || (ch === '.' && isDigit(this.at(1)))) {
            this.number();
        } else {
            this.punctuator(ch);
        }
    }

    private skipLine(): void {
        while(this.i < this.code.length && !LINE_TERMINATORS.has(this.at())) {
            this.i++;
        }
    }

    private slash(): void {
        const next = this.code[this.i + 1];
        if(next === '/') {
            this.skipLine();
        } else if(next === '*') {
            const end = this.code.indexOf('*/', this.i + 2);
            if(end === -1) {
                throw new ScanProblem('an unterminated comment');
            }
            this.i = end + 2;
        } else if(this.regexAllowed()) {
            this.regex();
        } else {
            this.punctuator('/');
        }
    }

    private regexAllowed(): boolean {
        const prev = this.tokens.at(-1);
        if(prev === undefined) {
            return true;
        }
        if(prev.kind === 'name') {
            return BEFORE_EXPRESSION.has(prev.text);
        }
        if(prev.kind !== 'punct') {
            return false;
        }
        return prev.text === ')' ? prev.closesHead === true : !BEFORE_DIVISION.has(prev.text);
    }

    private regex(): void {
        const start = this.i;
        let inClass = false;
        this.i++;
        while(inClass || this.code[this.i] !== '/') {
            if(this.i >= this.code.length || LINE_TERMINATORS.has(this.at())) {
                throw new ScanProblem('an unterminated regular expression');
            }
            const ch = this.code[this.i];
            if(ch === '\\') {
                this.i++;
            } else if(ch === '[' || ch === ']') {
                inClass = ch === '[';
            }
            this.i++;
        }
        this.i++;
        while(this.i < this.code.length && isNamePart(this.at())) {
            this.i++;
        }
        this.tokens.push({ kind: 'regex', text: this.code.slice(start, this.i) });
    }

    private string(quote: string): void {
        const start = this.i;
        let escaped = false;
        this.i++;
        while(this.code[this.i] !== quote) {
            if(this.i >= this.code.length || this.code[this.i] === '\n' || this.code[this.i] === '\r') {
                throw new ScanProblem('an unterminated string literal');
            }
            if(this.code[this.i] === '\\') {
                escaped = true;
                this.i++;
            }
            this.i++;
        }
        this.i++;
        const text = this.code.slice(start, this.i);
        this.tokens.push({ kind: 'string', text, value: escaped ? decodeEscaped(text) : text.slice(1, -1) });
    }

    /** Read a template chunk from `start` (just after its opening backtick or `}`); returns the index after it. */
    private template(start: number): number {
        let j = start;
        while(j < this.code.length) {
            const ch = this.code[j];
            if(ch === '`') {
                this.tokens.push({ kind: 'template', text: this.code.slice(start - 1, j + 1) });
                return j + 1;
            }
            if(ch === '$' && this.code[j + 1] === '{') {
                this.tokens.push({ kind: 'template', text: this.code.slice(start - 1, j) }, { kind: 'punct', text: '${' });
                this.braces.push(true);
                return j + 2;
            }
            j += ch === '\\' ? 2 : 1;
        }
        throw new ScanProblem('an unterminated template literal');
    }

    private name(): void {
        const start = this.i;
        this.i++;
        while(this.i < this.code.length && isNamePart(this.at())) {
            this.i++;
        }
        if(this.code[this.i] === '\\') {
            throw new ScanProblem('an escape sequence in a name');
        }
        this.tokens.push({ kind: 'name', text: this.code.slice(start, this.i) });
    }

    private number(): void {
        const start = this.i;
        const hex = /^0x/i.test(this.code.slice(start, start + 2));
        this.i++;
        for(;;) {
            const ch = this.code[this.i];
            const exponentSign = !hex && (ch === '+' || ch === '-') && /e/i.test(this.code[this.i - 1]);
            if(!(isNamePart(this.at()) || ch === '.' || exponentSign)) {
                break;
            }
            this.i++;
        }
        this.tokens.push({ kind: 'number', text: this.code.slice(start, this.i) });
    }

    private punctuator(ch: string): void {
        switch(ch) {
            case '{': {
                this.braces.push(false);
                this.push(ch);
                break;
            }
            case '}': {
                this.closeBrace();
                break;
            }
            case '(': {
                const prev = this.tokens.at(-1);
                this.parens.push(prev?.kind === 'name' && HEAD_KEYWORDS.has(prev.text));
                this.push(ch);
                break;
            }
            case ')': {
                const closesHead = this.parens.pop();
                if(closesHead === undefined) {
                    throw new ScanProblem('an unbalanced )');
                }
                this.tokens.push({ kind: 'punct', text: ch, closesHead });
                this.i++;
                break;
            }
            case '\\': {
                throw new ScanProblem('an escape sequence in a name');
            }
            default: {
                this.push(this.multiCharacter(ch));
            }
        }
    }

    private multiCharacter(ch: string): string {
        const two = this.code.slice(this.i, this.i + 2);
        if(this.code.startsWith('...', this.i)) {
            return '...';
        }
        if(two === '?.' && !isDigit(this.at(2))) {
            return two;
        }
        return ['++', '--', '=>'].includes(two) ? two : ch;
    }

    private closeBrace(): void {
        const resumesTemplate = this.braces.pop();
        if(resumesTemplate === undefined) {
            throw new ScanProblem('an unbalanced }');
        }
        this.tokens.push({ kind: 'punct', text: '}' });
        this.i = resumesTemplate ? this.template(this.i + 1) : this.i + 1;
    }

    private push(text: string): void {
        this.tokens.push({ kind: 'punct', text });
        this.i += text.length;
    }
}

/** Split JavaScript into {@link Token}s; see {@link Tokenizer}. Throws a {@link ScanProblem} on what it cannot follow. */
export function tokenize(code: string): Token[] {
    return new Tokenizer(code).run();
}

/** A loading construct recognised in one file. */
export interface LoadRecord {
    /** `static`: an import or export statement; `call`: a literal `import()` or `require()`; `resolve`: a literal `require.resolve()` or `import.meta.resolve()`. */
    readonly kind:      'static' | 'call' | 'resolve'
    readonly specifier: string
}

/** What one file's transpiled output loads, and the first thing in it outside the recognised subset. */
export interface CodeFacts {
    readonly records: readonly LoadRecord[]
    readonly unknown: string | undefined
}

/** An entry of bun's scanner output. */
export interface ScannedImport {
    readonly kind: string
    readonly path: string
}

/** Properties of `module` that load nothing. */
const MODULE_PROPERTIES = new Set(['exports', 'id', 'filename', 'loaded', 'path', 'paths']);
/**
 * Names whose computed member access (`x[key]`) can reach a loader. `require[key]`
 * is the require rule's. A global object is not one: copying globals
 * (`g[key] = window[key]`) loads nothing; see {@link GLOBAL_OBJECTS}.
 */
const COMPUTED_HOLDERS = new Set(['module', 'Bun']);
/**
 * Names of the global object, on which only a CALL through a computed key that is
 * not a literal (`globalThis[k](…)`, `window[k]?.(…)`, `new globalThis[k](…)`, a
 * tagged template) can reach a loader the scan does not see. A string key that
 * names a loader there (`globalThis["eval"]`) is caught by the word rules.
 */
const GLOBAL_OBJECTS = new Set(['globalThis', 'global', 'self', 'window']);
/** Token kinds of a computed key that is a literal (`x["a"]`, `x[0]`, a template without substitutions). */
const LITERAL_KEY_KINDS = new Set<Token['kind']>(['string', 'number', 'template']);
/** Names that are literals as a computed key (`x[true]`, `x[null]`). */
const LITERAL_KEY_NAMES = new Set(['true', 'false', 'null']);
/** Modules whose import hands out a loader. */
const LOADER_MODULES = new Set(['module', 'node:module', 'vm', 'node:vm']);
/** A loader word anywhere in the output, string or code, is a reason by itself. */
const FORBIDDEN_WORDS = /(?<![\w$])(?:createRequire|getBuiltinModule|mainModule|registerHooks|_load|eval)(?![\w$])/;
const WORD_REQUIRE = /(?<![\w$])require(?![\w$])/g;
const WORD_IMPORT_CALL = /(?<![\w$.])import\s*\(/g;
const WORD_FUNCTION = /(?<![\w$])Function(?![\w$])/g;
const WORD_PLUGIN = /(?<![\w$])plugin(?![\w$])/;
/** A macro import (`with { type: 'macro' }`); such a file is never transpiled, since transpiling would run the macro. */
export const MACRO_ATTRIBUTE = /\btype\s*:\s*['"]macro['"]/;

const count = (text: string, pattern: RegExp): number => [...text.matchAll(pattern)].length;
const sorted = (list: readonly string[]): string => JSON.stringify(list.toSorted((a, b) => a.localeCompare(b)));
const sameList = (a: readonly string[], b: readonly string[]): boolean => sorted(a) === sorted(b);

/** The literal loading calls found in the tokens of one file, and the first construct outside the subset. */
class CallCollector {
    readonly imports:         string[] = [];
    readonly requires:        string[] = [];
    readonly requireResolves: string[] = [];
    readonly metaResolves:    string[] = [];
    /** Every `require` name token, recognised or not: compared with the word's occurrences in the text. */
    requireNames = 0;
    /** Every `import(`, recognised or not: compared likewise. */
    importCalls = 0;
    /**
     * Set when some `require` of the file is not the plain one (aliased, passed,
     * shadowed by a parameter, reached as a member): its literal `require("…")`
     * calls then prove nothing about what is loaded, and give no edges.
     */
    requireUnknown = false;
    unknown:                  string | undefined;

    constructor(private readonly tokens: readonly Token[]) {
        for(const [index, token] of tokens.entries()) {
            if(token.kind === 'name') {
                this.visit(index, token.text);
            }
        }
    }

    flag(reason: string): void {
        this.unknown ??= reason;
    }

    /** Whether the token at `index` is the code token `text` (not a string or template that reads the same). */
    private is(index: number, text: string): boolean {
        const token = this.tokens[index] as Token | undefined;
        return token !== undefined && token.kind !== 'string' && token.kind !== 'template' && token.text === text;
    }

    /** The value of a call's single string-literal argument, when the token at `open` is its `(`; otherwise undefined. */
    private literalArgument(open: number): string | undefined {
        const argument = this.tokens[open + 1] as Token | undefined;
        return this.is(open, '(') && argument?.kind === 'string' && this.is(open + 2, ')') ? argument.value : undefined;
    }

    private visit(index: number, name: string): void {
        const member = this.is(index - 1, '.') || this.is(index - 1, '?.');
        const afterTypeof = this.is(index - 1, 'typeof');
        if(name === 'require') {
            this.require(index, member, afterTypeof);
        } else if(!member) {
            this.visitFree(index, name, afterTypeof);
        }
    }

    /** A name that is not a property of something else. */
    private visitFree(index: number, name: string, afterTypeof: boolean): void {
        if(COMPUTED_HOLDERS.has(name) && this.is(index + 1, '[')) {
            this.flag(`a computed member access on ${name}`);
        }
        if(GLOBAL_OBJECTS.has(name) && this.callThroughComputedKey(index)) {
            this.flag(`a call through a computed key on ${name}`);
        }
        if(name === 'import') {
            this.import(index);
        } else if(name === 'module' && !afterTypeof && !this.plainModuleProperty(index)) {
            this.flag('module used other than through module.exports or another plain property');
        }
        if(name === 'Bun' && this.is(index + 1, '.') && this.is(index + 2, 'plugin')) {
            this.flag('a bun plugin is installed');
        }
    }

    /**
     * Whether the name at `index` is followed by a computed member access (`[key]`
     * or `?.[key]`) whose key is not a single literal and which is called at once:
     * by `(` or `?.(` after its `]`, by a template after it, or by a `new` before
     * the name whose constructor is that member itself (not `new g[k].C()`).
     * Grouping parentheses around exactly the member (`(g?.[k])(p)`, at any depth)
     * are looked through. A `]` that cannot be found counts as a call, so that a
     * misread can only add a reason.
     */
    private callThroughComputedKey(index: number): boolean {
        const open = this.is(index + 1, '?.') ? index + 2 : index + 1;
        if(!this.is(open, '[')) {
            return false;
        }
        const close = this.closingBracket(open);
        if(close === undefined) {
            return true;
        }
        if(close === open + 2 && this.literalKey(this.tokens[open + 1])) {
            return false;
        }
        let start = index;
        let end = close;
        while(this.is(start - 1, '(') && this.is(end + 1, ')') && this.startsExpression(start - 2)) {
            start--;
            end++;
        }
        const constructed = this.is(start - 1, 'new') && !['.', '?.', '['].some(text => this.is(end + 1, text));
        return constructed || this.is(end + 1, '(') || (this.is(end + 1, '?.') && this.is(end + 2, '('))
          || this.tokens[end + 1]?.kind === 'template';
    }

    /** Whether `key` is a literal: a string, a number, a template without substitutions, `true`, `false` or `null`. */
    private literalKey(key: Token): boolean {
        return LITERAL_KEY_KINDS.has(key.kind) || (key.kind === 'name' && LITERAL_KEY_NAMES.has(key.text));
    }

    /**
     * Whether an expression can start after the token at `index`, so that a `(`
     * there groups instead of calling: at the start, after a punctuator other than
     * `)`, `]` and `?.` (an `)` that closes the head of `if`, `while`, `for` or
     * `with` included), and after a name in {@link BEFORE_EXPRESSION}. A misread
     * here can only add a reason.
     */
    private startsExpression(index: number): boolean {
        const token = this.tokens[index] as Token | undefined;
        if(token === undefined) {
            return true;
        }
        if(token.kind === 'name') {
            return BEFORE_EXPRESSION.has(token.text);
        }
        if(token.kind !== 'punct') {
            return false;
        }
        return token.text === ')' ? token.closesHead === true : !['?.', ']'].includes(token.text);
    }

    /** The index of the `]` that closes the `[` at `open`, or undefined when there is none. */
    private closingBracket(open: number): number | undefined {
        let depth = 0;
        for(let index = open; index < this.tokens.length; index++) {
            if(this.is(index, '[')) {
                depth++;
            } else if(this.is(index, ']') && --depth === 0) {
                return index;
            }
        }
        return undefined;
    }

    private plainModuleProperty(index: number): boolean {
        return this.is(index + 1, '.') && MODULE_PROPERTIES.has(this.tokens[index + 2]?.text ?? '');
    }

    /**
     * Whether the token after a `typeof require` at `index` leaves it a bare test of
     * the name: anything that calls, reads a property of or tags a template with
     * `require` there still runs it (`typeof require("./x")` loads `./x`).
     */
    private bareTypeof(index: number): boolean {
        const next = this.tokens[index + 1] as Token | undefined;
        return next === undefined || (next.kind !== 'template' && !['(', '?.', '.', '['].some(text => this.is(index + 1, text)));
    }

    private require(index: number, member: boolean, afterTypeof: boolean): void {
        this.requireNames++;
        if(member) {
            this.flagRequire('a require reached through a member access (x.require)');
            return;
        }
        if(afterTypeof && this.bareTypeof(index)) {
            return;
        }
        const called = this.literalArgument(index + 1);
        const resolved = this.is(index + 1, '.') && this.is(index + 2, 'resolve') ? this.literalArgument(index + 3) : undefined;
        if(called !== undefined) {
            this.requires.push(called);
        } else if(resolved === undefined) {
            this.flagRequire('a computed, aliased or passed require');
        } else {
            this.requireResolves.push(resolved);
        }
    }

    private flagRequire(reason: string): void {
        this.requireUnknown = true;
        this.flag(reason);
    }

    private import(index: number): void {
        if(this.is(index + 1, '(')) {
            this.importCalls++;
            const called = this.literalArgument(index + 1);
            if(called === undefined) {
                this.flag('a computed import()');
            } else {
                this.imports.push(called);
            }
        } else if(this.is(index + 1, '.') && this.is(index + 2, 'meta')) {
            if(!this.is(index + 3, '.') || this.tokens[index + 4]?.kind !== 'name') {
                this.flag('import.meta used other than through a named property');
                return;
            }
            const resolved = this.is(index + 4, 'resolve') ? this.literalArgument(index + 5) : undefined;
            if(resolved !== undefined) {
                this.metaResolves.push(resolved);
            }
        }
    }
}

/** The first reason found by reading the whole text of the output, whatever the tokens say (strings included). */
function wordReason(output: string, calls: CallCollector): string | undefined {
    const forbidden = FORBIDDEN_WORDS.exec(output);
    if(forbidden !== null) {
        return `${forbidden[0]} is used`;
    }
    if(count(output, WORD_FUNCTION) > output.split(INSTRUMENTER_GLOBAL_IDIOM).length - 1) {
        return 'the Function constructor is used';
    }
    if(count(output, WORD_REQUIRE) > calls.requireNames) {
        return 'the word require appears outside code (in a string, a template or a regular expression)';
    }
    if(count(output, WORD_IMPORT_CALL) > calls.importCalls) {
        return 'import( appears outside code (in a string, a template or a regular expression)';
    }
    return undefined;
}

/**
 * Whether bun's scanner and the tokens agree on every literal `import()` and
 * `require.resolve()` (and on `require()`, should a later bun report those too):
 * a disagreement means that one of them misread the file.
 */
function scannerAgrees(scanned: readonly ScannedImport[], calls: CallCollector): boolean {
    const scannerList = (kind: string): string[] => scanned.filter(entry => entry.kind === kind).map(entry => entry.path);
    const scannerRequires = scannerList('require-call');
    const requiresAgree = scannerRequires.length === 0 || sameList(scannerRequires, calls.requires);
    return requiresAgree && sameList(scannerList('dynamic-import'), calls.imports) && sameList(scannerList('require-resolve'), calls.requireResolves);
}

/**
 * Recognise the loading constructs of one file's transpiled output, and the
 * first construct outside the recognised subset (see the module comment).
 *
 * @param output - bun's transpiled output of the file
 * @param scanned - What bun's scanner reports for `output`: its statements are the static records, and its literal calls are cross-checked against the tokens
 */
export function analyseOutput(output: string, scanned: readonly ScannedImport[]): CodeFacts {
    const records: LoadRecord[] = scanned.filter(entry => entry.kind === 'import-statement').map(entry => ({ kind: 'static', specifier: entry.path }));
    let calls: CallCollector;
    try {
        calls = new CallCollector(tokenize(output));
    } catch (error) {
        return { records, unknown: `bun's output could not be read (${(error as Error).message})` };
    }
    const wordProblem = wordReason(output, calls);
    if(wordProblem !== undefined) {
        calls.flag(wordProblem);
    }
    if(!scannerAgrees(scanned, calls)) {
        calls.flag('bun\'s scanner and the scan read the file\'s import(), require() or require.resolve() calls differently');
    }
    // A file where some require is not the plain one (`function f(require) { return require("./x"); }`)
    // proves nothing with its literal require calls: they may call anything.
    for(const specifier of calls.requireUnknown ? calls.imports : [...calls.imports, ...calls.requires]) {
        records.push({ kind: 'call', specifier });
    }
    for(const specifier of [...calls.requireResolves, ...calls.metaResolves]) {
        records.push({ kind: 'resolve', specifier });
    }
    const loader = records.find(record => LOADER_MODULES.has(record.specifier));
    if(loader !== undefined) {
        calls.flag(`${loader.specifier} is imported`);
    }
    if(records.some(record => record.specifier === 'bun') && WORD_PLUGIN.test(output)) {
        calls.flag('a bun plugin may be installed (plugin from bun)');
    }
    return { records, unknown: calls.unknown };
}

const MAX_EXTENDS_DEPTH = 32;

/** Where an `extends` entry points: a path (with `.json` added when it names no file), or a package's file. */
function resolveTsconfigBase(base: string, dir: string): string {
    const relative = base.startsWith('.') || path.isAbsolute(base);
    const spellings = relative ? [path.resolve(dir, base), path.resolve(dir, `${base}.json`)] : [base, `${base}.json`, `${base}/tsconfig.json`];
    for(const spelling of spellings) {
        try {
            return relative ? realpathSync(spelling) : Bun.resolveSync(spelling, dir);
        } catch{
            // the next spelling
        }
    }
    throw new ScanProblem(`the tsconfig base ${base} cannot be found from ${dir}`);
}

const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The compiler options of a tsconfig file with its `extends` chain applied (a
 * later base and the file itself override earlier ones, option by option, as
 * TypeScript merges them). A file that cannot be read or parsed, a base that
 * cannot be found, or a chain deeper than 32 (a cycle) throws a {@link ScanProblem}.
 */
export function readCompilerOptions(file: string, depth = 0): Record<string, unknown> {
    if(depth > MAX_EXTENDS_DEPTH) {
        throw new ScanProblem(`the tsconfig extends chain at ${file} is longer than ${MAX_EXTENDS_DEPTH} (a cycle?)`);
    }
    let parsed: unknown;
    try {
        parsed = Bun.JSONC.parse(readFileSync(file, 'utf8'));
    } catch (error) {
        throw new ScanProblem(`the tsconfig ${file} cannot be read (${(error as Error).message})`);
    }
    if(!isPlainObject(parsed)) {
        throw new ScanProblem(`the tsconfig ${file} is not an object`);
    }
    const bases = parsed.extends === undefined ? [] : [parsed.extends].flat();
    let merged: Record<string, unknown> = {};
    for(const base of bases) {
        if(typeof base !== 'string') {
            throw new ScanProblem(`the tsconfig ${file} has an extends entry that is not a string`);
        }
        merged = { ...merged, ...readCompilerOptions(resolveTsconfigBase(base, path.dirname(file)), depth + 1) };
    }
    const own = parsed.compilerOptions ?? {};
    if(!isPlainObject(own)) {
        throw new ScanProblem(`the compilerOptions of the tsconfig ${file} are not an object`);
    }
    return { ...merged, ...own };
}

/**
 * How the scan treats one resolved specifier; `missing` is a specifier that resolves
 * neither as an import nor as a require. An `ignore` with `projectFile` is a target
 * that is project code by its real path but not a code file by its name (an
 * extensionless file, an asset): an ordinary import of it is not followed, but a
 * generated JSX runtime import of it is still project code ({@link generatedJsxResolution}).
 */
export type Resolution = { readonly kind: 'follow', readonly file: string } | { readonly kind: 'ignore', readonly projectFile?: true } | { readonly kind: 'unknown' | 'missing', readonly reason: string };

/** An edge of the dependency graph between two project-code files. */
interface Edge {
    readonly type:   'static' | 'named' | 'possible'
    readonly target: string
}

/** What the scan knows of one file. */
interface FileInfo {
    readonly edges:   readonly Edge[]
    readonly unknown: string | undefined
}

type Loader = 'js' | 'jsx' | 'ts' | 'tsx';

/**
 * The loader bun uses for a file, by extension: `tsx` for `.tsx`; `ts` for `.ts`,
 * `.mts` and `.cts`; `js` for `.mjs` and `.cjs`; `jsx` for `.js`, `.jsx` and
 * anything else (bun parses JSX in a `.js` file).
 */
function loaderOf(file: string): Loader {
    if(file.endsWith('.tsx')) {
        return 'tsx';
    }
    if(/\.[cm]?ts$/.test(file)) {
        return 'ts';
    }
    return /\.[cm]js$/.test(file) ? 'js' : 'jsx';
}

/** A JSX runtime module of an import source (`react/jsx-runtime`, `preact/jsx-dev-runtime`). */
const JSX_RUNTIME = /^.+\/jsx(?:-dev)?-runtime$/;
/** The configuration files bun's resolver reads in each directory it resolves from. */
const DIRECTORY_CONFIGS = ['tsconfig.json', 'jsconfig.json'];

const RUNTIME = '/jsx-runtime';
const DEV_RUNTIME = '/jsx-dev-runtime';

/** The other runtime of a JSX runtime specifier: `react/jsx-runtime` for `react/jsx-dev-runtime` and the other way round. */
export function jsxRuntimeSibling(specifier: string): string {
    return specifier.endsWith(RUNTIME) ? `${specifier.slice(0, -RUNTIME.length)}${DEV_RUNTIME}` : `${specifier.slice(0, -DEV_RUNTIME.length)}${RUNTIME}`;
}

/** The specifiers of the static import records (`import` and `export ... from` statements) of `scanned` that name a JSX runtime. */
function staticJsxRuntimes(scanned: readonly ScannedImport[]): string[] {
    return scanned.filter(entry => entry.kind === 'import-statement' && JSX_RUNTIME.test(entry.path)).map(entry => entry.path);
}

/**
 * The JSX runtime imports that bun's transpiler generated: the static JSX runtime
 * import records of `transpiled` (what bun's scanner reports for the output with
 * `autoImportJSX`) that those of `written` (the same file transpiled without it:
 * the source's own imports) do not account for, counted one by one, so that an
 * import written in the source that names the generated runtime leaves one
 * generated import over. `written` is called only when `transpiled` has a static
 * import record of a JSX runtime, so any other file is transpiled once.
 */
export function generatedJsxRuntimes(transpiled: readonly ScannedImport[], written: () => readonly ScannedImport[]): string[] {
    const runtimes = staticJsxRuntimes(transpiled);
    if(runtimes.length === 0) {
        return [];
    }
    const left = new Map<string, number>();
    for(const specifier of staticJsxRuntimes(written())) {
        left.set(specifier, (left.get(specifier) ?? 0) + 1);
    }
    return runtimes.filter((specifier) => {
        const writtenLeft = left.get(specifier) ?? 0;
        left.set(specifier, writtenLeft - 1);
        return writtenLeft <= 0;
    });
}

/**
 * How the scan treats the JSX runtime import that bun's transpiler generated, from
 * the resolutions of the generated specifier and of its sibling. `bun test`
 * imports `<source>/jsx-dev-runtime`, or `<source>/jsx-runtime` under
 * `NODE_ENV=production` or `jsx: "react-jsx"`, and its choice can differ from the
 * transpiler's (`jsx: "react-jsxdev"` under `NODE_ENV=production`; measured on bun
 * 1.4.5), so neither is a proved import. A specifier that does not resolve is left
 * out (a package may export only one of the two); when neither resolves, the
 * generated one's failure stands. When every one that resolves is package code
 * the import is ignored; when one is project code or a mutated file (by its real
 * path, whatever its extension), the scan cannot tell which of the two the tests
 * load, and that is a reason.
 *
 * @param resolutions - The generated specifier's resolution, then its sibling's
 * @param reason - The reason given when a target is project code
 */
export function generatedJsxResolution(resolutions: readonly [Resolution, Resolution], reason: string): Resolution {
    const found = resolutions.filter(resolution => resolution.kind !== 'missing');
    if(found.length === 0) {
        return resolutions[0];
    }
    return found.every(resolution => resolution.kind === 'ignore' && resolution.projectFile !== true) ? { kind: 'ignore' } : { kind: 'unknown', reason };
}
const STATIC_EDGES: ReadonlySet<Edge['type']> = new Set(['static']);
const LOADING_EDGES: ReadonlySet<Edge['type']> = new Set(['static', 'possible']);

/** What `how` returns, or undefined when it throws. */
function attempt(how: () => string): string | undefined {
    try {
        return how();
    } catch{
        return undefined;
    }
}

/** The real path of a file, or the path itself when it cannot be resolved (a missing file is then reported by whoever reads it). */
function real(file: string): string {
    try {
        return realpathSync(file);
    } catch{
        return file;
    }
}

/**
 * Expressions that bun's transpiler, at the scan's options (target "browser"),
 * replaces with a value of its own that a `bun test` child does not see, mapped
 * to themselves so that they stay unfolded. Folded, a condition on one of them is
 * a constant, and the branch it rules out is dropped from the output with every
 * load in it: the transpiler prints both `process.env.NODE_ENV` and
 * `process.env.BUN_ENV` as the scan process's `BUN_ENV`, else its `NODE_ENV`, else
 * "development", where the child reads its own variables (with `NODE_ENV` "test"
 * when unset), which a `.env` file or a preload can also set; it prints
 * `process.browser` as `true`, where the child sees `false`. Kept as
 * written, both branches stay in the output, and a literal load in either is read
 * by the usual rules. The only other folds of bun 1.4.5 among the expressions
 * tests/unit/import-scan-folds.test.ts probes, `typeof require` ("function") and
 * `import.meta.hot` (undefined), print the one value every `bun test` child has.
 */
export const SCAN_DEFINE: Readonly<Record<string, string>> = Object.fromEntries(['process.env.NODE_ENV', 'process.env.BUN_ENV', 'process.browser'].map(key => [key, key]));

/** One run of the scan over one input. */
class ImportScan {
    private readonly projectReal: string;
    /** Every spelling of a candidate (its E string and its realpath), mapped to every E string that shares it. */
    private readonly candidatesAt = new Map<string, string[]>();
    private readonly always:      ReadonlySet<string>;
    private readonly roots:       readonly string[];
    private readonly rootSet:     ReadonlySet<string>;
    private readonly reasons:     string[] = [];
    private readonly notes:       string[] = [];
    private tsconfig:             string | undefined;
    /** One transpiler per loader and `autoImportJSX` setting. */
    private readonly transpilers = new Map<string, Bun.Transpiler>();
    /** Its define matches the transpilers', so that it keeps the same branches when it reads their output. */
    private readonly outputScanner = new Bun.Transpiler({ loader: 'js', define: SCAN_DEFINE });
    private readonly resolutions = new Map<string, Resolution>();
    /** A `require` for each directory resolved from (resolution depends on the directory only). */
    private readonly requires = new Map<string, NodeJS.Require>();
    /** For each directory checked: the first problem with a tsconfig.json or jsconfig.json from it up to the project directory. */
    private readonly configChains = new Map<string, string | undefined>();
    private readonly analysed = new Map<string, FileInfo>();
    /** The first file seen to import or load each file (for the reasons). */
    private readonly importers = new Map<string, string>();

    constructor(private readonly input: ImportScanInput) {
        this.projectReal = real(input.projectDir);
        for(const file of input.eager) {
            for(const key of new Set([file, real(file)])) {
                this.candidatesAt.set(key, [...this.candidatesAt.get(key) ?? [], file]);
            }
        }
        this.always = new Set(input.always);
        this.roots = input.roots.map(root => real(root));
        this.rootSet = new Set(this.roots);
        if(input.tsconfig !== null) {
            try {
                this.tsconfig = JSON.stringify({ compilerOptions: readCompilerOptions(input.tsconfig) });
                this.notes.push(`tsconfig: ${input.tsconfig}`);
            } catch (error) {
                this.reasons.push((error as Error).message);
            }
        }
    }

    run(): Omit<ImportScanResult, 'elapsedMs'> {
        // Phase 1: what the roots import statically (M0), then what they name in a literal import() or require() (B).
        const mandatoryFiles = new Set<string>();
        this.reach(this.roots, STATIC_EDGES, mandatoryFiles, info => this.noteFirst(info));
        const mandatory = this.candidatesIn(mandatoryFiles);
        const namedFiles = new Set(mandatoryFiles);
        const namedTargets = this.roots.flatMap(root => this.edgesOf([root], 'named'));
        this.reach(namedTargets, STATIC_EDGES, namedFiles, info => this.noteFirst(info));
        const named = new Set([...this.candidatesIn(namedFiles)].filter(file => !mandatory.has(file)));
        const covered = (file: string): boolean => mandatory.has(file) || named.has(file) || this.always.has(file);
        return {
            answer:       this.answer(namedFiles, file => covered(file)),
            mandatory:    this.input.eager.filter(file => mandatory.has(file)),
            named:        this.input.eager.filter(file => named.has(file)),
            reasons:      this.reasons,
            notes:        this.notes,
            scannedFiles: this.analysed.size,
        };
    }

    private answer(namedFiles: ReadonlySet<string>, covered: (file: string) => boolean): ImportScanAnswer {
        if(this.input.eager.every(file => covered(file))) {
            // Nothing is left out, so no reason can matter: today's list.
            this.reasons.length = 0;
            return 'full';
        }
        if(this.reasons.length > 0) {
            return 'dynamic';
        }
        // Phase 2: can any other route in project code load a candidate that is not covered? Stop at the first.
        const clean = this.reach(this.edgesOf([...namedFiles], 'possible'), LOADING_EDGES, new Set(namedFiles), (info, file) => {
            const uncovered = (this.candidatesAt.get(file) ?? []).find(candidate => !covered(candidate));
            if(info.unknown !== undefined) {
                this.reasons.push(info.unknown);
            } else if(uncovered !== undefined) {
                const from = this.display(this.importers.get(file) ?? file);
                this.reasons.push(`project code can load ${this.display(uncovered)} through a literal import() or require() outside the test files and preloads (from ${from})`);
            }
            return info.unknown === undefined && uncovered === undefined;
        });
        // A reason can also come from outside the walk's own stop (a transpiler that the tsconfig broke for a new loader).
        return clean && this.reasons.length === 0 ? 'static' : 'dynamic';
    }

    private noteFirst(info: FileInfo): boolean {
        if(info.unknown !== undefined && this.reasons.length === 0) {
            this.reasons.push(info.unknown);
        }
        return true;
    }

    private edgesOf(files: readonly string[], type: Edge['type']): string[] {
        return files.flatMap(file => this.analyse(file).edges.filter(edge => edge.type === type).map(edge => edge.target));
    }

    private candidatesIn(files: ReadonlySet<string>): Set<string> {
        return new Set([...files].flatMap(file => this.candidatesAt.get(file) ?? []));
    }

    /** Add to `seen` every file reached from `start` over edges of `types`; stop when `visit` returns false. One worklist. */
    private reach(start: readonly string[], types: ReadonlySet<Edge['type']>, seen: Set<string>, visit: (info: FileInfo, file: string) => boolean): boolean {
        const queue = start.filter(file => !seen.has(file));
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            if(!seen.has(file)) {
                seen.add(file);
                const info = this.analyse(file);
                if(!visit(info, file)) {
                    return false;
                }
                queue.push(...info.edges.filter(edge => types.has(edge.type) && !seen.has(edge.target)).map(edge => edge.target));
            }
        }
        return true;
    }

    private display(file: string): string {
        const relative = path.relative(this.projectReal, file);
        return relative.startsWith('..') || path.isAbsolute(relative) ? file : relative;
    }

    private isPackageCode(file: string): boolean {
        const relative = path.relative(this.projectReal, file);
        const inside = !relative.startsWith('..') && !path.isAbsolute(relative);
        return (inside ? relative : file).split(path.sep).includes('node_modules');
    }

    /**
     * The transpiler for one loader. At run time bun drops a TypeScript import whose
     * bindings are unused or used only as types, and keeps every JavaScript import
     * (measured on bun 1.4.5), so unused imports are trimmed for TypeScript only.
     *
     * `autoImportJSX` makes it print the import of the automatic JSX runtime that
     * bun adds at run time (without it the output calls a generated `jsxDEV_…`
     * name and imports nothing). The runtime's source is the one `bun test` uses:
     * a file's `@jsxImportSource` pragma, else the project directory's tsconfig
     * (a nested tsconfig does not change it: measured on bun 1.4.5), else `react`;
     * classic JSX (`jsx: "react"`, `@jsxRuntime classic`) imports nothing. With
     * `autoImportJSX` false it prints only the imports written in the source, which
     * tells the generated import from a written one ({@link generatedJsxRuntimes}).
     */
    private transpilerFor(loader: Loader, autoImportJSX = true): Bun.Transpiler {
        const key = `${loader} ${autoImportJSX}`;
        let transpiler = this.transpilers.get(key);
        if(transpiler === undefined) {
            const options = { loader, trimUnusedImports: loader === 'ts' || loader === 'tsx', autoImportJSX, define: SCAN_DEFINE };
            try {
                transpiler = new Bun.Transpiler({ ...options, ...this.tsconfig === undefined ? {} : { tsconfig: this.tsconfig } });
            } catch (error) {
                // Without the tsconfig the sets can still show that nothing is left out; never that a shortened list suffices.
                this.reasons.push(`the tsconfig ${this.input.tsconfig} is not usable by bun's transpiler (${(error as Error).message})`);
                this.tsconfig = undefined;
                transpiler = new Bun.Transpiler(options);
            }
            this.transpilers.set(key, transpiler);
        }
        return transpiler;
    }

    private analyse(file: string): FileInfo {
        let info = this.analysed.get(file);
        if(info === undefined) {
            try {
                info = this.analyseFile(file);
            } catch (error) {
                info = { edges: [], unknown: `cannot scan ${this.display(file)} (${(error as Error).message})` };
            }
            this.analysed.set(file, info);
        }
        return info;
    }

    private analyseFile(file: string): FileInfo {
        const source = readFileSync(file, 'utf8');
        if(MACRO_ATTRIBUTE.test(source)) {
            return { edges: [], unknown: `a macro import in ${this.display(file)}` };
        }
        const loader = loaderOf(file);
        const output = this.transpilerFor(loader).transformSync(source);
        const scanned = this.outputScanner.scan(output).imports;
        const facts = analyseOutput(output, scanned);
        let unknown = this.configProblem(file) ?? (facts.unknown === undefined ? undefined : `${facts.unknown} in ${this.display(file)}`);
        const edges: Edge[] = [];
        const generated = generatedJsxRuntimes(scanned, () => this.outputScanner.scan(this.transpilerFor(loader, false).transformSync(source)).imports);
        for(const record of facts.records) {
            // A generated JSX runtime import is taken once (the static records come first); a written import of the same runtime is an ordinary import.
            const index = generated.indexOf(record.specifier);
            const resolved = index === -1 ? this.resolve(record.specifier, file) : this.resolveGeneratedJsx(generated.splice(index, 1)[0], file);
            if('reason' in resolved) {
                unknown ??= resolved.reason;
            } else if(resolved.kind === 'follow') {
                edges.push(...this.edgeFor(record.kind, resolved.file, file));
            }
        }
        for(const edge of edges) {
            if(!this.importers.has(edge.target)) {
                this.importers.set(edge.target, file);
            }
        }
        return { edges, unknown };
    }

    /** How the scan treats a JSX runtime import that bun's transpiler generated in `from` ({@link generatedJsxResolution}). */
    private resolveGeneratedJsx(specifier: string, from: string): Resolution {
        const sibling = jsxRuntimeSibling(specifier);
        const reason = `the JSX runtime that bun adds to ${this.display(from)} (${specifier} or ${sibling}) is project code or a mutated file, and the scan cannot tell which of the two the tests load`;
        return generatedJsxResolution([this.resolve(specifier, from), this.resolve(sibling, from)], reason);
    }

    /** The edge a record gives: a literal call is named in a root file and possible elsewhere; a resolve matters only for a candidate. */
    private edgeFor(kind: LoadRecord['kind'], target: string, from: string): Edge[] {
        if(kind === 'static') {
            return [{ type: 'static', target }];
        }
        if(kind === 'call') {
            return [{ type: this.rootSet.has(from) ? 'named' : 'possible', target }];
        }
        return this.candidatesAt.has(target) ? [{ type: 'possible', target }] : [];
    }

    /** Resolve a specifier as bun would, both as an import and as a require, and say how the scan treats it. */
    private resolve(specifier: string, from: string): Resolution {
        const key = `${path.dirname(from)}\0${specifier}`;
        let resolution = this.resolutions.get(key);
        if(resolution === undefined) {
            resolution = specifier === 'bun' || specifier.startsWith('bun:') || isBuiltin(specifier) ? { kind: 'ignore' } : this.resolveBothWays(specifier, from);
            this.resolutions.set(key, resolution);
        }
        return resolution;
    }

    /**
     * Package code is the waived case, and dual packages (different `import` and
     * `require` targets) are common, so the two resolutions are compared only when
     * either of them is project code: a file whose real path has no `node_modules`
     * segment below the project directory, or a candidate wherever it is. Then two
     * different targets (or only one target) are a reason, and one shared target is
     * followed. When neither is project code the specifier is ignored, whatever its
     * targets.
     */
    private resolveBothWays(specifier: string, from: string): Resolution {
        const dir = path.dirname(from);
        const asImport = attempt(() => Bun.resolveSync(specifier, dir));
        const asRequire = attempt(() => this.requireFrom(dir, from).resolve(specifier));
        const where = `${specifier} from ${this.display(from)}`;
        if(asImport === undefined && asRequire === undefined) {
            return { kind: 'missing', reason: `cannot resolve ${where}` };
        }
        const [importTarget, requireTarget] = [asImport, asRequire].map(target => (target === undefined ? undefined : this.identity(target)));
        if(![importTarget, requireTarget].some(target => target !== undefined && this.isProjectCode(target))) {
            return { kind: 'ignore' };
        }
        if(importTarget === undefined || requireTarget === undefined) {
            return { kind: 'unknown', reason: `${where} resolves only as ${importTarget === undefined ? 'a require' : 'an import'}` };
        }
        if(importTarget !== requireTarget) {
            return { kind: 'unknown', reason: `${where} resolves differently for import and require` };
        }
        return CODE_FILE_RE.test(importTarget) ? { kind: 'follow', file: importTarget } : { kind: 'ignore', projectFile: true };
    }

    /** Whether a resolved target (see {@link identity}) is project code: a file outside package code, or a candidate. A built-in's name is not. */
    private isProjectCode(target: string): boolean {
        return path.isAbsolute(target) && (!this.isPackageCode(target) || this.candidatesAt.has(target));
    }

    /** A `require` that resolves as `from`'s does, made once per directory. */
    private requireFrom(dir: string, from: string): NodeJS.Require {
        let resolver = this.requires.get(dir);
        if(resolver === undefined) {
            resolver = createRequire(pathToFileURL(from).href);
            this.requires.set(dir, resolver);
        }
        return resolver;
    }

    /**
     * The first problem with a tsconfig.json or jsconfig.json in the directories
     * from `file`'s up to the project directory: bun's resolver reads the ones it
     * meets, so each must be readable and parse as bun parses it (comments and
     * trailing commas allowed). An error other than "does not exist" when looking
     * for one is a problem too. Each directory is checked once. A file outside the
     * project directory has no such chain.
     */
    private configProblem(file: string): string | undefined {
        const dir = path.dirname(file);
        const relative = path.relative(this.projectReal, dir);
        return relative.startsWith('..') || path.isAbsolute(relative) ? undefined : this.configChainProblem(dir);
    }

    private configChainProblem(dir: string): string | undefined {
        if(this.configChains.has(dir)) {
            return this.configChains.get(dir);
        }
        const parent = path.dirname(dir);
        const problem = this.directoryConfigProblem(dir) ?? (dir === this.projectReal || parent === dir ? undefined : this.configChainProblem(parent));
        this.configChains.set(dir, problem);
        return problem;
    }

    private directoryConfigProblem(dir: string): string | undefined {
        for(const name of DIRECTORY_CONFIGS) {
            const file = path.join(dir, name);
            let text: string;
            try {
                if(statSync(file, { throwIfNoEntry: false }) === undefined) {
                    continue;
                }
                text = readFileSync(file, 'utf8');
            } catch (error) {
                return `the ${name} ${this.display(file)} cannot be read (${(error as Error).message})`;
            }
            try {
                Bun.JSONC.parse(text);
            } catch (error) {
                return `the ${name} ${this.display(file)} cannot be parsed (${(error as Error).message})`;
            }
        }
        return undefined;
    }

    /** A resolved path as the scan compares it: a query after the last `/` removed, then the real path. A built-in's name is kept. */
    private identity(resolved: string): string {
        if(!path.isAbsolute(resolved)) {
            return resolved;
        }
        const query = resolved.indexOf('?', resolved.lastIndexOf('/'));
        return real(query === -1 ? resolved : resolved.slice(0, query));
    }
}

/** Run the scan over `input` and return its result. Reads files; executes none. */
export function scanImports(input: ImportScanInput): ImportScanResult {
    const started = performance.now();
    const result = new ImportScan(input).run();
    return { ...result, elapsedMs: Number((performance.now() - started).toFixed(1)) };
}

/** Read and check the input file's text; throws on anything that is not an {@link ImportScanInput} of absolute paths. */
export function parseScanInput(text: string): ImportScanInput {
    const value: unknown = JSON.parse(text);
    if(!isPlainObject(value)) {
        throw new Error('the input is not a JSON object');
    }
    const paths = (field: 'eager' | 'roots' | 'always'): string[] => {
        const list = value[field];
        if(!Array.isArray(list) || !list.every(entry => typeof entry === 'string' && path.isAbsolute(entry))) {
            throw new Error(`${field} must be an array of absolute paths`);
        }
        return list as string[];
    };
    const { tsconfig, projectDir } = value;
    if(tsconfig !== null && (typeof tsconfig !== 'string' || !path.isAbsolute(tsconfig))) {
        throw new Error('tsconfig must be an absolute path or null');
    }
    if(typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) {
        throw new Error('projectDir must be an absolute path');
    }
    return { eager: paths('eager'), roots: paths('roots'), always: paths('always'), tsconfig, projectDir };
}

/** The command line: read the input file named by the first argument, print the result. */
function main(inputFile: string | undefined): void {
    try {
        if(inputFile === undefined) {
            throw new Error('usage: bun --no-macros --no-install --config=<an empty file> import-scan.js <input.json>');
        }
        process.stdout.write(`${JSON.stringify(scanImports(parseScanInput(readFileSync(inputFile, 'utf8'))))}\n`);
    } catch (error) {
        process.stderr.write(`stryker-bun-runner import scan: ${(error as Error).message}\n`);
        process.exitCode = 1;
    }
}

// eslint-disable-next-line n/no-unsupported-features/node-builtins -- Bun-only script
if(import.meta.main) {
    main(process.argv[2]);
}
