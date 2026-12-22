/**
 * The saved copy of a failed dry run's bun output (src/utils/dry-run-output-log.ts).
 *
 * Real filesystem throughout: each test works inside its own mkdtemp root, so permissions,
 * exclusive creation, symbolic links and cleanup run against the kernel.
 */

/* eslint-disable n/no-sync -- the fixtures below are small synchronous reads and writes around the code under test */
/* eslint-disable no-bitwise -- these tests read mode bitmasks */

import * as crypto from 'node:crypto';
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
    errorText,
    formatDryRunOutputLog,
    MAX_LOG_COMMAND_CHARS,
    MAX_LOG_STREAM_CHARS,
    saveDryRunOutput,
    type DryRunOutput
} from '../../src/utils/dry-run-output-log.js';
import { nextMacrotask } from '../helpers/fake-clock.js';
import { resetFsMocks } from '../test-preload.js';

const ESC = String.fromCodePoint(27);
const URL_SECRET = 'bca814ce-5f53-48b0-8fe6-7446b61cd8f2';
const NOW = Date.UTC(2026, 10, 26, 12, 0, 0);

const output = (extra: Partial<DryRunOutput> = {}): DryRunOutput => ({
    stdout:     ' 5 pass\n 0 fail\n',
    stderr:     'src/a.test.ts:\n(pass) a [0.1ms]\n',
    command:    ['/usr/bin/bun', 'test', '--inspect=127.0.0.1:0'],
    cwd:        '/work/project',
    bunVersion: '1.4.5',
    exitCode:   0,
    signal:     null,
    ...extra,
});

