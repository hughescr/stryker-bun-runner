/**
 * Release gate: Stryker's three coverageAnalysis values through a real
 * `stryker run` with the installed @stryker-mutator/core and the built plugin.
 *
 *     bun run build && bun scripts/release-gates/coverage-analysis-through-core.ts
 *
 * The fixture project has three mutated files: util.js, whose functions the
 * tests call (some of its mutants are killed, one survives); limit.js, whose
 * module-level constant the tests read; and never.js, which no test loads. The
 * same campaign runs three times, with coverageAnalysis 'perTest', 'all' and
 * 'off', each in a fresh copy of the project.
 *
 * Passes when every campaign exits 0 and every mutant gets the same status in
 * all three, except never.js's: NoCoverage with 'perTest' and 'all' (no test
 * reaches them), Survived with 'off' (Stryker runs every test against every
 * mutant and none fails). No other mutant is NoCoverage. And the surviving
 * mutant of isPositive, which only one test reaches, runs that one test with
 * 'perTest' and the whole suite (3 tests) with 'all' and 'off', as the report's
 * testsCompleted shows: that is what tells 'all' from 'perTest'. Prints PASS or
 * FAIL with what was found, and exits 0 or 1.
 *
 * A script rather than a test: it needs the built plugin in dist/, which the
 * mutation run's sandbox does not copy, and it runs three whole Stryker campaigns.
 */

/* eslint-disable no-console, n-js/no-process-exit, unicorn/no-process-exit -- a command-line script: its output is the point, and its exit code is the verdict */

import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '..', '..');
const plugin = path.join(repoRoot, 'dist', 'index.js');
const strykerBin = path.join(repoRoot, 'node_modules', '@stryker-mutator', 'core', 'bin', 'stryker.js');

const REPORT = 'reports/mutation/mutation.json';
const MODES = ['perTest', 'all', 'off'] as const;
type Mode = typeof MODES[number];

const TEST_FILE = String.raw`import { expect, test } from 'bun:test';
import { inc, isPositive } from './src/util.js';
import { LIMIT } from './src/limit.js';

test('inc', () => {
    expect(inc(1)).toBe(2);
});

test('isPositive', () => {
    // No test of 0: the mutant n >= 0 survives.
    expect(isPositive(5)).toBe(true);
    expect(isPositive(-5)).toBe(false);
});

test('limit', () => {
    expect(LIMIT).toBe(3);
});
`;

/** The project's files, with the campaign's coverageAnalysis. */
function filesFor(mode: Mode): Record<string, string> {
    return {
        'package.json':      '{ "name": "coverage-analysis-through-core", "type": "module", "private": true }\n',
        'src/util.js':       'export function inc(x) {\n  return x + 1;\n}\n\nexport function isPositive(n) {\n  return n > 0;\n}\n',
        'src/limit.js':      'export const LIMIT = 2 + 1;\n',
        'src/never.js':      'export function never(x) {\n  return x * 2;\n}\n',
        'a.test.js':         TEST_FILE,
        'stryker.conf.json': `${JSON.stringify({
            testRunner:       'bun',
            plugins:          [plugin],
            mutate:           ['src/**/*.js'],
            coverageAnalysis: mode,
            concurrency:      2,
            reporters:        ['json'],
            jsonReporter:     { fileName: REPORT },
            tempDirName:      '.stryker-tmp',
            cleanTempDir:     true,
        }, null, 2)}\n`,
    };
}

