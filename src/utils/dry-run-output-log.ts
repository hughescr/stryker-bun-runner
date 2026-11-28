/**
 * The saved copy of a failed dry run's bun output.
 *
 * The dry run's error message is bounded, so a user debugging a failure needs a way to read
 * everything bun printed. When the user names a file in the `bun.dryRunOutputFile` option and the
 * data-completeness check fails, the child's complete stdout and stderr are written to that file
 * and the message names its absolute path. Without the option nothing is written.
 *
 * The file is exactly the path the user chose, and each failure replaces it atomically: the text
 * is written to a new file in the same directory (created exclusively, mode 0600, under a name
 * nothing else can have), which is then renamed over the target. So an existing file is never
 * truncated in place (a hard link to it keeps the old content), a write that fails leaves the
 * previous log as it was, two saves at once each leave one complete log (the last rename wins),
 * and the result has mode 0600 whatever the mode or owner of the file it replaces. Missing parent
 * directories are created, and a symbolic link in a parent directory is followed, as the user's
 * own path would be. A symbolic link at the final path component is refused, and so is a
 * directory or other non-regular file there. The only file ever removed is this attempt's own
 * temporary file.
 */

import { randomUUID } from 'node:crypto';
import { lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { cleanDiagnosticText, escapeControlCharacters, redactSecrets } from './redact-secrets.js';

/**
 * The most characters of one stream (stdout, stderr) the file holds: 16 Mi (16 777 216) characters. Beyond
 * it the middle is cut, the first and last halves kept, and the file says so.
 */
export const MAX_LOG_STREAM_CHARS = 16 * 1024 * 1024;
/** The most characters of the bun command line the header shows. */
export const MAX_LOG_COMMAND_CHARS = 4000;

/** What the log is made of. */
export interface DryRunOutput {
    stdout:            string
    stderr:            string
    /** The bun executable and its arguments, as spawned. */
    command?:          readonly string[]
    /** The working directory the child was spawned in. */
    cwd:               string
    bunVersion?:       string
    exitCode:          number | null
    signal?:           NodeJS.Signals | null
    /** True when the runner stopped reading before the child's output closed, so stdout and stderr may be missing their end. */
    outputIncomplete?: boolean
    /** Strings removed from everything in the file (the run's tokens). */
    secrets?:          readonly string[]
}

/** Limits of {@link saveDryRunOutput} that tests change. */
export interface SaveOptions {
    now?:            number
    maxStreamChars?: number
    /** How the text is written to the opened temporary file; a test seam, to make the write fail or take time. Defaults to `handle.writeFile(text, 'utf8')`. */
    write?:          (handle: FileHandle, text: string) => Promise<void>
    /** When aborted, a save that has not replaced the target yet does not: it removes its temporary file and reports why. */
    signal?:         AbortSignal
}

/** `text`, with the middle cut out (and said so, where it was cut) when it is longer than `max` characters. */
function capStream(text: string, max: number): { text: string, cut: number } {
    if(text.length <= max) {
        return { text, cut: 0 };
    }
    const head = Math.floor(max / 2);
    const tail = max - head;
    const cut = text.length - max;
    return { text: `${text.slice(0, head)}\n[... ${cut} characters omitted here: the size cap is ${max} characters per stream; the first ${head} and the last ${tail} are kept ...]\n${text.slice(-tail)}`, cut };
}

const quoteArg = (arg: string): string => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg));

function describeStream(name: string, original: number, cut: number, max: number, incomplete: boolean): string {
    const parts = [`${original} characters${incomplete ? ' captured' : ''}`];
    if(incomplete) {
        parts.push('INCOMPLETE capture (not the whole output)');
    }
    if(cut > 0) {
        parts.push(`CUT to ${max} (${cut} omitted from the middle, see the marker in the text)`);
    }
    if(!incomplete && cut === 0) {
        parts.push('saved in full');
    }
    return `${name}: ${parts.join(', ')}`;
}

/**
 * The log's text: a header (what this is, the time, bun's version, the working directory, the command line,
 * how the process ended, whether the capture is complete, what was removed), then stdout and stderr, each
 * under its own heading. ANSI colour codes and secrets are removed, from the header as well; nothing else is.
 */
