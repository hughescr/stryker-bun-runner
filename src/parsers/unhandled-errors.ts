/**
 * Parser for the "# Unhandled error between tests" blocks bun prints on stderr.
 *
 * Bun prints one when an error is raised outside any test (an async chain that
 * rejects with nothing catching it, a spec file whose import graph throws, a
 * describe body that throws). In the dry run the errors at the TOP of stderr
 * name the real cause, while the tail the runner used to show is passing-test
 * lines and the summary, so this module pulls the blocks out, bounded, for the
 * completeness gate's unattributable-failure message.
 *
 * One known shape: a module that starts an async chain at top level (an app
 * entry point imported eagerly by the coverage preload) rejects while bun is
 * loading the first test file. Bun prints that error as a block, and the first
 * `test()` or hook call of the file being loaded then throws "Cannot call
 * test() after the test run has completed" because bun has already ended that
 * file's run.
 *
 * The message states only what the evidence shows, and never hides the evidence
 * it relies on: every block it refers to is shown, a file or module it names from
 * a stack frame comes with that frame line (a claim whose frame cannot be shown is
 * dropped), and when the size limit forces text out, source-snippet lines go first,
 * then later blocks, each time with an explicit note.
 */

import { cleanDiagnosticText, redactSecrets, stripAnsiForDiagnostics } from '../utils/redact-secrets.js';
import { TEST_FILE_SUFFIX_PATTERN, TEST_FILE_SUFFIX_RE } from '../utils/test-name-pattern.js';

/** How many blocks a message shows at most; the rest are only counted. */
export const MAX_BLOCKS_SHOWN = 20;
/** The most characters {@link describeUnhandledErrors} returns, summary sentences and omission notes included. */
export const MAX_DIAGNOSTIC_CHARS = 16_000;
/** How many characters of one numbered source-snippet line are kept; error and stack-frame lines are never cut for length alone. */
export const MAX_SNIPPET_LINE_CHARS = 300;
/** How many test files, and how many eager modules, a message names before the rest are only counted. */
export const MAX_NAMED = 3;
/** How many characters of a name or path repeated in the summary sentences are kept. */
export const MAX_NAME_CHARS = 200;

/** One stack frame of a block: the file it names, and the line it was printed on. */
export interface BlockFrame {
    path: string
    line: string
}

/** One "# Unhandled error between tests" block. */
export interface UnhandledErrorBlock {
    /** The test file header (as bun printed it) in effect when the block was printed, when one preceded it. */
    headerFile?: string
    /** The block's lines, ANSI-free and redacted, as printed (indentation kept), without the marker and rule lines and without leading or trailing blank lines. */
    lines:       string[]
    /** The block's stack frames, in order; frames that are not file paths (URLs, `node:` and `bun:` modules) are left out. */
    frames:      BlockFrame[]
    /** The function named by the block's first `error:` line, when that line is bun's "Cannot call NAME() after the test run has completed". */
    lateCall?:   string
}

// Bun's framing, measured on a real bun 1.4 run: the marker alone on a line at column zero, then a rule of 31 dashes
// right below it, and the same rule closing the block.
export const BLOCK_MARKER = '# Unhandled error between tests';
export const BLOCK_RULE = '-'.repeat(31);
// Bun's own late-call error line, at column zero: a source-snippet line that quotes the text does not count.
const LATE_CALL_RE = /^error: Cannot call ([\w$.]+)\(\) after the test run has completed\.?$/;
// Like console-parser's fileHeaderRe, plus an optional Windows drive letter, whose colon that pattern's [^:]+ rejects.
const FILE_HEADER_RE = new RegExp(String.raw`^(?:::group::)?((?:[a-z]:)?[^:]+${TEST_FILE_SUFFIX_PATTERN}):$`, 'i');
const FRAME_LOCATION_RE = /^(.+):\d+:\d+$/;
const SNIPPET_LINE_RE = /^\s*\d+ \|/;
const SNIPPET_CARET_RE = /^\s*\^+$/;

