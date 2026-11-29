/**
 * killedBy for a mutant run in which no test failed, but bun reported an error outside any test and
 * a fail or error count (see BunTestRunner.classifyRunWithoutFailedTest): which dry-run tests, if
 * any, can be named as having caught the mutant.
 *
 * Every id in killedBy must be a dry-run TestResult.id, and a wrong one is worse than none: on an
 * incremental run Stryker reuses a Killed result while at least one of its killing tests is
 * unchanged. So a test file is credited only when all of these hold, and otherwise nothing is:
 *
 * - No test ran in the whole run ({@link noTestRan}). Mutant runs hide passing tests
 *   (onlyFailures), so nothing in the output says which file a passing test belonged to; bun's
 *   summary counts are the only evidence, and they are for the whole run. An
 *   `# Unhandled error between tests` block is not by itself evidence that a file failed to load:
 *   a describe body that throws beside a test that passes, or a rejection left behind by an
 *   afterAll hook, prints the same block.
 * - The block was printed right below the header of exactly one file this run handed bun
 *   ({@link runFileResolver}, {@link blockHeaderFiles}), and nothing since the block before it
 *   makes that uncertain.
 * - That file is the only file of the run the dry run names by that key, and the dry run indexed
 *   its tests (see {@link indexTestIdsByFile}).
 *
 * One case these do not catch, and that is accepted: an asynchronous error started by one file
 * that is raised while the next file is loading is printed under the next file's header, and bun
 * then registers none of that file's tests. Its tests did not run, so it is credited when no other
 * test ran either.
 */

import path from 'node:path';
import { TestStatus, type FailedTestResult, type SkippedTestResult, type SuccessTestResult } from '@stryker-mutator/api/test-runner';
import { readBunSummary } from './parsers/console-parser.js';
import { blockHeaderFiles, type RunFileOfHeader } from './parsers/unhandled-errors.js';
import { normalizeTestFilePath } from './utils/test-name.js';

/**
 * Separator between the project-file prefix and the test's own name inside a
 * test id — see buildProjectFileTestName, which is the only thing that builds
 * one. Kept here so resolveCoveringTestFiles splits on exactly what was joined.
 */
export const TEST_ID_FILE_SEPARATOR = ' > ';

/** The `::group::` prefix bun puts before each file header when GITHUB_ACTIONS is set. */
const GROUP_PREFIX = '::group::';

/**
 * The ids of each test file's tests that ran in the dry run (skipped ones left out), by the
 * file as the ids name it (`fileName`, which is the id's prefix: see buildProjectFileTestName),
 * in the results' order. A file is left out when any of its tests has an id that does not start
 * with the file and {@link TEST_ID_FILE_SEPARATOR}: which ids are its tests is then not certain.
 * Tests with no fileName (console-fallback ids, placeholders for unknown inspector ids) belong to
 * no file.
 */
export function indexTestIdsByFile(tests: readonly (SuccessTestResult | FailedTestResult | SkippedTestResult)[]): Map<string, string[]> {
    const byFile = new Map<string, string[]>();
    const uncertain = new Set<string>();
    for(const test of tests) {
        const file = test.fileName;
        if(file === undefined) {
            continue;
        }
        if(!test.id.startsWith(`${file}${TEST_ID_FILE_SEPARATOR}`)) {
            uncertain.add(file);
        } else if(test.status !== TestStatus.Skipped) {
            const ids = byFile.get(file) ?? [];
            ids.push(test.id);
            byFile.set(file, ids);
        }
    }
    for(const file of uncertain) {
        byFile.delete(file);
    }
    return byFile;
}

/** True for a `[file, ids]` registry entry. */
function isTestIdsEntry(entry: unknown): entry is [string, string[]] {
    return Array.isArray(entry) && entry.length === 2 && typeof entry[0] === 'string' && Array.isArray(entry[1]) && entry[1].every((id: unknown) => typeof id === 'string');
}

/**
 * The registry's testIdsByFile as a map, or undefined when any of it breaks what
 * {@link indexTestIdsByFile} writes: it is absent or not a list of `[file, ids]` entries, a file has
 * more than one entry, or an id is not one of `known` (the registry's cachedTestNames) or does not
 * start with its file and {@link TEST_ID_FILE_SEPARATOR}. killedBy must only ever hold dry-run ids of
 * the file credited, so a list that cannot be trusted is not used at all.
 */
export function parseTestIdsByFile(value: unknown, known: ReadonlySet<string>): Map<string, string[]> | undefined {
    if(!Array.isArray(value)) {
        return undefined;
    }
    const byFile = new Map<string, string[]>();
    for(const entry of value) {
        if(!isTestIdsEntry(entry) || byFile.has(entry[0])) {
            return undefined;
        }
        const [file, ids] = entry;
        if(!ids.every(id => known.has(id) && id.startsWith(`${file}${TEST_ID_FILE_SEPARATOR}`))) {
            return undefined;
        }
        byFile.set(file, ids);
    }
    return byFile;
}

