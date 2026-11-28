/**
 * The files the dry run and the mutant runs of one campaign share in the run's
 * private directory (src/utils/private-temp-dir.ts), besides the registry:
 *
 * - the plan, the record and the coverage file of each of the dry run's
 *   children (fresh files for every launch, removed when it is done);
 * - the watch list the mutant runs' witness reads ({@link watchListFileFor} its
 *   generation, named by the registry);
 * - the abort marker a worker writes when the witness stops the campaign
 *   ({@link ABORT_MARKER_FILE}), which every later `init()` of the same campaign
 *   honours.
 *
 * Which campaign a marker stops: each publishing dry run creates a generation
 * identifier and stores it with the registry, and a marker names the generation
 * it stops. Without `inPlace` (Stryker's default) that is all: the run directory
 * is keyed by the working directory, which is a new sandbox for every campaign,
 * so a directory only ever holds one campaign's registry. With `inPlace`,
 * campaigns of one long-lived Stryker process share the directory, and Stryker
 * starts (`init()`) every worker of a new campaign before, or while, that
 * campaign's dry run runs, when the registry still holds the previous
 * campaign's generation; so the registry also keeps a fingerprint of the files
 * matched by `mutate`, which Stryker rewrites at the start of every campaign, and
 * the dry run removes any marker when it starts. docs/internals.md ("Which
 * campaign a marker stops") lists what this cannot tell apart.
 */

import { createHash, randomBytes } from 'node:crypto';
import * as fsPromises from 'node:fs/promises';
import path from 'node:path';
import { isPlainRecord } from '../utils/is-plain-record.js';
import { writePrivateFile } from '../utils/private-temp-dir.js';

/**
 * The name of a campaign's watch list (see writeWatchList in preload-generator.ts),
 * beside the registry, which names it: one file per generation, so that a registry
 * is never paired with another campaign's list.
 */
export function watchListFileFor(generation: string): string {
    return `watch-list-${generation}.json`;
}

/** The abort marker, beside the registry. */
export const ABORT_MARKER_FILE = 'abort-marker.json';

/** A new campaign generation: 128 random bits as hex. */
export function newGeneration(): string {
    return randomBytes(16).toString('hex');
}

/**
 * A fresh path in `dir` for one file of one launch of the tests (its plan, its
 * record, its coverage): named `<prefix>-<pid>-<random>.json`, so that no
 * launch ever reads or appends to another's.
 */
export function newLaunchFile(dir: string, prefix: string): string {
    return path.join(dir, `${prefix}-${process.pid}-${randomBytes(8).toString('hex')}.json`);
}

/** A fresh path for one launch's record in `dir`: a record never belongs to another launch. */
export function newRecordFile(dir: string): string {
    return newLaunchFile(dir, 'dry-run-record');
}

/** A file's content as read, or the reason it could not be (said so that it completes "the record …"). */
export type FileText = { readonly text: string } | { readonly problem: string };

/** Read a launch's record; a missing or unreadable file is a problem, never a rejection. */
export async function readRecordFile(file: string): Promise<FileText> {
    try {
        return { text: await fsPromises.readFile(file, 'utf8') };
    } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        return { problem: code === 'ENOENT' ? 'was not written' : `cannot be read (${(error as Error).message})` };
    }
}

/** Remove `file` if it is there; never rejects (a leftover in the private directory is removed with it). */
export async function removeQuietly(file: string): Promise<void> {
    // Stryker disable next-line BooleanLiteral,ObjectLiteral: equivalent: without force, rm rejects for a missing file, and the catch takes that rejection to the same undefined (force spares only the error's construction)
    // ast-grep-ignore: no-silent-catch-undefined -- never rejects, as documented above
    await fsPromises.rm(file, { force: true }).catch(() => undefined);
}

/**
 * A fingerprint of the files `files` name as they are now: a hash of each
 * file's device, inode, size and modification time (or that it is missing), in
 * the given order. One `stat` per file, all at once.
 */
export async function campaignFingerprint(files: readonly string[]): Promise<string> {
    const stats = await Promise.all(files.map(async (file) => {
        try {
            const stat = await fsPromises.stat(file, { bigint: true });
            return `${file}\0${stat.dev}\0${stat.ino}\0${stat.size}\0${stat.mtimeNs}`;
        } catch{
            return `${file}\0missing`;
        }
    }));
    return createHash('sha256').update(stats.join('\n')).digest('hex');
}

