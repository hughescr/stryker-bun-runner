/**
 * The "# Unhandled error between tests" blocks bun prints on stderr, and what the
 * completeness gate's unattributable-failure message says about them.
 *
 * The sample is a trimmed copy of real bun stderr from a project whose app entry point
 * (matched by `mutate`, imported by no test) starts an async chain at top level that
 * rejects while bun is loading the first test file; see src/parsers/unhandled-errors.ts.
 * The rule below is bun's real one: 31 dashes.
 */

import { describe, expect, it } from 'bun:test';
import {
    describeUnhandledErrors,
    MAX_BLOCKS_SHOWN,
    MAX_DIAGNOSTIC_CHARS,
    MAX_NAME_CHARS,
    MAX_NAMED,
    MAX_SNIPPET_LINE_CHARS,
    parseUnhandledErrorBlocks
} from '../../src/parsers/unhandled-errors.js';

const MARKER = '# Unhandled error between tests';
const RULE = '-'.repeat(31);
const ESC = String.fromCodePoint(27);
/** U+2028: a line terminator that the split on \n and \r\n leaves inside a line, and that `.` does not match. */
const LINE_SEPARATOR = String.fromCodePoint(8232);

/** A block as bun prints it: marker, rule, body, rule. */
const framed = (...body: string[]): string[] => [MARKER, RULE, ...body, RULE];

const ROOT_CAUSE_BODY = [
    '31157 |       if (!isValidContainer(container))',
    '31158 |         throw Error("Target container is not a DOM element.");',
    '                      ^',
    'error: Target container is not a DOM element.',
    '      at <anonymous> (/work/webui/node_modules/react-dom/cjs/react-dom-client.development.js:31158:15)',
    '      at <anonymous> (/work/webui/src/main.tsx:206:98)',
];
const ROOT_CAUSE_BLOCK = framed(...ROOT_CAUSE_BODY);

const lateCallBody = (fn: string, ...frames: string[]): string[] => [
    `6 | ${fn}('blocks are not an edit', () => {`,
    '    ^',
    `error: Cannot call ${fn}() after the test run has completed`,
    ...frames.map(frame => `      at ${frame}`),
];
const lateCallBlock = (fn: string, file: string): string[] => framed(...lateCallBody(fn, `${file}:6:1`));

const joinLines = (...parts: string[][]): string => parts.map(p => p.join('\n')).join('\n\n');

const HEADER = [
    'src/editor/edits.test.ts:',
    '--------------------- Bun Inspector ---------------------',
    'Listening:',
    '  ws://127.0.0.1:43979/bca814ce-5f53-48b0-8fe6-7446b61cd8f2',
    '--------------------- Bun Inspector ---------------------',
    '',
];
const TAIL = [
    '',
    'src/editor/fixture.test.ts:',
    '(pass) every block in the sample WXR is valid Gutenberg content [28.46ms]',
    '',
    ' 70 pass',
    ' 1 fail',
    ' 2 errors',
    'Ran 71 tests across 11 files.',
];

const SAMPLE = joinLines(HEADER, ROOT_CAUSE_BLOCK, lateCallBlock('test', '/work/webui/src/editor/edits.test.ts'), TAIL);

const EAGER = ['/work/webui/src/i18n/index.ts', '/work/webui/src/main.tsx'];

const EAGER_SENTENCE_TAIL = [
    'The module(s) named here are in the list of files this run\'s coverage preload imports before any test runs: ',
    'files matched by your Stryker \'mutate\' globs that the tests load or name in import() or require(), and any that bun.alwaysImport keeps. ',
    'If no test needs one of them imported first (typically an entry point with top-level side effects), take it out of bun.alwaysImport, ',
    'remove the import() or require() of it that never runs, or exclude it from \'mutate\' (add a \'!<path>\' glob) and re-run.',
].join('');

const INTRO = (count: number): string => `bun's stderr holds ${count} "Unhandled error between tests" block(s), errors raised outside any individual test:`;

const describeOf = (...parts: string[][]): string => describeUnhandledErrors(joinLines(...parts), EAGER) ?? '';

