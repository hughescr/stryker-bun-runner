/**
 * Remove ANSI escape sequences (CSI and the OSC-8 hyperlink form) from `text`.
 *
 * Only used to normalise bun's own stderr before scraping structured facts out
 * of it — never applied to output forwarded to a user.
 */
export function stripAnsi(text: string): string {
    // The control characters ARE the grammar here: ESC introduces every sequence
    // and BEL terminates an OSC, so matching them is the entire purpose. eslint's
    // directive sits on the code line rather than above it because the Stryker
    // directive below already claims the next-line slot.
    // Stryker disable next-line Regex: the two alternatives are CSI (ESC [ … final byte) and OSC (ESC ] … BEL/ST); covered by the stripAnsi tests
    return text.replaceAll(/\u001B\[[0-9;?]*[\u0020-\u002F]*[\u0040-\u007E]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)/g, ''); // eslint-disable-line sonarjs/no-control-regex -- ESC and BEL are the ANSI grammar being matched, not stray control chars
}
