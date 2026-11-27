/**
 * What stripAnsi removes from a bun child's output before the console parser and result scoring read it (src/utils/strip-ansi.ts).
 */

import { describe, expect, it } from 'bun:test';
import { stripAnsi } from '../../src/utils/strip-ansi.js';

describe('stripAnsi', () => {
    it('removes CSI sequences', () => {
        expect(stripAnsi('\u001B[2mws://x\u001B[0m')).toBe('ws://x');
    });

    it('leaves the colon form of a colour, and CSI sequences with < = > parameters, as they are: what result scoring reads depends on it', () => {
        // These are what stripAnsi did before the diagnostics were added; the diagnostics have a stripper of their own.
        expect(stripAnsi('\u001B[38:2::255:0:0mname\u001B[0m')).toBe('\u001B[38:2::255:0:0mname');
        expect(stripAnsi('\u001B[4:3munderlined\u001B[4:0m')).toBe('\u001B[4:3munderlined\u001B[4:0m');
        expect(stripAnsi('a\u001B[<1;2Mb\u001B[>4;1mc\u001B[=7hd')).toBe('a\u001B[<1;2Mb\u001B[>4;1mc\u001B[=7hd');
    });

    it('removes an OSC-8 hyperlink wrapper', () => {
        expect(stripAnsi('\u001B]8;;http://a\u0007label\u001B]8;;\u0007')).toBe('label');
    });

    it('leaves plain text untouched', () => {
        expect(stripAnsi('Listening:\n  ws://127.0.0.1:1/x')).toBe('Listening:\n  ws://127.0.0.1:1/x');
    });
});
