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
 * stdout as two lines of JSON: the answer's part as soon as it is settled, then H's
 * ({@link main}). A failure prints a message on stderr and exits non-zero, which the
 * runner treats as `dynamic` when it comes before the first line.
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
 * - `require.resolve("…")` and `import.meta.resolve("…")` of a file of E: possible edges;
 * - the path that names the code a call starting a worker or a child process runs
 *   ({@link HandOffReader}): a `handed` edge when it names a file of E or another
 *   file of project code, and never a reason. The files of E handed so by a root or
 *   by a file the static and named edges reach, with what they import statically or
 *   hand on (a handed entry point outside E included), are H, each with the mutant ids
 *   of its code ({@link instrumentedMutantIds}) and the test files that can start it
 *   (its launchers, see ImportScan.attribute). H is read after the answer and its
 *   reasons are settled and printed, within a budget of its own ({@link HAND_OFF_BUDGET}),
 *   and changes neither: the runner credits the mutants of a file of H to the tests of
 *   its launchers, or to every test (see handed-coverage.ts). A hand-off the reader does
 *   not recognise is missed, which leaves the file's mutants as measured; a launch it
 *   recognises but whose script it cannot read makes the roots that reach it launchers
 *   of every file of H, and adds no file to H.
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

import { readFileSync, realpathSync, statSync, writeSync } from 'node:fs';
import { createRequire, isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
// Not instrumented in this repository's mutation run either (stryker.conf.mjs), so the helper process runs no mutant.
import { CODE_FILE_RE } from '../utils/code-files.js';
import type { HandedFile, HandOffBudget, ImportScanAnswer, ImportScanInput, ImportScanResult } from './dry-run-plan.js';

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

/**
 * How the path of a file handed to a worker or a child process is resolved:
 * `path`, a plain literal, against the child's working directory (the project
 * directory, or the literal `cwd` of its options, see {@link HandOff}); `url`, the
 * literal of `new URL(literal, import.meta.url)`, as that URL; `dir`, the joined
 * literals of `path.join(import.meta.dir, …)`, against the file's directory;
 * `import` and `require`, the literal of `import.meta.resolve()` and
 * `require.resolve()`, as those resolve it.
 */
export type HandOffResolution = 'path' | 'url' | 'dir' | 'import' | 'require';

/** A loading construct recognised in one file. */
export type LoadRecord
    /** `static`: an import or export statement; `call`: a literal `import()` or `require()`; `resolve`: a literal `require.resolve()` or `import.meta.resolve()`. */
    = | { readonly kind: 'static' | 'call' | 'resolve', readonly specifier: string }
    /** `handed`: the path that names the code a worker or a child process runs (see {@link readHandOffs}). */
      | ({ readonly kind: 'handed' } & HandOff);

/** What one file's transpiled output loads, and the first thing in it outside the recognised subset. */
export interface CodeFacts {
    readonly records:           readonly LoadRecord[]
    readonly unknown:           string | undefined
    /** Present when a launch the reader recognises has a script it cannot read ({@link readLaunches}): never a reason, and it adds no `handed` record. */
    readonly unreadableLaunch?: true
    /** Present beside {@link unreadableLaunch} when the reader failed, so that it read none of the file's launches, not even those it can read. */
    readonly launchesUnread?:   true
    /**
     * Present when some `require` of the file is not the plain one (so `unknown` is set) and it has literal
     * `require("…")` calls: their specifiers, which give no record (they prove nothing of what the test process
     * loads), but which H's walk still follows, since a worker or a child may load them.
     */
    readonly unprovenCalls?:    readonly string[]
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
    /**
     * Set as {@link requireUnknown} is, except for a `require.resolve(…)` whose argument is
     * not a single literal (Stryker's instrumentation wraps the literal in a mutant switch):
     * that calls the plain `require`'s own `resolve`, so a `require` binding of the file can
     * still be trusted (see HandOffReader).
     */
    requireAliased = false;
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
            const resolveCall = this.is(index + 1, '.') && this.is(index + 2, 'resolve') && this.is(index + 3, '(');
            this.flagRequire('a computed, aliased or passed require', !resolveCall && !this.readsMain(index));
        } else {
            this.requireResolves.push(resolved);
        }
    }

    /**
     * Whether the `require` at `index` reads `require.main` (`require.main == module`, `require.main.filename`): that
     * is the plain `require`'s main module, and leaves `require` itself the plain one, so it does not count as
     * aliasing it for the hand-off reader (the file stays unknown). What is reached through it is judged on its own: a
     * `require.main.require(…)` is a require reached through a member access.
     */
    private readsMain(index: number): boolean {
        return this.is(index + 1, '.') && this.is(index + 2, 'main');
    }

    private flagRequire(reason: string, aliased = true): void {
        this.requireUnknown = true;
        this.requireAliased ||= aliased;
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

/** Modules whose `Worker` starts a worker thread. */
const WORKER_MODULES = new Set(['worker_threads', 'node:worker_threads']);
/** Modules whose functions of {@link CHILD_COMMANDS}, and `fork`, start a child process. */
const CHILD_MODULES = new Set(['child_process', 'node:child_process']);
/** The functions of {@link CHILD_MODULES} called as `(command, args?, options?)`; `fork` is called as `(script, args?, options?)`. */
const CHILD_COMMANDS = new Set(['spawn', 'spawnSync', 'execFile', 'execFileSync']);
/** The functions of {@link CHILD_MODULES} that run a command line through a shell (`exec(line, options?, callback?)`): what runs cannot be read. */
const SHELL_COMMANDS = new Set(['exec', 'execSync']);
/** `Bun.spawn`, `Bun.spawnSync`, and the same names imported from `bun`. */
const BUN_SPAWNS = new Set(['spawn', 'spawnSync']);
/** Bun's shell: `Bun.$`, and `$` imported from `bun`, a tag that runs its template as a command line through bun's shell. */
const BUN_SHELL = '$';
/** The members of Bun's shell that start nothing: they quote or expand a string (`$.escape(…)`, `$.braces(…)`). */
const SHELL_HELPERS = new Set(['escape', 'braces']);
const LAUNCHER_MODULES = new Set([...WORKER_MODULES, ...CHILD_MODULES, 'bun']);
/** The global objects whose `Worker` a call site reads as the global one (`new globalThis.Worker(…)`). */
const SITE_GLOBALS: ReadonlySet<string> = new Set(['globalThis']);
/** The global objects through which a member write replaces the global `Worker` (`self.Worker = …`). */
const WRITTEN_GLOBALS: ReadonlySet<string> = new Set(['globalThis', 'global', 'self', 'window']);
/** The module that the global `Worker` is the export of, for {@link launcherKey}. */
const GLOBAL_MODULE = 'globalThis';

/** The export of a module that a callee names: `globalThis` for the global `Worker`, `bun` for a member of the global `Bun`. */
interface NamedExport {
    readonly module: string
    readonly name:   string | undefined
}

/** One key for each launcher, whatever spelling of its module names it (`node:child_process` and `child_process` alike). */
function launcherKey(named: NamedExport): string {
    const module = named.module.startsWith('node:') ? named.module.slice('node:'.length) : named.module;
    return `${module} ${named.name}`;
}
/** The launchers of the global `Bun`: what a write of `Bun` itself replaces. */
const BUN_LAUNCHER_KEYS: readonly string[] = [...BUN_SPAWNS].map(name => launcherKey({ module: 'bun', name }));
/** The global names that are launchers, or hold them, and what a write of the bare name (`Worker = …`, `Bun = …`) replaces. */
const GLOBAL_LAUNCHER_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
    ['Worker', [launcherKey({ module: GLOBAL_MODULE, name: 'Worker' })]],
    ['Bun', BUN_LAUNCHER_KEYS],
]);
/** The modules of the real `process` (a whole-module binding of one is the global, not a shadow), whose `chdir` changes the working directory. */
const PROCESS_MODULES = new Set(['process', 'node:process']);
/** The exports of a binding that is the whole module: a namespace import or a whole `require()` (`*`), and a default import. */
const WHOLE_MODULE: ReadonlySet<string> = new Set(['*', 'default']);
/** The properties of `process` (and exports of `node:process`) that are the path of the running bun. */
const RUNTIME_PATHS: ReadonlySet<string> = new Set(['execPath', 'argv0']);
/** Modules whose `join` and `resolve` build a path from the file's directory. */
const PATH_MODULES = new Set(['path', 'node:path']);
/** The names of the instrumentation's mutant switch and coverage counter, before their suffix (@stryker-mutator/instrumenter, util/syntax-helpers.js). */
const SWITCH_HELPER = 'stryMutAct_';
const COVER_HELPER = 'stryCov_';
/** The name of the instrumentation's namespace helper, before its suffix: the header's first declaration. */
const NAMESPACE_HELPER = 'stryNS_';
/** The stand-in for the helpers' suffix in {@link instrumentationHeaderSource}'s tokens. */
const SUFFIX_MARK = '$SUFFIX$';
/** The longest string literal read as a mutant id (the instrumenter numbers its mutants: "0", "1", …), which bounds what the helper prints. */
export const MAX_MUTANT_ID_LENGTH = 32;
/** Words before a property key that make the property an accessor or a method. */
const ACCESSOR_WORDS = new Set(['get', 'set', 'async']);
/** The operators of a compound assignment, without their `=`. */
const COMPOUND_OPERATORS = new Set(['+', '-', '*', '/', '%', '**', '<<', '>>', '>>>', '&', '|', '^', '&&', '||', '??']);
/**
 * A word without which a file starts no worker and no child process that the scan recognises: a file without one is
 * not read for them. `exec` and `execSync` are not among them (`pattern.exec(…)` is common): they, and a module that
 * is handed on whole, start something only through a binding of `child_process`, whose name the file then holds.
 */