/**
 * Which file of the run a header line names, for {@link blockHeaderFiles}: `testFiles` are the
 * entries the run handed bun, which bun prints a header for relative to `cwd`, the child's working
 * directory. A line is a header when it ends in `:`; what comes before (and, after a `::group::`
 * prefix, also what comes after the prefix, since a file's path may itself start with it) is
 * resolved against `cwd` and compared with the entries, also resolved. The file is that resolved
 * path. A line that matches no entry names none (undefined). It names more than one (`null`) when it
 * matches two entries (the prefixed and the stripped path), or when the entry's dry-run key (see
 * normalizeTestFilePath, which strips a Stryker sandbox prefix) is shared with another entry or
 * names another file (resolved against `cwd`, the key is not the entry: a nested
 * `.stryker-tmp/sandbox-*` copy whose key is that of the project's own file). A directory entry
 * (bun.testFiles allows one) is an entry like any other, so a header of a file below it matches
 * nothing.
 */
export function runFileResolver(testFiles: readonly string[], cwd: string): RunFileOfHeader {
    const files = new Set(testFiles.map(file => path.resolve(cwd, file)));
    const keyCounts = new Map<string, number>();
    for(const file of files) {
        const key = dryRunKey(file, cwd);
        keyCounts.set(key, (keyCounts.get(key) ?? 0) + 1);
    }
    return (line) => {
        if(!line.endsWith(':')) {
            return undefined;
        }
        const printed = line.slice(0, -1);
        const candidates = printed.startsWith(GROUP_PREFIX) ? [printed, printed.slice(GROUP_PREFIX.length)] : [printed];
        const matches = new Set(candidates.filter(candidate => candidate !== '').map(candidate => path.resolve(cwd, candidate)).filter(file => files.has(file)));
        if(matches.size === 0) {
            return undefined;
        }
        const [file] = matches;
        const key = dryRunKey(file, cwd);
        return matches.size === 1 && keyCounts.get(key) === 1 && path.resolve(cwd, key) === file ? file : null;
    };
}

/** The key the dry run's ids name an absolute test file by (see normalizeTestFilePath), which is never undefined for a non-empty path. */
function dryRunKey(file: string, cwd: string): string {
    return normalizeTestFilePath(file, cwd) ?? file;
}

/**
 * Whether bun's summary shows that no test ran in the run: none passed, and every test it counts
 * failed outside any test, skipped, or is pending. With bail bun prints no counts, only
 * `Ran N tests across M files.` and `Bailed out after K failures`; N counts each failure, each
 * test that passed and each skipped or pending test, so N = K means all N were the failures that
 * stopped the run. Without bail, ` 0 pass` and an N equal to the skip, pending and fail counts
 * together, and no more fails than blocks (each file that fails to load counts one fail), since a
 * test that failed would have printed a `(fail)` line. Measured on bun 1.4.5, with onlyFailures
 * and with and without a --test-name-pattern (N leaves out tests the pattern filtered out).
 */
export function noTestRan(output: string, blockCount: number): boolean {
    const summary = readBunSummary(output);
    if(summary.ran === undefined) {
        return false;
    }
    if(summary.bailed !== undefined) {
        return summary.ran === summary.bailed;
    }
    return summary.pass === 0 && summary.ran === summary.skip + summary.todo + summary.fail && summary.fail <= blockCount;
}

/** What a run in which no test failed can be credited with, and to which files it is owed. */
export interface LoadFailureCredit {
    /** The credited dry-run ids, each once, in the order the blocks name their files. */
    killedBy: string[]
    /** The credited files, as the dry run names them. */
    files:    string[]
}

/** What {@link creditLoadFailures} needs to know about the run. */
export interface LoadFailureRun {
    stdout:    string
    stderr:    string
    /** The test files the run handed bun; undefined when it handed none, and bun found the files itself. */
    testFiles: readonly string[] | undefined
    /** The child's working directory. */
    cwd:       string
    /** The dry run's ids by test file (see indexTestIdsByFile); undefined when there is no usable index. */
    byFile:    ReadonlyMap<string, readonly string[]> | undefined
    /** The mutant's covering tests; empty when it has none, and every test of a file is then selected. */
    covering:  ReadonlySet<string>
}

const NO_CREDIT: LoadFailureCredit = { killedBy: [], files: [] };

/**
 * The tests a run in which no test failed is credited with: the selected dry-run tests of each
 * file a block was printed under, when the run shows that no test ran (see the module comment).
 * Selected means the covering tests when the mutant has any, so a full-suite fallback still
 * credits only those, and otherwise every test of the file that ran in the dry run. A run that
 * handed bun no file list credits nothing, since which files it ran is not known. The work is
 * proportional to the run's output and its file list.
 */
export function creditLoadFailures(run: LoadFailureRun): LoadFailureCredit {
    const { byFile, testFiles, cwd, covering } = run;
    if(byFile === undefined || testFiles === undefined || testFiles.length === 0) {
        return NO_CREDIT;
    }
    const headers = blockHeaderFiles(run.stderr, runFileResolver(testFiles, cwd));
    if(headers.length === 0 || !noTestRan(`${run.stdout}\n${run.stderr}`, headers.length)) {
        return NO_CREDIT;
    }
    const killedBy = new Set<string>();
    const files = new Set<string>();
    for(const header of headers) {
        if(header === undefined) {
            continue;
        }
        const file = dryRunKey(header, cwd);
        const selected = (byFile.get(file) ?? []).filter(id => covering.size === 0 || covering.has(id));
        if(selected.length > 0) {
            files.add(file);
        }
        for(const id of selected) {
            killedBy.add(id);
        }
    }
    return { killedBy: [...killedBy], files: [...files] };
}