export function formatDryRunOutputLog(output: DryRunOutput, now: Date, maxStreamChars: number = MAX_LOG_STREAM_CHARS): string {
    const clean = (text: string): string => cleanDiagnosticText(text, output.secrets);
    const stdout = clean(output.stdout);
    const stderr = clean(output.stderr);
    const cappedStdout = capStream(stdout, maxStreamChars);
    const cappedStderr = capStream(stderr, maxStreamChars);
    const incomplete = output.outputIncomplete === true;
    // Each argument is cleaned before it is quoted and joined, so a match cannot run on into the quote or the next argument.
    const fullCommand = (output.command ?? []).map(arg => quoteArg(clean(arg))).join(' ') || '(not recorded)';
    const command = fullCommand.length > MAX_LOG_COMMAND_CHARS
        ? `${fullCommand.slice(0, MAX_LOG_COMMAND_CHARS)}... [${fullCommand.length - MAX_LOG_COMMAND_CHARS} more characters omitted]`
        : fullCommand;
    const ended = output.signal ? `terminated by signal ${output.signal}` : `exit code ${output.exitCode ?? 'none'}`;
    return [
        'stryker-bun-runner: output of the dry run\'s bun test process',
        'Written because the dry run\'s data-completeness check failed and the bun.dryRunOutputFile option is set; the next such failure replaces this file. The error message holds only a bounded part of this.',
        `Time: ${now.toISOString()}`,
        `Bun version: ${output.bunVersion ?? 'unknown'}`,
        `Working directory: ${clean(output.cwd)}`,
        `Command: ${command}`,
        `Ended: ${ended}`,
        ...(incomplete
            ? ['Output capture: INCOMPLETE. bun test exited, but its stdout or stderr was still held open by a process it started, so the runner stopped reading; the text below may be missing its end.']
            : []),
        'Removed from this file: ANSI colour codes, the paths of inspector ws:// addresses, the fragment of debug.bun.sh links and this run\'s tokens. Nothing else: whatever the tests or the command line print, credentials included, is here as printed.',
        describeStream('stdout', stdout.length, cappedStdout.cut, maxStreamChars, incomplete),
        describeStream('stderr', stderr.length, cappedStderr.cut, maxStreamChars, incomplete),
        '',
        '===== stdout =====',
        cappedStdout.text,
        '',
        '===== stderr =====',
        cappedStderr.text,
        '',
    ].join('\n');
}

/** Whatever is at `file` must be nothing, or a regular file: a symbolic link is neither written through nor replaced, and a directory or other special file is an error. */
async function checkTarget(file: string): Promise<void> {
    let existing;
    try {
        existing = await lstat(file);
    } catch (error) {
        if((error as NodeJS.ErrnoException).code === 'ENOENT') {
            return;
        }
        throw error;
    }
    if(existing.isSymbolicLink()) {
        throw new Error(`refusing to write through a symbolic link at ${file}`);
    }
    if(!existing.isFile()) {
        throw new Error(`${file} exists and is not a regular file`);
    }
}

function throwIfAbandoned(signal: AbortSignal | undefined): void {
    if(signal?.aborted) {
        throw new Error('saving was abandoned');
    }
}

/**
 * `error` as text, whatever it is: an Error's message, else its string form, else a stand-in for a value that
 * cannot be converted (`Object.create(null)`, a getter that throws). Never throws.
 */
export function errorText(error: unknown): string {
    try {
        return error instanceof Error ? error.message : String(error);
    } catch{
        return 'an error that cannot be converted to text';
    }
}

/** An error message as one line with its control characters written out, for a message that must not break the lines around it. */
function oneLine(error: unknown): string {
    return escapeControlCharacters(errorText(error).replaceAll(/\s+/g, ' ').trim());
}

/**
 * Write `output` to `file` (an absolute path; see this module's comment for how). Never throws: a failure to
 * save comes back as its reason, redacted and on one line, so the error it accompanies stays whole.
 *
 * @returns The path written, or why it could not be saved
 */
export async function saveDryRunOutput(file: string, output: DryRunOutput, options: SaveOptions = {}): Promise<{ path: string } | { error: string }> {
    try {
        const text = formatDryRunOutputLog(output, new Date(options.now ?? Date.now()), options.maxStreamChars);
        const directory = path.dirname(file);
        await mkdir(directory, { recursive: true });
        throwIfAbandoned(options.signal);
        await checkTarget(file);
        // A new file beside the target, exclusive and private under a name nothing else can have, renamed over it once it is whole.
        const temporary = path.join(directory, `.stryker-bun-runner-output-${randomUUID()}.tmp`);
        const handle = await open(temporary, 'wx', 0o600);
        try {
            try {
                await (options.write ?? ((target, data) => target.writeFile(data, 'utf8')))(handle, text);
                // ast-grep-ignore: no-silent-catch-undefined -- best effort: the file was opened owner-only already
                await handle.chmod(0o600).catch(() => undefined);
            } finally {
                // ast-grep-ignore: no-silent-catch-undefined -- best effort: the write's own outcome is what counts
                await handle.close().catch(() => undefined);
            }
            throwIfAbandoned(options.signal);
            await rename(temporary, file);
        } catch (error) {
            // Only this attempt's own temporary file is ever removed.
            // ast-grep-ignore: no-silent-catch-undefined -- best effort: the error below is what is reported
            await rm(temporary).catch(() => undefined);
            throw error;
        }
        return { path: file };
    } catch (error) {
        return { error: redactSecrets(oneLine(error), output.secrets) };
    }
}
