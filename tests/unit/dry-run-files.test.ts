/**
 * Unit tests for coverage/dry-run-files: the records, the abort marker, the
 * campaign state and the fingerprint that tells one campaign from the next, on
 * a real private directory.
 */

import { createHash } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test';
import {
    ABORT_MARKER_FILE,
    campaignFingerprint,
    newGeneration,
    newLaunchFile,
    newRecordFile,
    parseCampaignState,
    readAbortMarker,
    readRecordFile,
    readRegistryCampaign,
    removeQuietly,
    watchListFileFor,
    writeAbortMarker
} from '../../src/coverage/dry-run-files.js';
import * as privateTempDir from '../../src/utils/private-temp-dir.js';
import { withPollutedObjectPrototype } from '../helpers/polluted-prototype.js';
import { mockRename, resetFsMocks } from '../test-preload.js';

describe('dry-run files', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-dry-run-files-')));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
        resetFsMocks();
    });

    it('names the shared files', () => {
        expect(watchListFileFor('0123abcd')).toBe('watch-list-0123abcd.json');
        expect(ABORT_MARKER_FILE).toBe('abort-marker.json');
    });

    it('makes a fresh path in the directory for each launch\'s file', () => {
        const first = newLaunchFile(dir, 'coverage');
        expect(path.dirname(first)).toBe(dir);
        expect(path.basename(first)).toMatch(new RegExp(String.raw`^coverage-${process.pid}-[0-9a-f]{16}\.json$`));
        expect(newLaunchFile(dir, 'coverage')).not.toBe(first);
    });

    it('makes a new 128-bit generation each time', () => {
        const first = newGeneration();
        expect(first).toMatch(/^[0-9a-f]{32}$/);
        expect(newGeneration()).not.toBe(first);
    });

    it('makes a fresh record path in the directory for each launch', () => {
        const first = newRecordFile(dir);
        expect(path.dirname(first)).toBe(dir);
        expect(path.basename(first)).toMatch(new RegExp(String.raw`^dry-run-record-${process.pid}-[0-9a-f]{16}\.json$`));
        expect(newRecordFile(dir)).not.toBe(first);
    });

    describe('readRecordFile', () => {
        it('reads a record', async () => {
            const file = path.join(dir, 'r.json');
            await writeFile(file, '{"a":1}');

            expect(await readRecordFile(file)).toEqual({ text: '{"a":1}' });
        });

        it('says a missing record was not written', async () => {
            expect(await readRecordFile(path.join(dir, 'missing.json'))).toEqual({ problem: 'was not written' });
        });

        it('says why another record cannot be read', async () => {
            const read = await readRecordFile(dir);

            expect('problem' in read && read.problem).toStartWith('cannot be read (');
            expect('problem' in read && read.problem).toContain('EISDIR');
        });
    });

    describe('removeQuietly', () => {
        it('removes a file, and does nothing for one that is not there', async () => {
            const file = path.join(dir, 'x');
            await writeFile(file, 'x');

            await removeQuietly(file);
            await removeQuietly(file);

            expect(await readdir(dir)).toEqual([]);
        });

        it('never rejects, even for what it cannot remove (a directory)', async () => {
            const sub = path.join(dir, 'sub');
            await mkdir(sub);

            await removeQuietly(sub);

            expect(await readdir(dir)).toEqual(['sub']);
        });
    });

    describe('campaignFingerprint', () => {
        it('is the same while the files stay as they are, and a sha256 hex digest', async () => {
            const a = path.join(dir, 'a.ts');
            await writeFile(a, 'a');

            const first = await campaignFingerprint([a]);
            expect(first).toMatch(/^[0-9a-f]{64}$/);
            expect(await campaignFingerprint([a])).toBe(first);
        });

        it('changes when a file is written again, as Stryker writes the instrumented files at the start of each campaign', async () => {
            const a = path.join(dir, 'a.ts');
            await writeFile(a, 'a');
            const before = await campaignFingerprint([a]);
            const { mtime } = await stat(a);
            await writeFile(a, 'a');
            await utimes(a, mtime, new Date(mtime.getTime() + 2000));

            expect(await campaignFingerprint([a])).not.toBe(before);
        });

        it('changes when a file is replaced by another of the same content and time (another inode)', async () => {
            const a = path.join(dir, 'a.ts');
            await writeFile(a, 'a');
            const { mtime } = await stat(a);
            // A Date holds whole milliseconds: set them on both files, so that only the inode differs.
            await utimes(a, mtime, mtime);
            const before = await campaignFingerprint([a]);
            // Moved, not removed: the old inode stays in use, so the new file cannot get it.
            await rename(a, path.join(dir, 'moved'));
            await writeFile(a, 'a');
            await utimes(a, mtime, mtime);

            expect(await campaignFingerprint([a])).not.toBe(before);
        });

        it('changes when a file goes missing, and depends on the order of the files', async () => {
            const a = path.join(dir, 'a.ts');
            const b = path.join(dir, 'b.ts');
            await writeFile(a, 'a');
            await writeFile(b, 'b');
            const both = await campaignFingerprint([a, b]);

            expect(await campaignFingerprint([b, a])).not.toBe(both);
            await rm(b);
            const missing = await campaignFingerprint([a, b]);
            expect(missing).not.toBe(both);
            expect(await campaignFingerprint([a, b])).toBe(missing);
        });

        it('hashes one line per file, joined by newlines, with the missing ones named', async () => {
            const a = path.join(dir, 'missing-a.ts');
            const b = path.join(dir, 'missing-b.ts');

            expect(await campaignFingerprint([a, b])).toBe(createHash('sha256').update(`${a}\0missing\n${b}\0missing`).digest('hex'));
            expect(await campaignFingerprint([a])).not.toBe(await campaignFingerprint([b]));
        });
    });

    describe('the abort marker', () => {
        it('is written atomically and privately, and read back', async () => {
            await writeAbortMarker(dir, { generation: 'g1', message: 'stopped' });

            expect(await readdir(dir)).toEqual([ABORT_MARKER_FILE]);
            expect(JSON.parse(await readFile(path.join(dir, ABORT_MARKER_FILE), 'utf8'))).toEqual({ generation: 'g1', message: 'stopped' });
            const { mode } = await lstat(path.join(dir, ABORT_MARKER_FILE));
            // eslint-disable-next-line no-bitwise -- permission bits
            expect(mode & 0o777).toBe(0o600);
            expect(await readAbortMarker(dir)).toEqual({ generation: 'g1', message: 'stopped' });
        });

        it('writes through a temporary file named for this process, renamed over the marker', async () => {
            const writeSpy = spyOn(privateTempDir, 'writePrivateFile');
            try {
                await writeAbortMarker(dir, { generation: 'g', message: 'm' });

                expect(writeSpy).toHaveBeenCalledWith(path.join(dir, `${ABORT_MARKER_FILE}.${process.pid}.tmp`), '{"generation":"g","message":"m"}');
                expect(mockRename).toHaveBeenCalledWith(path.join(dir, `${ABORT_MARKER_FILE}.${process.pid}.tmp`), path.join(dir, ABORT_MARKER_FILE));
            } finally {
                writeSpy.mockRestore();
            }
        });

        it('replaces an earlier marker', async () => {
            await writeAbortMarker(dir, { generation: 'g1', message: 'first' });
            await writeAbortMarker(dir, { generation: 'g2', message: 'second' });

            expect(await readAbortMarker(dir)).toEqual({ generation: 'g2', message: 'second' });
        });

        it('removes its temporary file and rejects when the rename fails', async () => {
            mockRename.mockRejectedValueOnce(new Error('EXDEV'));

            await expect(writeAbortMarker(dir, { generation: 'g', message: 'm' })).rejects.toThrow('EXDEV');
            expect(await readdir(dir)).toEqual([]);
        });

        it.each([
            ['no marker', undefined],
            ['a marker that is not JSON', '{'],
            ['null', 'null'],
            ['a number', '1'],
            ['no generation', '{"message":"m"}'],
            ['an empty generation', '{"generation":"","message":"m"}'],
            ['no message', '{"generation":"g"}'],
            ['an empty message', '{"generation":"g","message":""}'],
            ['a numeric message', '{"generation":"g","message":1}'],
        ])('reads %s as no marker', async (_case, content) => {
            if(content !== undefined) {
                await writeFile(path.join(dir, ABORT_MARKER_FILE), content);
            }

            expect(await readAbortMarker(dir)).toBeUndefined();
        });

        it.each([
            ['null', 'null'],
            ['a number', '1'],
            ['a string', '"x"'],
            ['an array', '[]'],
        ])('reads %s as no marker although Object.prototype carries both fields', async (_case, content) => {
            await writeFile(path.join(dir, ABORT_MARKER_FILE), content);

            const marker = await withPollutedObjectPrototype({ generation: 'g', message: 'm' }, () => readAbortMarker(dir));

            expect(marker).toBeUndefined();
        });
    });

    describe('parseCampaignState', () => {
        it('reads a campaign', () => {
            const watching = { generation: 'g', watchList: ['/a.ts', '/b.ts'], watchListFile: 'watch-list-g.json', handed: ['/b.ts'], fingerprint: 'f' };
            expect(parseCampaignState(watching)).toEqual(watching);
            expect(parseCampaignState({ ...watching, fingerprint: null })).toEqual({ ...watching, fingerprint: null });
            expect(parseCampaignState({ ...watching, handed: [] })).toEqual({ ...watching, handed: [] });
            // A handed file the tests also load in the test process is not on the watch list.
            expect(parseCampaignState({ ...watching, handed: ['/b.ts', '/c.ts'] })).toEqual({ ...watching, handed: ['/b.ts', '/c.ts'] });
            const none = { generation: 'g', watchList: [], watchListFile: null, handed: [], fingerprint: null };
            expect(parseCampaignState(none)).toEqual(none);
            expect(parseCampaignState({ ...none, handed: ['/c.ts'] })).toEqual({ ...none, handed: ['/c.ts'] });
        });

        /** A campaign that watches nothing, as published. */
        const idle = { watchList: [], watchListFile: null, handed: [], fingerprint: null };
        it.each([
            ['undefined', undefined],
            ['null', null],
            ['a string', 'g'],
            ['no generation', idle],
            ['an empty generation', { ...idle, generation: '' }],
            ['a watch list that is not a list', { ...idle, generation: 'g', watchList: 'x' }],
            ['a watch list holding an empty path', { ...idle, generation: 'g', watchList: [''], watchListFile: 'watch-list-g.json' }],
            ['a watch list holding a number', { ...idle, generation: 'g', watchList: [1], watchListFile: 'watch-list-g.json' }],
            ['a numeric fingerprint', { ...idle, generation: 'g', fingerprint: 1 }],
            ['no fingerprint', { generation: 'g', watchList: [], watchListFile: null, handed: [] }],
            ['a watch list with no file named', { ...idle, generation: 'g', watchList: ['/a.ts'] }],
            ['a watch list file without a watch list', { ...idle, generation: 'g', watchListFile: 'watch-list-g.json' }],
            ['another generation\'s watch list file', { ...idle, generation: 'g', watchList: ['/a.ts'], watchListFile: 'watch-list-h.json' }],
            ['a watch list file in another directory', { ...idle, generation: 'g', watchList: ['/a.ts'], watchListFile: '../watch-list-g.json' }],
            ['no watch list file field', { generation: 'g', watchList: [], handed: [], fingerprint: null }],
            ['no handed files field', { generation: 'g', watchList: [], watchListFile: null, fingerprint: null }],
            ['handed files that are not a list', { ...idle, generation: 'g', watchList: ['/a.ts'], watchListFile: 'watch-list-g.json', handed: '/a.ts' }],
            ['a handed file that is not a string', { ...idle, generation: 'g', watchList: ['/a.ts'], watchListFile: 'watch-list-g.json', handed: [1] }],
            ['a handed file that is not an absolute path', { ...idle, generation: 'g', handed: ['a.ts'] }],
            ['an empty handed file', { ...idle, generation: 'g', handed: [''] }],
            ['a handed file listed twice', { ...idle, generation: 'g', handed: ['/a.ts', '/b.ts', '/a.ts'] }],
            ['the field of earlier versions in place of the handed files', { generation: 'g', watchList: [], watchListFile: null, handedStatic: [], fingerprint: null }],
        ])('refuses %s', (_case, value) => {
            expect(parseCampaignState(value)).toBeUndefined();
        });
    });

    describe('readRegistryCampaign', () => {
        it('reads the campaign of a registry', async () => {
            const file = path.join(dir, 'registry.json');
            const campaign = { generation: 'g', watchList: ['/a.ts'], watchListFile: 'watch-list-g.json', handed: ['/a.ts'], fingerprint: 'f' };
            await writeFile(file, JSON.stringify({ version: 2, campaign }));

            expect(await readRegistryCampaign(file)).toEqual(campaign);
        });

        it('has none for a missing or unparseable registry, or one without a campaign', async () => {
            const file = path.join(dir, 'registry.json');
            expect(await readRegistryCampaign(file)).toBeUndefined();
            await writeFile(file, '{');
            expect(await readRegistryCampaign(file)).toBeUndefined();
            await writeFile(file, '{"version":2}');
            expect(await readRegistryCampaign(file)).toBeUndefined();
            await writeFile(file, 'null');
            expect(await readRegistryCampaign(file)).toBeUndefined();
        });
    });
});
