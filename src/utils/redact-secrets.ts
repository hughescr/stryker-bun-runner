/**
 * Removal of the secrets a bun child's output can carry, before the output is
 * shown in an error message or saved to a file.
 *
 * The path of the inspector's websocket URL keeps another local process from
 * attaching to the child's inspector, and bun prints it twice: as `ws://host:port/path`
 * and in the fragment of the `https://debug.bun.sh/#host:port/path` link. The run's
 * sync token, and the hit-limit token a mutant run's preload signs its report with,
 * are secrets of the runner's own.
 */

const REDACTED = '[redacted]';
// An address path ends where the text around it begins: at whitespace, a quote, a closing parenthesis, a comma.
// (A `]` is not an end: redacting what is already `[redacted]` must give `[redacted]` again.)
const INSPECTOR_URL_PATH_RE = /\b(wss?:\/\/[^\s/]+)\/[^\s,)"']+/gi;
const INSPECTOR_BROWSER_URL_RE = /\b(https?:\/\/debug\.bun\.sh\/#)[^\s,)"']+/gi;

// ESC [ parameters (digits and `:;<=>?`, so the colon form of a colour too) intermediates final-byte, and ESC ] … BEL or ESC \ (OSC, hyperlinks).
// eslint-disable-next-line regexp/no-obscure-range -- the intermediate and final byte ranges are the ANSI grammar being matched
const ANSI_RE = /\u001B\[[0-9:;<=>?]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g; // ast-grep-ignore: no-control-regex -- ESC and BEL are the ANSI grammar being matched

/**
 * `text` without ANSI escape sequences, for the DIAGNOSTIC paths only (the unhandled-error blocks, the saved
 * output file, the redacted tail of stderr): it also takes the colon form of a colour (`ESC[38:2::255:0:0m`),
 * whose trailing `m` would otherwise sit before an inspector address and keep {@link redactSecrets} from matching it.
 *
 * Not the stripper the console parser and mutant-run scoring use (`stripAnsi` in src/utils/strip-ansi.ts): what
 * that one takes out and leaves in decides test names and results, and must not change with this one.
 */
export function stripAnsiForDiagnostics(text: string): string {
    return text.replaceAll(ANSI_RE, '');
}

/** `text` as the diagnostics show or save it: without ANSI escape sequences ({@link stripAnsiForDiagnostics}), then without secrets ({@link redactSecrets}). */
export function cleanDiagnosticText(text: string, secrets: readonly string[] = []): string {
    return redactSecrets(stripAnsiForDiagnostics(text), secrets);
}

/**
 * `text` without the path of any `ws://` or `wss://` address (the scheme in any case, every address on a line),
 * without the fragment of any `debug.bun.sh` link, and without any occurrence of the given secrets. The text
 * after an address (a closing quote or bracket, a comma) is kept.
 *
 * Match colour-free text: a colour code right before a scheme (`ESC[2mws://…`) leaves no word boundary
 * for the address to start at. Empty secrets are ignored.
 */
export function redactSecrets(text: string, secrets: readonly string[] = []): string {
    let redacted = text.replaceAll(INSPECTOR_URL_PATH_RE, `$1/${REDACTED}`).replaceAll(INSPECTOR_BROWSER_URL_RE, `$1${REDACTED}`);
    for(const secret of secrets.filter(s => s !== '').toSorted((a, b) => b.length - a.length)) {
        redacted = redacted.replaceAll(secret, REDACTED);
    }
    return redacted;
}

/** `text` with each control character (a newline, an escape, a NUL) written out as `\xNN`, so it cannot break a line or start a sequence. */
export function escapeControlCharacters(text: string): string {
    // ast-grep-ignore: no-control-regex -- finding control characters is the point
    return text.replaceAll(/[\u0000-\u001F\u007F-\u009F]/g, char => String.raw`\x${char.codePointAt(0)!.toString(16).padStart(2, '0')}`);
}