describe('formatDryRunOutputLog', () => {
    it('starts with a header saying what the file is, the time, bun\'s version, the directory, the command line and how the process ended, then holds both streams in full under their own headings', () => {
        expect(formatDryRunOutputLog(output(), new Date(NOW))).toBe([
            'stryker-bun-runner: output of the dry run\'s bun test process',
            'Written because the dry run\'s data-completeness check failed and the bun.dryRunOutputFile option is set; the next such failure replaces this file. The error message holds only a bounded part of this.',
            'Time: 2026-11-26T12:00:00.000Z',
            'Bun version: 1.4.5',
            'Working directory: /work/project',
            'Command: /usr/bin/bun test --inspect=127.0.0.1:0',
            'Ended: exit code 0',
            'Removed from this file: ANSI colour codes, the paths of inspector ws:// addresses, the fragment of debug.bun.sh links and this run\'s tokens. Nothing else: whatever the tests or the command line print, credentials included, is here as printed.',
            'stdout: 16 characters, saved in full',
            'stderr: 32 characters, saved in full',
            '',
            '===== stdout =====',
            ' 5 pass\n 0 fail\n',
            '',
            '===== stderr =====',
            'src/a.test.ts:\n(pass) a [0.1ms]\n',
            '',
        ].join('\n'));
    });

    it('says the capture is incomplete, and not that the output was saved in full, when the runner stopped reading before the child\'s output closed', () => {
        const text = formatDryRunOutputLog(output({ outputIncomplete: true }), new Date(NOW));

        expect(text).toContain('\nOutput capture: INCOMPLETE. bun test exited, but its stdout or stderr was still held open by a process it started, so the runner stopped reading; the text below may be missing its end.\n');
        expect(text).toContain('\nstdout: 16 characters captured, INCOMPLETE capture (not the whole output)\n');
        expect(text).toContain('\nstderr: 32 characters captured, INCOMPLETE capture (not the whole output)\n');
        expect(text).not.toContain('saved in full');
    });

    it('says both when an incomplete capture is also cut at the size cap', () => {
        const text = formatDryRunOutputLog(output({ outputIncomplete: true, stdout: 'x'.repeat(30) }), new Date(NOW), 10);

        expect(text).toContain('\nstdout: 30 characters captured, INCOMPLETE capture (not the whole output), CUT to 10 (20 omitted from the middle, see the marker in the text)\n');
    });

    it('says when bun\'s version or the command line is not known, and how a signalled or exit-less process ended', () => {
        const unknown = formatDryRunOutputLog(output({ bunVersion: undefined, command: undefined, exitCode: null }), new Date(NOW));
        const signalled = formatDryRunOutputLog(output({ exitCode: null, signal: 'SIGSEGV' }), new Date(NOW));

        expect(unknown).toContain('\nBun version: unknown\n');
        expect(unknown).toContain('\nCommand: (not recorded)\n');
        expect(unknown).toContain('\nEnded: exit code none\n');
        expect(signalled).toContain('\nEnded: terminated by signal SIGSEGV\n');
    });

    it('quotes the arguments of the command line that need it', () => {
        const text = formatDryRunOutputLog(output({ command: ['bun', 'test', '--test-name-pattern', 'a b "c"', '/p/x.test.ts'] }), new Date(NOW));

        expect(text).toContain('\nCommand: bun test --test-name-pattern "a b \\"c\\"" /p/x.test.ts\n');
    });

    it('cuts a command line longer than MAX_LOG_COMMAND_CHARS and says how much went', () => {
        const long = 'x'.repeat(MAX_LOG_COMMAND_CHARS + 30);

        expect(formatDryRunOutputLog(output({ command: [long] }), new Date(NOW))).toContain(`\nCommand: ${long.slice(0, MAX_LOG_COMMAND_CHARS)}... [30 more characters omitted]\n`);
    });

    it('keeps a command line of exactly MAX_LOG_COMMAND_CHARS whole', () => {
        const exact = 'x'.repeat(MAX_LOG_COMMAND_CHARS);

        const text = formatDryRunOutputLog(output({ command: [exact] }), new Date(NOW));

        expect(text).toContain(`\nCommand: ${exact}\n`);
        expect(text).not.toContain('more characters omitted');
    });

    it('removes ANSI colour codes, in either form, and nothing else', () => {
        const text = formatDryRunOutputLog(output({ stdout: `${ESC}[32m(pass)${ESC}[0m ok  keep   spaces\n`, stderr: `${ESC}[31merror${ESC}[0m: ${ESC}[38:2::255:0:0mboom${ESC}[0m\n\n\ttabbed` }), new Date(NOW));

        expect(text).toContain('===== stdout =====\n(pass) ok  keep   spaces\n\n');
        expect(text).toContain('===== stderr =====\nerror: boom\n\n\ttabbed\n');
        expect(text).not.toContain(ESC);
    });

    it('removes the paths of ws:// and wss:// addresses in any case, every one on a line, the debug.bun.sh fragment and the run\'s tokens, from both streams', () => {
        const text = formatDryRunOutputLog(output({
            stdout:  `see https://debug.bun.sh/#127.0.0.1:43979/${URL_SECRET} and token tok-1234\n`,
            stderr:  `${ESC}[38:2::255:0:0mws://127.0.0.1:43979/${URL_SECRET}${ESC}[0m then WSS://h:2/${URL_SECRET}-b done\nsync tok-1234 again tok-1234\n`,
            secrets: ['tok-1234', ''],
        }), new Date(NOW));

        expect(text).not.toContain(URL_SECRET);
        expect(text).not.toContain('tok-1234');
        expect(text).toContain('see https://debug.bun.sh/#[redacted] and token [redacted]\n');
        expect(text).toContain('ws://127.0.0.1:43979/[redacted] then WSS://h:2/[redacted] done\nsync [redacted] again [redacted]\n');
    });

    it('removes secrets from the header: the working directory, and each argument of the command line before it is quoted and joined', () => {
        const text = formatDryRunOutputLog(output({
            cwd:     '/home/tok-1234/project',
            command: ['bun', 'test', `--note=ws://127.0.0.1:1/${URL_SECRET}`, `say "ws://h:1/${URL_SECRET}"`, 'a b ws://h:2/tok-1234 c', '--tok=tok-1234'],
            secrets: ['tok-1234'],
        }), new Date(NOW));

        expect(text).not.toContain(URL_SECRET);
        expect(text).not.toContain('tok-1234');
        expect(text).toContain('\nWorking directory: /home/[redacted]/project\n');
        expect(text).toContain('\nCommand: bun test "--note=ws://127.0.0.1:1/[redacted]" "say \\"ws://h:1/[redacted]\\"" "a b ws://h:2/[redacted] c" "--tok=[redacted]"\n');
    });

    it('holds a stream of exactly the cap whole, and cuts a longer one in the middle, keeping its first and last halves, with a marker where it was cut and a line in the header', () => {
        const cap = 20;
        const exact = formatDryRunOutputLog(output({ stdout: 'a'.repeat(cap), stderr: '' }), new Date(NOW), cap);
        const cut = formatDryRunOutputLog(output({ stdout: `${'a'.repeat(10)}${'m'.repeat(15)}${'z'.repeat(10)}`, stderr: 'e' }), new Date(NOW), cap);

        expect(exact).toContain('\nstdout: 20 characters, saved in full\n');
        expect(exact).toContain(`===== stdout =====\n${'a'.repeat(cap)}\n`);
        expect(cut).toContain('\nstdout: 35 characters, CUT to 20 (15 omitted from the middle, see the marker in the text)\n');
        expect(cut).toContain('\nstderr: 1 characters, saved in full\n');
        expect(cut).toContain(`===== stdout =====\n${'a'.repeat(10)}\n[... 15 characters omitted here: the size cap is 20 characters per stream; the first 10 and the last 10 are kept ...]\n${'z'.repeat(10)}\n`);
        expect(cut).not.toContain('mmm');
    });

    it('has a cap of 16 Mi characters per stream', () => {
        expect(MAX_LOG_STREAM_CHARS).toBe(16_777_216);
    });
});