const isDrivePath = (path: string): boolean => /^[a-z]:[\\/]/i.test(path);

/**
 * A path as a comparison key. Case is significant, as on POSIX. A Windows drive-letter path has its backslashes
 * turned into slashes and its drive letter lowercased, so `C:\a\b.ts` equals `c:/a/b.ts`; any other path is kept as it
 * is, since a backslash is an ordinary character in a POSIX file name.
 */
function pathKey(path: string): string {
    return isDrivePath(path) ? `${path.charAt(0).toLowerCase()}${path.slice(1).replaceAll('\\', '/')}` : path;
}

function percentDecode(text: string): string {
    try {
        return decodeURIComponent(text);
    } catch{
        return text;
    }
}

/**
 * The file path a stack frame's location names, or undefined when it is not a file path: a `file://` URL is
 * turned into its path (the scheme, a `localhost` host and a `?query` dropped, percent-escapes decoded), and any
 * other URL or `scheme:` module (`ws://…`, `node:internal/…`, `bun:test`) is not a file.
 */
function locationPath(location: string): string | undefined {
    if(/^file:\/\//i.test(location)) {
        const path = percentDecode(location.slice('file://'.length).replace(/^localhost(?=\/)/i, '').replace(/\?.*/s, ''));
        return /^\/[a-z]:[\\/]/i.test(path) ? path.slice(1) : path;
    }
    return /^[a-z][\w+.-]+:/i.test(location) && !isDrivePath(location) ? undefined : location;
}

/**
 * The file path of a stack frame line, or undefined for any other line. Bun's frames are
 * `at <anonymous> (/path/file.js:31158:15)`, `at fn (C:\path\file.ts:1:2)` and `at /path/file.ts:6:1`; the
 * location is the last parenthesised group, so `at fn (tool) (/path/file.ts:1:1)` is `/path/file.ts`.
 */
function frameFile(line: string): string | undefined {
    const trimmed = line.trim();
    if(!trimmed.startsWith('at ')) {
        return undefined;
    }
    let location = trimmed.slice(3).trim();
    const open = location.lastIndexOf(' (');
    if(open !== -1 && location.endsWith(')')) {
        location = location.slice(open + 2, -1);
    }
    const file = FRAME_LOCATION_RE.exec(location)?.[1];
    return file === undefined ? undefined : locationPath(file);
}

/**
 * The block a body of lines is: without the blank lines around it, with its frames, and whether it is a late call.
 * The lines arrive without trailing whitespace, so a blank line is an empty one.
 */
function buildBlock(printed: readonly string[], headerFile: string | undefined): UnhandledErrorBlock {
    // With no line that is not blank, both indexes are -1 and the slice is empty.
    const body = printed.slice(printed.findIndex(line => line !== ''), printed.findLastIndex(line => line !== '') + 1);
    // Only the first error line of a block is bun's own; a later line that repeats the text belongs to a longer message.
    const errorLine = body.find(line => line.startsWith('error: '));
    return {
        headerFile,
        lines:  body,
        frames: body.flatMap((line) => {
            const path = frameFile(line);
            return path === undefined ? [] : [{ path, line }];
        }),
        lateCall: errorLine === undefined ? undefined : LATE_CALL_RE.exec(errorLine)?.[1],
    };
}

/** One block's place in the output: the lines printed between the block before it (or the start) and its marker, and its own lines. */
interface BlockSpan {
    /** The lines after the previous block's closing rule (or from the start of the output) up to this block's marker. */
    before: readonly string[]
    /** The block's lines, after its marker and rule, up to its closing rule (or to where bun was cut off). */
    body:   readonly string[]
}

/**
 * Where the "# Unhandled error between tests" blocks of a child's output are, in print order. `text` is taken as
 * it is, so the caller has already stripped what it must not match (colour codes, see
 * {@link stripAnsiForDiagnostics}) and redacted what it must not show. A block is bun's marker line at column zero
 * with bun's full-width rule right below it, up to the next such rule; text that merely looks like it (an indented
 * marker, a bare marker, a short dashed line inside an error message) is not framing. A block bun was cut off in
 * ends at the next block or the end of the output.
 */
