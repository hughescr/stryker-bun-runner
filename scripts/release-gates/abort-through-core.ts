/**
 * Release gate: a campaign the mutant-run witness stops, through a real
 * `stryker run` with the installed @stryker-mutator/core and the built plugin.
 *
 *     bun run build && bun scripts/release-gates/abort-through-core.ts
 *
 * The fixture project has three mutated files: util.js, which the tests import;
 * flag.js, which a test loads through a package only in the mutant runs; and
 * never.js, which nothing loads, so that core's planner reports its mutants
 * NoCoverage before any mutant runs. Two campaigns run in it, with concurrency 2:
 *
 * 1. a normal campaign (the test does not load flag.js), which writes the JSON
 *    report and the incremental file;
 * 2. a forced campaign in which the test loads flag.js once the dry run is over.
 *    The witness sees flag.js loaded when a mutant of util.js first executes,
 *    the mutant run is rejected, and so is the init() of core's recovery.
 *
 * Passes when the first campaign exits 0 with never.js's mutants NoCoverage,
 * and the second exits with code 1, prints the witness's message, and leaves
 * the report and the incremental file of the first byte for byte as they were.
 * Prints PASS or FAIL with what was found, and exits 0 or 1.
 *
 * A script rather than a test: it needs the built plugin in dist/, which the
 * mutation run's sandbox does not copy, and it runs two whole Stryker campaigns.
 */

/* eslint-disable no-console, n-js/no-process-exit, unicorn/no-process-exit -- a command-line script: its output is the point, and its exit code is the verdict */