describe('saveDryRunOutput', () => {
    let root: string;

    beforeEach(async () => {
        root = await fsPromises.realpath(await fsPromises.mkdtemp(path.join(tmpdir(), 'sbr-output-file-test-')));
    });

    afterEach(async () => {
        resetFsMocks();
        // Restore owner access everywhere first so rm can descend into directories a test locked down.
        await Promise.all([root, path.join(root, 'locked')].map(dir => fsPromises.chmod(dir, 0o700).catch(() => undefined)));
        await fsPromises.rm(root, { recursive: true, force: true });
    });

    const save = (file: string, out: DryRunOutput = output(), extra: Parameters<typeof saveDryRunOutput>[2] = {}): ReturnType<typeof saveDryRunOutput> => saveDryRunOutput(file, out, { now: NOW, ...extra });
    const modeOf = (file: string): number => lstatSync(file).mode & 0o777;

    it('writes the log to exactly the given path and returns that path', async () => {
        const file = path.join(root, 'out.log');

        expect(await save(file)).toEqual({ path: file });
        expect(readFileSync(file, 'utf8')).toBe(formatDryRunOutputLog(output(), new Date(NOW)));
        expect(readdirSync(root)).toEqual(['out.log']);
    });

    it('creates the file with mode 0600', async () => {
        const file = path.join(root, 'out.log');

        await save(file);

        expect(modeOf(file)).toBe(0o600);
    });

    it('creates missing parent directories', async () => {
        const file = path.join(root, 'a', 'b', 'c', 'out.log');

        expect(await save(file)).toEqual({ path: file });
        expect(existsSync(file)).toBe(true);
        expect(lstatSync(path.join(root, 'a', 'b')).isDirectory()).toBe(true);
    });

    it('replaces earlier content, however long, and sets an existing file to mode 0600', async () => {
        const file = path.join(root, 'out.log');
        writeFileSync(file, 'old content that is much longer than anything the new log would hold, '.repeat(200), { mode: 0o644 });
        // ast-grep-ignore: file-permissions -- deliberately readable by others: the input under test
        chmodSync(file, 0o644);

        await save(file, output({ stdout: 'fresh' }));

        const text = readFileSync(file, 'utf8');
        expect(text).toBe(formatDryRunOutputLog(output({ stdout: 'fresh' }), new Date(NOW)));
        expect(text).not.toContain('old content');
        expect(modeOf(file)).toBe(0o600);
    });

    describe('replaces the file atomically, and privately (item 2)', () => {
        it('never truncates an existing file in place: a hard link to it keeps the old content', async () => {
            const file = path.join(root, 'out.log');
            const link = path.join(root, 'hard-link.log');
            writeFileSync(file, 'the previous run\'s output');
            linkSync(file, link);

            await save(file, output({ stdout: 'fresh' }));

            expect(readFileSync(link, 'utf8')).toBe('the previous run\'s output');
            expect(readFileSync(file, 'utf8')).toBe(formatDryRunOutputLog(output({ stdout: 'fresh' }), new Date(NOW)));
        });

        it('leaves one complete log, and no temporary file, when many saves run at once: the last rename wins, never mixed bytes', async () => {
            const file = path.join(root, 'out.log');
            const outputs = Array.from({ length: 10 }, (_, i) => output({ stdout: String(i).repeat(200_000) }));

            const results = await Promise.all(outputs.map(out => save(file, out)));

            expect(results.every(result => 'path' in result)).toBe(true);
            const text = readFileSync(file, 'utf8');
            expect(outputs.map(out => formatDryRunOutputLog(out, new Date(NOW)))).toContain(text);
            expect(readdirSync(root)).toEqual(['out.log']);
        });

        it('gives the result mode 0600 whatever the mode of the file it replaces', async () => {
            for(const mode of [0o666, 0o777, 0o644, 0o400]) {
                const file = path.join(root, `mode-${mode.toString(8)}.log`);
                writeFileSync(file, 'old');
                chmodSync(file, mode);

                // eslint-disable-next-line no-await-in-loop -- one file at a time
                await save(file);

                expect(modeOf(file)).toBe(0o600);
            }
        });

        it('creates the temporary file beside the target with mode 0600', async () => {
            const file = path.join(root, 'out.log');
            const modes: number[] = [];
            const names: string[] = [];

            await save(file, output(), {
                write: async (handle) => {
                    names.push(...readdirSync(root));
                    const stats = await handle.stat();
                    modes.push(stats.mode & 0o777);
                    await handle.writeFile('x');
                },
            });

            expect(modes).toEqual([0o600]);
            expect(names).toHaveLength(1);
            expect(names[0]).toMatch(/^\.stryker-bun-runner-output-[0-9a-f-]{36}\.tmp$/);
        });

        it('creates the temporary file exclusively: a file already under its name fails the save, and is left as it was', async () => {
            const id = '00000000-0000-4000-8000-000000000000';
            const taken = `.stryker-bun-runner-output-${id}.tmp`;
            writeFileSync(path.join(root, taken), 'not ours');
            const randomUUID = spyOn(crypto, 'randomUUID').mockReturnValue(id);
            try {
                const result = await save(path.join(root, 'out.log'));

                expect(result).toEqual({ error: expect.stringMatching(/^EEXIST/) as unknown as string });
                expect(readFileSync(path.join(root, taken), 'utf8')).toBe('not ours');
                expect(readdirSync(root)).toEqual([taken]);
            } finally {
                randomUUID.mockRestore();
            }
        });

        describe('a save that is abandoned (item 3)', () => {
            it('does not replace the target, removes its temporary file, and says it was abandoned, when it finishes writing after the signal fired', async () => {
                const file = path.join(root, 'out.log');
                writeFileSync(file, 'the previous run\'s output');
                const abandon = new AbortController();
                let finishWrite: () => void = () => undefined;
                let writing: () => void = () => undefined;
                const started = new Promise<void>((resolve) => {
                    writing = resolve;
                });
                const slow = save(file, output(), {
                    signal: abandon.signal,
                    write:  async (handle, text) => {
                        writing();
                        await new Promise<void>((resolve) => {
                            finishWrite = resolve;
                        });
                        await handle.writeFile(text);
                    },
                });
                await started;
                expect(readdirSync(root)).toHaveLength(2);

                abandon.abort();
                finishWrite();

                expect(await slow).toEqual({ error: 'saving was abandoned' });
                expect(readFileSync(file, 'utf8')).toBe('the previous run\'s output');
                expect(readdirSync(root)).toEqual(['out.log']);
            });

            it('never rejects, however it ends: a late failure of an abandoned save comes back as a value nobody has to handle', async () => {
                const abandon = new AbortController();
                let writing: () => void = () => undefined;
                const started = new Promise<void>((resolve) => {
                    writing = resolve;
                });
                const slow = save(path.join(root, 'out.log'), output(), {
                    signal: abandon.signal,
                    write:  async () => {
                        writing();
                        await nextMacrotask();
                        throw new Error('failed after it was abandoned');
                    },
                });
                await started;
                abandon.abort();

                await expect(slow).resolves.toEqual({ error: 'failed after it was abandoned' });
                expect(readdirSync(root)).toEqual([]);
            });

            it('writes nothing, and leaves no file, when the signal fired before it began', async () => {
                const abandon = new AbortController();
                abandon.abort();
                let writes = 0;

                const result = await save(path.join(root, 'out.log'), output(), {
                    signal: abandon.signal,
                    write:  async () => {
                        writes++;
                    },
                });

                expect(result).toEqual({ error: 'saving was abandoned' });
                expect(writes).toBe(0);
                expect(readdirSync(root)).toEqual([]);
            });
        });
    });

    describe('errorText never throws (item 5)', () => {
        it('gives an Error\'s message, and the string form of anything else', () => {
            expect(errorText(new Error('boom'))).toBe('boom');
            expect(errorText('plain')).toBe('plain');
            expect(errorText(42)).toBe('42');
            expect(errorText(undefined)).toBe('undefined');
        });

        it('gives a stand-in for a value that cannot be converted to a string, and for an Error whose message cannot be read', () => {
            const unprintable = Object.create(null) as object;
            const hostile = new Error('x');
            Object.defineProperty(hostile, 'message', {
                get() {
                    throw new Error('no message for you');
                },
            });

            expect(errorText(unprintable)).toBe('an error that cannot be converted to text');
            expect(errorText(hostile)).toBe('an error that cannot be converted to text');
        });

        it('lets a save report such a failure instead of throwing', async () => {
            const result = await save(path.join(root, 'out.log'), output(), { write: () => Promise.reject(Object.create(null) as Error) });

            expect(result).toEqual({ error: 'an error that cannot be converted to text' });
        });
    });

    it('writes the redacted, colour-free content', async () => {
        const file = path.join(root, 'out.log');

        await save(file, output({ stderr: `${ESC}[38:2::1:2:3mws://127.0.0.1:1/${URL_SECRET}${ESC}[0m token-xyz`, secrets: ['token-xyz'] }));

        const text = readFileSync(file, 'utf8');
        expect(text).toContain('===== stderr =====\nws://127.0.0.1:1/[redacted] [redacted]\n');
        expect(text).not.toContain(URL_SECRET);
        expect(text).not.toContain('token-xyz');
    });

    it('cuts a stream at the size cap, and the file says so', async () => {
        const file = path.join(root, 'out.log');

        await save(file, output({ stdout: '0123456789abcdefghij' }), { maxStreamChars: 10 });

        const text = readFileSync(file, 'utf8');
        expect(text).toContain('stdout: 20 characters, CUT to 10 (10 omitted from the middle, see the marker in the text)');
        expect(text).toContain('===== stdout =====\n01234\n[... 10 characters omitted here: the size cap is 10 characters per stream; the first 5 and the last 5 are kept ...]\nfghij\n');
    });

    describe('never writes through a symbolic link at the final path component', () => {
        it('refuses a link to an existing file, and leaves both the link and its target untouched and no temporary file', async () => {
            const target = path.join(root, 'precious.txt');
            const link = path.join(root, 'out.log');
            writeFileSync(target, 'precious');
            symlinkSync(target, link);

            const result = await save(link);

            expect(result).toEqual({ error: `refusing to write through a symbolic link at ${link}` });
            expect(readFileSync(target, 'utf8')).toBe('precious');
            expect(lstatSync(link).isSymbolicLink()).toBe(true);
            expect(readdirSync(root).toSorted((a, b) => a.localeCompare(b))).toEqual(['out.log', 'precious.txt']);
        });

        it('refuses a dangling link, and does not create what it points at', async () => {
            const target = path.join(root, 'not-there.txt');
            const link = path.join(root, 'out.log');
            symlinkSync(target, link);

            const result = await save(link);

            expect(result).toEqual({ error: `refusing to write through a symbolic link at ${link}` });
            expect(existsSync(target)).toBe(false);
            expect(lstatSync(link).isSymbolicLink()).toBe(true);
        });

        it('writes through a link in a parent directory, which the user chose', async () => {
            const real = path.join(root, 'real');
            mkdirSync(real);
            symlinkSync(real, path.join(root, 'linked'));

            const result = await save(path.join(root, 'linked', 'out.log'));

            expect(result).toEqual({ path: path.join(root, 'linked', 'out.log') });
            expect(readdirSync(real)).toEqual(['out.log']);
        });
    });

    describe('when the file cannot be saved, it says why in one line and never throws', () => {
        it('reports a path that is a directory, and leaves it and no temporary file', async () => {
            const dir = path.join(root, 'a-directory');
            mkdirSync(dir);

            expect(await save(dir)).toEqual({ error: `${dir} exists and is not a regular file` });
            expect(lstatSync(dir).isDirectory()).toBe(true);
            expect(readdirSync(root)).toEqual(['a-directory']);
        });

        it('reports a target it cannot examine for any reason but that it does not exist, and writes nothing', async () => {
            // A name longer than the file system allows: examining it fails with ENAMETOOLONG, not ENOENT.
            const result = await save(path.join(root, 'n'.repeat(300)));

            expect(result).toEqual({ error: expect.stringMatching(/^ENAMETOOLONG: name too long, lstat /) as unknown as string });
            expect(readdirSync(root)).toEqual([]);
        });

        it('reports a parent that is a file', async () => {
            const parent = path.join(root, 'plain-file');
            writeFileSync(parent, 'x');

            const result = await save(path.join(parent, 'out.log'));

            expect(result).toEqual({ error: expect.stringMatching(/^(?:EEXIST|ENOTDIR)/) as unknown as string });
        });

        it('reports a directory in which nothing can be created, and creates nothing', async () => {
            const locked = path.join(root, 'locked');
            mkdirSync(locked);
            chmodSync(locked, 0o500);

            const result = await save(path.join(locked, 'out.log'));

            expect(result).toEqual({ error: expect.stringMatching(/EACCES|EPERM|permission denied/i) as unknown as string });
            chmodSync(locked, 0o700);
            expect(readdirSync(locked)).toEqual([]);
        });

        it('removes the partial temporary file when the write fails, and creates no log', async () => {
            const file = path.join(root, 'out.log');

            const result = await save(file, output(), {
                write: async (handle) => {
                    await handle.writeFile('half of it');
                    throw new Error('disk full');
                },
            });

            expect(result).toEqual({ error: 'disk full' });
            expect(readdirSync(root)).toEqual([]);
        });

        it('leaves the previous log exactly as it was when the write fails, and removes only this attempt\'s temporary file', async () => {
            const file = path.join(root, 'out.log');
            writeFileSync(file, 'the previous run\'s output');
            writeFileSync(path.join(root, '.stryker-bun-runner-output-someone-elses.tmp'), 'not ours');

            const result = await save(file, output(), {
                write: async (handle) => {
                    await handle.writeFile('half of the new one');
                    throw new Error('disk full');
                },
            });

            expect(result).toEqual({ error: 'disk full' });
            expect(readFileSync(file, 'utf8')).toBe('the previous run\'s output');
            expect(readdirSync(root).toSorted((a, b) => a.localeCompare(b))).toEqual(['.stryker-bun-runner-output-someone-elses.tmp', 'out.log']);
        });

        it('removes nothing else: a neighbour of the failed file is still there', async () => {
            writeFileSync(path.join(root, 'neighbour.log'), 'keep');

            await save(path.join(root, 'out.log'), output(), {
                write: async () => {
                    throw new Error('disk full');
                },
            });

            expect(readFileSync(path.join(root, 'neighbour.log'), 'utf8')).toBe('keep');
        });

        it('reports a failure that is not an Error as its text', async () => {
            const result = await save(path.join(root, 'out.log'), output(), {
                write: () => Promise.reject('plain text failure'), // eslint-disable-line @typescript-eslint/prefer-promise-reject-errors -- the point of the test: a rejection that is not an Error
            });

            expect(result).toEqual({ error: 'plain text failure' });
        });

        it('puts a multi-line reason on one line, with control characters written out', async () => {
            const result = await save(path.join(root, 'out.log'), output(), {
                write: () => Promise.reject(new Error(`first line\n  second line\n\tthird ${ESC}[31mred`)),
            });

            expect(result).toEqual({ error: String.raw`first line second line third \x1b[31mred` });
        });

        it('leaves no space around a reason that began or ended with whitespace', async () => {
            const result = await save(path.join(root, 'out.log'), output(), {
                write: () => Promise.reject(new Error('\n  padded\t\treason \n')),
            });

            expect(result).toEqual({ error: 'padded reason' });
        });

        it('removes the run\'s tokens from the reason, and writes out the control characters of a path in it', async () => {
            const parent = path.join(root, `tok-1234${ESC}[31mX`);
            writeFileSync(parent, 'x');

            const result = await save(path.join(parent, 'out.log'), output({ secrets: ['tok-1234'] }));

            expect(result).toEqual({ error: expect.stringContaining(String.raw`/[redacted]\x1b[31mX`) as unknown as string });
            expect((result as { error: string }).error).not.toContain('tok-1234');
            expect((result as { error: string }).error).not.toContain('\n');
        });
    });
});