describe('parseUnhandledErrorBlocks', () => {
    it('finds the blocks in order, with the file header, body lines, frame paths and late-call function', () => {
        expect(parseUnhandledErrorBlocks(SAMPLE)).toEqual([
            {
                headerFile: 'src/editor/edits.test.ts',
                lines:      ROOT_CAUSE_BODY,
                frames:     [
                    { path: '/work/webui/node_modules/react-dom/cjs/react-dom-client.development.js', line: ROOT_CAUSE_BODY[4] },
                    { path: '/work/webui/src/main.tsx', line: ROOT_CAUSE_BODY[5] },
                ],
                lateCall: undefined,
            },
            {
                headerFile: 'src/editor/edits.test.ts',
                lines:      lateCallBody('test', '/work/webui/src/editor/edits.test.ts:6:1'),
                frames:     [{ path: '/work/webui/src/editor/edits.test.ts', line: '      at /work/webui/src/editor/edits.test.ts:6:1' }],
                lateCall:   'test',
            },
        ]);
    });

    it('returns no blocks for stderr without one', () => {
        expect(parseUnhandledErrorBlocks('')).toEqual([]);
        expect(parseUnhandledErrorBlocks('error: Cannot find module "./x"\n(pass) a test\n 1 fail')).toEqual([]);
    });

    it('reads the same blocks from colour-coded output', () => {
        const coloured = SAMPLE.replaceAll(MARKER, `${ESC}[0m${ESC}[1m${ESC}[31m${MARKER}${ESC}[0m`)
            .replaceAll('error: ', `${ESC}[31merror${ESC}[0m: `)
            .replaceAll(RULE, `${ESC}[2m${RULE}${ESC}[0m`);

        expect(parseUnhandledErrorBlocks(coloured)).toEqual(parseUnhandledErrorBlocks(SAMPLE));
    });

    it('reads CRLF line endings', () => {
        expect(parseUnhandledErrorBlocks(SAMPLE.replaceAll('\n', '\r\n'))).toEqual(parseUnhandledErrorBlocks(SAMPLE));
    });

    it('keeps the last file header seen before each block, and none when no header came first', () => {
        const stderr = joinLines(
            ROOT_CAUSE_BLOCK,
            ['a/one.test.ts:', '(pass) one'],
            ROOT_CAUSE_BLOCK,
            [String.raw`b\two.test.tsx:`],
            ROOT_CAUSE_BLOCK
        );

        expect(parseUnhandledErrorBlocks(stderr).map(b => b.headerFile)).toEqual([undefined, 'a/one.test.ts', String.raw`b\two.test.tsx`]);
    });

    it('reads a Windows absolute file header, drive colon included', () => {
        const stderr = joinLines([String.raw`C:\work\a.test.ts:`], ROOT_CAUSE_BLOCK, ['::group::D:/w/b.spec.tsx:'], ROOT_CAUSE_BLOCK);

        expect(parseUnhandledErrorBlocks(stderr).map(b => b.headerFile)).toEqual([String.raw`C:\work\a.test.ts`, 'D:/w/b.spec.tsx']);
    });

    it('takes a file header only from between blocks: a header-looking line inside a block\'s own lines is not one', () => {
        const stderr = joinLines(
            ['a/one.test.ts:'],
            framed('c/first.test.ts:', 'error: x', 'b/inner.test.ts:'),
            framed('error: y'),
            ['d/between.test.ts:'],
            framed('error: z')
        );

        expect(parseUnhandledErrorBlocks(stderr).map(b => b.headerFile)).toEqual(['a/one.test.ts', 'a/one.test.ts', 'd/between.test.ts']);
    });

    it('does not take a header-looking last line of a block that has no closing rule for the header of the block after it', () => {
        const stderr = [...framed('error: x').slice(0, -1), 'b/inner.test.ts:', ...framed('error: y')].join('\n');

        expect(parseUnhandledErrorBlocks(`a/one.test.ts:\n${stderr}`).map(b => b.headerFile)).toEqual(['a/one.test.ts', 'a/one.test.ts']);
    });

    it('removes no text when it is given no secrets', () => {
        expect(parseUnhandledErrorBlocks(framed('error: Stryker was here').join('\n')).map(b => b.lines)).toEqual([['error: Stryker was here']]);
    });

    it('ends a block that has no closing rule at the next block, and at the end of the output', () => {
        const unclosed = (text: string): string[] => [MARKER, RULE, text];

        const blocks = parseUnhandledErrorBlocks([...unclosed('error: first'), '', ...unclosed('error: second')].join('\n'));

        expect(blocks.map(b => b.lines)).toEqual([['error: first'], ['error: second']]);
    });

    it('does not take the blank lines around a block as part of it, keeps the indentation of its first line, and reads an empty block as no lines', () => {
        expect(parseUnhandledErrorBlocks(framed('', '  error: boom', '').join('\n')).map(b => b.lines)).toEqual([['  error: boom']]);
        expect(parseUnhandledErrorBlocks(framed().join('\n')).map(b => b.lines)).toEqual([[]]);
    });

    describe('framing (a block is bun\'s marker at column zero, then its full-width rule, up to the next full-width rule)', () => {
        it('does not end a block at a short dashed line inside an error message', () => {
            const blocks = parseUnhandledErrorBlocks(framed('error: first part', '---', '----------', 'second part', '      at /w/a.ts:1:1').join('\n'));

            expect(blocks).toHaveLength(1);
            expect(blocks[0]?.lines).toEqual(['error: first part', '---', '----------', 'second part', '      at /w/a.ts:1:1']);
        });

        it('does not end a block at a dashed line that is longer or shorter than bun\'s rule, or has text after it', () => {
            for(const notRule of ['-'.repeat(30), '-'.repeat(32), `${RULE} x`, ` ${RULE}`]) {
                expect(parseUnhandledErrorBlocks([MARKER, RULE, 'error: a', notRule, 'error: b', RULE].join('\n')).map(b => b.lines)).toEqual([['error: a', notRule, 'error: b']]);
            }
        });

        it('does not start a block at an indented marker inside an error message', () => {
            const blocks = parseUnhandledErrorBlocks(framed('error: the log said', `  ${MARKER}`, `  ${RULE}`, 'error: after').join('\n'));

            expect(blocks.map(b => b.lines)).toEqual([['error: the log said', `  ${MARKER}`, `  ${RULE}`, 'error: after']]);
        });

        it('does not take a marker with no rule below it, a short rule, or text around it for a block', () => {
            expect(parseUnhandledErrorBlocks(`${MARKER}\nerror: boom\n${RULE}`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`${MARKER}\n---\nerror: boom\n---`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`${MARKER}\n\n${RULE}\nerror: boom\n${RULE}`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`  ${MARKER}\n${RULE}\nerror: boom\n${RULE}`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`x ${MARKER}\n${RULE}\nerror: boom\n${RULE}`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`# Unhandled error during tests\n${RULE}\nerror: boom\n${RULE}`)).toEqual([]);
            expect(parseUnhandledErrorBlocks(`${MARKER} and more\n${RULE}\nerror: boom\n${RULE}`)).toEqual([]);
        });

        it('falls back (no description) when stderr holds only a bare marker', () => {
            expect(describeUnhandledErrors(`${MARKER}\nerror: boom\n 1 fail`, EAGER)).toBeUndefined();
        });
    });

    describe('late-call detection reads only bun\'s own error line', () => {
        it('is not fooled by a source-snippet line that quotes the late-call text', () => {
            const block = parseUnhandledErrorBlocks(framed(
                '7 | const msg = "Cannot call test() after the test run has completed";',
                '                    ^',
                'error: actual failure',
                '      at /w/a.test.ts:7:1'
            ).join('\n')).at(0);

            expect(block?.lateCall).toBeUndefined();
        });

        it('is not fooled by the text inside another error message, or after other text on the line', () => {
            for(const line of ['error: wrapped: Cannot call test() after the test run has completed', 'Cannot call test() after the test run has completed', '  error: Cannot call test() after the test run has completed']) {
                expect(parseUnhandledErrorBlocks(framed(line).join('\n'))[0]?.lateCall).toBeUndefined();
            }
        });

        it('is not fooled by an error line that repeats the late-call error after more text, or that has more text after it', () => {
            for(const line of [
                'error: error: Cannot call test() after the test run has completed.',
                'error: Cannot call test() after the test run has completed. It was called from setup',
                'error: Cannot call test() after the test run has completed..',
            ]) {
                expect(parseUnhandledErrorBlocks(framed(line).join('\n'))[0]?.lateCall).toBeUndefined();
            }
        });

        it('reads the function name for each function bun can name, with or without a final full stop', () => {
            for(const fn of ['test', 'beforeAll', 'afterEach', 'describe', 'test.each', 'it']) {
                expect(parseUnhandledErrorBlocks(lateCallBlock(fn, '/a/b.test.ts').join('\n'))[0]?.lateCall).toBe(fn);
            }
            expect(parseUnhandledErrorBlocks(framed('error: Cannot call test() after the test run has completed.').join('\n'))[0]?.lateCall).toBe('test');
        });
    });

    describe('frame paths', () => {
        const pathsOf = (...frames: string[]): string[] => parseUnhandledErrorBlocks(framed('error: boom', ...frames.map(f => `      at ${f}`)).join('\n'))[0]?.frames.map(frame => frame.path) ?? [];

        it('reads each of bun\'s frame shapes, and ignores lines that are not frames', () => {
            const stderr = joinLines(framed(
                'error: boom',
                '      at fnName (/a/b.ts:1:2)',
                String.raw`      at <anonymous> (C:\work\src\main.tsx:206:98)`,
                '      at /c/d.ts:3:4',
                'this is at least a sentence: 1:2',
                'at the end'
            ));

            expect(parseUnhandledErrorBlocks(stderr)[0]?.frames.map(frame => frame.path)).toEqual(['/a/b.ts', String.raw`C:\work\src\main.tsx`, '/c/d.ts']);
        });

        it('takes the location from the last parenthesised group of a frame (item 4d)', () => {
            expect(pathsOf(
                'fn (tool) (/proj/alpha.ts:1:1)',
                'async fn [as alias] (a) (b) (/proj/beta.ts:2:2)',
                String.raw`fn (extra) (C:\proj\gamma.ts:3:3)`,
                'new Thing (file:///proj/delta.ts:4:4)'
            )).toEqual(['/proj/alpha.ts', '/proj/beta.ts', String.raw`C:\proj\gamma.ts`, '/proj/delta.ts']);
        });

        it('turns a file:// URL into its path: no scheme, no localhost host, percent-escapes decoded, no query', () => {
            expect(pathsOf(
                'file:///e/f.ts:5:6',
                'file://localhost/e/g.ts:5:6',
                'file:///C:/g/h.ts:7:8',
                'file:///w/a%20b/c%23d.ts:1:1',
                'file:///w/src/main.ts?t=17:3:4',
                'FILE:///w/upper.ts:1:1',
                'file:///w/bad%zz.ts:1:1'
            )).toEqual(['/e/f.ts', '/e/g.ts', 'C:/g/h.ts', '/w/a b/c#d.ts', '/w/src/main.ts', '/w/upper.ts', '/w/bad%zz.ts']);
        });

        it('leaves a ? or % in a plain path alone', () => {
            expect(pathsOf('/w/what?.ts:1:1', '/w/100%.ts:1:1')).toEqual(['/w/what?.ts', '/w/100%.ts']);
        });

        it('leaves out a frame that is a URL or a scheme-named module, not a file', () => {
            expect(pathsOf('ws://127.0.0.1:43979/bca814ce:1:2', 'https://example.com/a.test.ts:1:2', 'node:internal/process:9:10', 'bun:test:1:2', '/real.ts:1:1')).toEqual(['/real.ts']);
        });

        it('takes a location only when it ends with the line and column, and when one path runs from its start', () => {
            expect(pathsOf('/w/a.ts:1:2 and more', '/w/b.ts:1:2', 'fn (/w/c.ts:1:2 more)', `a${LINE_SEPARATOR}/w/d.ts:3:4`, 'a\r/w/e.ts:5:6')).toEqual(['/w/b.ts']);
        });

        it('takes a line for a frame only when it starts with "at " (after its indentation)', () => {
            const stderr = framed('error: boom', 'abc /w/a.ts:1:1', 'at/w/b.ts:1:1', 'xat /w/c.ts:1:1', '      at /w/d.ts:1:1', 'at /w/e.ts:1:1');

            expect(parseUnhandledErrorBlocks(stderr.join('\n'))[0]?.frames.map(frame => frame.path)).toEqual(['/w/d.ts', '/w/e.ts']);
        });

        it('takes a location after any amount of space following "at"', () => {
            expect(pathsOf('   /w/a.ts:1:1', '\t/w/b.ts:2:2', 'fn (/w/c.ts:3:3)')).toEqual(['/w/a.ts', '/w/b.ts', '/w/c.ts']);
        });

        it('takes the parenthesised group as the location only when the line ends with its closing parenthesis, whatever the length of the name before it', () => {
            expect(pathsOf(
                'f (/w/one.ts:1:1)',
                '/w/my dir (copy)/two.ts:2:2',
                '/w/three.ts:3:3)',
                'fn (tool) (/w/four.ts:4:4)'
            )).toEqual(['/w/one.ts', '/w/my dir (copy)/two.ts', '/w/four.ts']);
        });

        it('keeps a scheme-looking text that is not at the start of a location as part of the path', () => {
            expect(pathsOf('foo file:///a/b.ts:1:1', '/w/ab:c/d.ts:2:2', '/w/x.ts:3:3', 'ab:c:4:4')).toEqual(['foo file:///a/b.ts', '/w/ab:c/d.ts', '/w/x.ts']);
        });

        it('turns a file:// URL into a path with only its leading localhost host and its query dropped', () => {
            expect(pathsOf(
                'file:///w/localhost/a.ts:1:1',
                'file://localhost/w/localhost/b.ts:2:2',
                'file:///w/c:/c.ts:3:3',
                'file:///w/q.ts?:4:4',
                'file:///w/r.ts?a=1?b=2:5:5',
                'file://localhostx/s.ts:6:6'
            )).toEqual(['/w/localhost/a.ts', '/w/localhost/b.ts', '/w/c:/c.ts', '/w/q.ts', '/w/r.ts', 'localhostx/s.ts']);
        });
    });
});