function blockSpans(text: string): BlockSpan[] {
    const lines = text.split(/\r?\n/).map(line => line.trimEnd());
    const starts = lines.flatMap((line, i) => (line === BLOCK_MARKER && lines[i + 1] === BLOCK_RULE ? [i] : []));
    const spans: BlockSpan[] = [];
    // The lines before this index belong to an earlier block, or to the lines before one: a header printed inside a
    // block's own lines is not printed between blocks.
    let scanned = 0;
    for(const [n, start] of starts.entries()) {
        // The block's lines follow its marker and rule, up to the closing rule, or to the next block's marker (or the end) when bun was cut off.
        const following = lines.slice(start + 2, starts[n + 1] ?? lines.length);
        const closingRule = following.indexOf(BLOCK_RULE);
        spans.push({ before: lines.slice(scanned, start), body: closingRule === -1 ? following : following.slice(0, closingRule) });
        scanned = closingRule === -1 ? start + 2 + following.length : start + 2 + closingRule + 1;
    }
    return spans;
}

/**
 * The "# Unhandled error between tests" blocks in a child's stderr, in the
 * order bun printed them (see {@link blockSpans} for what a block is). The text is
 * cleaned first ({@link cleanDiagnosticText}: colour codes stripped, inspector URLs
 * and the given secrets redacted). A block's `headerFile` is the last file header
 * printed before it, between blocks: it carries over to later blocks until another
 * header is printed.
 */
export function parseUnhandledErrorBlocks(stderr: string, secrets: readonly string[] = []): UnhandledErrorBlock[] {
    let headerFile: string | undefined;
    return blockSpans(cleanDiagnosticText(stderr, secrets)).map(({ before, body }) => {
        for(const line of before) {
            headerFile = FILE_HEADER_RE.exec(line)?.[1] ?? headerFile;
        }
        return buildBlock(body, headerFile);
    });
}

/**
 * What a line names when it is the header of a file of the run: that file, `null` when it could be the header of
 * more than one, or undefined when it is the header of none.
 */
export type RunFileOfHeader = (line: string) => string | null | undefined;

/**
 * For each "# Unhandled error between tests" block, in the order {@link parseUnhandledErrorBlocks} returns them,
 * the file of the run the header right above it names, when nothing between it and the block before (or the start
 * of the output) could make that uncertain; undefined otherwise. Unlike `headerFile`, nothing carries over from one
 * block to the next.
 *
 * Measured on bun 1.4.5: bun prints a file's header (`tests/b.test.js:`) the first time the file prints anything
 * (with onlyFailures, a passing file that prints nothing gets none), so a block a file prints before anything else
 * comes right below its header, with only blank lines between. A test's `console.*` output also makes bun print the
 * header first, and then shares the stream, so output can put a line shaped like any header anywhere after it. So
 * a block's file is the one its header names only when, in the lines since the block before it:
 *
 * - the last line that is not blank is a header that names exactly one file of the run (see `runFileOf`), and
 * - every line shaped like a header (a header of a file of the run, or a line {@link FILE_HEADER_RE} matches) names
 *   that same file.
 *
 * A block printed after other output of its file, after another file's header, or with no header of its own since
 * the block before it (a second block of the same file, or the header of a file `runFileOf` does not recognise) gets
 * undefined.
 *
 * Only colour codes are stripped from `stderr` (see {@link stripAnsiForDiagnostics}); nothing here shows its text, so nothing is redacted.
 *
 * @param runFileOf - The file of the run a line is the header of (see {@link RunFileOfHeader})
 */