const HAND_OFF_WORDS = /(?<![\w$])(?:Worker|spawn|spawnSync|fork|execFile|execFileSync|child_process|worker_threads)(?![\w$])/;
/** Bun's shell reached through the global: `Bun.$`. */
const BUN_SHELL_MEMBER = /(?<![\w$])Bun\s*\??\.\s*\$(?![\w$])/;
/** With {@link LONE_DOLLAR}, what a file that may use `$` from `bun` holds: the module's name. */
const BUN_MODULE = /["']bun["']/;
/** A `$` that is a name of its own, not part of one and not a template's `${`. */
const LONE_DOLLAR = /(?<![\w$])\$(?![\w${])/;

/** Whether the transpiled `output` may start a worker or a child process that the scan recognises (see {@link HAND_OFF_WORDS}). */
function mayHandOff(output: string): boolean {
    return HAND_OFF_WORDS.test(output) || BUN_SHELL_MEMBER.test(output) || (BUN_MODULE.test(output) && LONE_DOLLAR.test(output));
}
/** Names that declare the name after them. */
const DECLARING = new Set(['const', 'let', 'var', 'class', 'function']);
const OPENERS: Readonly<Record<string, string>> = { '(': ')', '[': ']', '{': '}', '${': '}' };
const CLOSERS = new Set([')', ']', '}']);
/** Names before a parenthesised head that a block follows without the head being a parameter list. */
const BLOCK_HEADS = new Set(['if', 'while', 'for', 'switch', 'with']);
/**
 * The flags that may come before the script in a command that runs bun or node:
 * each takes no value and leaves the first argument after the flags the script to
 * run. Any other flag (one that takes a value, `-e`, `--eval`, `-p`, `--preload`,
 * `--cwd`, …) makes the command one the scan does not read.
 */
const PLAIN_FLAGS = new Set(['--smol', '--bun', '--hot', '--watch', '--no-install', '--no-warnings', '--no-deprecation', '--expose-gc', '--trace-warnings']);
/**
 * The words that `bun <word>` takes for a subcommand of its own (bun 1.4.5's `bun --help`, its aliases, and names
 * it reserves), never for a file or a package.json script: such a word in the script slot is no script the scan can
 * read. A word too many here only leaves a launch unreadable, which widens the credit.
 */
const BUN_SUBCOMMANDS: ReadonlySet<string> = new Set([
    'run', 'test', 't', 'check', 'fmt', 'x', 'repl', 'exec', 'install', 'i', 'add', 'a', 'remove', 'rm', 'r', 'uninstall', 'update',
    'audit', 'dedupe', 'prune', 'outdated', 'link', 'unlink', 'publish', 'patch', 'patch-commit', 'pm', 'info', 'why', 'build',
    'bun', 'init', 'create', 'c', 'upgrade', 'help', 'discord', 'completions', 'getcompletes', 'feedback', 'pack', 'list', 'ls',
    'ci', 'login', 'logout', 'whoami', 'deploy', 'version', 'lockfile', 'prime',
]);
/** The working directory of a child that is given none: the parent's, the project directory (`bun test` runs there). */
const PROJECT_DIRECTORY = '.';

/** A file path that code hands to a worker or a child process, and how to resolve it. */
export interface HandOff {
    readonly specifier:      string
    readonly how:            HandOffResolution
    /** For `path` only: the directory it is relative to, as written (relative to the project directory, or absolute); `.` for the project directory. */
    readonly cwd?:           string
    /**
     * The file is the path as written: a command that is itself a path, which the operating
     * system runs. Without it (or {@link node}), the path is the script of a bun launch (a
     * worker, `fork`, a command that runs bun), which bun resolves as an entry point: `./w.js`
     * runs `w.ts` when only that exists (see {@link HandOffReader}).
     */
    readonly asWritten?:     true
    /** The path is the script of a node command, which node resolves as its main entry: as written, else with `.js`, `.json` or `.node`, else a directory's `index` file. */
    readonly node?:          true
    /**
     * The path is a bare word in bun's script slot (`bun cli`, `bun run cli`): bun runs the package.json script of
     * that name when the nearest package.json from the child's working directory has one, and else the file. The
     * scan resolves it as a file only when it can tell that there is no such script.
     */
    readonly packageScript?: true
}

/** What a local name is bound to by an import, or by a `require()` of a literal: the module, and the export (`*` for the module itself). */
interface Binding {
    readonly module:     string
    readonly imported:   string
    readonly viaRequire: boolean
}

/** What a call site starts: a worker, a child of `fork`, a child of a command and its argument list, a child of `Bun.spawn`, or a command line run through a shell. */
type LaunchKind = 'worker' | 'fork' | 'command' | 'bun-spawn' | 'shell';

/** A callee: a local name, a member of one, or a member of a literal `require()`. */
interface Callee {
    readonly local?:  string
    readonly module?: string
    readonly member?: string
}

/** A call (or a `new`) that may start a worker or a child process, through a {@link Callee}. */
interface CallSite extends Callee {
    readonly isNew: boolean
    /** The index of the `(` of its arguments. */
    readonly open:  number
}

/** The tokens of one expression, from `start` up to `end` (excluded). */
interface Range {
    readonly start: number
    readonly end:   number
}

/** A launch's options argument (no `options` when it has none), or undefined when which argument holds them cannot be told. */
type OptionsSlot = { readonly options: Range | undefined } | undefined;

/** A local name of an import statement, the export it binds, and the index of its token. */
interface ImportLocal {
    readonly local:    string
    readonly imported: string
    readonly at:       number
}

/**
 * The instrumentation header that `@stryker-mutator/instrumenter` writes at the top of
 * every instrumented file (util/syntax-helpers.js, `instrumentationBabelHeader`, with the
 * values of `INSTRUMENTER_CONSTANTS` from `@stryker-mutator/api`), for the helpers'
 * `suffix`. tests/unit/import-scan.header.test.ts checks it against the installed
 * instrumenter's real output, so that a change of the header fails a test instead of
 * silently giving no mutant ids and no look-through.
 */
export function instrumentationHeaderSource(suffix: string): string {
    return `function stryNS_${suffix}(){
  var g = typeof globalThis === 'object' && globalThis && globalThis.Math === Math && globalThis || new Function("return this")();
  var ns = g.__stryker__ || (g.__stryker__ = {});
  if (ns.activeMutant === undefined && g.process && g.process.env && g.process.env.__STRYKER_ACTIVE_MUTANT__) {
    ns.activeMutant = g.process.env.__STRYKER_ACTIVE_MUTANT__;
  }
  function retrieveNS(){
    return ns;
  }
  stryNS_${suffix} = retrieveNS;
  return retrieveNS();
}
stryNS_${suffix}();

function stryCov_${suffix}() {
  var ns = stryNS_${suffix}();
  var cov = ns.mutantCoverage || (ns.mutantCoverage = { static: {}, perTest: {} });
  function cover() {
    var c = cov.static;
    if (ns.currentTestId) {
      c = cov.perTest[ns.currentTestId] = cov.perTest[ns.currentTestId] || {};
    }
    var a = arguments;
    for(var i=0; i < a.length; i++){
      c[a[i]] = (c[a[i]] || 0) + 1;
    }
  }
  stryCov_${suffix} = cover;
  cover.apply(null, arguments);
}
function stryMutAct_${suffix}(id) {
  var ns = stryNS_${suffix}();
  function isActive(id) {
    if (ns.activeMutant === id) {
      if (ns.hitCount !== void 0 && ++ns.hitCount > ns.hitLimit) {
        throw new Error('Stryker: Hit count limit reached (' + ns.hitCount + ')');
      }
      return true;
    }
    return false;
  }
  stryMutAct_${suffix} = isActive;
  return isActive(id);
}`;
}

/** Where a file's instrumentation header is in its tokens (from `start` up to `end`, excluded), and the suffix of its helpers. */
export interface InstrumentationHeader {
    readonly suffix: string
    readonly start:  number
    readonly end:    number
}

/** Whether `token` is `template` (a token of {@link headerTokens}) for the helpers' `suffix`: the same kind, and the same value for a string, the same text otherwise. */
function sameToken(token: Token | undefined, template: Token, suffix: string): boolean {
    if(token?.kind !== template.kind) {
        return false;
    }
    if(template.kind === 'string') {
        return token.value !== undefined && token.value === template.value;
    }
    return token.text === template.text.replace(SUFFIX_MARK, suffix);
}

/** The bracket depth at `index`: the openers before it that are not closed before it. */
function depthAt(tokens: readonly Token[], index: number): number {
    let depth = 0;
    for(let at = 0; at < index; at++) {
        const { kind, text } = tokens[at];
        if(kind === 'punct' && text in OPENERS) {
            depth++;
        } else if(kind === 'punct' && CLOSERS.has(text)) {
            depth--;
        }
    }
    return depth;
}

/**
 * The real instrumentation header of a file, in bun's transpiled output: the first
 * `function stryNS_<suffix>` at the top level starts the whole of
 * {@link instrumentationHeaderSource} for that suffix, token for token, and outside it the
 * three helpers are used only as direct calls (`stryMutAct_<suffix>(…)`; a method of that
 * name declares nothing): never declared again (a function, a variable, a parameter, a
 * class), assigned, passed or read otherwise. Undefined for anything else, a look-alike
 * (`function stryMutAct_fake(id) { return true; } function stryCov_fake() {}`) included:
 * its helper calls are then neither looked through ({@link HandOffReader}) nor read for
 * mutant ids ({@link instrumentedMutantIds}).
 */
export function instrumentationHeader(tokens: readonly Token[]): InstrumentationHeader | undefined {
    const start = tokens.findIndex((token, index) => token.kind === 'name' && token.text === 'function' && tokens[index + 1]?.kind === 'name' && tokens[index + 1].text.startsWith(NAMESPACE_HELPER));
    if(start === -1) {
        return undefined;
    }
    const suffix = tokens[start + 1].text.slice(NAMESPACE_HELPER.length);
    const template = headerTokens();
    if(!/^[\w$]+$/.test(suffix) || depthAt(tokens, start) !== 0 || !template.every((expected, offset) => sameToken(tokens[start + offset], expected, suffix))) {
        return undefined;
    }
    const end = start + template.length;
    const helpers = new Set([NAMESPACE_HELPER, SWITCH_HELPER, COVER_HELPER].map(helper => `${helper}${suffix}`));
    for(const [index, token] of tokens.entries()) {
        if((index < start || index >= end) && token.kind === 'name' && helpers.has(token.text) && !onlyCalled(tokens, index)) {
            return undefined;
        }
    }
    return { suffix, start, end };
}

/** Whether `token` is the punctuator `text`. */
const isPunct = (token: Token | undefined, text: string): boolean => token?.kind === 'punct' && token.text === text;

/** Whether `token` is the word `function`. */
const isFunctionWord = (token: Token | undefined): boolean => token?.kind === 'name' && token.text === 'function';

/** Whether the name at `index` is a property: after `.` or `?.`. */
const isProperty = (tokens: readonly Token[], index: number): boolean => isPunct(tokens[index - 1], '.') || isPunct(tokens[index - 1], '?.');

/** Whether the helper name at `index` is a property, or called directly (followed by `(`, and not declared by a `function` or `function*` before it). */
function onlyCalled(tokens: readonly Token[], index: number): boolean {
    if(isProperty(tokens, index)) {
        return true;
    }
    // `function* name(` declares; `yield* name(…)` calls.
    const before = tokens[index - 1] as Token | undefined;
    const declared = isFunctionWord(before) || (isPunct(before, '*') && isFunctionWord(tokens[index - 2]));
    return !declared && isPunct(tokens[index + 1], '(');
}

/** The value of the string literal `token` when it can be a mutant id: from 1 to {@link MAX_MUTANT_ID_LENGTH} characters. */
function idValue(token: Token | undefined): string | undefined {
    const value = token?.kind === 'string' ? token.value : undefined;
    return value !== undefined && value !== '' && value.length <= MAX_MUTANT_ID_LENGTH ? value : undefined;
}

/**
 * The string literals that are the whole argument list of the call at `index` (the
 * callee's name, then `(`), or undefined when an argument is anything else (an empty literal,
 * or one longer than {@link MAX_MUTANT_ID_LENGTH}, included), there is none, or the list is a
 * method's parameters (a `{` follows its `)`).
 */
function literalArguments(tokens: readonly Token[], index: number): string[] | undefined {
    const values: string[] = [];
    for(let at = index + 2; ; at += 2) {
        const value = idValue(tokens[at]);
        if(value === undefined) {
            return undefined;
        }
        values.push(value);
        if(isPunct(tokens[at + 1], ')')) {
            return isPunct(tokens[at + 2], '{') ? undefined : values;
        }
        if(!isPunct(tokens[at + 1], ',')) {
            return undefined;
        }
    }
}

/**
 * The ids of the mutants an instrumented file's tokens (bun's transpiled output) hold, in
 * the order of their first call: the string literals of the direct calls of the mutant
 * switch (`stryMutAct_<suffix>("1")`, one argument) and of the coverage counter
 * (`stryCov_<suffix>("1", "2")`), for the suffix of the file's real header
 * ({@link instrumentationHeader}). Nothing for a file without one. A comment is not in the
 * output, a string is one token, and a call with any other argument gives nothing.
 */
export function instrumentedMutantIds(tokens: readonly Token[]): string[] {
    const header = instrumentationHeader(tokens);
    if(header === undefined) {
        return [];
    }
    const switchName = `${SWITCH_HELPER}${header.suffix}`;
    const coverName = `${COVER_HELPER}${header.suffix}`;
    const ids = new Set<string>();
    for(const [index, token] of tokens.entries()) {
        const outside = index < header.start || index >= header.end;
        const helper = outside && token.kind === 'name' && (token.text === switchName || token.text === coverName) && !isProperty(tokens, index) ? token.text : undefined;
        const values = helper === undefined ? undefined : literalArguments(tokens, index);
        // The switch takes one id, the counter any number.
        for(const value of values !== undefined && (helper === coverName || values.length === 1) ? values : []) {
            ids.add(value);
        }
    }
    return [...ids];
}

/**
 * Reads the files a file hands to a worker or a child process, from the one
 * argument that names the code the worker or the child runs:
 *
 * - the first argument of `new Worker(…)` (the global `Worker`, `globalThis.Worker`,
 *   or `Worker` from `node:worker_threads`) and of `fork(…)`;
 * - of `Bun.spawn(…)` and `Bun.spawnSync(…)` (or `spawn` and `spawnSync` from `bun`),
 *   with an array (`[command, …args]`) or an object whose `cmd` is one, and of
 *   `spawn`, `spawnSync`, `execFile` and `execFileSync` (`(command, [args])`): the
 *   script, when the command is `process.execPath`, `process.argv0`,
 *   `process.argv[0]`, `'bun'` or `'node'`, which is the first argument after any
 *   {@link PLAIN_FLAGS} (and, but for node, one `'run'`, after which a literal must
 *   start with `./` or `../` or be absolute, as `bun run` takes anything else for a
 *   package.json script first); any other flag, a first argument that is not a
 *   literal or a path form below, or a bare word (a subcommand such as `test`, `x` or
 *   `install`, or a package.json script) means no hand-off.
 *   The command itself, when it is a path (a literal with a `/`, or a form below):
 *   an executable script. A command of `node:child_process` gives nothing when its
 *   options may run it through a shell: a `shell` property that is not literally
 *   `false`, or options that are not an object literal that can be read.
 *
 * The functions of `node:child_process` are reached through a named import, a
 * member of a namespace, default or whole-module `require` binding, or of a literal
 * `require()` itself; a call may be optional (`spawn?.(…)`). A worker whose options
 * may hold `eval` (one that is not literally `false`, or options that cannot be read)
 * runs its first argument as code, so it gives nothing.
 *
 * The slot holds a string literal or a template without substitutions, or
 * `new URL(literal, import.meta.url)` (with `.href` or `.pathname`, and `URL` the
 * global), `import.meta.resolve(literal)`, `require.resolve(literal)`, or
 * `path.join(import.meta.dir, literal, …)` (also `resolve`, `import.meta.dirname`
 * and `__dirname`, with `path`, `join` or `resolve` bound to `node:path`) as the
 * whole of it. A plain literal is relative to the child's working directory
 * (measured on bun 1.4.5): for a worker, the process's (the project directory); for
 * a child, a literal `cwd` of its options object, or the project directory without
 * one; a `cwd` that is not a literal, an options argument that is not an object
 * literal, or a property that could supply it (a second `cwd`, a spread, a computed
 * key, a getter, a method or a shorthand) gives no hand-off for a relative path. The
 * other forms have their own, absolute, meaning; anything that only resembles one
 * (`new URL(literal, base)`) gives nothing. An array or an argument list with a hole
 * gives nothing. Anything else in the call is ignored, and none of it is ever a
 * reason. The slot may also be a name bound by a `const` whose whole initialiser is
 * one of those forms, read as if written in place: the name's only declaration in the
 * file, at the top level or in a block that holds the launch (see {@link constantAt});
 * a `let`, a `var`, a second declaration of the name anywhere, or a chain of names
 * gives nothing.
 *
 * A launch the reader recognises (a launcher reached as below, not replaced) that
 * gives no hand-off is {@link unreadable}: a worker or a `fork` without a path it can
 * read, a command that runs bun or node without a script it can read (a subcommand
 * such as `bun test` included), a command it cannot read, or one that may run through
 * a shell. A command written as a bare name (a literal without a `/`, such as `git`)
 * runs no file of the project and is no launch. A worker whose options may hold
 * `preload` (anything but no `preload` or `preload: false`) runs files the reader does
 * not read before its own: it is unreadable too, beside the hand-off of its path, and
 * so is a `fork` whose options may hold `execArgv` (node's command line before the
 * script, such as `['-r', './setup.js']`; bun's `Worker` ignores that option). A
 * command line run through a shell is unreadable whatever it says: `exec` and
 * `execSync` of `node:child_process`, and bun's shell (`$` from `bun`, `Bun.$`) tagging
 * a template or called. So is a launcher used other than by calling it where it is
 * named (see {@link escapes}): passed (`promisify(execFile)`), assigned, stored,
 * returned, exported, read as a property, or a whole module of launchers handed on.
 *
 * In a mutated file, Stryker's mutant switches around an expression are looked
 * through to the original (see {@link unwrap}), but only in a file with Stryker's real
 * instrumentation header, and only its own helpers ({@link instrumentationHeader}).
 *
 * A name is the launcher it is bound to only when the file declares it nowhere
 * else: a second declarator, a parameter (of a function, a method, an arrow or a
 * `catch`), a function or class name, a destructuring target, an assignment
 * (compound and destructuring ones included) or an update of the same name anywhere
 * in the file gives no hand-off through it, and a global (`Worker`, `Bun`,
 * `globalThis`, `URL`, `process`) declared anywhere is not the global.
 * Nor does a `require` binding when some `require` of the file is not the plain one,
 * or when the `require()` is not the whole of its initialiser. So an unrelated
 * `function noop(spawn) {}` silences a real call elsewhere: a missed hand-off only
 * leaves the file's mutants as measured, which is the accepted cost of not
 * modelling scopes. A default value (`function f(w = new Worker("./w.js"))`, at any
 * depth of a pattern) declares nothing, and its calls are read. A launcher the file
 * writes (`globalThis.Worker = …`, also through `global`, `self` or `window`, `Bun.spawn
 * = …`, `globalThis.Bun.spawn = …` and `globalThis.Bun = …` through any of those,
 * `cp.fork = …`, `require("child_process").fork = …`, or the bare global, `Worker = …`
 * or `Bun = …`) is replaced in the file under every spelling: no hand-off is read
 * through it ({@link launcherKey}). A local that only shadows a global (`const Worker =
 * Fake`) writes nothing of it, and `new globalThis.Worker(…)` is still read.
 *
 * In a file that changes the working directory (a call of `process.chdir`, anywhere: no
 * flow is followed), a plain path relative to the working directory names nothing that
 * the scan can know, so it gives no hand-off; the other forms are read as elsewhere.
 *
 * The script of a bun launch (a worker, `fork`, a command that runs bun) is resolved
 * later as bun resolves an entry point (`./w.js` names `w.ts` when only that exists);
 * the script of node, and a command that is itself a path, are marked
 * {@link HandOff.asWritten}.
 *
 * One pass over the tokens records the brackets, the declarations and the call
 * sites; the sites are judged after it, when every binding of the file is known.
 */
class HandOffReader {
    /** For each opening bracket, the index of its closing one. */
    private readonly closes = new Map<number, number>();
    /** The bindings of names to the modules that start workers and children (any other binding names no launcher). */
    private readonly bindings = new Map<string, Binding>();
    /** The indices of the name tokens that declare a name (imports included), whatever the name. */
    private readonly declarations: number[] = [];
    /** For each name that can matter (the globals, `require`, `process` and the bound names), the indices of the tokens that declare it. */
    private readonly declared = new Map<string, Set<number>>();
    /** The `(` of each parenthesised list that a block or `=>` follows: parameters, or the head of a statement. */
    private readonly lists:        number[] = [];
    private readonly sites:        CallSite[] = [];
    /** Each token of the second pass that names a launcher, a module of them or a global that holds them, whatever its use: judged by {@link escapes}. */
    private readonly uses:         number[] = [];
    /** The name tokens that are no reference to a binding of the file: the imported names of an import statement, the names of an `export { … } from`, and the exported names after `as`. */
    private readonly listed = new Set<number>();
    /** The `{` after each `export` of the first pass. */
    private readonly exportLists:  number[] = [];
    /** The member writes of the relevant names (`globalThis.Worker = …`, `Bun.spawn = …`, `require("m").fork = …`): the callees they replace. */
    private readonly writes:       Callee[] = [];
    /**
     * The writes of a global launcher under another spelling: the bare global (`Worker = …`), or a chain from a global
     * object (`globalThis.Bun.spawn = …`, `self.Bun = …`), which counts while that object (`via`) is declared nowhere.
     */
    private readonly globalWrites: { readonly keys: readonly string[], readonly via?: string }[] = [];
    /** The launchers ({@link launcherKey}) that a write of the file replaces: no hand-off is read through them. */
    private readonly replaced = new Set<string>();
    /** Whether the file calls `process.chdir`: a path relative to the working directory then names nothing the scan can know. */
    private changesDirectory = false;
    /** Each declaring word of the first pass, and the innermost bracket open around it (-1 at the top level). */
    private readonly starts:       { readonly index: number, readonly word: string, readonly scope: number }[] = [];
    /** The name token of each plain `const` declarator (`const a = …`), mapped to the innermost bracket open around it (-1 at the top level). */
    private readonly constants = new Map<number, number>();
    /** The open brackets of the first pass. */
    private readonly stack:        number[] = [];
    /** The last `)` the first pass closed, and its `(`. */
    private closed = { at: -1, open: -1 };
    /** The last `}` or `]` the first pass closed, and its opener. */
    private closedGroup = { at: -1, open: -1 };
    /** The `{` or `[` of each pattern that a destructuring assignment (`({ a } = x)`, `[a] = x`) assigns to. */
    private readonly assigned:     number[] = [];
    /** The suffix of the instrumentation helpers of the file's real header, if it has one ({@link instrumentationHeader}; see {@link unwrap}). */
    private readonly suffix:       string | undefined;
    readonly handOffs:             HandOff[] = [];
    /** Whether a launch the reader recognises names a script it cannot read (see {@link readLaunch}), or a launcher escapes a direct call ({@link escapes}). */
    unreadable = false;

    /**
     * The first pass records the brackets, the declaration and import statements and the parameter lists;
     * the second, once the bindings are known, the call sites and assignments of the few names that can
     * start a worker or a child (the globals, `require`, and the names bound to a launcher module).
     *
     * @param requireKnown - Whether every `require` of the file is the plain one (see CallCollector.requireAliased)
     */
    constructor(private readonly tokens: readonly Token[], private readonly requireKnown: boolean) {
        this.brackets();
        for(const { index, word, scope } of this.starts) {
            if(word === 'import') {
                this.importStatement(index);
            } else {
                this.declaration(index, word, scope);
            }
        }
        this.suffix = instrumentationHeader(tokens)?.suffix;
        for(const open of this.lists) {
            if(!BLOCK_HEADS.has(this.nameAt(open - 1) ?? '')) {
                this.declarePattern(open);
            }
        }
        for(const open of this.assigned) {
            this.declarePattern(open);
        }
        const relevant = new Set(['Worker', 'Bun', 'require', 'process', 'URL', ...WRITTEN_GLOBALS, ...this.bindings.keys()]);
        this.callSites(relevant);
        this.countDeclarations();
        this.replaceWritten();
        this.changesDirectory = this.sites.some(site => this.isChdir(site));
        for(const site of this.sites) {
            const kind = this.launches(site);
            if(kind !== undefined) {
                this.readLaunch(kind, site.open);
            }
        }
        this.unreadable ||= this.escapes();
    }

    /**
     * Whether a launcher of the file is used other than by calling it (or constructing it) where it is named: passed
     * (`promisify(execFile)`), assigned or bound to another name, stored, returned, exported, read as a property, or a
     * whole module of launchers handed on (`helper(cp)`). What it starts is then called where the reader does not
     * look, so the file has a launch it cannot read. Not counted: a declaration of it (an import, a `require` binding),
     * `typeof` and `instanceof`, a property key, the names of an `export { … } from` and an exported name after `as`,
     * and a launcher the file replaces or declares itself, which is no launcher of it.
     */
    private escapes(): boolean {
        if(this.uses.length === 0) {
            return false;
        }
        // Every name of an `export { … } from`, and the exported name after an `as` of any export list, is no reference.
        for(const open of this.exportLists) {
            const close = this.closes.get(open) ?? open;
            const reexport = this.isCode(close + 1, 'from');
            for(let index = open + 1; index < close; index++) {
                if(reexport || this.isCode(index - 1, 'as')) {
                    this.listed.add(index);
                }
            }
        }
        const declared = new Set(this.declarations);
        return this.uses.some(index => this.escapesAt(index, declared));
    }

    /** {@link escapes} of the name at `index`, given the tokens that declare a name (`declared`). */
    private escapesAt(index: number, declared: ReadonlySet<number>): boolean {
        if(this.noUse(index, declared)) {
            return false;
        }
        const local = this.tokens[index].text;
        if(local === 'require') {
            return this.requireEscapes(index, declared);
        }
        const whole = this.exportOf({ local }, SITE_GLOBALS);
        if(whole !== undefined && this.isLauncher(whole)) {
            return !this.calledAt(index + 1, whole);
        }
        const member = this.isCode(index + 1, '.') || this.isCode(index + 1, '?.') ? this.nameAt(index + 2) : undefined;
        if(member === undefined) {
            return whole !== undefined && WHOLE_MODULE.has(whole.name ?? '') && LAUNCHER_MODULES.has(whole.module);
        }
        const named = this.exportOf({ local, member }, SITE_GLOBALS);
        return named !== undefined && this.isLauncher(named) && !this.calledAt(index + 3, named);
    }

    /** Whether the name at `index` is used in a way that hands nothing on: declared there (`declared`), a property key, a name of an import or re-export list, or after `typeof` or `instanceof`. */
    private noUse(index: number, declared: ReadonlySet<number>): boolean {
        const key = this.isCode(index + 1, ':') && (this.isCode(index - 1, '{') || this.isCode(index - 1, ','));
        return key || declared.has(index) || this.listed.has(index) || this.isCode(index - 1, 'typeof') || this.isCode(index - 1, 'instanceof');
    }

    /**
     * {@link escapes} of a literal `require()` of a launcher module at `index`, when the file's `require` is the plain
     * one: a launcher of it that is not called (`promisify(require("node:child_process").execFile)`), or the module
     * handed on whole (`module.exports = require("node:child_process")`). As the whole initialiser of a declarator
     * (`const cp = require(…)`, `const { fork } = require(…)`, `const f = require(…).fork`), it binds, and the uses of
     * the names it binds are judged instead.
     */
    private requireEscapes(index: number, declared: ReadonlySet<number>): boolean {
        const module = this.isCode(index + 1, '(') && this.isCode(index + 3, ')') ? this.literalAt(index + 2) : undefined;
        if(module === undefined || !LAUNCHER_MODULES.has(module) || !this.requireTrusted()) {
            return false;
        }
        const member = this.isCode(index + 4, '.') ? this.nameAt(index + 5) : undefined;
        const after = member === undefined ? index + 4 : index + 6;
        const bound = this.isCode(index - 1, '=') && (declared.has(index - 2) || this.isCode(index - 2, '}')) && this.endsInitialiser(after);
        if(bound) {
            return false;
        }
        if(member === undefined) {
            return true;
        }
        const named = { module, name: member };
        return this.isLauncher(named) && !this.calledAt(after, named);
    }

    /** Whether `named` is a launcher the reader recognises (a worker, `fork`, a command, `Bun.spawn`, a shell) that the file does not replace. */
    private isLauncher(named: NamedExport): boolean {
        const kind = HandOffReader.launcher(named.module, named.name, true) ?? HandOffReader.launcher(named.module, named.name, false);
        return kind !== undefined && !this.replaced.has(launcherKey(named));
    }

    /**
     * Whether the launcher `named`, whose reference ends before `at`, is called there: by `(`, `?.(` or a template it
     * tags; for Bun's shell, also through a member that starts nothing ({@link SHELL_HELPERS}).
     */
    private calledAt(at: number, named: NamedExport): boolean {
        if(this.isCode(at, '(') || (this.isCode(at, '?.') && this.isCode(at + 1, '(')) || this.tokens[at]?.kind === 'template') {
            return true;
        }
        return named.name === BUN_SHELL && this.isCode(at, '.') && SHELL_HELPERS.has(this.nameAt(at + 1) ?? '');
    }

    /**
     * Whether a call site changes the working directory: `chdir` of `process` (whatever declares that name), of a
     * literal `require()` of `node:process`, of a name bound to that module, or its `chdir` export. A misread only
     * makes relative paths unreadable, which widens the credit.
     */
    private isChdir(site: CallSite): boolean {
        if(site.member === 'chdir' && (site.local === 'process' || PROCESS_MODULES.has(site.module ?? ''))) {
            return true;
        }
        const binding = site.local === undefined ? undefined : this.bindings.get(site.local);
        if(binding === undefined || !PROCESS_MODULES.has(binding.module)) {
            return false;
        }
        return site.member === undefined ? binding.imported === 'chdir' : site.member === 'chdir' && WHOLE_MODULE.has(binding.imported);
    }

    /** Mark as replaced every launcher the file writes, once the declarations are known: as a member, or as a global under another spelling. */
    private replaceWritten(): void {
        // A launcher the file writes as a member (`globalThis.Worker = …`, `Bun.spawn = …`, `cp.fork = …`) is replaced in it.
        for(const write of this.writes) {
            const written = this.exportOf(write, WRITTEN_GLOBALS);
            if(written !== undefined) {
                this.replaced.add(launcherKey(written));
            }
        }
        // So is a global launcher written under another spelling (`Worker = …`, `globalThis.Bun.spawn = …`).
        for(const { keys, via } of this.globalWrites) {
            if(via === undefined || this.declaredCount(via) === 0) {
                for(const key of keys) {
                    this.replaced.add(key);
                }
            }
        }
    }

    /**
     * The first pass: pair the brackets, note each `const`, `let`, `var`, `class`, `function` and
     * `import` that is not a property, each parenthesised list a `{` or a `=>` follows, and the bare
     * parameter of an arrow (`x => …`). One plain loop over the tokens: it is the reader's hot path.
     */
    private brackets(): void {
        let index = -1;
        for(const token of this.tokens) {
            index++;
            if(token.kind === 'name') {
                this.statementWord(index, token.text);
            } else if(token.kind === 'punct') {
                this.punctuator(index, token.text);
            }
        }
    }

    /** A `const`, `let`, `var`, `class`, `function` or `import` that is not a property: read once the brackets are known. */
    private statementWord(index: number, text: string): void {
        if((DECLARING.has(text) || text === 'import') && !this.isCode(index - 1, '.') && !this.isCode(index - 1, '?.')) {
            this.starts.push({ index, word: text, scope: this.stack.at(-1) ?? -1 });
        } else if(text === 'export' && this.isCode(index + 1, '{')) {
            this.exportLists.push(index + 1);
        }
    }

    /** A punctuator of the first pass: an arrow or a block after a parenthesised list, a destructuring assignment, and the brackets. */
    private punctuator(index: number, text: string): void {
        if((text === '{' || text === '=>') && this.closed.at === index - 1) {
            this.lists.push(this.closed.open);
        } else if(text === '=>' && this.tokens[index - 1]?.kind === 'name') {
            this.declarations.push(index - 1);
        } else if(text === '=') {
            this.assignment(index);
        }
        if(text in OPENERS) {
            this.stack.push(index);
            return;
        }
        const open = CLOSERS.has(text) ? this.stack.at(-1) : undefined;
        if(open !== undefined && OPENERS[this.tokens[open].text] === text) {
            this.stack.pop();
            this.closes.set(open, index);
            if(text === ')') {
                this.closed = { at: index, open };
            } else {
                this.closedGroup = { at: index, open };
            }
        }
    }

    /** An `=` at `index`: right after a `}` or `]` (not `==`, not a member `x[k] =`), the end of a destructuring assignment's pattern. */
    private assignment(index: number): void {
        if(this.closedGroup.at === index - 1 && !this.isCode(index + 1, '=') && !this.isMemberAccess(this.closedGroup.open)) {
            this.assigned.push(this.closedGroup.open);
        }
    }

    /** Whether the `[` at `open` reads a member (`x[k]`, `f()[k]`, `a[0][k]`) rather than opening an array pattern. */
    private isMemberAccess(open: number): boolean {
        const before = this.tokens[open - 1] as Token | undefined;
        return this.isCode(open, '[') && before !== undefined && (before.kind === 'name' || before.kind === 'string' || this.isCode(open - 1, ')') || this.isCode(open - 1, ']') || this.isCode(open - 1, '?.'));
    }

    /** The second pass: the call sites of the `relevant` names that are not properties, and their assignments (which rebind them as a declaration does). */
    private callSites(relevant: ReadonlySet<string>): void {
        // The declarations of the first pass: an assignment of a global launcher's name that is not one of them writes the global.
        const declaredNames = new Set(this.declarations);
        let index = -1;
        for(const token of this.tokens) {
            index++;
            if(token.kind === 'name' && relevant.has(token.text) && !this.isCode(index - 1, '.') && !this.isCode(index - 1, '?.')) {
                if(this.assignedAt(index + 1) || this.isCode(index - 1, '++') || this.isCode(index - 1, '--') || this.isCode(index + 1, '++') || this.isCode(index + 1, '--')) {
                    this.nameWrite(index, token.text, declaredNames);
                }
                this.memberWrite(index, token.text);
                this.site(index, token.text, this.isCode(index - 1, 'new'));
                if(token.text !== 'process' && token.text !== 'URL') {
                    this.uses.push(index);
                }
            }
        }
    }

    /**
     * An assignment or an update of the name `name` at `index`, which rebinds it as a declaration does; of a global
     * launcher's name (`Worker = …`) that no declaration of the first pass (`declaredNames`) made, a write of the global.
     */
    private nameWrite(index: number, name: string, declaredNames: ReadonlySet<number>): void {
        this.declarations.push(index);
        const keys = GLOBAL_LAUNCHER_KEYS.get(name);
        if(keys !== undefined && !declaredNames.has(index)) {
            this.globalWrites.push({ keys });
        }
    }

    /**
     * Whether an assignment operator starts at `index`: `=` (not `==`), or a compound one
     * (`+=`, `||=`, `??=`, `>>>=`, …), which the tokens hold as single punctuators before an `=`.
     */
    private assignedAt(index: number): boolean {
        let operator = '';
        for(let at = index; at < index + 4; at++) {
            if(this.isCode(at, '=')) {
                return operator === '' ? !this.isCode(at + 1, '=') : COMPOUND_OPERATORS.has(operator);
            }
            const token = this.tokens[at] as Token | undefined;
            if(token?.kind !== 'punct') {
                return false;
            }
            operator += token.text;
        }
        return false;
    }

    /** For each declared name, the distinct tokens that declare it. */
    private countDeclarations(): void {
        for(const index of this.declarations) {
            const name = this.tokens[index].text;
            let at = this.declared.get(name);
            if(at === undefined) {
                at = new Set();
                this.declared.set(name, at);
            }
            at.add(index);
        }
    }

    private declaredCount(name: string): number {
        return this.declared.get(name)?.size ?? 0;
    }

    /** Whether a `require` binding or `require.resolve` of the file is the plain one: no `require` of it is unknown, and none is declared. */
    private requireTrusted(): boolean {
        return this.requireKnown && this.declaredCount('require') === 0;
    }

    /** Whether the token at `index` is the code token `text`. */
    private isCode(index: number, text: string): boolean {
        const token = this.tokens[index] as Token | undefined;
        return token !== undefined && token.kind !== 'string' && token.kind !== 'template' && token.text === text;
    }

    private nameAt(index: number): string | undefined {
        const token = this.tokens[index] as Token | undefined;
        return token?.kind === 'name' ? token.text : undefined;
    }

    /** The value of a string literal, or of a template without substitutions or escapes, at `index`. */
    private literalAt(index: number): string | undefined {
        const token = this.tokens[index] as Token | undefined;
        if(token?.kind === 'string') {
            return token.value;
        }
        const plainTemplate = token?.kind === 'template' && token.text.length > 1 && token.text.startsWith('`') && token.text.endsWith('`') && !token.text.includes('\\');
        return plainTemplate ? token.text.slice(1, -1) : undefined;
    }

    /** Record a write of a member of the name `local` at `index` (`globalThis.Worker = …`, `cp.fork ||= …`), or of a literal `require()` (`require("m").fork = …`). */
    private memberWrite(index: number, local: string): void {
        const module = local === 'require' && this.isCode(index + 1, '(') && this.isCode(index + 3, ')') ? this.literalAt(index + 2) : undefined;
        const dot = module === undefined ? index + 1 : index + 4;
        const member = this.isCode(dot, '.') ? this.nameAt(dot + 1) : undefined;
        if(member !== undefined && this.assignedAt(dot + 2)) {
            this.writes.push(module === undefined ? { local, member } : { module, member });
        }
        if(WRITTEN_GLOBALS.has(local) && member === 'Bun') {
            this.globalBunWrite(local, dot + 2);
        }
    }

    /** `globalThis.Bun = …` (through the global object `via`, with `after` the index after `Bun`) replaces every launcher of `Bun`; `globalThis.Bun.spawn = …` that one. */
    private globalBunWrite(via: string, after: number): void {
        const launcher = this.isCode(after, '.') ? this.nameAt(after + 1) : undefined;
        if(this.assignedAt(after)) {
            this.globalWrites.push({ keys: BUN_LAUNCHER_KEYS, via });
        } else if(launcher !== undefined && this.assignedAt(after + 2)) {
            this.globalWrites.push({ keys: [launcherKey({ module: 'bun', name: launcher })], via });
        }
    }

    /** Record the call site whose callee starts with the name `local` at `index`, if it has one of the shapes of {@link CallSite}; the call may be optional (`?.(`). */
    private site(index: number, local: string, isNew: boolean): void {
        let next = index + 1;
        let module: string | undefined;
        let member: string | undefined;
        const required = local === 'require' && this.isCode(next, '(') && this.isCode(next + 2, ')') ? this.literalAt(next + 1) : undefined;
        if(required !== undefined && this.isCode(next + 3, '.') && this.nameAt(next + 4) !== undefined) {
            module = required;
            member = this.nameAt(next + 4);
            next += 5;
        } else if((this.isCode(next, '.') || this.isCode(next, '?.')) && this.nameAt(next + 1) !== undefined) {
            member = this.nameAt(next + 1);
            next += 2;
        }
        if(this.isCode(next, '?.')) {
            next++;
        }
        // A template after the callee is a tagged call, as Bun's shell is called (`$\`…\``).
        if(this.isCode(next, '(') || this.tokens[next]?.kind === 'template') {
            this.sites.push(module === undefined ? { local, member, isNew, open: next } : { module, member, isNew, open: next });
        }
    }

    /**
     * Declare the names a pattern or a parameter list between the brackets at `open` and its closer binds
     * (a name before `:` is a key). Every parenthesised list that a block or `=>` follows is read so,
     * unless it is the head of `if`, `while`, `for`, `switch` or `with`: the parameters of every function,
     * method, arrow and `catch` clause. Anything else so shaped is read as parameters too: a misread can
     * only take a hand-off away. A default value (`worker = new Worker("./w.js")`, at any depth of a
     * destructuring pattern) binds nothing: it is passed over here, and its calls are read as any others.
     */
    private declarePattern(open: number): void {
        const close = this.closes.get(open) ?? open;
        let index = open + 1;
        while(index < close) {
            if(this.isCode(index, '=')) {
                index = this.defaultEnd(index);
                continue;
            }
            if(this.tokens[index].kind === 'name' && !this.isCode(index + 1, ':') && !this.isCode(index - 1, '.')) {
                this.declarations.push(index);
            }
            index++;
        }
    }

    /**
     * The end of the default value whose `=` is at `at`: the next `,` of its group, or the group's closer
     * (nested groups passed over). The pattern's own closer bounds the walk.
     */
    private defaultEnd(at: number): number {
        let index = at + 1;
        while(!this.isCode(index, ',') && !this.endsGroup(index)) {
            index = this.after(index);
        }
        return index;
    }

    /**
     * `const|let|var` with every declarator of its list, and `class|function` with its name (and a function's
     * parameters); a `const` declarator of a plain name is noted with `scope`, the innermost bracket open around it.
     */
    private declaration(index: number, word: string, scope: number): void {
        if(word === 'const' || word === 'let' || word === 'var') {
            this.declarators(index + 1, word === 'const' ? scope : undefined);
            return;
        }
        let next = index + 1;
        if(word === 'function' && this.isCode(next, '*')) {
            next++;
        }
        const name = this.nameAt(next);
        if(name !== undefined) {
            this.declarations.push(next);
            next++;
        }
        if(word === 'function' && this.isCode(next, '(')) {
            this.declarePattern(next);
        }
    }

    /** Every declarator of a `const|let|var` list whose first starts at `first`; each plain name of a `const` list (`constScope` given) is noted with it. */
    private declarators(first: number, constScope: number | undefined): void {
        for(let at: number | undefined = first; at !== undefined; at = this.nextDeclarator(at)) {
            const name = this.nameAt(at);
            if(name !== undefined) {
                this.declarations.push(at);
                if(constScope !== undefined) {
                    this.constants.set(at, constScope);
                }
                this.requireBinding(name, at + 1);
            } else if(this.isCode(at, '{') || this.isCode(at, '[')) {
                this.declarePattern(at);
                this.requirePattern(at);
            }
        }
    }

    /**
     * The index after the next `,` of a declaration list whose declarator starts at `at`, passing over
     * bracketed groups; undefined at the list's end: a `;`, or a closer of the group the list is in
     * (`for (let i = 0, n = 1; …)`, `for (const x of xs)`).
     */
    private nextDeclarator(at: number): number | undefined {
        for(let index = at; index < this.tokens.length; index = this.after(index)) {
            if(this.isCode(index, ',')) {
                return index + 1;
            }
            if(this.isCode(index, ';') || this.endsGroup(index)) {
                return undefined;
            }
        }
        return undefined;
    }

    /** The index after the token at `index`, or after the group it opens. */
    private after(index: number): number {
        return (this.tokens[index].kind === 'punct' ? this.closes.get(index) ?? index : index) + 1;
    }

    /** Whether the token at `index` is a closing bracket (of a group opened before the walk that reached it). */
    private endsGroup(index: number): boolean {
        const token = this.tokens[index];
        return token.kind === 'punct' && CLOSERS.has(token.text);
    }

    /** The literal module of `= require("m")` starting at `index`, and the index after its `)`. */
    private requireAt(index: number): { readonly module: string, readonly end: number } | undefined {
        const module = this.isCode(index, '=') && this.isCode(index + 1, 'require') && this.isCode(index + 2, '(') ? this.literalAt(index + 3) : undefined;
        return module !== undefined && this.isCode(index + 4, ')') ? { module, end: index + 5 } : undefined;
    }

    /** Whether a declarator's initialiser ends at `index`: the end of the tokens, a `,`, a `;` or a closer. */
    private endsInitialiser(index: number): boolean {
        return index >= this.tokens.length || this.isCode(index, ',') || this.isCode(index, ';') || this.endsGroup(index);
    }

    /** `const cp = require("m")` and `const s = require("m").s`, each the whole of its initialiser (`require("m") || x` binds nothing). */
    private requireBinding(local: string, index: number): void {
        const required = this.requireAt(index);
        if(required === undefined) {
            return;
        }
        const member = this.isCode(required.end, '.') ? this.nameAt(required.end + 1) : undefined;
        if(member === undefined && this.endsInitialiser(required.end)) {
            this.bind(local, { module: required.module, imported: '*', viaRequire: true });
        } else if(member !== undefined && this.endsInitialiser(required.end + 2)) {
            this.bind(local, { module: required.module, imported: member, viaRequire: true });
        }
    }

    /** Record a binding to a module that starts workers or children, builds paths, or is `process`; a binding to any other module names nothing the reader follows. */
    private bind(local: string, binding: Binding): void {
        if(LAUNCHER_MODULES.has(binding.module) || PATH_MODULES.has(binding.module) || PROCESS_MODULES.has(binding.module)) {
            this.bindings.set(local, binding);
        }
    }

    /** `const { spawn, fork: f } = require("m")`: each top-level entry. */
    private requirePattern(open: number): void {
        const close = this.closes.get(open);
        const required = close === undefined || !this.isCode(open, '{') ? undefined : this.requireAt(close + 1);
        if(required === undefined || !this.endsInitialiser(required.end)) {
            return;
        }
        for(let index = open + 1; index < close!; index = (this.closes.get(index) ?? index) + 1) {
            const key = this.nameAt(index);
            if(key !== undefined && (this.isCode(index - 1, '{') || this.isCode(index - 1, ','))) {
                const local = this.isCode(index + 1, ':') ? this.nameAt(index + 2) : key;
                if(local !== undefined) {
                    this.bind(local, { module: required.module, imported: key, viaRequire: true });
                }
            }
        }
    }

    /** An import statement (not `import(` or `import.meta`): its local names and what they are bound to. */
    private importStatement(index: number): void {
        if(this.isCode(index + 1, '(') || this.isCode(index + 1, '.')) {
            return;
        }
        const locals: ImportLocal[] = [];
        let next = index + 1;
        const defaultName = this.nameAt(next);
        if(defaultName !== undefined && defaultName !== 'from') {
            locals.push({ local: defaultName, imported: 'default', at: next });
            next += this.isCode(next + 1, ',') ? 2 : 1;
        }
        if(this.isCode(next, '*') && this.isCode(next + 1, 'as') && this.nameAt(next + 2) !== undefined) {
            locals.push({ local: this.nameAt(next + 2)!, imported: '*', at: next + 2 });
            next += 3;
        } else if(this.isCode(next, '{')) {
            next = this.importSpecifiers(next, locals);
        }
        const module = this.isCode(next, 'from') ? this.literalAt(next + 1) : undefined;
        for(const { local, imported, at } of locals) {
            this.declarations.push(at);
            if(module !== undefined) {
                this.bind(local, { module, imported, viaRequire: false });
            }
        }
    }

    /** The entries of the `{ … }` at `open` of an import statement (`a`, `a as b`, `"a" as b`), added to `locals`; returns the index after its `}`. */
    private importSpecifiers(open: number, locals: ImportLocal[]): number {
        const close = this.closes.get(open) ?? open;
        for(let entry = open + 1; entry < close; entry++) {
            const imported = this.nameAt(entry) ?? this.literalAt(entry);
            const at = this.isCode(entry + 1, 'as') ? entry + 2 : entry;
            const local = this.nameAt(at);
            if(imported !== undefined && local !== undefined && (this.isCode(entry - 1, '{') || this.isCode(entry - 1, ','))) {
                locals.push({ local, imported, at });
                this.listed.add(entry);
            }
        }
        return close + 1;
    }

    /** What `module`'s export `name` starts: a worker (with `new`) or a child process (called). */
    private static launcher(module: string, name: string | undefined, isNew: boolean): LaunchKind | undefined {
        if(isNew) {
            return (WORKER_MODULES.has(module) || module === GLOBAL_MODULE) && name === 'Worker' ? 'worker' : undefined;
        }
        if(CHILD_MODULES.has(module)) {
            if(name === 'fork') {
                return 'fork';
            }
            if(SHELL_COMMANDS.has(name ?? '')) {
                return 'shell';
            }
            return CHILD_COMMANDS.has(name ?? '') ? 'command' : undefined;
        }
        if(module !== 'bun') {
            return undefined;
        }
        if(name === BUN_SHELL) {
            return 'shell';
        }
        return BUN_SPAWNS.has(name ?? '') ? 'bun-spawn' : undefined;
    }

    /** What a call site starts, if anything (see the class comment for when a name is the launcher it is bound to); nothing through a launcher a member write replaced. */
    private launches(site: CallSite): LaunchKind | undefined {
        const named = this.exportOf(site, SITE_GLOBALS);
        const kind = named === undefined ? undefined : HandOffReader.launcher(named.module, named.name, site.isNew);
        return kind === undefined || this.replaced.has(launcherKey(named!)) ? undefined : kind;
    }

    /**
     * The export a callee names: a member of a literal `require()` (when the file's `require` is
     * the plain one), an undeclared global (`Worker`, a `Worker` of one of `globals`, a member of
     * `Bun`), or, through a name the file declares once, what it is bound to (the export itself,
     * or a member of the whole module).
     */
    private exportOf(callee: Callee, globals: ReadonlySet<string>): NamedExport | undefined {
        if(callee.module !== undefined) {
            return this.requireTrusted() ? { module: callee.module, name: callee.member } : undefined;
        }
        const local = callee.local!;
        const declarations = this.declaredCount(local);
        if(declarations === 0) {
            return HandOffReader.globalExport(local, callee.member, globals);
        }
        const binding = declarations === 1 ? this.bindings.get(local) : undefined;
        if(binding === undefined || (binding.viaRequire && !this.requireTrusted())) {
            return undefined;
        }
        if(callee.member === undefined) {
            return { module: binding.module, name: binding.imported };
        }
        return binding.imported === '*' || binding.imported === 'default' ? { module: binding.module, name: callee.member } : undefined;
    }

    /** What an undeclared global names: the global `Worker` (also as a member of one of `globals`), or a member of `Bun`. */
    private static globalExport(local: string, member: string | undefined, globals: ReadonlySet<string>): NamedExport | undefined {
        if((local === 'Worker' && member === undefined) || (globals.has(local) && member === 'Worker')) {
            return { module: GLOBAL_MODULE, name: 'Worker' };
        }
        return local === 'Bun' ? { module: 'bun', name: member } : undefined;
    }

    /**
     * Read the slot that names the code a launch at the `(` at `open` runs (see the class comment). A launch that
     * gives no hand-off is {@link unreadable}, unless it is a command written as a bare name (`git`, `echo`), which
     * runs no file of the project: a worker without a path it can read (or with `eval`), a `fork` of one, a command
     * that runs bun or node without a script it can read, a command it cannot read, or one that may run through a shell.
     */
    private readLaunch(kind: LaunchKind, open: number): void {
        const before = this.handOffs.length;
        if(this.launchOf(kind, open) && this.handOffs.length === before) {
            this.unreadable = true;
        }
    }

    /** {@link readLaunch}'s reading: false only for a command written as a bare name. */
    private launchOf(kind: LaunchKind, open: number): boolean {
        const args = this.split(open)?.map(arg => this.unwrap(arg));
        const first = args?.[0];
        if(first === undefined) {
            return true;
        }
        switch(kind) {
            case 'worker': {
                // A worker with `eval` runs its first argument as code, not as a file.
                const options = { options: args![1] };
                if(this.flagOff(options, 'eval')) {
                    this.entry(first, PROJECT_DIRECTORY);
                    // Its `preload` files run in the worker too, and are not read: the launch runs more than the scan knows.
                    this.unreadable ||= !this.flagOff(options, 'preload');
                }
                return true;
            }
            case 'fork': {
                const options = this.childOptions(args!);
                this.entry(first, this.optionsCwd(options));
                // Its `execArgv` is node's command line before the script (`['-r', './setup.js']`), which is not read.
                this.unreadable ||= !this.flagOff(options, 'execArgv');
                return true;
            }
            case 'command': {
                // Through a shell, the command is a command line, not the path of what runs.
                const options = this.childOptions(args!);
                return !this.flagOff(options, 'shell') || this.command([first, ...this.arrayItems(args![1]) ?? []], this.optionsCwd(options));
            }
            case 'bun-spawn': {
                return this.bunSpawn(first, args![1]);
            }
            case 'shell': {
                // A command line: what runs is the shell's reading of it.
                return true;
            }
        }
    }

    /** `Bun.spawn([command, …], options?)` and `Bun.spawn({ cmd: [command, …], … })`; true unless the command is a bare name ({@link command}). */
    private bunSpawn(first: Range, options: Range | undefined): boolean {
        const items = this.arrayItems(first);
        if(items !== undefined) {
            return this.command(items, this.optionsCwd({ options }));
        }
        const cmd = this.isGroup(first, '{') ? this.property(first.start, 'cmd')?.value : undefined;
        const cmdItems = cmd === undefined ? undefined : this.arrayItems(cmd);
        return cmdItems === undefined || this.command(cmdItems, this.objectCwd(first.start));
    }

    /**
     * The top-level entries between the opening bracket at `open` and its closer (arguments, elements or
     * properties), passing over nested groups; undefined when it has no closer, or holds a hole (an
     * empty entry before the last, as in `[a, , b]`): what follows a hole is not where it seems.
     */
    private split(open: number): Range[] | undefined {
        const close = this.closes.get(open);
        if(close === undefined) {
            return undefined;
        }
        const entries: Range[] = [];
        let start = open + 1;
        for(let index = start; index < close; index = this.after(index)) {
            if(this.isCode(index, ',')) {
                if(index === start) {
                    return undefined;
                }
                entries.push({ start, end: index });
                start = index + 1;
            }
        }
        if(close > start) {
            entries.push({ start, end: close });
        }
        return entries;
    }

    /**
     * The original expression inside the instrumentation around `range`, as Stryker's
     * instrumentation writes it in a mutated file (`stryMutAct_…("1") ? mutated :
     * (stryCov_…("1"), original)`, nested for several mutants, and the counter's group on
     * its own where bun's transpiler moved the switch outward, as it does for
     * `require.resolve`), or `range` itself when it is none: a hand-off in a mutated file
     * reads as in the source. Only the helpers of the file's real header ({@link suffix}),
     * called with string literals, are looked through.
     */
    private unwrap(range: Range): Range {
        let current = range;
        for(let original = this.originalOf(current); original !== undefined; original = this.originalOf(current)) {
            current = original;
        }
        return current;
    }

    /** One layer of instrumentation that is the whole of `range`: a switch's original branch, or a counter's original. */
    private originalOf(range: Range): Range | undefined {
        return this.switchOriginal(range) ?? this.coveredOriginal(range);
    }

    /** The branch after the `:` of the one mutant switch that is the whole of `range`, if it is one (see {@link unwrap}). */
    private switchOriginal(range: Range): Range | undefined {
        const { start, end } = range;
        if(!this.isHelperCall(start, SWITCH_HELPER)) {
            return undefined;
        }
        const test = this.closes.get(start + 1)!;
        if(!this.isCode(test + 1, '?')) {
            return undefined;
        }
        // A conditional in the mutated branch pairs its own `?` and `:` first; `??` is no conditional.
        let depth = 0;
        for(let index = test + 2; index < end; index = this.after(index)) {
            if(this.isCode(index, '?') && this.isCode(index + 1, '?')) {
                index++;
            } else if(this.isCode(index, '?')) {
                depth++;
            } else if(this.isCode(index, ':') && depth > 0) {
                depth--;
            } else if(this.isCode(index, ':')) {
                return index + 1 < end ? { start: index + 1, end } : undefined;
            }
        }
        return undefined;
    }

    /** `(stryCov_…("1", …), original)` as the whole of `range`: the original. */
    private coveredOriginal(range: Range): Range | undefined {
        const { start, end } = range;
        if(!this.isCode(start, '(') || this.closes.get(start) !== end - 1 || !this.isHelperCall(start + 1, COVER_HELPER)) {
            return undefined;
        }
        const cover = this.closes.get(start + 2)!;
        return this.isCode(cover + 1, ',') && cover + 2 < end - 1 ? { start: cover + 2, end: end - 1 } : undefined;
    }

    /** Whether a call of the instrumentation helper `helper` of the file's real header starts at `index`, with string literals as its arguments (exactly one for the switch). */
    private isHelperCall(index: number, helper: string): boolean {
        if(this.suffix === undefined || this.nameAt(index) !== `${helper}${this.suffix}` || !this.isCode(index + 1, '(')) {
            return false;
        }
        const args = this.split(index + 1) ?? [];
        const literals = args.length > 0 && args.every(arg => arg.end - arg.start === 1 && this.tokens[arg.start].kind === 'string');
        return literals && (helper !== SWITCH_HELPER || args.length === 1);
    }

    /** Whether `range` is exactly one group opened by `opener` (an array or an object literal). */
    private isGroup(range: Range | undefined, opener: '[' | '{'): boolean {
        return range !== undefined && this.isCode(range.start, opener) && this.closes.get(range.start) === range.end - 1;
    }

    /** The elements of an array literal (each unwrapped), or undefined when `range` is not one. */
    private arrayItems(range: Range | undefined): Range[] | undefined {
        const array = range === undefined ? undefined : this.unwrap(range);
        return this.isGroup(array, '[') ? this.split(array!.start)?.map(item => this.unwrap(item)) : undefined;
    }

    /** Whether `range` starts a function expression (an arrow, `function`, `async`): a callback, not options. */
    private isFunction(range: Range): boolean {
        const { start } = range;
        if(this.isCode(start, 'function') || this.isCode(start, 'async') || this.isCode(start + 1, '=>')) {
            return true;
        }
        return this.isCode(start, '(') && this.isCode((this.closes.get(start) ?? start) + 1, '=>');
    }

    /**
     * The property `key` of the object literal at `open`: its value (unwrapped), or no value
     * when it has no such property; undefined when that cannot be told: a second one, or one
     * that a spread, a computed key, a getter, a setter, a method or a shorthand could supply.
     */
    private property(open: number, key: string): { readonly value?: Range } | undefined {
        const properties = this.split(open);
        if(properties === undefined) {
            return undefined;
        }
        let found: Range | undefined;
        for(const property of properties) {
            const shape = this.propertyShape(property);
            if(shape.key === undefined || shape.key === key) {
                if(found !== undefined || shape.value === undefined) {
                    return undefined;
                }
                found = this.unwrap(shape.value);
            }
        }
        return { value: found };
    }

    /** A property's key (none for a spread or a computed key, which could be any) and, for `key: value` only, its value. */
    private propertyShape(property: Range): { readonly key?: string, readonly value?: Range } {
        const { start, end } = property;
        const key = this.keyAt(start);
        if(key !== undefined && this.isCode(start + 1, ':')) {
            return { key, value: { start: start + 2, end } };
        }
        // `get k()`, `set k(v)`, `async k()`, `async *k()`, `*k()`: the key follows the word or the `*`.
        let at = start;
        if(ACCESSOR_WORDS.has(key ?? '') && start + 1 < end && !this.isCode(start + 1, '(')) {
            at++;
        }
        if(this.isCode(at, '*')) {
            at++;
        }
        return this.isCode(at, '...') || this.isCode(at, '[') ? {} : { key: this.keyAt(at) };
    }

    /** A property key: a name, a string or a number. */
    private keyAt(index: number): string | undefined {
        const token = this.tokens[index] as Token | undefined;
        return this.nameAt(index) ?? this.literalAt(index) ?? (token?.kind === 'number' ? token.text : undefined);
    }

    /**
     * The options of `fork(script, args?, options?)` or `spawn(command, args?, options?)`: the
     * argument after an array literal of arguments, or the second argument when that is no
     * array and is an object literal or a callback (no options for none); undefined when a
     * second argument that is neither may be either, so they cannot be read.
     */
    private childOptions(args: readonly Range[]): OptionsSlot {
        const second = args[1] as Range | undefined;
        if(this.isGroup(second, '[')) {
            return { options: args[2] };
        }
        return second === undefined || this.isGroup(second, '{') || this.isFunction(second) ? { options: second } : undefined;
    }

    /** The `cwd` an options argument gives: the project directory without options (or with a callback in their place), else see {@link objectCwd}; undefined when it cannot be told. */
    private optionsCwd(slot: OptionsSlot): string | undefined {
        const options = slot?.options;
        if(slot === undefined) {
            return undefined;
        }
        if(options === undefined || this.isFunction(options)) {
            return PROJECT_DIRECTORY;
        }
        return this.isGroup(options, '{') ? this.objectCwd(options.start) : undefined;
    }

    /**
     * Whether options leave the flag `key` off: there are none, a callback stands in their
     * place, or they are an object literal whose `key` is absent or literally `false`.
     */
    private flagOff(slot: OptionsSlot, key: string): boolean {
        const options = slot?.options;
        if(slot === undefined) {
            return false;
        }
        if(options === undefined || this.isFunction(options)) {
            return true;
        }
        if(!this.isGroup(options, '{')) {
            return false;
        }
        const found = this.property(options.start, key);
        const value = found?.value;
        return found !== undefined && (value === undefined || (value.end - value.start === 1 && this.isCode(value.start, 'false')));
    }

    /**
     * The `cwd` of the options object literal at `open`: its literal value, the project
     * directory when it has no `cwd` property, and undefined when the value is not a literal
     * or cannot be told ({@link property}).
     */
    private objectCwd(open: number): string | undefined {
        const found = this.property(open, 'cwd');
        if(found === undefined) {
            return undefined;
        }
        return found.value === undefined ? PROJECT_DIRECTORY : this.literalIn(found.value);
    }

    /**
     * The hand-off of a command and its argument list: the script that bun or node
     * runs (after {@link PLAIN_FLAGS} and, for bun, one `run`), or the command itself
     * when it is a path. See the class comment. False when the command is written as a
     * bare name (a literal without a `/`, such as `git`): it runs no file of the project.
     */
    private command(items: readonly Range[], cwd: string | undefined): boolean {
        const [command, ...rest] = items as [Range | undefined, ...Range[]];
        if(command === undefined) {
            return true;
        }
        const runtime = this.runtimeAt(command);
        if(runtime === undefined) {
            const entry = this.pathExpression(command);
            if(entry !== undefined && (entry.how !== 'path' || entry.specifier.includes('/'))) {
                this.record(entry, cwd, 'system');
            }
            return this.literalThrough(command)?.includes('/') !== false;
        }
        const found = this.scriptOf(rest, runtime);
        if(found !== undefined) {
            // Node resolves its script as its main entry, bun as an entry point.
            this.entry(found.script, cwd, runtime, found.packageScript === true);
        }
        return true;
    }

    /**
     * The script among the arguments of bun or node: the first after the
     * {@link PLAIN_FLAGS} and, for bun, one `run`; none after any other flag, or when
     * it is a bare word (a subcommand such as `test`, `x`, `build` or `install`, or a
     * package.json script). Each argument is read through a `const` ({@link literalThrough}),
     * so a constant holding `run`, a flag or a script's name reads as that literal inline.
     */
    private scriptOf(args: readonly Range[], runtime: 'bun' | 'node'): { readonly script: Range, readonly packageScript?: true } | undefined {
        let mayRun = runtime === 'bun';
        let afterRun = false;
        for(const arg of args) {
            const literal = this.literalThrough(arg);
            if(literal === 'run' && mayRun) {
                mayRun = false;
                afterRun = true;
            } else if(literal?.startsWith('-') !== true) {
                return literal === undefined ? { script: arg } : HandOffReader.scriptWord(arg, literal, runtime, afterRun);
            } else if(!PLAIN_FLAGS.has(literal)) {
                return undefined;
            }
        }
        return undefined;
    }

    /**
     * The script slot `arg` of bun or node, written as the literal `word`. Node takes any word for the path of its
     * main entry (`node cli` runs `./cli.js`), but `inspect`, its debugger. Bun takes a path as it is: one with a `.`
     * or a `/` (after `run`, only `./`, `../` or an absolute path). Any other word is a subcommand of bun (`test`,
     * `x`, `build`), which runs no file, or else a package.json script of that name, which bun runs before a file of
     * that name (measured on bun 1.4.5, with `run` or without): the hand-off is then marked
     * {@link HandOff.packageScript}, for the scan to look at the package.json.
     */
    private static scriptWord(arg: Range, word: string, runtime: 'bun' | 'node', afterRun: boolean): { readonly script: Range, readonly packageScript?: true } | undefined {
        if(runtime === 'node') {
            return word === 'inspect' ? undefined : { script: arg };
        }
        if(afterRun ? /^\.\.?\//.test(word) || path.isAbsolute(word) : /[./]/.test(word)) {
            return { script: arg };
        }
        return !afterRun && BUN_SUBCOMMANDS.has(word) ? undefined : { script: arg, packageScript: true };
    }

    /**
     * Whether the command at `range` (or the initialiser of the `const` it names, see {@link constantAt}) runs bun
     * (`process.execPath`, `process.argv0`, `process.argv[0]`, `'bun'`) or node (`'node'`).
     */
    private runtimeAt(range: Range): 'bun' | 'node' | undefined {
        const expression = this.unwrap(range);
        const command = this.unwrap(this.constantAt(expression) ?? expression);
        const literal = this.literalIn(command);
        if(literal === 'bun' || literal === 'node') {
            return literal;
        }
        return this.runsBun(command) ? 'bun' : undefined;
    }

    /**
     * Whether `range` is the path of the running bun: `execPath`, `argv0` or `argv[0]` of the real `process` (the
     * global declared nowhere in the file, or a name bound once to the whole of `node:process`), or that export of
     * `node:process` bound once to a name (`import { execPath } from "node:process"`).
     */
    private runsBun(range: Range): boolean {
        const { property, after } = this.processProperty(range.start);
        if(after === range.end && RUNTIME_PATHS.has(property ?? '')) {
            return true;
        }
        const index = this.tokens[after + 1] as Token | undefined;
        return property === 'argv' && range.end === after + 3 && this.isCode(after, '[') && this.isCode(after + 2, ']') && index?.kind === 'number' && index.text === '0';
    }

    /**
     * The property of the real `process` that an expression at `start` reads, and the index after it: `execPath` of
     * `process.execPath` (the global, or a name bound to the whole of `node:process`), or of a name bound to that
     * export (`import { execPath } from "node:process"`); none for anything else.
     */
    private processProperty(start: number): { readonly property?: string, readonly after: number } {
        const exported = this.processBinding(start);
        if(exported !== undefined && !WHOLE_MODULE.has(exported.imported)) {
            return { property: exported.imported, after: start + 1 };
        }
        const isProcess = exported !== undefined || (this.isCode(start, 'process') && this.declaredCount('process') === 0);
        return isProcess && this.isCode(start + 1, '.') ? { property: this.nameAt(start + 2), after: start + 3 } : { after: start + 1 };
    }

    /** The binding of the name at `index` to `node:process` (or an export of it), when the name is declared once and a `require` binding of it can be trusted. */
    private processBinding(index: number): Binding | undefined {
        const local = this.nameAt(index);
        const binding = local === undefined || this.declaredCount(local) !== 1 ? undefined : this.bindings.get(local);
        return binding !== undefined && PROCESS_MODULES.has(binding.module) && (!binding.viaRequire || this.requireTrusted()) ? binding : undefined;
    }

    /**
     * Record the path expression that is the whole of `range`, if it is one, as the script that `runs` runs (see
     * {@link record}); `packageScript` when bun may run a package.json script of that name instead ({@link HandOff.packageScript}).
     */
    private entry(range: Range, cwd: string | undefined, runs: 'bun' | 'node' = 'bun', packageScript = false): void {
        const entry = this.pathExpression(range);
        if(entry !== undefined) {
            this.record(packageScript ? { ...entry, packageScript } : entry, cwd, runs);
        }
    }

    /**
     * The path form (see the class comment) that is the whole of `range` (unwrapped), if it is one; or, for a
     * name, the path form that is the whole of the initialiser of the `const` that binds it ({@link constantAt}).
     */
    private pathExpression(range: Range, throughName = true): HandOff | undefined {
        const expression = this.unwrap(range);
        const literal = this.literalIn(expression);
        if(literal !== undefined) {
            return { specifier: literal, how: 'path' };
        }
        const initialiser = throughName ? this.constantAt(expression) : undefined;
        if(initialiser !== undefined) {
            return this.pathExpression(initialiser, false);
        }
        return this.urlIn(expression) ?? this.resolveIn(expression) ?? this.joinIn(expression);
    }

    /**
     * The initialiser of the `const` that binds the name that is the whole of `range`: one `const a = …`, the only
     * declaration of the name anywhere in the file (a parameter, a second declarator, a destructuring target or an
     * import of it gives none), at the top level or in a block (`{ … }`) that holds `range`, so that the name read is
     * that constant. One step only: an initialiser that is itself a name is not looked through again.
     */
    private constantAt(range: Range): Range | undefined {
        const name = range.end - range.start === 1 ? this.nameAt(range.start) : undefined;
        const declared = name === undefined ? undefined : this.declared.get(name);
        const at = declared?.size === 1 ? [...declared][0] : undefined;
        const scope = at === undefined ? undefined : this.constants.get(at);
        const inScope = scope === -1 || (scope !== undefined && this.isCode(scope, '{') && scope < range.start && range.start < (this.closes.get(scope) ?? -1));
        if(!inScope || !this.isCode(at! + 1, '=')) {
            return undefined;
        }
        let end = at! + 2;
        while(!this.endsInitialiser(end)) {
            end = this.after(end);
        }
        return { start: at! + 2, end };
    }

    /** The literal that is the whole of `range` (unwrapped), if it is one. */
    private literalIn(range: Range): string | undefined {
        const expression = this.unwrap(range);
        return expression.end - expression.start === 1 ? this.literalAt(expression.start) : undefined;
    }

    /** {@link literalIn} of `range`, or of the initialiser of the `const` it names ({@link constantAt}): what a command line's grammar reads, so that a constant reads as its literal written inline. */
    private literalThrough(range: Range): string | undefined {
        const expression = this.unwrap(range);
        return this.literalIn(this.constantAt(expression) ?? expression);
    }

    /** `import . meta . <property>` at `index`. */
    private importMeta(index: number, property: string): boolean {
        return this.isCode(index, 'import') && this.isCode(index + 1, '.') && this.isCode(index + 2, 'meta') && this.isCode(index + 3, '.') && this.isCode(index + 4, property);
    }

    /** The arguments of the call whose `(` is at `open`, when its `)` is the last token of `range`. */
    private finalCall(open: number, range: Range): Range[] | undefined {
        return this.isCode(open, '(') && this.closes.get(open) === range.end - 1 ? this.split(open) : undefined;
    }

    /** `new URL("…", import.meta.url)`, with `.href` or `.pathname` or neither, as the whole of `range`; `URL` the global, declared nowhere in the file. */
    private urlIn(range: Range): HandOff | undefined {
        const { start } = range;
        const isUrl = this.isCode(start, 'new') && this.isCode(start + 1, 'URL') && this.isCode(start + 2, '(') && this.declaredCount('URL') === 0;
        const close = isUrl ? this.closes.get(start + 2) : undefined;
        const args = close !== undefined && this.urlEnds(close, range.end) ? this.split(start + 2) : undefined;
        const literal = args?.length === 2 && this.isMeta(args[1], 'url') ? this.literalIn(args[0]) : undefined;
        return literal === undefined ? undefined : { specifier: literal, how: 'url' };
    }

    /** Whether a URL whose `)` is at `close` ends at `end` (excluded), or reads its `.href` or `.pathname` there. */
    private urlEnds(close: number, end: number): boolean {
        const property = this.nameAt(close + 2);
        return end === close + 1 || (end === close + 3 && this.isCode(close + 1, '.') && (property === 'href' || property === 'pathname'));
    }

    /** Whether `range` is exactly `import.meta.<property>`. */
    private isMeta(range: Range, property: string): boolean {
        return range.end - range.start === 5 && this.importMeta(range.start, property);
    }

    /** `import.meta.resolve("…")`, or `require.resolve("…")` of a plain `require`, as the whole of `range`. */
    private resolveIn(range: Range): HandOff | undefined {
        const { start } = range;
        let resolver: { readonly how: 'import' | 'require', readonly at: number } | undefined;
        if(this.importMeta(start, 'resolve')) {
            resolver = { how: 'import', at: start + 5 };
        } else if(this.isCode(start, 'require') && this.isCode(start + 1, '.') && this.isCode(start + 2, 'resolve') && this.requireTrusted()) {
            resolver = { how: 'require', at: start + 3 };
        }
        const args = resolver === undefined ? undefined : this.finalCall(resolver.at, range);
        const literal = args?.length === 1 ? this.literalIn(args[0]) : undefined;
        return literal === undefined ? undefined : { specifier: literal, how: resolver!.how };
    }

    /**
     * `path.join(import.meta.dir, "a", …)` (or `resolve`, a bare `join`/`resolve`, `import.meta.dirname`,
     * `__dirname`) as the whole of `range`, with `path`, `join` or `resolve` bound to `node:path` (see
     * {@link pathBinding}).
     */
    private joinIn(range: Range): HandOff | undefined {
        const { name, method } = this.pathMethod(range.start);
        const args = name === 'join' || name === 'resolve' ? this.finalCall(method + 1, range) : undefined;
        const base = args?.[0];
        if(base === undefined || !this.isFileDirectory(base)) {
            return undefined;
        }
        const segments = args!.slice(1).map(segment => this.literalIn(segment));
        if(segments.length === 0 || segments.includes(undefined)) {
            return undefined;
        }
        // join keeps an absolute segment below the directory; resolve starts again from the last one.
        const parts = segments as string[];
        const lastAbsolute = name === 'resolve' ? parts.findLastIndex(segment => path.isAbsolute(segment)) : -1;
        const joined = lastAbsolute === -1 ? path.join('.', ...parts) : path.join(...parts.slice(lastAbsolute));
        return { specifier: joined, how: 'dir' };
    }

    /**
     * The function of `node:path` a callee starting at `start` names, and the index of its name:
     * `path.join` through the module itself (a default, namespace or whole `require` binding), a
     * bare `join` (or an alias of it) through the export.
     */
    private pathMethod(start: number): { readonly name: string | undefined, readonly method: number } {
        const binding = this.pathBinding(this.nameAt(start) ?? '');
        if(!this.isCode(start + 1, '.')) {
            return { name: binding?.imported, method: start };
        }
        const wholeModule = binding?.imported === '*' || binding?.imported === 'default';
        return { name: wholeModule ? this.nameAt(start + 2) : undefined, method: start + 2 };
    }

    /** What `local` is bound to when that is `node:path` (or an export of it), it is declared once, and a `require` binding of it can be trusted. */
    private pathBinding(local: string): Binding | undefined {
        const binding = this.declaredCount(local) === 1 ? this.bindings.get(local) : undefined;
        return binding !== undefined && PATH_MODULES.has(binding.module) && (!binding.viaRequire || this.requireTrusted()) ? binding : undefined;
    }

    /**
     * Whether `range` is exactly the file's directory: `import.meta.dir`, `import.meta.dirname` or
     * `__dirname` (which bun's transpiler, at the scan's options, declares itself as `var __dirname = ""`
     * in every file that uses it, so a declaration of it tells nothing).
     */
    private isFileDirectory(range: Range): boolean {
        return this.isMeta(range, 'dir') || this.isMeta(range, 'dirname') || (range.end - range.start === 1 && this.isCode(range.start, '__dirname'));
    }

    /**
     * Record a hand-off that `runs` runs: bun (resolved as its entry point), node ({@link HandOff.node}) or the system
     * (a command that is itself a path: {@link HandOff.asWritten}). A relative plain path needs the child's working
     * directory, and without one gives none, nor in a file that changes the working directory unless that directory
     * is an absolute `cwd`.
     */
    private record(found: HandOff, cwd: string | undefined, runs: 'bun' | 'node' | 'system'): void {
        let entry = found;
        if(runs === 'node') {
            entry = { ...found, node: true };
        } else if(runs === 'system') {
            entry = { ...found, asWritten: true };
        }
        if(entry.how !== 'path') {
            this.handOffs.push(entry);
        } else if(path.isAbsolute(entry.specifier)) {
            this.handOffs.push({ ...entry, cwd: PROJECT_DIRECTORY });
        } else if(cwd !== undefined && (!this.changesDirectory || path.isAbsolute(cwd))) {
            this.handOffs.push({ ...entry, cwd });
        }
    }
}

/** What the code of one file hands to a worker or a child process, and whether a launch it recognises has a script it cannot read. */
export interface Launches {
    readonly handOffs:   readonly HandOff[]
    readonly unreadable: boolean
}

/**
 * The launches of the code of `tokens` (see {@link HandOffReader}): the file paths it hands to a worker or a child
 * process, and whether it has an unreadable launch (one the reader recognises, but whose script it cannot read).
 *
 * @param requireKnown - False when some `require` of the file is not the plain one: no `require` binding then gives a hand-off
 */
export function readLaunches(tokens: readonly Token[], requireKnown = true): Launches {
    const reader = new HandOffReader(tokens, requireKnown);
    return { handOffs: reader.handOffs, unreadable: reader.unreadable };
}

/** The file paths that the code of `tokens` hands to a worker or a child process ({@link readLaunches}). */
export function readHandOffs(tokens: readonly Token[], requireKnown = true): readonly HandOff[] {
    return readLaunches(tokens, requireKnown).handOffs;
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
 * @param launches - Reads the launches of a file that has a word that can start a worker or a child process ({@link readLaunches} by default; the scan's own bounds its cost)
 */
export function analyseOutput(output: string, scanned: readonly ScannedImport[], launches: typeof readLaunches = readLaunches): CodeFacts {
    const records: LoadRecord[] = scanned.filter(entry => entry.kind === 'import-statement').map(entry => ({ kind: 'static', specifier: entry.path }));
    let calls: CallCollector;
    let tokens: Token[];
    try {
        tokens = tokenize(output);
        calls = new CallCollector(tokens);
    } catch (error) {
        return { records, unknown: `bun's output could not be read (${(error as Error).message})` };
    }
    const read = launchesOf(output, () => launches(tokens, !calls.requireAliased));
    const wordProblem = wordReason(output, calls);
    if(wordProblem !== undefined) {
        calls.flag(wordProblem);
    }
    if(!scannerAgrees(scanned, calls)) {
        calls.flag('bun\'s scanner and the scan read the file\'s import(), require() or require.resolve() calls differently');
    }
    // A file where some require is not the plain one (`function f(require) { return require("./x"); }`)
    // proves nothing with its literal require calls: they may call anything (see unprovenOf).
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
    // After the checks above: a path handed to a worker or a child process is never a reason ('bun', 'vm' as an argument).
    for(const handOff of read.handOffs) {
        records.push({ kind: 'handed', ...handOff });
    }
    return { records, unknown: calls.unknown, ...unprovenOf(calls), ...read.mark };
}

/**
 * The hand-offs of a file's launches ({@link analyseOutput}'s `launches`, when the output has a word that can start a
 * worker or a child process), and what they mark in its facts. Apart, so that a hand-off the reader cannot read is
 * only missed: it is never a reason. A reader that fails read none of the file's launches, so it counts as an
 * unreadable one, and as one whose launches it read none of ({@link CodeFacts.launchesUnread}).
 */
function launchesOf(output: string, read: () => Launches): { readonly handOffs: readonly HandOff[], readonly mark: Pick<CodeFacts, 'unreadableLaunch' | 'launchesUnread'> } {
    try {
        const { handOffs, unreadable } = mayHandOff(output) ? read() : { handOffs: [], unreadable: false };
        return { handOffs, mark: unreadable ? { unreadableLaunch: true } : {} };
    } catch{
        return { handOffs: [], mark: { unreadableLaunch: true, launchesUnread: true } };
    }
}

/**
 * {@link CodeFacts.unprovenCalls} of a file: the literal `require()` calls of a file where some `require` is not the
 * plain one, which give no record, kept apart for H's walk only, which must follow every load a worker or a child
 * may make.
 */
function unprovenOf(calls: CallCollector): Pick<CodeFacts, 'unprovenCalls'> {
    return calls.requireUnknown && calls.requires.length > 0 ? { unprovenCalls: [...calls.requires] } : {};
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

/** An edge of the dependency graph between two project-code files; a `handed` edge goes to a candidate that the file hands to a worker or a child process. */
interface Edge {
    readonly type:   'static' | 'named' | 'possible' | 'handed'
    readonly target: string
    /** A literal `import()` or a direct `require()` (its type is `named` or `possible`), which H's walk follows to a candidate. */
    readonly call?:  true
}

/** What the scan knows of one file. */
interface FileInfo {
    readonly edges:             readonly Edge[]
    readonly unknown:           string | undefined
    /** The file has a launch whose script the reader cannot read ({@link CodeFacts.unreadableLaunch}): it can start any file of H. */
    readonly unreadableLaunch?: true
    /** {@link CodeFacts.unprovenCalls}, unresolved: resolved only when H's walks reach the file ({@link ImportScan.walkEdges}). */
    readonly unprovenCalls?:    readonly string[]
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
/** H's walk: what a handed file imports statically runs where it runs, and what it hands on runs outside the test process too. */
const HANDED_EDGES: ReadonlySet<Edge['type']> = new Set(['static', 'handed']);
/** The attribution of H: every edge along which a root can load a file in the test process. */
const ATTRIBUTION_EDGES: ReadonlySet<Edge['type']> = new Set(['static', 'named', 'possible']);

/**
 * The most launcher entries the hand-off line may hold, all of H's files together (the
 * runner's MAX_LAUNCHERS in import-scan-runner.ts holds the same value; a unit test keeps
 * them equal). Past it, every file of H is credited to every test.
 */
export const MAX_LAUNCHERS = 100_000;

/**
 * A file of H as the helper prints it: its launchers as indices into the input's `tests`, ascending; absent for every
 * test. `every` (only beside launchers) says that every test may start it too.
 */
export interface PrintedHandedFile {
    readonly file:       string
    readonly ids:        readonly string[]
    readonly launchers?: readonly number[]
    readonly every?:     true
}

/** What the attribution found for one file of H: whether a root that is not a test file can start it, and the test files that can (by index). */
export interface Credit {
    readonly every:     boolean
    readonly launchers: ReadonlySet<number>
}

/** A file's credit with those of one more site that starts it. */
function withSite(credit: Credit | undefined, site: Credit): Credit {
    return credit === undefined ? site : { every: credit.every || site.every, launchers: new Set([...credit.launchers, ...site.launchers]) };
}

/**
 * A file of H as the helper prints it from its credit: its launchers, ascending, with `every` when a root that is
 * not a test file can start it too, so that publication credits both the launchers' tests and every test; no
 * launchers (every test) when none is known, or the file has no credit at all.
 */
export function printedCredit(file: string, ids: readonly string[], credit: Credit | undefined): PrintedHandedFile {
    if(credit === undefined || credit.launchers.size === 0) {
        return { file, ids };
    }
    const launchers = [...credit.launchers].toSorted((a, b) => a - b);
    return credit.every ? { file, ids, launchers, every: true } : { file, ids, launchers };
}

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

const isFile = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isFile() === true;

/** Whether `file` is a directory with a package.json. */
const isPackageDirectory = (file: string): boolean => statSync(file, { throwIfNoEntry: false })?.isDirectory() === true && statSync(path.join(file, 'package.json'), { throwIfNoEntry: false }) !== undefined;

/** The extensions node tries, in order, after the main entry's path as written, and for a directory's `index` (measured on node 26: not `.mjs`, `.cjs` or `.ts`). */
const NODE_MAIN_EXTENSIONS = ['.js', '.json', '.node'];

/** `base` with each of {@link NODE_MAIN_EXTENSIONS}, in order. */
const withNodeExtensions = (base: string): string[] => NODE_MAIN_EXTENSIONS.map(extension => `${base}${extension}`);

/** The file node runs for its main entry `spelling` before it looks at a directory: as written, else with {@link NODE_MAIN_EXTENSIONS}. */
const nodeFile = (spelling: string): string | undefined => [spelling, ...withNodeExtensions(spelling)].find(each => isFile(each));

/**
 * Whether the absolute path `spelling` of a hand-off names a directory with a package.json for the runtime that
 * receives it, which the scan does not read: bun runs its `module` before its `main`, Bun.resolveSync gives `main`
 * (measured on bun 1.4.5), and node takes `main`. Node looks at a directory only when no file of its main entry's
 * spellings exists ({@link nodeFile}); a command that is itself a path names no directory to run.
 */
function namesPackageDirectory(spelling: string, handOff: HandOff): boolean {
    if(handOff.asWritten === true || !isPackageDirectory(spelling)) {
        return false;
    }
    return handOff.node !== true || nodeFile(spelling) === undefined;
}

/**
 * The file that the receiving runtime runs for the absolute path `spelling` of a hand-off. Bun resolves its script
 * as an entry point (measured on bun 1.4.5 for a worker, fork and Bun.spawn: `./w.js` runs w.ts, w.tsx or w.mts
 * when no w.js exists, `.jsx` maps to `.tsx`, `.mjs` to `.mts`, `.cjs` to `.cts`, an extensionless path takes an
 * extension, a directory its index), as Bun.resolveSync of the absolute path does; a file that exists is itself,
 * and a path bun does not resolve is taken as written (a query, say). Node resolves its main entry (measured on
 * node 26): {@link nodeFile}, else a directory's `index` with {@link NODE_MAIN_EXTENSIONS}. A command that is itself
 * a path is run as written. See {@link namesPackageDirectory} for a directory with a package.json.
 */
function entryFile(spelling: string, handOff: HandOff): string | undefined {
    if(handOff.asWritten === true) {
        return spelling;
    }
    if(handOff.node === true) {
        return nodeFile(spelling) ?? withNodeExtensions(path.join(spelling, 'index')).find(each => isFile(each));
    }
    return attempt(() => Bun.resolveSync(spelling, path.dirname(spelling))) ?? spelling;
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
 * by the usual rules. Bun 1.5 also prints other spellings of the three keys, such
 * as `process.env?.NODE_ENV`, as the key itself, which keeps both branches too.
 * The only other folds of bun 1.5.0 among the expressions
 * tests/unit/import-scan-folds.test.ts probes, `typeof require` ("function") and
 * `import.meta.hot` (undefined), print the one value every `bun test` child has.
 */
export const SCAN_DEFINE: Readonly<Record<string, string>> = Object.fromEntries(['process.env.NODE_ENV', 'process.env.BUN_ENV', 'process.browser'].map(key => [key, key]));

/** The tokens of {@link instrumentationHeaderSource} as bun prints it, with {@link SUFFIX_MARK} for the suffix; made once, when first needed. */
let headerTemplate: readonly Token[] | undefined;

function headerTokens(): readonly Token[] {
    headerTemplate ??= tokenize(new Bun.Transpiler({ loader: 'js', define: SCAN_DEFINE }).transformSync(instrumentationHeaderSource(SUFFIX_MARK)));
    return headerTemplate;
}

/**
 * The hand-off work's own budget ({@link HandOffBudget}), apart from the answer's: the
 * answer of this repository's own scan takes about 120 ms over 150 files, of which reading
 * hand-offs takes about 10 ms; H's walk and its ids cost about 1 ms a file of ordinary size.
 * The wall time is far more than that needs, because other processes that share the CPU
 * stretch it (issue #18), and running out of it is costly: H is discarded, the answer
 * stands, and the mutants of every file no test was seen to load are run against every test.
 */
export const HAND_OFF_BUDGET: HandOffBudget = { wallMs: 5000, files: 1000, ids: 100_000 };

/** H as far as it is settled: the files its walk visited, the candidates among them with their ids, and how many it visited. */
interface HandOffsFound {
    readonly files:   ReadonlySet<string>
    readonly handed:  readonly HandedFile[]
    readonly visited: number
}

/** Why the hand-off work stopped; caught where H is discarded. */
class HandOffStop extends Error {
    override name = 'HandOffStop';
}

/** The part of the result that the answer settles (printed first by the helper, see {@link main}). */
export type PrimaryScanResult = Omit<ImportScanResult, 'handed' | 'handOffProblem'>;

/** The hand-off work's part of the result (printed after the answer's), and the time it took inside the helper. */
export interface HandOffScanResult {
    readonly handed:          readonly PrintedHandedFile[]
    readonly notes:           readonly string[]
    /** Why H is empty or incomplete ({@link ImportScanResult.handOffProblem}); absent when it was read. */
    readonly handOffProblem?: string
    readonly elapsedMs:       number
}

/** One run of the scan over one input. */
class ImportScan {
    private readonly projectReal: string;
    /** Every spelling of a candidate (its E string and its realpath), mapped to every E string that shares it. */
    private readonly candidatesAt = new Map<string, string[]>();
    private readonly always:      ReadonlySet<string>;
    /** The files of `bun.ignoreUnreadableLaunches` ({@link ImportScanInput.ignoredFiles}), by real path. */
    private readonly ignored:     ReadonlySet<string>;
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
    /** The edges of {@link walkEdges} for each file with unproven calls, once resolved. */
    private readonly unprovenEdges = new Map<string, readonly Edge[]>();
    /** The first file seen to import or load each file (for the reasons). */
    private readonly importers = new Map<string, string>();
    private readonly budget:      HandOffBudget;
    /** The time spent reading hand-offs (the reader, and resolving what it read) in the files the scan reads, counted against {@link budget}. */
    private handOffMs = 0;
    /** Why the hand-off work stopped (its budget ran out, or it failed): no file is then read for hand-offs, and H is discarded. */
    private handOffProblem:       string | undefined;
    /** The files the answer's walks reached (M0's and B's): where H's walk starts. */
    private reached:              ReadonlySet<string> = new Set();
    /** While H's walk runs: when (performance.now()) its budget runs out, checked between files and between the records of a file. */
    private handOffDeadline:      number | undefined;
    /** {@link readLaunches}, timed against the budget, and skipped once the hand-off work has stopped (which stops the attribution too). */
    private readonly handOffReader = (tokens: readonly Token[], requireKnown?: boolean): Launches => this.timedHandOffs(() => readLaunches(tokens, requireKnown), { handOffs: [], unreadable: false });

    constructor(private readonly input: ImportScanInput) {
        this.budget = input.handOffBudget ?? HAND_OFF_BUDGET;
        this.projectReal = real(input.projectDir);
        for(const file of input.eager) {
            for(const key of new Set([file, real(file)])) {
                this.candidatesAt.set(key, [...this.candidatesAt.get(key) ?? [], file]);
            }
        }
        this.always = new Set(input.always);
        this.ignored = new Set((input.ignoredFiles ?? []).map(file => real(file)));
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

    /** The answer, its sets, its reasons and its statistics, settled before any of H's own work: nothing H's walk reads can change them. */
    primary(): Omit<PrimaryScanResult, 'elapsedMs'> {
        // Phase 1: what the roots import statically (M0), then what they name in a literal import() or require() (B).
        const mandatoryFiles = new Set<string>();
        this.reach(this.roots, STATIC_EDGES, mandatoryFiles, info => this.noteFirst(info));
        const mandatory = this.candidatesIn(mandatoryFiles);
        const namedFiles = new Set(mandatoryFiles);
        const namedTargets = this.roots.flatMap(root => this.edgesOf([root], 'named'));
        this.reach(namedTargets, STATIC_EDGES, namedFiles, info => this.noteFirst(info));
        const named = new Set([...this.candidatesIn(namedFiles)].filter(file => !mandatory.has(file)));
        const covered = (file: string): boolean => mandatory.has(file) || named.has(file) || this.always.has(file);
        const answer = this.answer(namedFiles, file => covered(file));
        this.reached = namedFiles;
        return {
            answer,
            mandatory:    this.input.eager.filter(file => mandatory.has(file)),
            named:        this.input.eager.filter(file => named.has(file)),
            reasons:      [...this.reasons],
            notes:        [...this.notes],
            scannedFiles: this.analysed.size,
        };
    }

    /**
     * H, after {@link primary}: the candidates that the files the roots reach (M0's and B's
     * walk) hand to a worker or a child process, with what those import statically and what
     * they hand on in turn, each with the mutant ids of its instrumented code and the test
     * files that can start it ({@link credited}). Nothing read here is a reason. All of it,
     * with the hand-off reading done while the answer's files were read, stays within
     * {@link budget}: over it, or on any error, H is empty and a note says why ("hand-offs
     * not read: …"), so H changes nothing but how publication credits the mutants of its
     * files. A failed attribution alone keeps H and credits every file of it to every test.
     */
    handOffs(): Omit<HandOffScanResult, 'elapsedMs'> {
        const started = performance.now();
        const deadline = started + this.budget.wallMs - this.handOffMs;
        let found: HandOffsFound;
        try {
            if(this.handOffProblem !== undefined) {
                throw new HandOffStop(this.handOffProblem);
            }
            this.handOffDeadline = deadline;
            const { files, visited } = this.handedClosure(this.edgesOf([...this.reached], 'handed'), new Set(), deadline);
            found = { files, handed: this.handedIds(files, [], deadline), visited };
            // A file of the walk whose hand-offs were not read leaves H incomplete.
            this.throwIfStopped();
        } catch (error) {
            const handOffProblem = (error as Error).message;
            return { handed: [], notes: [`hand-offs not read: ${handOffProblem}`], handOffProblem };
        }
        const { handed, visited, note, handOffProblem } = this.credited(found, deadline);
        // Stryker disable next-line ArithmeticOperator: diagnostic timing only
        const read = visited === 0 ? [] : [`hand-offs read in ${Math.round(performance.now() - started + this.handOffMs)} ms over ${visited} files`];
        return { handed, notes: note === undefined ? read : [...read, note], ...handOffProblem === undefined ? {} : { handOffProblem } };
    }

    /** Throw a {@link HandOffStop} when the hand-off work has stopped ({@link stopped}). */
    private throwIfStopped(): void {
        const problem = this.stopped();
        if(problem !== undefined) {
            throw new HandOffStop(problem);
        }
    }

    /**
     * H as the helper prints it, each file with its launchers ({@link attribute}): the indices
     * in the input's `tests` of the test files that can start it, or none for every test.
     * First, when the first walk found a file of H (and only then, so that a project without
     * hand-offs reads nothing more, even one with a launch the reader cannot read), H grows by what the files
     * that the test process loads only through a literal `import()` or `require()` hand off
     * ({@link loadedHandOffs}). When that or the attribution
     * fails (its time runs out, a file it reads cannot be read for hand-offs, or anything else
     * goes wrong), or the launchers of all the files together number more than
     * {@link MAX_LAUNCHERS}, every file of H as far as it was settled is credited to every
     * test, and a note says why ("hand-offs credited to every test: …"). When H could not be
     * grown, files of it may be missing, which `handOffProblem` says. No file of H means no
     * attribution.
     */
    private credited(base: HandOffsFound, deadline: number): { readonly handed: PrintedHandedFile[], readonly visited: number, readonly note?: string, readonly handOffProblem?: string } {
        // A project whose first walk found no file of H pays nothing more, even with a launch the reader cannot
        // read (a `$` shell call, an exec): its lazily loaded files are not read.
        if(base.handed.length === 0) {
            return { handed: [], visited: base.visited };
        }
        let found = base;
        const everyTest = (why: string): { readonly handed: PrintedHandedFile[], readonly visited: number, readonly note: string } => ({
            handed:  found.handed.map(({ file, ids }) => ({ file, ids })),
            visited: found.visited,
            note:    `hand-offs credited to every test: ${why}`,
        });
        try {
            found = this.loadedHandOffs(base, deadline);
        } catch (error) {
            // Files of H may be missing, not only launchers: the runner has to know (see ImportScanResult.handOffProblem).
            const handOffProblem = (error as Error).message;
            return { ...everyTest(handOffProblem), handOffProblem };
        }
        let printed: PrintedHandedFile[];
        try {
            const credits = this.attribute(deadline);
            // The attribution walks the edges H's walks do, so every file of H should have a credit; one without is credited to every test.
            printed = found.handed.map(({ file, ids }) => printedCredit(file, ids, credits.get(file)));
        } catch (error) {
            return everyTest((error as Error).message);
        }
        const launchers = printed.reduce((sum, entry) => sum + (entry.launchers?.length ?? 0), 0);
        return launchers > MAX_LAUNCHERS ? everyTest(`their launchers number more than ${MAX_LAUNCHERS}`) : { handed: printed, visited: found.visited };
    }

    /**
     * `found` grown by the hand-offs of the files the test process loads only through a literal `import()` or
     * `require()` ({@link testProcessFiles}): their closure in H's sense, walked on from `found`'s, and the ids of the
     * candidates it adds, within the same budget.
     */
    private loadedHandOffs(found: HandOffsFound, deadline: number): HandOffsFound {
        const seeds = this.edgesOf(this.testProcessFiles(deadline), 'handed');
        const seen = new Set(found.files);
        const { files, visited } = this.handedClosure(seeds, seen, deadline);
        const handed = visited === found.visited ? found.handed : this.handedIds(files, found.handed, deadline);
        this.throwIfStopped();
        return { files, handed, visited };
    }

    /**
     * Which roots can start each candidate of H, by E string. A test file T can start a file
     * F when T can load, in the test process, a file (a site) that hands off an entry point
     * whose closure in H's sense ({@link followedInH}) holds F: T itself, or a file T reaches
     * over static, named and possible edges (every load the scan knows, not only the static
     * imports, so that a test reaching the site by a literal require() in a helper counts too).
     * The sites are every file of the roots' loading closure with a hand-off, not only those of
     * H's own walk: a site that only a possible load reaches adds launchers to the files of H it
     * starts, and no file to H. A file of that closure with something unknown (a computed
     * import, a file that cannot be read) may load any file, and one with a launch whose
     * script the reader cannot read ({@link FileInfo.unreadableLaunch}) may start any file,
     * so the roots that reach either can start every site. A site that a root which is not a test file reaches (a preload) is
     * started for every test file: its files are credited to every test (`every`).
     *
     * The walks are timed against `deadline`, and a file whose hand-offs are not read (the
     * budget ran out while it was read) or an unusable tsconfig (resolution and the transpiled
     * output may then differ from bun's) stops the attribution ({@link HandOffStop}).
     */
    private attribute(deadline: number): Map<string, Credit> {
        if(this.input.tsconfig !== null && this.tsconfig === undefined) {
            throw new HandOffStop(`the tsconfig ${this.input.tsconfig} is not usable`);
        }
        const { closure, wildcards, importersOf } = this.loadingClosure(deadline);
        const testIndex = this.testIndex();
        const anyFile = this.rootsReaching(wildcards, importersOf, deadline);
        const credits = new Map<string, Credit>();
        const closures = new Map<string, ReadonlySet<string>>();
        const credit = (files: Iterable<string>, started: Credit): void => {
            for(const file of files) {
                for(const candidate of this.candidatesAt.get(file) ?? []) {
                    credits.set(candidate, withSite(credits.get(candidate), started));
                }
            }
        };
        // Who starts a worker or a child whose closure the scan cannot read in full (a launch the reader cannot read,
        // or something unknown: a require that is not the plain one, a computed import()): it can start, or load,
        // any file of H, so an incomplete closure widens the credit and never leaves a weaker test its only owner.
        let anyHanded: Credit | undefined;
        for(const site of closure) {
            const targets = this.analyse(site).edges.filter(edge => edge.type === 'handed').map(edge => edge.target);
            if(targets.length > 0) {
                const roots = new Set([...this.rootsReaching([site], importersOf, deadline), ...anyFile]);
                const started: Credit = { every: [...roots].some(root => !testIndex.has(root)), launchers: new Set([...roots].flatMap(root => testIndex.get(root) ?? [])) };
                const files = new Set(targets.flatMap(target => [...this.handedFrom(target, closures, deadline)]));
                if([...files].some(file => ImportScan.incomplete(this.analyse(file)))) {
                    anyHanded = withSite(anyHanded, started);
                }
                credit(files, started);
            }
        }
        if(anyHanded !== undefined) {
            credit(new Set(credits.keys()), anyHanded);
        }
        // A file read for the walks whose hand-offs were not read leaves a site, or a hand-off inside a closure, unseen.
        const problem = this.stopped();
        if(problem !== undefined) {
            throw new HandOffStop(problem);
        }
        return credits;
    }

    /**
     * Every file the roots can load in the test process over the edges the scan knows ({@link ATTRIBUTION_EDGES}), the
     * files of it with something unknown, and those edges reversed (which files of it load each file). The edges are
     * those of H's walks ({@link walkEdges}, unproven literal requires included), so that every file whose hand-offs
     * add to H ({@link testProcessFiles}) is a site here.
     */
    private loadingClosure(deadline: number): { readonly closure: ReadonlySet<string>, readonly wildcards: readonly string[], readonly importersOf: ReadonlyMap<string, readonly string[]> } {
        const closure = new Set<string>();
        const wildcards: string[] = [];
        const importersOf = new Map<string, string[]>();
        const queue = [...this.roots];
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            if(!closure.has(file)) {
                closure.add(file);
                this.checkDeadline(deadline);
                const info = this.analyse(file);
                // A launch whose script the reader cannot read can start any file of H, as an unknown can load any file.
                if(info.unknown !== undefined || info.unreadableLaunch === true) {
                    wildcards.push(file);
                }
                for(const edge of this.walkEdges(file).filter(each => ATTRIBUTION_EDGES.has(each.type))) {
                    const importers = importersOf.get(edge.target) ?? [];
                    importers.push(file);
                    importersOf.set(edge.target, importers);
                    queue.push(edge.target);
                }
            }
        }
        return { closure, wildcards, importersOf };
    }

    /**
     * Each root that is a test file, by real path (as {@link roots} holds it), with its first index in the input's
     * `tests`. A root that is not a test file (a preload) runs for every test file, and a test's spelling of the same
     * real path does not make it a test file.
     */
    private testIndex(): Map<string, number> {
        const realOf = new Map(this.input.roots.map((root, index) => [root, this.roots[index]]));
        const tests = new Set(this.input.tests);
        const others = new Set(this.input.roots.filter(root => !tests.has(root)).map(root => realOf.get(root)!));
        const index = new Map<string, number>();
        for(const [position, file] of this.input.tests.entries()) {
            // The input's tests are roots (see parseScanInput).
            const key = realOf.get(file)!;
            if(!others.has(key) && !index.has(key)) {
                index.set(key, position);
            }
        }
        return index;
    }

    /** The roots among `starts` and the files that can load any of them (by `importersOf`, the edges of the attribution reversed). */
    private rootsReaching(starts: readonly string[], importersOf: ReadonlyMap<string, readonly string[]>, deadline: number): Set<string> {
        const seen = new Set<string>();
        const roots = new Set<string>();
        const queue = [...starts];
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            if(!seen.has(file)) {
                seen.add(file);
                this.checkDeadline(deadline);
                if(this.rootSet.has(file)) {
                    roots.add(file);
                }
                for(const importer of importersOf.get(file) ?? []) {
                    queue.push(importer);
                }
            }
        }
        return roots;
    }

    /** The files a handed `target` runs (itself, and its closure in H's sense: {@link followedInH}), each target walked once (`closures`). */
    private handedFrom(target: string, closures: Map<string, ReadonlySet<string>>, deadline: number): ReadonlySet<string> {
        const known = closures.get(target);
        if(known !== undefined) {
            return known;
        }
        const seen = new Set<string>();
        const queue = [target];
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            if(!seen.has(file)) {
                seen.add(file);
                this.checkDeadline(deadline);
                for(const edge of this.walkEdges(file)) {
                    if(ImportScan.followedInH(edge) && !seen.has(edge.target)) {
                        queue.push(edge.target);
                    }
                }
            }
        }
        closures.set(target, seen);
        return seen;
    }

    /** Whether a file of a handed closure leaves that closure incomplete: it has a launch the reader cannot read, or something unknown (anything the answer would take for a reason). */
    private static incomplete(info: FileInfo): boolean {
        return info.unreadableLaunch === true || info.unknown !== undefined;
    }

    /** Whether H's walk follows `edge`: a static or handed edge, or a literal `import()` or `require()` of project code (a candidate or not), as a static import is followed. */
    private static followedInH(edge: Edge): boolean {
        return HANDED_EDGES.has(edge.type) || edge.call === true;
    }

    /** {@link readHandOffs} or {@link handedTargets} (`work`), timed against the budget; `none` once the hand-off work has stopped. */
    private timedHandOffs<T>(work: () => T, none: T): T {
        if(this.handOffProblem !== undefined) {
            return none;
        }
        const started = performance.now();
        try {
            return work();
        } finally {
            this.handOffMs += performance.now() - started;
            if(this.handOffMs > this.budget.wallMs) {
                this.handOffProblem = `reading them took more than ${this.budget.wallMs} ms`;
            }
        }
    }

    /** Throw a {@link HandOffStop} once `deadline` has passed. */
    private checkDeadline(deadline: number): void {
        if(performance.now() > deadline) {
            throw new HandOffStop(`reading them took more than ${this.budget.wallMs} ms`);
        }
    }

    /** {@link checkDeadline} for H's walk, while it runs (no deadline while the answer is read). */
    private checkWalkDeadline(): void {
        if(this.handOffDeadline !== undefined) {
            this.checkDeadline(this.handOffDeadline);
        }
    }

    /** Why the hand-off work stopped, if it did (read again after work that may have stopped it). */
    private stopped(): string | undefined {
        return this.handOffProblem;
    }

    /**
     * `seen` with the files reached from the handed targets `starts` over static and handed edges, and over a literal
     * `import()` or `require()` of project code (one worklist), and how many that is; at most `budget.files`. The
     * calls are followed here only: what a worker or a child may load is a whole-suite run at most, never a load of the
     * test process, so a call need not be shown to run.
     */
    private handedClosure(starts: readonly string[], seen: Set<string>, deadline: number): { readonly files: ReadonlySet<string>, readonly visited: number } {
        const queue = [...starts];
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            if(!seen.has(file)) {
                seen.add(file);
                if(seen.size > this.budget.files) {
                    throw new HandOffStop(`the walk over their closure reached more than ${this.budget.files} files`);
                }
                this.checkDeadline(deadline);
                for(const edge of this.walkEdges(file)) {
                    if(ImportScan.followedInH(edge) && !seen.has(edge.target)) {
                        queue.push(edge.target);
                    }
                }
            }
        }
        return { files: seen, visited: seen.size };
    }

    /**
     * {@link reached} (the files the answer's walks reached), with every file they load over a static import or a literal
     * `import()` or `require()`, in turn: the files whose hand-offs seed H ({@link loadedHandOffs}). A `require.resolve()`
     * loads nothing, and is not followed. Timed against `deadline`, a file at a time.
     */
    private testProcessFiles(deadline: number): string[] {
        const seen = new Set(this.reached);
        const queue = [...this.reached];
        for(let file = queue.pop(); file !== undefined; file = queue.pop()) {
            for(const edge of this.walkEdges(file)) {
                if((edge.type === 'static' || edge.call === true) && !seen.has(edge.target)) {
                    this.checkDeadline(deadline);
                    seen.add(edge.target);
                    queue.push(edge.target);
                }
            }
        }
        return [...seen];
    }

    /**
     * The candidates among `files`, in E's order, each with the mutant ids of its instrumented code
     * ({@link instrumentedMutantIds}), those of `known` as they are; at most `budget.ids` ids in all.
     */
    private handedIds(files: ReadonlySet<string>, known: readonly HandedFile[], deadline: number): HandedFile[] {
        const idsOf = new Map(known.map(entry => [entry.file, entry.ids]));
        let total = known.reduce((sum, entry) => sum + entry.ids.length, 0);
        for(const file of files) {
            const candidates = this.candidatesAt.get(file) ?? [];
            if(candidates.length > 0 && !candidates.every(candidate => idsOf.has(candidate))) {
                this.checkDeadline(deadline);
                const ids = this.mutantIdsOf(file);
                total += ids.length * candidates.length;
                if(total > this.budget.ids) {
                    throw new HandOffStop(`their files hold more than ${this.budget.ids} mutant ids`);
                }
                for(const candidate of candidates) {
                    idsOf.set(candidate, ids);
                }
            }
        }
        return this.input.eager.filter(file => idsOf.has(file)).map(file => ({ file, ids: idsOf.get(file)! }));
    }

    /** The mutant ids of `file`'s instrumented code, read from bun's output of it as {@link analyseFile} reads it; none for a file with a macro import, which is never transpiled. */
    private mutantIdsOf(file: string): string[] {
        try {
            const source = readFileSync(file, 'utf8');
            return MACRO_ATTRIBUTE.test(source) ? [] : instrumentedMutantIds(tokenize(this.transpilerFor(loaderOf(file)).transformSync(source)));
        } catch (error) {
            throw new HandOffStop(`cannot read the mutant ids of ${this.display(file)} (${(error as Error).message})`);
        }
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
                // H's walk ran out of time inside the file: nothing of it is kept.
                if(error instanceof HandOffStop) {
                    throw error;
                }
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
        const facts = analyseOutput(output, scanned, this.handOffReader);
        let unknown = this.configProblem(file) ?? (facts.unknown === undefined ? undefined : `${facts.unknown} in ${this.display(file)}`);
        const edges: Edge[] = [];
        // A launch whose script names no file that exists is as unreadable as one whose script is not read.
        let unreadableLaunch = facts.unreadableLaunch === true;
        const generated = generatedJsxRuntimes(scanned, () => this.outputScanner.scan(this.transpilerFor(loader, false).transformSync(source)).imports);
        for(const record of facts.records) {
            // In H's walk, between the resolutions of a file with many imports too.
            this.checkWalkDeadline();
            if(record.kind === 'handed') {
                unreadableLaunch = this.addHandedEdges(record, file, edges) || unreadableLaunch;
                continue;
            }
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
            // A hand-off loads nothing in the test process: the reasons name only who imports or loads a file.
            if(edge.type !== 'handed' && !this.importers.has(edge.target)) {
                this.importers.set(edge.target, file);
            }
        }
        return ImportScan.fileInfo({ edges, unknown }, this.keepsUnreadableLaunch(file, facts, unreadableLaunch), facts.unprovenCalls);
    }

    /**
     * Whether `file` keeps the unreadable launch it has (`unreadable`) in what the scan knows of it: always, but in a file
     * of `bun.ignoreUnreadableLaunches`, where a launch the reader cannot read starts no file of H. A launch it reads
     * there still adds its edges, and a file whose launches the reader failed to read at all keeps it, since the reader
     * read none of them ({@link CodeFacts.launchesUnread}).
     */
    private keepsUnreadableLaunch(file: string, facts: CodeFacts, unreadable: boolean): boolean {
        return unreadable && (facts.launchesUnread === true || !this.ignored.has(file));
    }

    /** `info` with {@link FileInfo.unreadableLaunch} when `unreadableLaunch`, and the unproven calls when there are some. */
    private static fileInfo(info: FileInfo, unreadableLaunch: boolean, unprovenCalls: readonly string[] | undefined): FileInfo {
        const unproven = unprovenCalls === undefined ? info : { ...info, unprovenCalls };
        return unreadableLaunch ? { ...unproven, unreadableLaunch: true } : unproven;
    }

    /**
     * The edges H's walks follow from `file`: its edges, and those of its unproven literal `require()` calls
     * ({@link FileInfo.unprovenCalls}) that resolve to project code, as literal calls, resolved once and only here,
     * so that the answer's walks neither see nor pay for them. A specifier that does not resolve adds nothing: the
     * file has something unknown already, which widens the credit of whoever starts it ({@link attribute}).
     */
    private walkEdges(file: string): readonly Edge[] {
        const info = this.analyse(file);
        if(info.unprovenCalls === undefined) {
            return info.edges;
        }
        const known = this.unprovenEdges.get(file);
        if(known !== undefined) {
            return known;
        }
        const edges = [...info.edges];
        for(const specifier of info.unprovenCalls) {
            this.checkWalkDeadline();
            const resolved = this.resolve(specifier, file);
            if(resolved.kind === 'follow') {
                edges.push({ type: 'possible', target: resolved.file, call: true });
            }
        }
        this.unprovenEdges.set(file, edges);
        return edges;
    }

    /** Add to `edges` the handed edges of the hand-off `handOff` of `from` ({@link handedTargets}), timed; true when its path names no file that exists. */
    private addHandedEdges(handOff: HandOff, from: string, edges: Edge[]): boolean {
        const targets = this.timedHandOffs(() => this.handedTargets(handOff, from), []);
        for(const target of targets ?? []) {
            edges.push({ type: 'handed', target });
        }
        return targets === undefined;
    }

    /**
     * What a path handed to a worker or a child process in `from` names (see
     * {@link HandOffResolution}), by real path: a candidate, or another file of
     * project code (an entry point outside `mutate`, whose loads the walk follows to
     * the candidates, see {@link handedClosure}). A file of package code, a file that is
     * not code, or a directory with a package.json is left out silently. A path that
     * names no file that exists, or that cannot be looked at (a name too long, say),
     * gives undefined: the launch is unreadable ({@link FileInfo.unreadableLaunch}).
     * Neither is ever a reason.
     */
    private handedTargets(handOff: HandOff, from: string): string[] | undefined {
        try {
            return this.handedTarget(handOff, from);
        } catch{
            return undefined;
        }
    }

    private handedTarget(handOff: HandOff, from: string): string[] | undefined {
        const dir = path.dirname(from);
        const { specifier } = handOff;
        const spelling = {
            path:     () => path.resolve(this.input.projectDir, handOff.cwd ?? PROJECT_DIRECTORY, specifier),
            url:      () => attempt(() => fileURLToPath(new URL(specifier, pathToFileURL(from)))),
            dir:      () => path.resolve(dir, specifier),
            'import': () => attempt(() => Bun.resolveSync(specifier, dir)),
            require:  () => attempt(() => this.requireFrom(dir, from).resolve(specifier)),
        }[handOff.how]();
        if(handOff.packageScript === true && this.mayRunPackageScript(specifier, path.resolve(this.input.projectDir, handOff.cwd ?? PROJECT_DIRECTORY))) {
            return undefined;
        }
        if(spelling !== undefined && namesPackageDirectory(spelling, handOff)) {
            return [];
        }
        const file = spelling === undefined ? undefined : entryFile(spelling, handOff);
        const target = file === undefined ? undefined : this.identity(file);
        if(target === undefined || !isFile(target)) {
            return undefined;
        }
        return this.candidatesAt.has(target) || this.isEntryPoint(target) ? [target] : [];
    }

    /**
     * Whether bun, started in `dir` with the bare word `word` for its script ({@link HandOff.packageScript}), may run a
     * package.json script of that name: the nearest package.json from `dir` up (bun reads that one only, measured on bun
     * 1.4.5) has one, or cannot be read or parsed, or has `scripts` that are not an object. No package.json: a file.
     */
    private mayRunPackageScript(word: string, dir: string): boolean {
        for(let at = dir; ; at = path.dirname(at)) {
            const file = path.join(at, 'package.json');
            if(isFile(file)) {
                try {
                    const scripts = (Bun.JSONC.parse(readFileSync(file, 'utf8')) as { scripts?: unknown } | null)?.scripts;
                    return scripts !== undefined && (!isPlainObject(scripts) || Object.hasOwn(scripts, word));
                } catch{
                    return true;
                }
            }
            if(path.dirname(at) === at) {
                return false;
            }
        }
    }

    /** Whether a handed target that is not a candidate is a code file of project code that exists (by real path, outside `node_modules`). */
    private isEntryPoint(target: string): boolean {
        return CODE_FILE_RE.test(target) && !this.isPackageCode(target) && statSync(target, { throwIfNoEntry: false })?.isFile() === true;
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
            return [{ type: this.rootSet.has(from) ? 'named' : 'possible', target, call: true }];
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

/** Milliseconds since `started`, to a tenth. */
const since = (started: number): number => Number((performance.now() - started).toFixed(1));

/**
 * Run the scan over `input`: `answered` gets the answer's part as soon as it is settled,
 * then the hand-off work's part is returned. Reads files; executes none.
 */
export function scanInTwoParts(input: ImportScanInput, answered: (primary: PrimaryScanResult) => void): HandOffScanResult {
    const started = performance.now();
    const scan = new ImportScan(input);
    answered({ ...scan.primary(), elapsedMs: since(started) });
    const handOffStarted = performance.now();
    return { ...scan.handOffs(), elapsedMs: since(handOffStarted) };
}

/**
 * Run the scan over `input` and return its whole result (the hand-off work's notes after the answer's), the launchers of
 * each file of H as the input's `tests` name them (as the runner reads the hand-off line). Reads files; executes none.
 */
export function scanImports(input: ImportScanInput): ImportScanResult {
    let primary: PrimaryScanResult | undefined;
    const handOffs = scanInTwoParts(input, (answered) => {
        primary = answered;
    });
    const { notes, ...rest } = primary!;
    const handed = handOffs.handed.map(({ launchers, ...entry }) => (launchers === undefined ? entry : { ...entry, launchers: launchers.map(index => input.tests[index]) }));
    const { handOffProblem } = handOffs;
    return { ...rest, handed, notes: [...notes, ...handOffs.notes], ...handOffProblem === undefined ? {} : { handOffProblem } };
}

/** Read and check the input file's text; throws on anything that is not an {@link ImportScanInput} of absolute paths. */
export function parseScanInput(text: string): ImportScanInput {
    const value: unknown = JSON.parse(text);
    if(!isPlainObject(value)) {
        throw new Error('the input is not a JSON object');
    }
    const paths = (field: 'eager' | 'roots' | 'tests' | 'always' | 'ignoredFiles'): string[] => {
        const list = value[field];
        if(!Array.isArray(list) || !list.every(entry => typeof entry === 'string' && path.isAbsolute(entry))) {
            throw new Error(`${field} must be an array of absolute paths`);
        }
        return list as string[];
    };
    const { tsconfig, projectDir, handOffBudget } = value;
    if(tsconfig !== null && (typeof tsconfig !== 'string' || !path.isAbsolute(tsconfig))) {
        throw new Error('tsconfig must be an absolute path or null');
    }
    if(typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) {
        throw new Error('projectDir must be an absolute path');
    }
    const roots = paths('roots');
    const tests = paths('tests');
    const rootSet = new Set(roots);
    if(!tests.every(file => rootSet.has(file))) {
        throw new Error('tests must be roots');
    }
    const input = {
        eager: paths('eager'), roots, tests, always: paths('always'), tsconfig, projectDir,
        ...value.ignoredFiles === undefined ? {} : { ignoredFiles: paths('ignoredFiles') },
    };
    return handOffBudget === undefined ? input : { ...input, handOffBudget: parseHandOffBudget(handOffBudget) };
}

/** Whether `limit` is a limit of a {@link HandOffBudget}: a non-negative finite number, and whole when `whole`. */
const isLimit = (limit: unknown, whole: boolean): limit is number => typeof limit === 'number' && limit >= 0 && (whole ? Number.isSafeInteger(limit) : Number.isFinite(limit));

/** A {@link HandOffBudget} of the input: each limit a non-negative number (`files` and `ids` whole). */
function parseHandOffBudget(value: unknown): HandOffBudget {
    const budget = isPlainObject(value) ? value : {};
    const { wallMs, files, ids } = budget;
    if(!isLimit(wallMs, false) || !isLimit(files, true) || !isLimit(ids, true)) {
        throw new Error('handOffBudget must be an object of non-negative limits wallMs, files and ids');
    }
    return { wallMs, files, ids };
}

/** Write all of `text` to the file descriptor `fd` now, so that it is out before the next synchronous work starts (a pipe that is full is retried until it takes it). */
function writeNow(fd: number, text: string): void {
    const bytes = Buffer.from(text);
    for(let offset = 0; offset < bytes.length;) {
        try {
            offset += writeSync(fd, bytes, offset);
        } catch (error) {
            if((error as NodeJS.ErrnoException).code !== 'EAGAIN') {
                throw error;
            }
        }
    }
}

/**
 * The command line: read the input file named by the first argument, then print the
 * answer's part of the result ({@link PrimaryScanResult}) as one line of JSON as soon as it
 * is settled, and the hand-off work's part ({@link HandOffScanResult}) as a second line.
 * The runner uses the first line whatever happens to the second.
 */
function main(inputFile: string | undefined): void {
    try {
        if(inputFile === undefined) {
            throw new Error('usage: bun --no-macros --no-install --config=<an empty file> import-scan.js <input.json>');
        }
        const handOffs = scanInTwoParts(parseScanInput(readFileSync(inputFile, 'utf8')), (primary) => {
            writeNow(1, `${JSON.stringify(primary)}\n`);
        });
        writeNow(1, `${JSON.stringify(handOffs)}\n`);
    } catch (error) {
        process.stderr.write(`stryker-bun-runner import scan: ${(error as Error).message}\n`);
        process.exitCode = 1;
    }
}

// eslint-disable-next-line n-js/no-unsupported-features/node-builtins -- Bun-only script
if(import.meta.main) {
    main(process.argv[2]);
}