describe('describeUnhandledErrors', () => {
    it('is undefined when stderr holds no block, so the caller falls back', () => {
        expect(describeUnhandledErrors('', EAGER)).toBeUndefined();
        expect(describeUnhandledErrors('error: Cannot find module "./x"\n 1 fail', EAGER)).toBeUndefined();
    });

    it('removes no text when it is given no secrets', () => {
        expect(describeUnhandledErrors(joinLines(framed('error: Stryker was here')), [])).toBe(`${INTRO(1)}\n  Unhandled error block 1 of 1:\n    error: Stryker was here`);
    });

    it('shows both blocks of the measured sample, names the test file and the eager module with their blocks, and gives the mutate remedy', () => {
        expect(describeUnhandledErrors(SAMPLE, EAGER)).toBe([
            INTRO(2),
            '  Unhandled error block 1 of 2:',
            '    31157 |       if (!isValidContainer(container))',
            '    31158 |         throw Error("Target container is not a DOM element.");',
            '                          ^',
            '    error: Target container is not a DOM element.',
            '          at <anonymous> (/work/webui/node_modules/react-dom/cjs/react-dom-client.development.js:31158:15)',
            '          at <anonymous> (/work/webui/src/main.tsx:206:98)',
            '  Unhandled error block 2 of 2:',
            '    6 | test(\'blocks are not an edit\', () => {',
            '        ^',
            '    error: Cannot call test() after the test run has completed',
            '          at /work/webui/src/editor/edits.test.ts:6:1',
            'bun reported `Cannot call test() after the test run has completed` for test file /work/webui/src/editor/edits.test.ts (block 2). '
            + 'bun had already ended that file\'s run when the call was made, so tests registered from that point were not run. '
            + 'An error raised outside any test, such as those in the blocks shown, is what makes bun end a run early.',
            `Stack frames point at /work/webui/src/main.tsx (block 1). ${EAGER_SENTENCE_TAIL}`,
        ].join('\n'));
    });

    describe('what is said about a late call (reviewer items 3 and 4)', () => {
        it('says only what is known: the file\'s run had ended, so later registrations did not run; not that none of its tests ran, and not that the previous block caused it', () => {
            const message = describeOf(ROOT_CAUSE_BLOCK, lateCallBlock('test', '/w/a.test.ts'));

            expect(message).not.toContain('none of them ran');
            expect(message).not.toContain('likely cause');
            expect(message).not.toContain('just before');
            expect(message).toContain(
                'bun had already ended that file\'s run when the call was made, so tests registered from that point were not run. '
                + 'An error raised outside any test, such as those in the blocks shown, is what makes bun end a run early.'
            );
        });

        it('says the same when the late call is the first block', () => {
            const message = describeOf(lateCallBlock('beforeAll', '/work/a.test.ts'));

            expect(message).toContain('bun reported `Cannot call beforeAll() after the test run has completed` for test file /work/a.test.ts (block 1). bun had already ended');
        });

        it('does not say an outside-test error ended the run early when no other block precedes the late call (item 4b)', () => {
            const first = describeOf(lateCallBlock('test', '/work/a.test.ts'));
            const after = describeOf(ROOT_CAUSE_BLOCK, lateCallBlock('test', '/work/a.test.ts'));

            expect(first).toBe([
                INTRO(1),
                '  Unhandled error block 1 of 1:',
                '    6 | test(\'blocks are not an edit\', () => {',
                '        ^',
                '    error: Cannot call test() after the test run has completed',
                '          at /work/a.test.ts:6:1',
                'bun reported `Cannot call test() after the test run has completed` for test file /work/a.test.ts (block 1). bun had already ended that file\'s run when the call was made, so tests registered from that point were not run.',
            ].join('\n'));
            expect(first).not.toContain('makes bun end a run early');
            expect(after).toContain('An error raised outside any test, such as those in the blocks shown, is what makes bun end a run early.');
        });

        it('counts only the block\'s first error: line as the late call (item 4c)', () => {
            const message = describeOf(framed(
                'error: wrapper failed: the chain was',
                'Cannot call test() after the test run has completed',
                '      at /work/a.test.ts:6:1'
            ), framed(
                'error: the second line is bun\'s',
                'error: Cannot call test() after the test run has completed',
                '      at /work/b.test.ts:6:1'
            ));

            expect(message).not.toContain('bun reported');
            expect(message).not.toContain('already ended');
        });

        it('is not triggered by a source-snippet line that quotes the late-call text (item 2)', () => {
            const message = describeOf(framed(
                '7 | const msg = "Cannot call test() after the test run has completed";',
                'error: actual failure',
                '      at /work/webui/src/main.tsx:7:1'
            ));

            expect(message).not.toContain('bun reported');
            expect(message).not.toContain('already ended');
            expect(message).toContain('error: actual failure');
            expect(message).toContain('Stack frames point at /work/webui/src/main.tsx (block 1).');
        });

        it('says the file\'s run had ended when the files of the late calls it names are all known, whether or not one it only counts has a file', () => {
            const message = describeOf(
                lateCallBlock('test', '/w/a.test.ts'),
                lateCallBlock('test', '/w/b.test.ts'),
                lateCallBlock('test', '/w/c.test.ts'),
                framed(...lateCallBody('test'))
            );

            expect(message).toContain('and 1 more. bun had already ended that file\'s run when the call was made, so tests registered from that point were not run.');
            expect(message).not.toContain('bun\'s message says');
        });

        it('says only what bun\'s message says when one of the late calls it names has no file', () => {
            const message = describeOf(lateCallBlock('test', '/w/a.test.ts'), ['x/b.test.ts:'], framed(...lateCallBody('test')));

            expect(message).toContain(
                'bun reported `Cannot call test() after the test run has completed` for test file /w/a.test.ts (block 1), '
                + '`Cannot call test() after the test run has completed` printed under the header of x/b.test.ts (block 2). '
                + 'bun\'s message says the call came after the test run had completed, so tests registered from that point were not run.'
            );
            expect(message).not.toContain('already ended');
        });

        it('names a late call of the same function once for each header it was printed under when no frame shows its file', () => {
            const message = describeOf(['a/one.test.ts:'], framed(...lateCallBody('test')), ['b/two.test.ts:'], framed(...lateCallBody('test')), ['b/two.test.ts:'], framed(...lateCallBody('test')));

            expect(message).toContain(
                'bun reported `Cannot call test() after the test run has completed` printed under the header of a/one.test.ts (block 1), '
                + '`Cannot call test() after the test run has completed` printed under the header of b/two.test.ts (block 2). '
            );
            expect(message).not.toContain('(block 3)');
        });

        it('names a late call of the same function in the same file once, whatever header it was printed under', () => {
            const message = describeOf(
                ['src/a.test.ts:'],
                framed(...lateCallBody('test', '/w/src/a.test.ts:6:1')),
                ['other/x.test.ts:'],
                framed(...lateCallBody('test', '/w/src/a.test.ts:6:1'))
            );

            expect(message).toContain('bun reported `Cannot call test() after the test run has completed` for test file /w/src/a.test.ts (block 1). bun had already ended');
            expect(message).not.toContain('(block 2)');
        });

        it('names every distinct file and function once, with their blocks, and counts the ones beyond the limit', () => {
            const files = ['/w/a.test.ts', '/w/b.test.ts', '/w/c.test.ts', '/w/d.test.ts', '/w/e.test.ts'];
            const message = describeOf(
                ROOT_CAUSE_BLOCK,
                lateCallBlock('test', files[0] ?? ''),
                lateCallBlock('test', files[0] ?? ''),
                lateCallBlock('beforeAll', files[1] ?? ''),
                lateCallBlock('afterEach', files[2] ?? ''),
                lateCallBlock('test', files[3] ?? ''),
                lateCallBlock('test', files[4] ?? '')
            );

            expect(message).toContain(
                'bun reported `Cannot call test() after the test run has completed` for test file /w/a.test.ts (block 2), '
                + '`Cannot call beforeAll() after the test run has completed` for test file /w/b.test.ts (block 4), '
                + '`Cannot call afterEach() after the test run has completed` for test file /w/c.test.ts (block 5) and 2 more. '
            );
            expect(MAX_NAMED).toBe(3);
        });
    });

    describe('which file a late call is about (item 5)', () => {
        const fileNamed = (header: string[], frames: string[]): string => describeOf(header, framed(...lateCallBody('test', ...frames)));

        it('prefers the frame that is the test file whose header was in effect over an earlier frame in a helper', () => {
            expect(fileNamed(['src/a.test.ts:'], ['register (/w/register.ts:1:2)', '/w/src/a.test.ts:3:4'])).toContain('for test file /w/src/a.test.ts (block 1)');
        });

        it('takes a frame named like a test file when none matches the header', () => {
            expect(fileNamed(['src/a.test.ts:'], ['register (/w/register.ts:1:2)', '/w/other/b.spec.ts:3:4'])).toContain('for test file /w/other/b.spec.ts (block 1)');
            expect(fileNamed([], ['register (/w/register.ts:1:2)', '/w/other/b_test.ts:3:4'])).toContain('for test file /w/other/b_test.ts (block 1)');
        });

        it('names a file for a late call only when a stack frame shows it; with only the last printed header it says so in those words (item 4a)', () => {
            for(const frames of [['register (/w/register.ts:1:2)', '/w/helper.ts:3:4'], []]) {
                const message = fileNamed(['src/a.test.ts:'], frames);

                expect(message).toContain('bun reported `Cannot call test() after the test run has completed` printed under the header of src/a.test.ts (block 1). ');
                expect(message).not.toContain('for test file');
                expect(message).not.toContain('that file\'s run');
            }
        });

        it('with only a header, says what bun reported and not that a particular file\'s run had ended (item 4a)', () => {
            expect(fileNamed(['src/a.test.ts:'], [])).toContain(
                '(block 1). bun\'s message says the call came after the test run had completed, so tests registered from that point were not run.'
            );
        });

        it('names no file when there is neither a matching frame, a test-file-named frame, nor a header, and does not say "that file\'s run" (item 4a)', () => {
            const message = fileNamed([], ['register (/w/register.ts:1:2)']);

            expect(message).toContain('bun reported `Cannot call test() after the test run has completed` (block 1). bun\'s message says the call came after the test run had completed');
            expect(message).not.toContain('for test file');
            expect(message).not.toContain('header of');
            expect(message).not.toContain('that file\'s run');
        });

        it('matches a Windows absolute header against its frame whatever the slashes and drive-letter case', () => {
            expect(fileNamed([String.raw`C:\work\a.test.ts:`], [String.raw`register (C:\work\register.ts:1:2)`, 'file:///c:/work/a.test.ts:3:4'])).toContain('for test file c:/work/a.test.ts (block 1)');
        });

        it('does not take a frame that only ends like the header for the header\'s file', () => {
            expect(fileNamed(['a.test.ts:'], ['/w/xa.test.ts:3:4', '/w/helper.ts:1:1'])).toContain('for test file /w/xa.test.ts (block 1)');
            expect(fileNamed(['a.test.ts:'], ['/w/helper.ts:1:1', '/w/sub/a.test.ts:3:4'])).toContain('for test file /w/sub/a.test.ts (block 1)');
        });

        it('takes the frame that matches the header over an earlier frame that is only named like a test file', () => {
            const earlier = '/w/other/b.test.ts:1:1';

            expect(fileNamed(['src/a.test.ts:'], [earlier, '/w/src/a.test.ts:3:4'])).toContain('for test file /w/src/a.test.ts (block 1)');
            expect(fileNamed(['a.test.ts:'], [earlier, 'a.test.ts:3:4'])).toContain('for test file a.test.ts (block 1)');
            expect(fileNamed(['src/a.test.ts:'], [earlier])).toContain('for test file /w/other/b.test.ts (block 1)');
        });

        it('reads a header that starts with ./ as the path without it, and only that ./ ', () => {
            const earlier = '/w/other/b.test.ts:1:1';

            expect(fileNamed(['./src/a.test.ts:'], [earlier, '/w/src/a.test.ts:3:4'])).toContain('for test file /w/src/a.test.ts (block 1)');
            expect(fileNamed(['src/./a.test.ts:'], [earlier, '/w/src/a.test.ts:3:4'])).toContain('for test file /w/other/b.test.ts (block 1)');
        });

        it('does not take a frame that merely starts with the header\'s path for the header\'s file', () => {
            const earlier = '/w/other/b.test.ts:1:1';

            expect(fileNamed(['src/a.test.ts:'], [earlier, '/src/a.test.ts.bak/c.test.ts:3:4'])).toContain('for test file /w/other/b.test.ts (block 1)');
            expect(fileNamed(['src/a.test.ts:'], [earlier, '/src/a.test.ts/c.test.ts:3:4'])).toContain('for test file /w/other/b.test.ts (block 1)');
        });

        it('lowercases the drive letter of a Windows header, so it matches a frame that holds it after a separator', () => {
            expect(fileNamed(['c:/w/a.test.ts:'], ['/w/other/b.test.ts:1:1', '/x/c:/w/a.test.ts:3:4'])).toContain('for test file /x/c:/w/a.test.ts (block 1)');
        });

        it('never names a URL as the test file (item 1b), and does not repeat its secret anywhere', () => {
            const uuid = 'bca814ce-5f53-48b0-8fe6-7446b61cd8f2';
            const message = describeOf(['src/a.test.ts:'], framed(...lateCallBody('test', `ws://127.0.0.1:43979/${uuid}:1:2`, 'https://x.example/b.test.ts:1:2')));

            expect(message).toContain('printed under the header of src/a.test.ts (block 1)');
            expect(message).not.toContain(uuid);
            expect(message).not.toContain('for test file');
        });
    });

    describe('which eager module is named (items 4 and 8)', () => {
        it('says nothing about an eager module when no frame points at one', () => {
            const message = describeUnhandledErrors(SAMPLE, ['/work/webui/src/other.ts']);

            expect(message).not.toContain('mutate');
            expect(message).not.toContain('Stack frames point');
            expect(describeUnhandledErrors(SAMPLE, [])).toBe(message);
        });

        it('does not name an eager module for a frame in the late-call block (the file whose run ended)', () => {
            expect(describeUnhandledErrors(joinLines(ROOT_CAUSE_BLOCK, lateCallBlock('test', '/work/webui/src/editor/edits.test.ts')), ['/work/webui/src/editor/edits.test.ts'])).not.toContain('mutate');
        });

        it('names the block that holds each frame, every module once, in frame order, and counts the modules beyond the limit', () => {
            const frames = (...paths: string[]): string[] => framed('error: x', ...paths.map(p => `      at ${p}:1:1`));
            const eager = ['/e/a.ts', '/e/b.ts', '/e/c.ts', '/e/d.ts', '/e/e.ts'];

            const message = describeUnhandledErrors(joinLines(frames('/other.ts'), frames('/e/b.ts', '/e/a.ts', '/e/b.ts'), frames('/e/d.ts', '/e/c.ts', '/e/e.ts')), eager);

            expect(message).toContain(`Stack frames point at /e/b.ts (block 2), /e/a.ts (block 2), /e/d.ts (block 3) and 2 more. ${EAGER_SENTENCE_TAIL}`);
        });

        it('matches Windows drive-letter paths whatever their slashes and the case of the drive letter', () => {
            const stderr = joinLines(framed('error: x', String.raw`      at <anonymous> (C:\work\src\main.tsx:206:98)`));

            expect(describeUnhandledErrors(stderr, ['c:/work/src/main.tsx'])).toContain('Stack frames point at c:/work/src/main.tsx (block 1).');
            expect(describeUnhandledErrors(stderr, ['C:/work/src/main.tsx'])).toContain('Stack frames point at C:/work/src/main.tsx (block 1).');
            expect(describeUnhandledErrors(stderr, [String.raw`C:\work\src\main.tsx`])).toContain('(block 1).');
            expect(describeUnhandledErrors(stderr, ['C:/work/src/other.tsx'])).not.toContain('mutate');
        });

        it('matches a file:// frame to the eager module: scheme, localhost, escapes and query dropped', () => {
            for(const frame of ['file:///w/src/main.ts', 'file://localhost/w/src/main.ts', 'file:///w/src/main.ts?v=3', 'file:///w/s%72c/main.ts']) {
                expect(describeUnhandledErrors(joinLines(framed('error: x', `      at ${frame}:1:1`)), ['/w/src/main.ts'])).toContain('Stack frames point at /w/src/main.ts (block 1).');
            }
            expect(describeUnhandledErrors(joinLines(framed('error: x', '      at file:///C:/w/src/main.ts:1:1')), [String.raw`c:\w\src\main.ts`])).toContain('(block 1).');
        });

        it('does not turn a backslash into a slash in a POSIX path: a backslash file name is not the slash path', () => {
            const stderr = joinLines(framed('error: x', String.raw`      at /w/src\main.ts:1:1`));

            expect(describeUnhandledErrors(stderr, ['/w/src/main.ts'])).not.toContain('mutate');
            expect(describeUnhandledErrors(stderr, [String.raw`/w/src\main.ts`])).toContain(String.raw`Stack frames point at /w/src\main.ts (block 1).`);
        });

        it('is case-sensitive: /w/Main.ts is not the eager module /w/main.ts', () => {
            expect(describeUnhandledErrors(joinLines(framed('error: x', '      at /w/Main.ts:1:1')), ['/w/main.ts'])).not.toContain('mutate');
        });

        it('does not take a path that merely ends like an eager module for it', () => {
            const stderr = joinLines(framed('error: x', '      at /other/work/src/main.tsx:1:1', '      at /work/src/main.tsx.map:1:1'));

            expect(describeUnhandledErrors(stderr, ['/work/src/main.tsx'])).not.toContain('mutate');
        });

        it('does not name an eager module for a frame that is a URL', () => {
            const url = 'https://h.example/work/src/main.tsx';

            expect(describeUnhandledErrors(joinLines(framed('error: x', `      at ${url}:1:1`)), [url, '/work/src/main.tsx'])).not.toContain('mutate');
        });
    });

    describe('redaction (item 1)', () => {
        const URL_SECRET = 'bca814ce-5f53-48b0-8fe6-7446b61cd8f2';

        it('redacts the path of a websocket URL whatever the case of its scheme', () => {
            const message = describeOf(framed(`error: dial WS://127.0.0.1:43979/${URL_SECRET} failed`, 'again Wss://host.example:1/tok/en!', `and ws://h:2/${URL_SECRET}`));

            expect(message).toContain('    error: dial WS://127.0.0.1:43979/[redacted] failed');
            expect(message).toContain('    again Wss://host.example:1/[redacted]');
            expect(message).toContain('    and ws://h:2/[redacted]');
            expect(message).not.toContain(URL_SECRET);
        });

        it('redacts every URL on a line', () => {
            const message = describeOf(framed(`error: first ws://a:1/${URL_SECRET} then WSS://b:2/${URL_SECRET}-x done`));

            expect(message).toContain('    error: first ws://a:1/[redacted] then WSS://b:2/[redacted]');
            expect(message).not.toContain(URL_SECRET);
        });

        it('redacts an address right after a colon-form colour sequence, whose final m must not hide the address from the match (item 1a)', () => {
            const message = describeOf(framed(`error: dial ${ESC}[38:2::255:0:0mws://127.0.0.1:43979/${URL_SECRET}${ESC}[0m failed`, `error: and ${ESC}[4:3mWS://h:2/${URL_SECRET}${ESC}[4:0m`));

            expect(message).toContain('    error: dial ws://127.0.0.1:43979/[redacted] failed');
            expect(message).toContain('    error: and WS://h:2/[redacted]');
            expect(message).not.toContain(URL_SECRET);
        });

        it('redacts what a percent-escaped frame path decodes to, wherever the summary repeats it (item 1b)', () => {
            const token = 'tok-1234';
            const encoded = '%74ok-1234';
            const stderr = joinLines(
                ['src/a.test.ts:'],
                framed('error: x', `      at file:///work/${encoded}/main.ts:1:1`),
                framed(...lateCallBody('test', `file:///work/${encoded}/a.test.ts:6:1`))
            );

            const message = describeUnhandledErrors(stderr, [`/work/${token}/main.ts`], [token]) ?? '';

            expect(message).toContain('for test file /work/[redacted]/a.test.ts (block 2)');
            expect(message).toContain('Stack frames point at /work/[redacted]/main.ts (block 1).');
            expect(message).not.toContain(token);
        });

        it('removes the run\'s tokens, wherever they appear in a block', () => {
            const stderr = joinLines(framed('error: bad token tok-1234', '      at fn (/w/tok-1234/a.ts:1:1)'));

            expect(describeUnhandledErrors(stderr, [], ['tok-1234'])).toBe([
                INTRO(1),
                '  Unhandled error block 1 of 1:',
                '    error: bad token [redacted]',
                '          at fn (/w/[redacted]/a.ts:1:1)',
            ].join('\n'));
            expect(parseUnhandledErrorBlocks(stderr, ['tok-1234'])[0]?.frames.map(frame => frame.path)).toEqual(['/w/[redacted]/a.ts']);
        });

        it('redacts the inspector\'s browser URL, which carries the same secret in its fragment', () => {
            const message = describeOf(framed(`error: see https://debug.bun.sh/#127.0.0.1:43979/${URL_SECRET}`));

            expect(message).toContain('    error: see https://debug.bun.sh/#[redacted]');
            expect(message).not.toContain(URL_SECRET);
        });

        it('does not bring redacted text back through a name in the summary: a URL frame is not a file, so no name is taken from it', () => {
            const message = describeOf(framed(...lateCallBody('test', `WS://127.0.0.1:43979/${URL_SECRET}:1:2`)));

            expect(message).not.toContain(URL_SECRET);
            expect(message).toContain('bun reported `Cannot call test() after the test run has completed` (block 1).');
            expect(message).not.toContain('for test file');
        });

        it('redacts a module name that carries a URL', () => {
            // The frame's escapes hide the URL from the redaction of the block; the module's name is the decoded path.
            const stderr = joinLines(framed('error: x', `      at file:///w/ws:%2F%2Fh:1/%62${URL_SECRET.slice(1)}/m.ts:1:1`));

            const message = describeUnhandledErrors(stderr, [`/w/ws://h:1/${URL_SECRET}/m.ts`]) ?? '';

            expect(message).toContain('Stack frames point at /w/ws://h:1/[redacted] (block 1).');
            expect(message).not.toContain(URL_SECRET);
        });

        it('strips colour codes from what it shows', () => {
            const coloured = joinLines(framed(`${ESC}[31merror${ESC}[0m: ${ESC}[1mboom${ESC}[0m`, `      at ${ESC}[2m/e/a.ts:1:1${ESC}[0m`));

            expect(describeUnhandledErrors(coloured, ['/e/a.ts'])).toBe([
                INTRO(1),
                '  Unhandled error block 1 of 1:',
                '    error: boom',
                '          at /e/a.ts:1:1',
                `Stack frames point at /e/a.ts (block 1). ${EAGER_SENTENCE_TAIL}`,
            ].join('\n'));
        });
    });

    describe('limits (item 6)', () => {
        const numbered = (n: number): string[] => framed(`error: failure number ${n}`);

        it('states its bounds', () => {
            expect([MAX_BLOCKS_SHOWN, MAX_DIAGNOSTIC_CHARS, MAX_SNIPPET_LINE_CHARS, MAX_NAME_CHARS, MAX_NAMED]).toEqual([20, 16_000, 300, 200, 3]);
        });

        it('shows every block up to the limit, first block first, with no note', () => {
            const message = describeOf(...Array.from({ length: MAX_BLOCKS_SHOWN }, (_, i) => numbered(i + 1)));

            expect(message).toContain('  Unhandled error block 1 of 20:\n    error: failure number 1\n  Unhandled error block 2 of 20:');
            expect(message).toContain('  Unhandled error block 20 of 20:\n    error: failure number 20');
            expect(message).not.toContain('omitted');
        });

        it('shows the first blocks beyond the limit as omitted, counted', () => {
            const message = describeOf(...Array.from({ length: MAX_BLOCKS_SHOWN + 5 }, (_, i) => numbered(i + 1)));

            expect(message).toBe([
                INTRO(25),
                ...Array.from({ length: MAX_BLOCKS_SHOWN }, (_, i) => `  Unhandled error block ${i + 1} of 25:\n    error: failure number ${i + 1}`),
                '  ... [5 more block(s) omitted]',
            ].join('\n'));
        });

        it('shows the blocks the summary refers to even when they come after the limit, and nothing is said about a module it does not show', () => {
            const frames = framed('error: the cause', '      at /work/webui/src/main.tsx:1:1');
            const parts = [...Array.from({ length: 24 }, (_, i) => numbered(i + 1)), frames, lateCallBlock('test', '/w/a.test.ts')];

            const message = describeOf(...parts);

            expect(message).toContain('  Unhandled error block 25 of 26:\n    error: the cause');
            expect(message).toContain('  Unhandled error block 26 of 26:');
            expect(message).toContain('  Unhandled error block 18 of 26:');
            expect(message).not.toContain('  Unhandled error block 19 of 26:');
            expect(message).toContain('  ... [6 more block(s) omitted]');
            expect(message).toContain('for test file /w/a.test.ts (block 26)');
            expect(message).toContain('Stack frames point at /work/webui/src/main.tsx (block 25).');
        });

        it('has no per-block character cap: a long block is shown whole while the total fits', () => {
            const frames = Array.from({ length: 80 }, (_, i) => `      at fn${i} (/w/src/file${i}.ts:${i}:1)`);
            const longError = `error: ${'e'.repeat(2000)}`;

            const message = describeOf(framed(longError, ...frames));

            expect(message).toContain(`    ${longError}\n`);
            expect(message).toContain('          at fn79 (/w/src/file79.ts:79:1)');
            expect(message).not.toContain('omitted');
            expect(message.length).toBeGreaterThan(1500);
        });

        it('cuts a numbered source-snippet line at MAX_SNIPPET_LINE_CHARS, says how much went, and leaves a line of exactly that length whole', () => {
            const exact = `12 | ${'a'.repeat(MAX_SNIPPET_LINE_CHARS - 5)}`;
            const long = `13 | ${'b'.repeat(MAX_SNIPPET_LINE_CHARS + 25)}`;
            expect(exact).toHaveLength(MAX_SNIPPET_LINE_CHARS);

            const message = describeOf(framed(exact, long, 'error: boom'));

            expect(message).toContain(`\n    ${exact}\n    ${long.slice(0, MAX_SNIPPET_LINE_CHARS)}... [${long.length - MAX_SNIPPET_LINE_CHARS} more character(s) of this line omitted]\n`);
        });

        it('cuts an indented numbered source-snippet line, and a caret line of any number of carets, at MAX_SNIPPET_LINE_CHARS', () => {
            const indented = `   7 | ${'a'.repeat(MAX_SNIPPET_LINE_CHARS + 40)}`;
            const carets = `${' '.repeat(MAX_SNIPPET_LINE_CHARS + 50)}^^^`;

            const message = describeOf(framed(indented, carets, 'error: boom'));

            expect(message).toContain(`\n    ${indented.slice(0, MAX_SNIPPET_LINE_CHARS)}... [${indented.length - MAX_SNIPPET_LINE_CHARS} more character(s) of this line omitted]\n`);
            expect(message).toContain(`\n    ${carets.slice(0, MAX_SNIPPET_LINE_CHARS)}... [${carets.length - MAX_SNIPPET_LINE_CHARS} more character(s) of this line omitted]\n`);
        });

        it('takes a line for source snippet only when the whole line is a line number and a pipe, or carets: other long lines are kept whole', () => {
            const long = 'x'.repeat(MAX_SNIPPET_LINE_CHARS + 40);
            const lines = [`error: ${long} 5 | y`, `${long} ^`, `${long} ^^`, `^ ${long}`, `^^ ${long}`];

            const message = describeOf(framed(...lines));

            expect(message).toBe([INTRO(1), '  Unhandled error block 1 of 1:', ...lines.map(line => `    ${line}`)].join('\n'));
        });

        it('never cuts an error line or a stack-frame line for length alone, however long', () => {
            const longError = `error: ${'e'.repeat(MAX_SNIPPET_LINE_CHARS * 3)}`;
            const longFrame = `      at ${'f'.repeat(MAX_SNIPPET_LINE_CHARS * 3)} (/w/${'p'.repeat(MAX_SNIPPET_LINE_CHARS * 2)}.ts:1:1)`;
            const longDetail = `    ${'d'.repeat(MAX_SNIPPET_LINE_CHARS * 3)}`;

            const message = describeOf(framed(longError, longFrame, longDetail));

            expect(message).toContain(`    ${longError}\n    ${longFrame}\n    ${longDetail}`);
            expect(message).not.toContain('omitted');
        });

        it('when the total is too long, leaves out source-snippet lines before anything else, the last block\'s first, and says how many', () => {
            const snippet = (n: number): string[] => Array.from({ length: 30 }, (_, i) => `${i + 1} | ${'s'.repeat(250)} ${n}`);
            const parts = Array.from({ length: 4 }, (_, i) => framed(...snippet(i), `error: failure number ${i + 1}`, `      at /w/src/f${i}.ts:1:1`));
            expect(joinLines(...parts).length).toBeGreaterThan(MAX_DIAGNOSTIC_CHARS);

            const message = describeOf(...parts);

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            // the last block lost its snippets first; as much of the earlier ones as fits stays
            expect(message).toContain('  Unhandled error block 4 of 4:\n    ... [30 source line(s) omitted]\n    error: failure number 4\n          at /w/src/f3.ts:1:1');
            expect(message).toContain('  Unhandled error block 1 of 4:\n    1 | sss');
            expect(message).toContain('error: failure number 1');
            expect(message).not.toContain('more block(s) omitted');
        });

        it('when snippets alone do not make it fit, leaves out the last blocks nothing refers to, and says how many', () => {
            const frames = Array.from({ length: 150 }, (_, i) => `      at fn${i} (/w/src/${'x'.repeat(40)}${i}.ts:${i}:1)`);
            const parts = Array.from({ length: 6 }, (_, i) => framed('1 | snippet', `error: failure number ${i + 1}`, ...frames));

            const message = describeOf(...parts);

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).toContain('  Unhandled error block 1 of 6:\n    ... [1 source line(s) omitted]\n    error: failure number 1');
            expect(message).toMatch(/\n {2}\.\.\. \[\d+ more block\(s\) omitted\]$/);
            expect(message).not.toContain('error: failure number 6');
        });

        it('keeps the late-call block and the block with the eager frame when dropping the others', () => {
            const frames = Array.from({ length: 60 }, (_, i) => `      at fn${i} (/w/src/${'x'.repeat(40)}${i}.ts:${i}:1)`);
            const filler = (i: number): string[] => framed(`error: filler ${i}`, ...frames);
            const parts = [
                filler(1), filler(2), filler(3), filler(4),
                framed('error: the cause', ...frames, '      at /work/webui/src/main.tsx:1:1'),
                filler(6), filler(7), filler(8),
                lateCallBlock('test', '/w/a.test.ts'),
            ];

            const message = describeOf(...parts);

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).toContain('  Unhandled error block 1 of 9:');
            expect(message).toContain('  Unhandled error block 5 of 9:\n    error: the cause');
            expect(message).toContain('  Unhandled error block 9 of 9:');
            expect(message).toContain('for test file /w/a.test.ts (block 9)');
            expect(message).toContain('Stack frames point at /work/webui/src/main.tsx (block 5).');
            expect(message).not.toContain('error: filler 8');
            expect(message).toContain('more block(s) omitted]');
        });

        it('as a last resort cuts the end of each block that has to stay at a line end, noting how many lines went, within the bound', () => {
            const huge = (label: string, module: string): string[] => framed(`error: ${label}`, `      at ${module}:1:1`, ...Array.from({ length: 4000 }, (_, i) => `      at fn${i} (/w/src/file${i}.ts:${i}:1)`));
            const eager = ['/m/a.ts', '/m/b.ts', '/m/c.ts'];

            const message = describeUnhandledErrors(joinLines(huge('cause a', '/m/a.ts'), huge('cause b', '/m/b.ts'), huge('other', '/x.ts'), lateCallBlock('test', '/w/a.test.ts'), huge('cause c', '/m/c.ts')), eager) ?? '';

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            // blocks 1, 2, 4 and 5 stay (the summary names them), each cut to its share; block 3 goes
            expect(message.match(/\n {4}\.\.\. \[\d+ more line\(s\) of this block omitted\]/g)).toHaveLength(3);
            expect(message).toContain('  Unhandled error block 1 of 5:\n    error: cause a\n          at /m/a.ts:1:1\n          at fn0 (/w/src/file0.ts:0:1)');
            expect(message).toContain('  Unhandled error block 4 of 5:\n    ... [2 source line(s) omitted]\n    error: Cannot call test() after the test run has completed');
            expect(message).not.toContain('error: other');
            expect(message).toContain('  ... [1 more block(s) omitted]');
            expect(message).toContain('for test file /w/a.test.ts (block 4)');
            expect(message).toContain('Stack frames point at /m/a.ts (block 1), /m/b.ts (block 2), /m/c.ts (block 5).');
        });

        it('always shows the first block, cutting an error line that alone exceeds the budget to its head, with a note (item 5a)', () => {
            const long = `error: ${'e'.repeat(MAX_DIAGNOSTIC_CHARS * 2)}`;

            const message = describeOf(framed(long, '      at /w/a.ts:1:1'));

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).not.toContain('more block(s) omitted');
            expect(message.startsWith(`${INTRO(1)}\n  Unhandled error block 1 of 1:\n    error: eeeeeeeeee`)).toBe(true);
            expect(message).toMatch(/\.\.\. \[\d+ more character\(s\) of this line omitted\]\n {4}\.\.\. \[1 more line\(s\) of this block omitted\]$/);
        });

        it('keeps the first block when later blocks have to go, and says how many went', () => {
            const long = (n: number): string[] => framed(`error: ${String(n).repeat(MAX_DIAGNOSTIC_CHARS)}`);

            const message = describeOf(long(1), long(2), long(3));

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).toContain('  Unhandled error block 1 of 3:\n    error: 1111');
            expect(message).toMatch(/\n {2}\.\.\. \[2 more block\(s\) omitted\]$/);
        });

        describe('a file or module named from a stack frame comes with that frame line, or is not named (item 5b)', () => {
            const frames = Array.from({ length: 300 }, (_, i) => `      at fn${i} (/w/src/${'x'.repeat(40)}${i}.ts:${i}:1)`);

            it('names a module whose frame line is among the lines shown', () => {
                const message = describeUnhandledErrors(joinLines(framed('error: x', '      at /m/a.ts:1:1', ...frames)), ['/m/a.ts']) ?? '';

                expect(message).toContain('          at /m/a.ts:1:1\n');
                expect(message).toContain('Stack frames point at /m/a.ts (block 1).');
            });

            it('does not name a module whose frame line had to be cut off, and says nothing about it', () => {
                const message = describeUnhandledErrors(joinLines(framed('error: x', ...frames, '      at /m/a.ts:1:1')), ['/m/a.ts']) ?? '';

                expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
                expect(message).toMatch(/\.\.\. \[\d+ more line\(s\) of this block omitted\]/);
                expect(message).not.toContain('/m/a.ts');
                expect(message).not.toContain('Stack frames point');
                expect(message).not.toContain('mutate');
            });

            it('does not name a test file whose frame line had to be cut off: it falls back to the header, then to nothing', () => {
                const late = framed('error: Cannot call test() after the test run has completed', ...frames, '      at /w/src/a.test.ts:6:1');

                const withHeader = describeUnhandledErrors(joinLines(['src/a.test.ts:'], late), []) ?? '';
                const without = describeUnhandledErrors(joinLines(late), []) ?? '';

                expect(withHeader).toContain('bun reported `Cannot call test() after the test run has completed` printed under the header of src/a.test.ts (block 1). ');
                expect(withHeader).not.toContain('for test file');
                expect(without).toContain('bun reported `Cannot call test() after the test run has completed` (block 1). ');
                expect(without).not.toContain('/w/src/a.test.ts');
            });

            it('keeps the claims whose frames survived while dropping those whose frames did not', () => {
                const message = describeUnhandledErrors(
                    joinLines(framed('error: x', '      at /m/kept.ts:1:1', ...frames, '      at /m/lost.ts:1:1')),
                    ['/m/kept.ts', '/m/lost.ts']
                ) ?? '';

                expect(message).toContain('Stack frames point at /m/kept.ts (block 1). ');
                expect(message).not.toContain('/m/lost.ts');
            });
        });

        it('keeps a name or path repeated in the summary to MAX_NAME_CHARS, noting how much went, so a huge name cannot make a huge message', () => {
            const fn = 'f'.repeat(3000);
            const file = `/w/${'d'.repeat(3000)}.test.ts`;
            const module = `/m/${'m'.repeat(3000)}.ts`;
            const stderr = joinLines(
                framed(`error: Cannot call ${fn}() after the test run has completed`, `      at ${file}:1:1`),
                framed('error: x', `      at ${module}:1:1`)
            );

            const message = describeUnhandledErrors(stderr, [module]) ?? '';

            expect(message).toContain(`\`Cannot call ${'f'.repeat(MAX_NAME_CHARS)}... [${3000 - MAX_NAME_CHARS} more character(s) omitted]() after the test run has completed\``);
            expect(message).toContain(`for test file ${file.slice(0, MAX_NAME_CHARS)}... [${file.length - MAX_NAME_CHARS} more character(s) omitted] (block 1)`);
            expect(message).toContain(`Stack frames point at ${module.slice(0, MAX_NAME_CHARS)}... [${module.length - MAX_NAME_CHARS} more character(s) omitted] (block 2)`);
            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
        });

        it('keeps a name of exactly MAX_NAME_CHARS whole', () => {
            const file = `/w/${'d'.repeat(MAX_NAME_CHARS - '/w/.test.ts'.length)}.test.ts`;
            expect(file).toHaveLength(MAX_NAME_CHARS);

            expect(describeOf(framed(...lateCallBody('test', `${file}:1:1`)))).toContain(`for test file ${file} (block 1)`);
        });

        it('never exceeds MAX_DIAGNOSTIC_CHARS, whatever the input', () => {
            const huge = Array.from({ length: 2000 }, (_, i) => `      at fn${i} (/w/${'x'.repeat(100)}${i}.ts:${i}:1)`);
            const worst = Array.from({ length: 60 }, (_, i) => framed(`error: ${'e'.repeat(5000)}`, ...huge.slice(0, 50), ...(i % 3 === 0 ? [`      at /m/mod${i}.ts:1:1`] : [])));
            const eager = Array.from({ length: 30 }, (_, i) => `/m/mod${i}.ts`);

            const message = describeUnhandledErrors(joinLines(...worst, lateCallBlock('test', '/w/a.test.ts')), eager) ?? '';

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).toContain('for test file /w/a.test.ts (block 61)');
        });
    });

    describe('the size limit and where blocks are cut, to the character', () => {
        const HEADING = '  Unhandled error block 1 of 1:';
        /** The characters the room kept for the notes of a cut block takes off each block's share (CUT_NOTE_RESERVE in src/parsers/unhandled-errors.ts). */
        const CUT_NOTE_RESERVE = 200;
        /** The most characters of a one-block message's block, heading included, before it is cut: what is left of the limit after the intro and its newline, less the reserve. */
        const SHARE = MAX_DIAGNOSTIC_CHARS - INTRO(1).length - 1 - CUT_NOTE_RESERVE;
        const frames = (count: number): string[] => Array.from({ length: count }, (_, i) => `      at fn${i} (/w/src/${'x'.repeat(40)}${i}.ts:${i}:1)`);

        it('keeps a message of exactly MAX_DIAGNOSTIC_CHARS whole, and cuts one a character longer', () => {
            const lead = `${INTRO(1)}\n${HEADING}\n    error: `;
            const exact = describeOf(framed(`error: ${'e'.repeat(MAX_DIAGNOSTIC_CHARS - lead.length)}`));
            const over = describeOf(framed(`error: ${'e'.repeat(MAX_DIAGNOSTIC_CHARS - lead.length + 1)}`));

            expect(exact).toBe(`${lead}${'e'.repeat(MAX_DIAGNOSTIC_CHARS - lead.length)}`);
            expect(exact).toHaveLength(MAX_DIAGNOSTIC_CHARS);
            expect(over.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(over).toContain('more character(s) of this line omitted]');
        });

        it('keeps a first line that ends exactly at the end of the block\'s share, and cuts the line after it', () => {
            const line = 'a'.repeat(SHARE - HEADING.length - 1 - 4);

            const message = describeOf(framed(line, 'z'.repeat(20_000)));

            expect(message).toBe(`${INTRO(1)}\n${HEADING}\n    ${line}\n    ... [1 more line(s) of this block omitted]`);
        });

        it('cuts a first line that is a character past the end of the block\'s share to its head, and says how much of it went', () => {
            const line = 'a'.repeat(SHARE - HEADING.length - 4);
            const shown = `    ${line}`;
            const head = SHARE - HEADING.length - 1;

            const message = describeOf(framed(line, 'z'.repeat(20_000)));

            expect(shown).toHaveLength(head + 1);
            expect(message).toBe(`${INTRO(1)}\n${HEADING}\n${shown.slice(0, head)}... [1 more character(s) of this line omitted]\n    ... [1 more line(s) of this block omitted]`);
        });

        it('cuts the head of a first line that is far past the end of the share exactly where the share ends, and says how much of it went', () => {
            const line = 'b'.repeat(30_000);
            const head = SHARE - HEADING.length - 1;

            const message = describeOf(framed(line));

            const shown = `    ${line}`;

            expect(message).toBe(`${INTRO(1)}\n${HEADING}\n${shown.slice(0, head)}... [${shown.length - head} more character(s) of this line omitted]`);
            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
        });

        it('adds up the lines it keeps: a second line that ends exactly at the end of the share stays, one a character past it goes', () => {
            const first = 'f'.repeat(6);
            const room = SHARE - HEADING.length - 1 - (4 + first.length) - 1;
            const fitting = 's'.repeat(room - 4);
            const past = 's'.repeat(room - 4 + 1);

            expect(describeOf(framed(first, fitting, 'z'.repeat(20_000)))).toBe(
                `${INTRO(1)}\n${HEADING}\n    ${first}\n    ${fitting}\n    ... [1 more line(s) of this block omitted]`
            );
            expect(describeOf(framed(first, past, 'z'.repeat(20_000)))).toBe(
                `${INTRO(1)}\n${HEADING}\n    ${first}\n    ... [2 more line(s) of this block omitted]`
            );
        });

        it('leaves room for the summary sentences when it cuts a block', () => {
            const file = `/w/${'d'.repeat(180)}.test.ts`;
            const late = framed('error: Cannot call test() after the test run has completed', `      at ${file}:1:1`, ...frames(4000));

            const message = describeUnhandledErrors(joinLines(late), []) ?? '';

            expect(message).toContain(`for test file ${file} (block 1)`);
            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message.length).toBeGreaterThan(MAX_DIAGNOSTIC_CHARS - 1000);
        });

        it('says how many source lines a block that ends in them leaves out, when it has to', () => {
            const snippet = Array.from({ length: 30 }, (_, i) => `${i + 1} | ${'s'.repeat(250)}`);
            const parts = Array.from({ length: 4 }, (_, i) => framed(`error: failure number ${i + 1}`, ...snippet));

            const message = describeOf(...parts);

            expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            expect(message).toContain('  Unhandled error block 4 of 4:\n    error: failure number 4\n    ... [30 source line(s) omitted]');
        });

        it('shows the blocks in print order, the ones the summary refers to among the first ones', () => {
            const eager = (i: number): string[] => framed('error: x', `      at /e/m${i}.ts:1:1`);
            const parts = [...Array.from({ length: 25 }, (_, i) => framed(`error: failure number ${i + 1}`)), eager(1), eager(2)];

            const message = describeUnhandledErrors(joinLines(...parts), ['/e/m1.ts', '/e/m2.ts']) ?? '';
            const positions = [1, 2, 18, 26, 27].map(n => message.indexOf(`  Unhandled error block ${n} of 27:`));

            expect(message).not.toContain('  Unhandled error block 19 of 27:');
            expect(positions.every(position => position >= 0)).toBe(true);
            expect(positions).toEqual(positions.toSorted((a, b) => a - b));
        });

        describe('only the first MAX_NAMED late calls and modules make their blocks required', () => {
            const filler = Array.from({ length: 24 }, (_, i) => framed(`error: failure number ${i + 2}`));

            it('shows the block of the first three eager modules, and not that of the fourth, which comes after the limit', () => {
                const eager = (i: number): string[] => framed('error: x', `      at /e/m${i}.ts:1:1`);

                const message = describeUnhandledErrors(joinLines(framed('error: failure number 1'), ...filler, eager(1), eager(2), eager(3), eager(4)), ['/e/m1.ts', '/e/m2.ts', '/e/m3.ts', '/e/m4.ts']) ?? '';

                expect(message).toContain('  Unhandled error block 28 of 29:');
                expect(message).not.toContain('  Unhandled error block 29 of 29:');
                expect(message).toContain('  ... [9 more block(s) omitted]\n');
                expect(message).toContain('Stack frames point at /e/m1.ts (block 26), /e/m2.ts (block 27), /e/m3.ts (block 28) and 1 more. ');
            });

            it('shows the block of the first three late calls, and not that of the fourth, which comes after the limit', () => {
                const message = describeOf(framed('error: failure number 1'), ...filler, lateCallBlock('test', '/w/a.test.ts'), lateCallBlock('test', '/w/b.test.ts'), lateCallBlock('test', '/w/c.test.ts'), lateCallBlock('test', '/w/d.test.ts'));

                expect(message).toContain('  Unhandled error block 28 of 29:');
                expect(message).not.toContain('  Unhandled error block 29 of 29:');
                expect(message).toContain('  ... [9 more block(s) omitted]\n');
                expect(message).toContain('for test file /w/c.test.ts (block 28) and 1 more. ');
            });
        });

        describe('a claim whose frame line had to be cut off is dropped, and the others are kept', () => {
            it('drops a late call\'s file whose frame was cut off, and keeps an eager module whose frame was not', () => {
                const late = framed('error: Cannot call test() after the test run has completed', ...frames(300), '      at /w/src/a.test.ts:6:1');
                const module = framed('error: x', '      at /m/a.ts:1:1', ...frames(300));

                const message = describeUnhandledErrors(joinLines(['src/a.test.ts:'], late, module), ['/m/a.ts']) ?? '';

                expect(message).toContain('bun reported `Cannot call test() after the test run has completed` printed under the header of src/a.test.ts (block 1). ');
                expect(message).not.toContain('for test file');
                expect(message).toContain('Stack frames point at /m/a.ts (block 2). ');
                expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            });

            it('looks only at the modules it names: one it only counts, whose frame was cut off, is still counted', () => {
                const block = framed('error: x', '      at /m/a.ts:1:1', '      at /m/b.ts:1:1', '      at /m/c.ts:1:1', ...frames(300), '      at /m/d.ts:1:1', '      at /m/e.ts:1:1');

                const message = describeUnhandledErrors(joinLines(block), ['/m/a.ts', '/m/b.ts', '/m/c.ts', '/m/d.ts', '/m/e.ts']) ?? '';

                expect(message).toContain('Stack frames point at /m/a.ts (block 1), /m/b.ts (block 1), /m/c.ts (block 1) and 2 more. ');
            });

            it('gives up naming modules when frame after frame has to be dropped for more rounds than it will try (8)', () => {
                // 24 modules whose frame is the last line of a block that gets cut (3 are named, and so checked, per round),
                // then 3 whose frame is the first line of a block: only the ninth round would name those.
                const lost = (i: number): string[] => framed('error: x', ...frames(150), `      at /m/lost${i}.ts:1:1`);
                const kept = (i: number): string[] => framed('error: x', `      at /m/kept${i}.ts:1:1`, ...frames(150));
                const parts = [...Array.from({ length: 24 }, (_, i) => lost(i)), ...Array.from({ length: 3 }, (_, i) => kept(i))];
                const eager = [...Array.from({ length: 24 }, (_, i) => `/m/lost${i}.ts`), ...Array.from({ length: 3 }, (_, i) => `/m/kept${i}.ts`)];

                const message = describeUnhandledErrors(joinLines(...parts), eager) ?? '';

                expect(message).toStartWith(INTRO(27));
                expect(message).not.toContain('Stack frames point');
                expect(message.length).toBeLessThanOrEqual(MAX_DIAGNOSTIC_CHARS);
            });
        });
    });

    it('shows an empty block as such', () => {
        expect(describeOf(framed())).toBe(`${INTRO(1)}\n  Unhandled error block 1 of 1:\n    (empty)`);
    });
});