export function blockHeaderFiles(stderr: string, runFileOf: RunFileOfHeader): (string | undefined)[] {
    return blockSpans(stripAnsiForDiagnostics(stderr)).map(({ before }) => {
        const printed = before.filter(line => line !== '');
        const last = printed.at(-1);
        const file = last === undefined ? undefined : runFileOf(last);
        if(typeof file !== 'string') {
            return undefined;
        }
        return printed.every((line) => {
            const named = runFileOf(line);
            return named === file || (named === undefined && !FILE_HEADER_RE.test(line));
        })
            ? file
            : undefined;
    });
}

const isSnippetLine = (line: string): boolean => SNIPPET_LINE_RE.test(line) || SNIPPET_CARET_RE.test(line);

/** A block as shown with its source-snippet lines (each cut to {@link MAX_SNIPPET_LINE_CHARS}), and as shown without them. */
interface RenderedBlock {
    full: string
    bare: string
}

function renderBlock(block: UnhandledErrorBlock, index: number, total: number): RenderedBlock {
    const heading = `  Unhandled error block ${index + 1} of ${total}:`;
    if(block.lines.length === 0) {
        const empty = `${heading}\n    (empty)`;
        return { full: empty, bare: empty };
    }
    const full: string[] = [];
    const bare: string[] = [];
    let omittedRun = 0;
    const endRun = (): void => {
        if(omittedRun > 0) {
            bare.push(`    ... [${omittedRun} source line(s) omitted]`);
            omittedRun = 0;
        }
    };
    for(const line of block.lines) {
        if(isSnippetLine(line)) {
            omittedRun++;
            full.push(line.length > MAX_SNIPPET_LINE_CHARS
                ? `    ${line.slice(0, MAX_SNIPPET_LINE_CHARS)}... [${line.length - MAX_SNIPPET_LINE_CHARS} more character(s) of this line omitted]`
                : `    ${line}`);
        } else {
            endRun();
            full.push(`    ${line}`);
            bare.push(`    ${line}`);
        }
    }
    endRun();
    return { full: [heading, ...full].join('\n'), bare: [heading, ...bare].join('\n') };
}

/** A name or path as repeated in a summary sentence: redacted (after any decoding), and cut to {@link MAX_NAME_CHARS}. */
function nameOf(text: string, secrets: readonly string[]): string {
    const redacted = redactSecrets(text, secrets);
    return redacted.length > MAX_NAME_CHARS
        ? `${redacted.slice(0, MAX_NAME_CHARS)}... [${redacted.length - MAX_NAME_CHARS} more character(s) omitted]`
        : redacted;
}

function nameList(names: readonly string[]): string {
    const shown = names.slice(0, MAX_NAMED).join(', ');
    return names.length > MAX_NAMED ? `${shown} and ${names.length - MAX_NAMED} more` : shown;
}