import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '..', '..');
const plugin = path.join(repoRoot, 'dist', 'index.js');
const strykerBin = path.join(repoRoot, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');

const REPORT = 'reports/mutation/mutation.json';
const INCREMENTAL = 'reports/stryker-incremental.json';

/** The witness's message, as far as it is the same for every mutant. */
const WITNESS = 'src/flag.js was present in bun\'s module cache in this mutant run (mutant ';

const TEST_FILE = String.raw`import { expect, test } from 'bun:test';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { load } from 'loader';
import { util } from './src/util.js';

// In the second campaign the dry run leaves this file in the sandbox, and every mutant run then loads flag.js.
const marker = join(import.meta.dir, 'dry-run-done');

test('uses util', () => {
    if (process.env.ABORT_GATE === '1') {
        if (existsSync(marker)) {
            expect(load(join(import.meta.dir, 'src', 'flag.js')).flag).toBe(true);
        } else {
            writeFileSync(marker, '');
        }
    }
    expect(util(1)).toBe(2);
});

test('uses util again', () => {
    expect(util(2)).toBe(3);
});
`;

const FILES: Record<string, string> = {
    'package.json':                     '{ "name": "abort-through-core", "type": "module", "private": true }\n',
    'src/util.js':                      'export function util(x) {\n  return x + 1;\n}\n',
    'src/flag.js':                      'export const flag = true;\n',
    'src/never.js':                     'export function never(x) {\n  return x * 2;\n}\n',
    'a.test.js':                        TEST_FILE,
    // Package code: the scan does not follow it, so flag.js stays off the import list.
    'node_modules/loader/package.json': '{ "name": "loader", "version": "1.0.0", "main": "index.js" }\n',
    'node_modules/loader/index.js':     'module.exports.load = (file) => require(file);\n',
    'stryker.conf.json':                `${JSON.stringify({
        testRunner:       'bun',
        plugins:          [plugin],
        mutate:           ['src/**/*.js'],
        coverageAnalysis: 'perTest',
        concurrency:      2,
        incremental:      true,
        incrementalFile:  INCREMENTAL,
        reporters:        ['json', 'clear-text'],
        jsonReporter:     { fileName: REPORT },
        tempDirName:      '.stryker-tmp',
        cleanTempDir:     true,
    }, null, 2)}\n`,
};

/** One `stryker run` in `dir`: exit code and output. */
async function strykerRun(dir: string, args: readonly string[], env: Record<string, string>): Promise<{ exitCode: number, output: string }> {
    const child = Bun.spawn(['node', strykerBin, 'run', ...args], {
        cwd:    dir,
        env:    { ...process.env, ...env },
        stdin:  'ignore',
        stdout: 'pipe',
        stderr: 'pipe',
    });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { exitCode, output: `${stdout}\n${stderr}` };
}

/** SHA-256 of a file, or null when it does not exist. */
async function hashOf(file: string): Promise<string | null> {
    try {
        return createHash('sha256').update(await readFile(file)).digest('hex');
    } catch{
        return null;
    }
}

/** Every mutant status of a JSON report, by file name. */
async function statusesOf(report: string): Promise<Record<string, string[]>> {
    const parsed = JSON.parse(await readFile(report, 'utf8')) as { files: Record<string, { mutants: { status: string }[] }> };
    return Object.fromEntries(Object.entries(parsed.files).map(([file, { mutants }]) => [file, mutants.map(mutant => mutant.status)]));
}

async function main(): Promise<boolean> {
    if(!await stat(plugin).then(() => true).catch(() => false)) {
        console.error(`FAIL: ${plugin} is missing; run \`bun run build\` first`);
        return false;
    }
    const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'abort-through-core-')));
    try {
        for(const [file, text] of Object.entries(FILES)) {
            // eslint-disable-next-line no-await-in-loop -- a handful of small files, each needing its directory first
            await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
            // eslint-disable-next-line no-await-in-loop -- see above
            await writeFile(path.join(dir, file), text);
        }
        // Stryker's core and its dependencies, from this repository.
        await symlink(path.join(repoRoot, 'node_modules', '@stryker-mutator'), path.join(dir, 'node_modules', '@stryker-mutator'));

        const startedAt = performance.now();
        const first = await strykerRun(dir, [], {});
        const firstMs = performance.now() - startedAt;
        const report = path.join(dir, REPORT);
        const incremental = path.join(dir, INCREMENTAL);
        const before = { report: await hashOf(report), incremental: await hashOf(incremental) };
        const statuses = before.report === null ? {} : await statusesOf(report);
        const neverNoCoverage = (statuses['src/never.js'] ?? []).length > 0 && statuses['src/never.js'].every(status => status === 'NoCoverage');

        const secondStartedAt = performance.now();
        const second = await strykerRun(dir, ['--force'], { ABORT_GATE: '1' });
        const secondMs = performance.now() - secondStartedAt;
        const after = { report: await hashOf(report), incremental: await hashOf(incremental) };

        const checks: [string, boolean][] = [
            [`first campaign exits 0 (exit ${first.exitCode}, ${Math.round(firstMs)} ms)`, first.exitCode === 0],
            ['first campaign wrote the JSON report and the incremental file', before.report !== null && before.incremental !== null],
            [`never.js's mutants are NoCoverage (${JSON.stringify(statuses['src/never.js'] ?? [])})`, neverNoCoverage],
            [`second campaign exits 1 (exit ${second.exitCode}, ${Math.round(secondMs)} ms)`, second.exitCode === 1],
            ['second campaign printed the witness\'s message', second.output.includes(WITNESS)],
            ['JSON report byte for byte unchanged', before.report !== null && after.report === before.report],
            ['incremental file byte for byte unchanged', before.incremental !== null && after.incremental === before.incremental],
        ];
        for(const [what, ok] of checks) {
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
        }
        const passed = checks.every(([, ok]) => ok);
        if(!passed) {
            console.log(`--- first campaign output (last 4000 chars) ---\n${first.output.slice(-4000)}`);
            console.log(`--- second campaign output (last 4000 chars) ---\n${second.output.slice(-4000)}`);
        }
        console.log(passed ? 'PASS' : 'FAIL');
        return passed;
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

process.exit(await main() ? 0 : 1);