/** An abort marker: the campaign generation it stops, and the message every `init()` of that campaign rejects with. */
export interface AbortMarker {
    readonly generation: string
    readonly message:    string
}

/**
 * Write the abort marker into `dir` atomically: a fresh owner-only temporary
 * file (named for this process, so that two workers never share one), renamed
 * over the marker, so that a reader sees no marker or a whole one.
 */
export async function writeAbortMarker(dir: string, marker: AbortMarker): Promise<void> {
    const file = path.join(dir, ABORT_MARKER_FILE);
    const temporary = `${file}.${process.pid}.tmp`;
    await writePrivateFile(temporary, JSON.stringify(marker));
    try {
        await fsPromises.rename(temporary, file);
    } catch (error) {
        await removeQuietly(temporary);
        throw error;
    }
}

/** The abort marker in `dir`, or undefined when there is none or it is not one (a malformed marker stops nothing). */
export async function readAbortMarker(dir: string): Promise<AbortMarker | undefined> {
    let value: unknown;
    try {
        value = JSON.parse(await fsPromises.readFile(path.join(dir, ABORT_MARKER_FILE), 'utf8'));
    } catch{
        // No marker, or not JSON: `value` stays undefined, which is not a marker.
    }
    if(!isPlainRecord(value)) {
        return undefined;
    }
    const { generation, message } = value;
    return typeof generation === 'string' && generation !== '' && typeof message === 'string' && message !== '' ? { generation, message } : undefined;
}

/** What a registry says about its campaign (see the registry's `campaign` field in bun-test-runner.ts). */
export interface CampaignState {
    /** The generation the publishing dry run created. */
    readonly generation:    string
    /** W: the files the mutant runs watch, as E strings; empty when there is nothing to watch. */
    readonly watchList:     readonly string[]
    /** The watch list's file name in the registry's directory ({@link watchListFileFor} the generation), or null when nothing is watched. */
    readonly watchListFile: string | null
    /**
     * The files of E that the tests hand to a worker or a child process and whose mutants the
     * dry run credited for it, to the tests that start them or to every test (see
     * handed-coverage.ts), as absolute E strings, each once: a mutant run of one of their
     * mutants has neither the witness nor a hit limit (its mutant may first run in the worker
     * or the child, and what the test process then loads and runs follow from it).
     */
    readonly handed:        readonly string[]
    /**
     * With `inPlace` only: the fingerprint of E at publication ({@link campaignFingerprint});
     * null without `inPlace` (each campaign then has a run directory of its own) and when
     * nothing is watched (no marker can then belong to it).
     */
    readonly fingerprint:   string | null
}

/** Whether `value` is a list of distinct absolute paths. */
function isPathSet(value: unknown): value is string[] {
    return Array.isArray(value) && value.every(file => typeof file === 'string' && path.isAbsolute(file)) && new Set(value).size === value.length;
}

/**
 * `value` as a {@link CampaignState}, or undefined when it is not one (a watch list must be
 * named exactly when files are watched, and by its generation; `handed` must list distinct
 * absolute paths: a handed file may be on the watch list or, when the tests also load it in
 * the test process, not).
 */
export function parseCampaignState(value: unknown): CampaignState | undefined {
    if(typeof value !== 'object' || value === null) {
        return undefined;
    }
    const { generation, watchList, watchListFile, fingerprint, handed } = value as Record<string, unknown>;
    const isList = Array.isArray(watchList) && watchList.every(file => typeof file === 'string' && file !== '');
    if(typeof generation !== 'string' || generation === '' || !isList || (fingerprint !== null && typeof fingerprint !== 'string')) {
        return undefined;
    }
    const expectedFile = watchList.length === 0 ? null : watchListFileFor(generation);
    if(watchListFile !== expectedFile || !isPathSet(handed)) {
        return undefined;
    }
    return { generation, watchList: watchList as string[], watchListFile: expectedFile, handed, fingerprint };
}

/** The campaign of the registry at `registryFile`, or undefined when it cannot be read or has none. */
export async function readRegistryCampaign(registryFile: string): Promise<CampaignState | undefined> {
    try {
        return parseCampaignState((JSON.parse(await fsPromises.readFile(registryFile, 'utf8')) as { campaign?: unknown }).campaign);
    } catch{
        return undefined;
    }
}