/** Whether a stack-frame path is the test file whose header was in effect. */
function matchesHeader(framePath: string, header: string): boolean {
    const frame = pathKey(framePath);
    const wanted = pathKey(header).replace(/^\.\//, '');
    return frame === wanted || frame.endsWith(`/${wanted}`);
}

/** A claim the summary makes from a stack frame: what it names, where, and the frame line that must be shown with it. */
interface FrameClaim {
    block: number
    /** The name (a file or module path, already redacted and cut). */
    name:  string
    line:  string
}

/** A late call the summary reports: which function, in which block, and the file a stack frame of the block shows, if any. */
interface LateCall {
    call:   string
    block:  number
    header: string | undefined
    frame:  FrameClaim | undefined
}

/**
 * The stack frame of a late-call block that is the test file: the one matching the header in effect, else the
 * first named like a test file. The first frame is not necessarily the test file (a helper that registers the
 * test comes before it). Undefined when no frame shows one.
 */
function testFileFrame(block: UnhandledErrorBlock): BlockFrame | undefined {
    const { headerFile, frames } = block;
    const inEffect = headerFile === undefined ? undefined : frames.find(frame => matchesHeader(frame.path, headerFile));
    return inEffect ?? frames.find(frame => TEST_FILE_SUFFIX_RE.test(frame.path));
}

/** The distinct late calls (by function and file) in print order, the first block of each. */
function lateCalls(blocks: readonly UnhandledErrorBlock[], secrets: readonly string[]): LateCall[] {
    const seen = new Set<string>();
    return blocks.flatMap((block, index) => {
        if(block.lateCall === undefined) {
            return [];
        }
        const frame = testFileFrame(block);
        const header = block.headerFile === undefined ? undefined : nameOf(block.headerFile, secrets);
        const call = nameOf(block.lateCall, secrets);
        // Stryker disable next-line StringLiteral: the '' values only stand in for key parts that are absent, and only equality of whole keys matters; a present frame path and a present header both end like a test file, so neither can equal a different filler string
        const key = `${call}\u0000${frame?.path ?? ''}\u0000${frame === undefined ? header ?? '' : ''}`;
        if(seen.has(key)) {
            return [];
        }
        seen.add(key);
        return [{ call, block: index, header, frame: frame === undefined ? undefined : { block: index, name: nameOf(frame.path, secrets), line: frame.line } }];
    });
}

/** The eagerly imported modules the stack frames of the blocks that are not late calls point at, with the first block and frame line of each. */
function eagerClaims(blocks: readonly UnhandledErrorBlock[], eagerModules: readonly string[], secrets: readonly string[]): FrameClaim[] {
    const eagerByKey = new Map(eagerModules.map(module => [pathKey(module), module]));
    const seen = new Set<string>();
    return blocks.flatMap((block, index) => (block.lateCall === undefined
        ? block.frames.flatMap((frame) => {
            const module = eagerByKey.get(pathKey(frame.path));
            if(module === undefined || seen.has(module)) {
                return [];
            }
            seen.add(module);
            return [{ block: index, name: nameOf(module, secrets), line: frame.line }];
        })
        : []));
}

/** How a late call is written: with the test file its stack frame shows, with the header it was printed under, or alone. */
function describeLateCall(late: LateCall): string {
    const error = `\`Cannot call ${late.call}() after the test run has completed\``;
    if(late.frame !== undefined) {
        return `${error} for test file ${late.frame.name} (block ${late.block + 1})`;
    }
    if(late.header !== undefined) {
        return `${error} printed under the header of ${late.header} (block ${late.block + 1})`;
    }
    return `${error} (block ${late.block + 1})`;
}

const keyOf = (claim: FrameClaim): string => `${claim.block}\u0000${claim.line}`;

/** What the claims are, after those whose frame line could not be shown are left out. */
interface Claims {
    lates:   LateCall[]
    modules: FrameClaim[]
}

function lateCallSentences(lates: readonly LateCall[], blocks: readonly UnhandledErrorBlock[]): string[] {
    if(lates.length === 0) {
        return [];
    }
    const named = lates.slice(0, MAX_NAMED);
    const fileKnown = named.every(late => late.frame !== undefined);
    const consequence = fileKnown
        ? 'bun had already ended that file\'s run when the call was made, so tests registered from that point were not run.'
        : 'bun\'s message says the call came after the test run had completed, so tests registered from that point were not run.';
    // Only another block printed before the late call can be what the sentence about early ends is said of.
    const precededByOtherBlock = blocks.findIndex(block => block.lateCall !== undefined) > 0;
    return [
        [
            `bun reported ${nameList(lates.map(late => describeLateCall(late)))}.`,
            consequence,
            ...(precededByOtherBlock ? ['An error raised outside any test, such as those in the blocks shown, is what makes bun end a run early.'] : []),
        ].join(' '),
    ];
}

function eagerSentences(modules: readonly FrameClaim[]): string[] {
    if(modules.length === 0) {
        return [];
    }
    const named = nameList(modules.map(claim => `${claim.name} (block ${claim.block + 1})`));
    return [
        `Stack frames point at ${named}. The module(s) named here are in the list of files this run's coverage preload imports before any test runs: `
        + 'files matched by your Stryker \'mutate\' globs that the tests load or name in import() or require(), and any that bun.alwaysImport keeps. '
        + 'If no test needs one of them imported first (typically an entry point with top-level side effects), take it out of bun.alwaysImport, '
        + 'remove the import() or require() of it that never runs, or exclude it from \'mutate\' (add a \'!<path>\' glob) and re-run.',
    ];
}

/** Room kept for the notes that say how much of a cut block was left out. */
const CUT_NOTE_RESERVE = 200;

/** The length of `parts` joined by newlines, without joining them. */
const joinedLength = (parts: readonly string[]): number => parts.reduce((sum, part) => sum + part.length, 0) + Math.max(0, parts.length - 1);

/**
 * What a child's "# Unhandled error between tests" blocks say about an
 * unattributable failure: the blocks themselves (first block first), what a
 * "Cannot call NAME() after the test run has completed" error means, and the
 * eagerly imported modules a stack frame points at, if any. Undefined when
 * stderr holds no such block, so the caller can fall back to the generic message.
 *
 * At most {@link MAX_BLOCKS_SHOWN} blocks and {@link MAX_DIAGNOSTIC_CHARS} characters
 * come back. Every block the summary sentences refer to is among those shown, the first
 * block always is, and a file or module the summary names from a stack frame comes with
 * that frame line: when it cannot be kept, the claim is left out. When the size forces text
 * out, the source-snippet lines of the last blocks go first, then the blocks not referred
 * to, last first, then (only as a last resort) the end of each remaining block (whole
 * lines, or the head of an over-long first line); every omission is noted in the text.
 *
 * @param stderr - The child's whole stderr, ANSI colours allowed
 * @param eagerModules - The absolute paths the run's coverage preload imports eagerly (the dry run's import list)
 * @param secrets - Strings (the run's tokens) that are removed from everything shown
 */
export function describeUnhandledErrors(stderr: string, eagerModules: readonly string[], secrets: readonly string[] = []): string | undefined {
    const blocks = parseUnhandledErrorBlocks(stderr, secrets);
    if(blocks.length === 0) {
        return undefined;
    }
    const lates = lateCalls(blocks, secrets);
    const modules = eagerClaims(blocks, eagerModules, secrets);
    // The claims are made with every frame, laid out, and checked: one whose frame line did not survive the layout
    // is left out, which can only make room, so the next layout keeps what the last one did. A claim list that
    // keeps changing falls back to none.
    const dropped = new Set<string>();
    for(let attempt = 0; attempt < 8; attempt++) {
        const claims: Claims = {
            lates:   lates.map(late => (late.frame !== undefined && dropped.has(keyOf(late.frame)) ? { ...late, frame: undefined } : late)),
            modules: modules.filter(claim => !dropped.has(keyOf(claim))),
        };
        const result = layOut(blocks, claims);
        const lost = [...claims.lates.slice(0, MAX_NAMED).flatMap(late => late.frame ?? []), ...claims.modules.slice(0, MAX_NAMED)].filter(claim => !result.shown(claim));
        if(lost.length === 0) {
            return result.text;
        }
        for(const claim of lost) {
            dropped.add(keyOf(claim));
        }
    }
    return layOut(blocks, { lates: lates.map(late => ({ ...late, frame: undefined })), modules: [] }).text;
}

/** The blocks to show: those the summary refers to and the first one, then the following ones, up to {@link MAX_BLOCKS_SHOWN}, in print order. */
function selectBlocks(blockCount: number, required: ReadonlySet<number>): number[] {
    const shown = new Set(required);
    for(let i = 0; i < blockCount && shown.size < MAX_BLOCKS_SHOWN; i++) {
        shown.add(i);
    }
    return [...shown].toSorted((a, b) => a - b);
}

/**
 * `text` (a block, its heading first) cut to `share` characters at line ends: the heading and as many whole lines
 * as fit, then a note of how many lines went. If not even the first line fits, its head is kept, with a note of how
 * much of it went.
 */
function cutBlock(text: string, share: number): string {
    const [heading, ...body] = text.split('\n');
    const kept: string[] = [heading];
    let used = heading.length;
    for(const line of body) {
        if(used + 1 + line.length > share) {
            if(kept.length === 1) {
                const head = Math.max(0, share - used - 1);
                kept.push(`${line.slice(0, head)}... [${line.length - head} more character(s) of this line omitted]`);
            }
            break;
        }
        used += 1 + line.length;
        kept.push(line);
    }
    const left = body.length - (kept.length - 1);
    return left > 0 ? [...kept, `    ... [${left} more line(s) of this block omitted]`].join('\n') : kept.join('\n');
}

/** What a laid-out message is, and whether a frame line made it in. */
interface LaidOut {
    text:  string
    shown: (claim: FrameClaim) => boolean
}

/**
 * The text itself, within {@link MAX_DIAGNOSTIC_CHARS}: all selected blocks in full, else with
 * the source-snippet lines of the last blocks left out, else without the blocks nothing refers
 * to (the last first; the first block always stays), else (the blocks that stay being too long
 * together) with each block's end cut.
 */
function layOut(blocks: readonly UnhandledErrorBlock[], claims: Claims): LaidOut {
    const named = [...claims.lates.slice(0, MAX_NAMED).map(late => late.block), ...claims.modules.slice(0, MAX_NAMED).map(claim => claim.block)];
    const required = new Set([0, ...named]);
    const intro = `bun's stderr holds ${blocks.length} "Unhandled error between tests" block(s), errors raised outside any individual test:`;
    let selected = selectBlocks(blocks.length, required);
    // Every index in `selected` (it only ever loses some) is a block's, and has its text here.
    const texts = new Map(selected.map(index => [index, renderBlock(blocks[index], index, blocks.length)]));
    const noSnippets = new Set<number>();
    const shownText = (index: number): string => (noSnippets.has(index) ? texts.get(index)!.bare : texts.get(index)!.full);
    // The sentences depend on which frame lines are shown, and which are shown depends on the room the sentences leave:
    // they are written for the claims being tried, and the caller checks that the frame lines made it into the layout.
    const summary = [
        ...lateCallSentences(claims.lates, blocks),
        ...eagerSentences(claims.modules),
    ];
    const parts = (): string[] => {
        const omitted = blocks.length - selected.length;
        return [
            intro,
            ...selected.map(index => shownText(index)),
            ...(omitted > 0 ? [`  ... [${omitted} more block(s) omitted]`] : []),
            ...summary,
        ];
    };
    const fits = (): boolean => joinedLength(parts()) <= MAX_DIAGNOSTIC_CHARS;

    for(const index of selected.toReversed()) {
        if(fits()) {
            break;
        }
        noSnippets.add(index);
    }
    for(const dropped of selected.filter(index => !required.has(index)).toReversed()) {
        if(fits()) {
            break;
        }
        selected = selected.filter(index => index !== dropped);
    }
    if(!fits()) {
        // What is cut is the snippet-free text of every block still selected: the first loop above only stops once the
        // text fits, so it has taken the snippets out of every block, this one included.
        const outside = parts().filter((_, position) => position === 0 || position > selected.length);
        const share = Math.max(0, Math.floor((MAX_DIAGNOSTIC_CHARS - joinedLength(outside) - selected.length) / selected.length) - CUT_NOTE_RESERVE);
        for(const index of selected) {
            const text = texts.get(index)!.bare;
            texts.set(index, { full: text, bare: cutBlock(text, share) });
        }
    }
    const shownLines = new Map(selected.map(index => [index, new Set(shownText(index).split('\n'))]));
    return {
        text:  parts().join('\n'),
        // A claim's block is one of the required ones, which are never left out of `selected`.
        shown: claim => shownLines.get(claim.block)!.has(`    ${claim.line}`),
    };
}