/** One `stryker run` in `dir`: exit code and output. */
async function strykerRun(dir: string): Promise<{ exitCode: number, output: string }> {
    const child = Bun.spawn(['node', strykerBin, 'run'], { cwd: dir, env: process.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [exitCode, stdout, stderr] = await Promise.all([child.exited, child.stdout.text(), child.stderr.text()]);
    return { exitCode, output: `${stdout}\n${stderr}` };
}

interface ReportMutant {
    readonly mutatorName:     string
    readonly replacement:     string
    readonly status:          string
    readonly testsCompleted?: number
    readonly location:        { readonly start: { readonly line: number, readonly column: number } }
}

/** The surviving mutant of isPositive (`n >= 0`): no test checks 0, and only the isPositive test reaches it. */
const SURVIVOR_KEY = /^src\/util\.js:\d+:\d+ EqualityOperator "n >= 0"$/;
/** How many tests the fixture has (a.test.js). */
const SUITE_SIZE = 3;

/** Every mutant's status, and how many tests its run completed, in a JSON report, keyed by file, position, mutator and replacement. */
async function statusesOf(report: string): Promise<{ statuses: Map<string, string>, testsCompleted: Map<string, number | undefined> }> {
    const parsed = JSON.parse(await readFile(report, 'utf8')) as { files: Record<string, { mutants: ReportMutant[] }> };
    const statuses = new Map<string, string>();
    const testsCompleted = new Map<string, number | undefined>();
    for(const [file, { mutants }] of Object.entries(parsed.files)) {
        for(const mutant of mutants) {
            const key = `${file}:${mutant.location.start.line}:${mutant.location.start.column} ${mutant.mutatorName} ${JSON.stringify(mutant.replacement)}`;
            statuses.set(key, mutant.status);
            testsCompleted.set(key, mutant.testsCompleted);
        }
    }
    return { statuses, testsCompleted };
}

/**
 * How many tests the surviving non-static mutant's run should complete with `mode`:
 * its one covering test with 'perTest', the whole suite with 'all' (every reached
 * mutant is static to Stryker) and with 'off' (no coverage).
 */
function expectedTestsRun(mode: Mode): number {
    return mode === 'perTest' ? 1 : SUITE_SIZE;
}

/** One campaign in a fresh copy of the project. */
async function campaign(root: string, mode: Mode): Promise<{ exitCode: number, output: string, ms: number, statuses: Map<string, string>, testsCompleted: Map<string, number | undefined> }> {
    const dir = path.join(root, mode);
    for(const [file, text] of Object.entries(filesFor(mode))) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files, each needing its directory first
        await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
        // eslint-disable-next-line no-await-in-loop -- see above
        await writeFile(path.join(dir, file), text);
    }
    // Stryker's core and its dependencies, from this repository.
    await mkdir(path.join(dir, 'node_modules'), { recursive: true });
    await symlink(path.join(repoRoot, 'node_modules', '@stryker-mutator'), path.join(dir, 'node_modules', '@stryker-mutator'));
    const startedAt = performance.now();
    const run = await strykerRun(dir);
    const ms = performance.now() - startedAt;
    const report = path.join(dir, REPORT);
    const written = await stat(report).then(() => true).catch(() => false);
    const { statuses, testsCompleted } = written ? await statusesOf(report) : { statuses: new Map<string, string>(), testsCompleted: new Map<string, number | undefined>() };
    return { ...run, ms, statuses, testsCompleted };
}

/** The status `key` should have with `mode`, given its status with 'perTest'. */
function expectedStatus(key: string, mode: Mode, perTestStatus: string): string {
    return mode === 'off' && key.startsWith('src/never.js:') ? 'Survived' : perTestStatus;
}

/** The checks of one campaign against the perTest reference, and against how many tests `survivor` (the surviving mutant's key) should run. */
function modeChecks(mode: Mode, run: Awaited<ReturnType<typeof campaign>>, reference: Map<string, string>, survivor: string | undefined): [string, boolean][] {
    const { exitCode, ms, statuses, testsCompleted } = run;
    const differences = [...reference]
        .filter(([key, status]) => statuses.get(key) !== expectedStatus(key, mode, status))
        .map(([key, status]) => `${key}: ${statuses.get(key) ?? 'missing'}, expected ${expectedStatus(key, mode, status)}`);
    const found = differences.length > 0 ? ` (${differences.join('; ')})` : '';
    // What tells the modes apart: how many tests the surviving mutant ran.
    const ran = survivor === undefined ? undefined : testsCompleted.get(survivor);
    return [
        [`${mode}: campaign exits 0 (exit ${exitCode}, ${Math.round(ms)} ms)`, exitCode === 0],
        [`${mode}: the same mutants as perTest (${statuses.size} vs ${reference.size})`, statuses.size === reference.size],
        [`${mode}: every mutant's status as expected${found}`, differences.length === 0],
        [`${mode}: the surviving mutant ran ${expectedTestsRun(mode)} test(s) (ran ${ran ?? 'unknown'})`, ran === expectedTestsRun(mode)],
    ];
}

async function main(): Promise<boolean> {
    if(!await stat(plugin).then(() => true).catch(() => false)) {
        console.error(`FAIL: ${plugin} is missing; run \`bun run build\` first`);
        return false;
    }
    const root = await realpath(await mkdtemp(path.join(tmpdir(), 'coverage-analysis-through-core-')));
    try {
        const runs = new Map<Mode, Awaited<ReturnType<typeof campaign>>>();
        for(const mode of MODES) {
            // eslint-disable-next-line no-await-in-loop -- one campaign at a time, so that their timings do not interfere
            runs.set(mode, await campaign(root, mode));
        }
        const reference = runs.get('perTest')!.statuses;
        const referenceStatuses = new Set(reference.values());
        const neverKeys = [...reference.keys()].filter(key => key.startsWith('src/never.js:'));
        const checks: [string, boolean][] = [
            [`the fixture has Killed, Survived and NoCoverage mutants with perTest (${JSON.stringify(Object.fromEntries(reference))})`,
                ['Killed', 'Survived', 'NoCoverage'].every(status => referenceStatuses.has(status))],
            ['with perTest, never.js\'s mutants, and only those, are NoCoverage',
                neverKeys.length > 0 && [...reference].every(([key, status]) => (status === 'NoCoverage') === key.startsWith('src/never.js:'))],
        ];
        const survivors = [...reference.keys()].filter(key => SURVIVOR_KEY.test(key));
        checks.push([`the fixture has exactly one surviving n >= 0 mutant in isPositive (${survivors.join(', ') || 'none'})`,
            survivors.length === 1 && reference.get(survivors[0]) === 'Survived']);
        for(const mode of MODES) {
            checks.push(...modeChecks(mode, runs.get(mode)!, reference, survivors.length === 1 ? survivors[0] : undefined));
        }
        for(const [what, ok] of checks) {
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);
        }
        const passed = checks.every(([, ok]) => ok);
        if(!passed) {
            for(const mode of MODES) {
                console.log(`--- ${mode} campaign output (last 4000 chars) ---\n${runs.get(mode)!.output.slice(-4000)}`);
            }
        }
        console.log(passed ? 'PASS' : 'FAIL');
        return passed;
    } finally {
        await rm(root, { recursive: true, force: true });
    }
}

process.exit(await main() ? 0 : 1);
