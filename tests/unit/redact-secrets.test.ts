/**
 * What is removed from a bun child's output before it is shown or saved (src/utils/redact-secrets.ts).
 */

import { describe, expect, it } from 'bun:test';
import { cleanDiagnosticText, escapeControlCharacters, redactSecrets, stripAnsiForDiagnostics } from '../../src/utils/redact-secrets.js';

const SECRET = 'bca814ce-5f53-48b0-8fe6-7446b61cd8f2';

describe('redactSecrets', () => {
    it('keeps the host and port of a websocket address and removes its path, whatever the case of the scheme', () => {
        expect(redactSecrets(`ws://127.0.0.1:43979/${SECRET}`)).toBe('ws://127.0.0.1:43979/[redacted]');
        expect(redactSecrets(`WS://127.0.0.1:43979/${SECRET}`)).toBe('WS://127.0.0.1:43979/[redacted]');
        expect(redactSecrets('Wss://example.test:1/a/b/c')).toBe('Wss://example.test:1/[redacted]');
    });

    it('removes every address on a line, and leaves the text around them', () => {
        expect(redactSecrets(`one ws://a:1/${SECRET} two WSS://b:2/${SECRET} three`)).toBe('one ws://a:1/[redacted] two WSS://b:2/[redacted] three');
    });

    it('removes the fragment of the inspector\'s browser link', () => {
        expect(redactSecrets(`Inspect in browser:\n  https://debug.bun.sh/#127.0.0.1:43979/${SECRET}\nnext`)).toBe('Inspect in browser:\n  https://debug.bun.sh/#[redacted]\nnext');
    });

    it('removes the fragment of the inspector\'s browser link whether it is written with http or https', () => {
        const [lower, upper] = ['http', 'HTTP'];

        expect(redactSecrets(`${lower}://debug.bun.sh/#127.0.0.1:43979/${SECRET} and ${upper}://debug.bun.sh/#h:1/${SECRET}`)).toBe(`${lower}://debug.bun.sh/#[redacted] and ${upper}://debug.bun.sh/#[redacted]`);
    });

    it('leaves other links and addresses without a path as they are', () => {
        expect(redactSecrets('see https://bun.sh/docs and ws://127.0.0.1:43979 and http://x.test/y')).toBe('see https://bun.sh/docs and ws://127.0.0.1:43979 and http://x.test/y');
    });

    it('removes every occurrence of each secret, the longest first, and ignores empty ones', () => {
        expect(redactSecrets('abc abcdef abc', ['abc', 'abcdef', ''])).toBe('[redacted] [redacted] [redacted]');
    });

    it('removes a secret inside an address path without leaving a trace', () => {
        expect(redactSecrets('ws://h:1/tok-1234/x', ['tok-1234'])).toBe('ws://h:1/[redacted]');
    });

    it('ends an address\'s path at a comma, a closing parenthesis, a quote or whitespace, and keeps the text after it', () => {
        expect(redactSecrets(`dial "ws://h:1/${SECRET}" now`)).toBe('dial "ws://h:1/[redacted]" now');
        expect(redactSecrets(`dial 'ws://h:1/${SECRET}' now`)).toBe('dial \'ws://h:1/[redacted]\' now');
        expect(redactSecrets(`(ws://h:1/${SECRET}), next`)).toBe('(ws://h:1/[redacted]), next');
        expect(redactSecrets(`a ws://h:1/${SECRET},ws://h:2/${SECRET}-2`)).toBe('a ws://h:1/[redacted],ws://h:2/[redacted]');
        expect(redactSecrets(`link https://debug.bun.sh/#h:1/${SECRET}) end`)).toBe('link https://debug.bun.sh/#[redacted]) end');
    });

    it('gives the same text when what it removed is removed again', () => {
        const once = redactSecrets(`ws://h:1/${SECRET} https://debug.bun.sh/#h:1/${SECRET} tok-1234`, ['tok-1234']);

        expect(once).toBe('ws://h:1/[redacted] https://debug.bun.sh/#[redacted] [redacted]');
        expect(redactSecrets(once, ['tok-1234'])).toBe(once);
    });

    it('returns text without secrets unchanged', () => {
        expect(redactSecrets('plain text\nsecond line', ['nothing here'])).toBe('plain text\nsecond line');
        expect(redactSecrets('')).toBe('');
    });

    it('removes nothing but addresses when it is given no secrets', () => {
        expect(redactSecrets('Stryker was here')).toBe('Stryker was here');
    });
});

describe('stripAnsiForDiagnostics and cleanDiagnosticText', () => {
    const ESC = String.fromCodePoint(27);

    it('takes out CSI sequences of every parameter form, including the colon form of a colour, and OSC hyperlinks', () => {
        expect(stripAnsiForDiagnostics(`${ESC}[2mdim${ESC}[0m ${ESC}[38:2::255:0:0mred${ESC}[0m ${ESC}[4:3mcurly${ESC}[4:0m`)).toBe('dim red curly');
        expect(stripAnsiForDiagnostics(`a${ESC}[<1;2Mb${ESC}[>4;1mc${ESC}[=7hd${ESC}[?25le${ESC}[1 qf`)).toBe('abcdef');
        expect(stripAnsiForDiagnostics(`${ESC}]8;;http://a\u0007label${ESC}]8;;\u0007`)).toBe('label');
        expect(stripAnsiForDiagnostics('plain text, [brackets] and ws://h:1/x')).toBe('plain text, [brackets] and ws://h:1/x');
    });

    it('lets redaction match an address that follows a colon-form colour, whose trailing m leaves no word boundary before it', () => {
        const text = `${ESC}[38:2::255:0:0mws://127.0.0.1:43979/${SECRET}${ESC}[0m and ${ESC}[4:3mWSS://h:2/${SECRET}${ESC}[4:0m`;

        expect(redactSecrets(text)).toContain(SECRET);
        expect(cleanDiagnosticText(text)).toBe('ws://127.0.0.1:43979/[redacted] and WSS://h:2/[redacted]');
    });

    it('also removes the given secrets', () => {
        expect(cleanDiagnosticText(`${ESC}[31mtok-1${ESC}[0m x`, ['tok-1'])).toBe('[redacted] x');
    });

    it('removes no text but colour codes and addresses when it is given no secrets', () => {
        expect(cleanDiagnosticText(`${ESC}[31mStryker was here${ESC}[0m`)).toBe('Stryker was here');
    });
});

describe('escapeControlCharacters', () => {
    it(String.raw`writes out newlines, escapes, NULs, tabs and the C1 controls, each as \xNN`, () => {
        expect(escapeControlCharacters('a\nb\rc\u001B[31md\u0000e\tf\u007Fg\u0085h')).toBe(String.raw`a\x0ab\x0dc\x1b[31md\x00e\x09f\x7fg\x85h`);
    });

    it('leaves printable text, backslashes and non-ASCII letters as they are', () => {
        expect(escapeControlCharacters(String.raw`C:\work\café ✓ /tmp/a b.log`)).toBe(String.raw`C:\work\café ✓ /tmp/a b.log`);
        expect(escapeControlCharacters('')).toBe('');
    });
});
