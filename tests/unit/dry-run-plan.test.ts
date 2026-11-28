/**
 * Unit tests for coverage/dry-run-plan: the selection of the dry run's import
 * list and the pure rules the runner applies to what the preload reports.
 */

import { describe, expect, it } from 'bun:test';
import {
    type CandidateObservation,
    decideFromScan,
    discoveryPlan,
    type ImportScanResult,
    legacyReason,
    lostIds,
    outsideCandidates,
    publishPlan,
    readWatchListProblem,
    readWitnessReport,
    type ScanDecision,
    selectAlways,
    selectList,
    timeoutCorrection,
    watchList
} from '../../src/coverage/dry-run-plan.js';
import { formatWatchListProblem, formatWitnessLine } from '../../src/coverage/preload-logic.js';

const P = '/project';
const A = `${P}/src/a.ts`;
const B = `${P}/src/b.ts`;
const C = `${P}/src/sub/c.ts`;
const DOT = `${P}/.config/x.ts`;
/** E, in E's order (sorted, as resolveEagerModulesFromGlobs returns it). */
const E = [DOT, A, B, C];

/** A scan result with the given answer and sets (each handed file with one mutant id), nothing else. */
function scan(answer: ImportScanResult['answer'], mandatory: string[], named: string[] = [], reasons: string[] = [], handed: string[] = []): ImportScanResult {
    return { answer, mandatory, named, handed: handed.map(file => ({ file, ids: ['1'] })), reasons, notes: [], scannedFiles: 3, elapsedMs: 1.5 };
}

describe('selectAlways', () => {
    it('keeps nothing and reports nothing when the option is not set', () => {
        expect(selectAlways(E, undefined, P)).toEqual({ files: [], unmatched: [] });
    });

    it('keeps every file for \'all\', as a copy of the list', () => {
        const selection = selectAlways(E, 'all', P);

        expect(selection).toEqual({ files: E, unmatched: [] });
        expect(selection.files).not.toBe(E);
    });

    it('keeps nothing for an empty pattern list', () => {
        expect(selectAlways(E, [], P)).toEqual({ files: [], unmatched: [] });
    });

    it('matches patterns against project-relative paths and returns the files in E\'s order, whatever the order of the patterns', () => {
        expect(selectAlways(E, ['src/sub/**', 'src/a.ts'], P)).toEqual({ files: [A, C], unmatched: [] });
    });

    it('matches dot directories like any other directory', () => {
        expect(selectAlways(E, ['**/x.ts'], P)).toEqual({ files: [DOT], unmatched: [] });
        expect(selectAlways(E, ['**'], P)).toEqual({ files: E, unmatched: [] });
    });

    it('accepts a leading ./ in a pattern', () => {
        expect(selectAlways(E, ['./src/b.ts'], P)).toEqual({ files: [B], unmatched: [] });
    });

    it('keeps a file matched by several patterns once', () => {
        expect(selectAlways(E, ['src/*.ts', 'src/a.ts'], P)).toEqual({ files: [A, B], unmatched: [] });
    });

    it('reports, in the option\'s order, every pattern that matched no file of E, and keeps what the others matched', () => {
        expect(selectAlways(E, ['nothing/**', 'src/b.ts', 'src/missing.ts'], P)).toEqual({ files: [B], unmatched: ['nothing/**', 'src/missing.ts'] });
    });

    it('takes the relative paths from the project directory it is given, not from the working directory', () => {
        expect(selectAlways(E, ['sub/c.ts'], `${P}/src`)).toEqual({ files: [C], unmatched: [] });
        expect(selectAlways(E, ['src/sub/c.ts'], `${P}/src`)).toEqual({ files: [], unmatched: ['src/sub/c.ts'] });
    });

    it('never globs again: a pattern for a file outside E keeps nothing', () => {
        expect(selectAlways([A], ['src/b.ts'], P)).toEqual({ files: [], unmatched: ['src/b.ts'] });
    });
});

describe('selectList', () => {
    it('returns E\'s own strings in E\'s order, for files in any of the sets', () => {
        expect(selectList(E, [new Set([C]), new Set([A, '/elsewhere.ts'])])).toEqual([A, C]);
    });

    it('returns nothing for no sets or empty sets', () => {
        expect(selectList(E, [])).toEqual([]);
        expect(selectList(E, [new Set(), new Set()])).toEqual([]);
    });
});

describe('legacyReason', () => {
    it('is empty for an empty E, whatever K holds', () => {
        expect(legacyReason([], [])).toBe('empty');
        expect(legacyReason([], [A])).toBe('empty');
    });

    it('is always-covers when K holds every file of E', () => {
        expect(legacyReason(E, [C, B, A, DOT])).toBe('always-covers');
        expect(legacyReason([A], [A, B])).toBe('always-covers');
    });

    it('is null when a file of E is not in K', () => {
        expect(legacyReason(E, [A, B, C])).toBeNull();
        expect(legacyReason(E, [])).toBeNull();
    });
});

describe('decideFromScan', () => {
    it('is legacy for an empty E or a K that covers E, before looking at the scan', () => {
        expect(decideFromScan(scan('dynamic', [], [], ['x']), [], [], 'run')).toEqual({ kind: 'legacy', reason: 'empty' });
        expect(decideFromScan(scan('dynamic', [], [], ['x']), E, E, 'scan')).toEqual({ kind: 'legacy', reason: 'always-covers' });
    });

    it('is full when M0, B and K cover E, with each file counted once under the first reason it is there', () => {
        const decision = decideFromScan(scan('full', [A, B], [B, C]), E, [A, C, DOT], 'scan');

        expect(decision).toEqual({ kind: 'full', list: E, sources: { statically: [A, B], named: [C], always: [DOT] } });
    });

    it('takes no account of H: the files handed to a worker or a child process change neither the shape nor the list', () => {
        for(const [answer, mandatory, named, reasons] of [['full', [A, B, C, DOT], [], []], ['static', [A], [], []], ['dynamic', [A], [], ['odd']]] as const) {
            const without = decideFromScan(scan(answer, [...mandatory], [...named], [...reasons]), E, [], 'scan');
            expect(decideFromScan(scan(answer, [...mandatory], [...named], [...reasons], [B, C]), E, [], 'scan')).toEqual(without);
            expect(decideFromScan(scan(answer, [...mandatory], [...named], [...reasons], E), E, [], 'run')).toEqual(decideFromScan(scan(answer, [...mandatory], [...named], [...reasons]), E, [], 'run'));
        }
        expect(decideFromScan(scan('static', [A], [], [], [B, C, DOT]), E, [], 'scan')).toEqual({ kind: 'static', list: [A], sources: { statically: [A], named: [], always: [] } });
    });

    it('is full whatever the scan answered and under importDiscovery run: with nothing left out there is nothing to discover', () => {
        const expected: ScanDecision = { kind: 'full', list: E, sources: { statically: [DOT, A], named: [B, C], always: [] } };

        expect(decideFromScan(scan('dynamic', [DOT, A], [B, C], ['a computed import() in x.ts']), E, [], 'scan')).toEqual(expected);
        expect(decideFromScan(scan('static', [DOT, A], [B, C]), E, [], 'run')).toEqual(expected);
    });

    it('is static with L in E\'s order when the scan answered static with no reason', () => {
        const decision = decideFromScan(scan('static', [C], [A]), E, [DOT], 'scan');

        expect(decision).toEqual({ kind: 'static', list: [DOT, A, C], sources: { statically: [C], named: [A], always: [DOT] } });
    });

    it('ignores strings of the scan that are not in E', () => {
        expect(decideFromScan(scan('static', [A, '/elsewhere.ts'], ['/other.ts'], [], ['/third.ts']), E, [], 'scan')).toEqual({
            kind: 'static', list: [A], sources: { statically: [A], named: [], always: [] },
        });
    });

    it('is dynamic, with the scan\'s reasons, when the scan gave a reason', () => {
        expect(decideFromScan(scan('dynamic', [A], [], ['a computed import() in helper.js'], [B]), E, [], 'scan')).toEqual({
            kind: 'dynamic', cause: 'scan', reasons: ['a computed import() in helper.js'], sources: { statically: [A], named: [], always: [] },
        });
        expect(decideFromScan(scan('static', [A], [], ['odd']), E, [], 'scan')).toEqual({
            kind: 'dynamic', cause: 'scan', reasons: ['odd'], sources: { statically: [A], named: [], always: [] },
        });
    });

    it('is dynamic when the scan answered anything but static without a reason, and says so', () => {
        expect(decideFromScan(scan('dynamic', [A]), E, [], 'scan')).toEqual({
            kind: 'dynamic', cause: 'scan', reasons: ['the scan answered dynamic without a reason'], sources: { statically: [A], named: [], always: [] },
        });
        expect(decideFromScan(scan('full', [A]), E, [B], 'scan')).toEqual({
            kind: 'dynamic', cause: 'scan', reasons: ['the scan answered full without a reason'], sources: { statically: [A], named: [], always: [B] },
        });
    });

    it('is dynamic under importDiscovery run when something is left out, though the scan answered static', () => {
        expect(decideFromScan(scan('static', [A], [B]), E, [], 'run')).toEqual({
            kind: 'dynamic', cause: 'importDiscovery', reasons: ['bun.importDiscovery is \'run\''], sources: { statically: [A], named: [B], always: [] },
        });
    });

    it('puts a scan reason before importDiscovery run', () => {
        const decision = decideFromScan(scan('dynamic', [A], [], ['why']), E, [], 'run');

        expect(decision).toMatchObject({ kind: 'dynamic', cause: 'scan', reasons: ['why'] });
    });
});

describe('publishPlan', () => {
    it('watches the files of E outside a shortened list, in E\'s order, and asks for the record', () => {
        expect(publishPlan(E, [C, A], '/run/obs.json', 'n0nce')).toEqual({ mode: 'publish', eager: [C, A], candidates: [DOT, B], recordFile: '/run/obs.json', nonce: 'n0nce' });
    });

    it('is earlier versions\' plan for a list of all of E, with no sensors, but asks for the record of the imports that threw', () => {
        const plan = publishPlan(E, E, '/run/obs.json', 'n0nce');

        expect(plan).toEqual({ mode: 'publish', eager: E, candidates: null, recordFile: '/run/obs.json', nonce: 'n0nce' });
        expect(plan.eager).not.toBe(E);
    });

    it('asks for no record, and so carries no nonce, when E is empty: nothing is imported, nothing can throw', () => {
        expect(publishPlan([], [], '/run/obs.json', 'n0nce')).toEqual({ mode: 'publish', eager: [], candidates: null, recordFile: null, nonce: null });
    });

    it('watches every file of E for an empty list', () => {
        expect(publishPlan(E, [], '/run/obs.json', 'n0nce')).toEqual({ mode: 'publish', eager: [], candidates: E, recordFile: '/run/obs.json', nonce: 'n0nce' });
    });
});

describe('discoveryPlan', () => {
    it('imports nothing, watches every file of E and carries the nonce', () => {
        const plan = discoveryPlan(E, '/run/disc.json', 'n0nce');

        expect(plan).toEqual({ mode: 'discover', eager: [], candidates: E, recordFile: '/run/disc.json', nonce: 'n0nce' });
        expect(plan.candidates).not.toBe(E);
    });
});

describe('outsideCandidates', () => {
    const seen = (file: string, time: CandidateObservation['time'], testKey: string | null = null): CandidateObservation => ({ file, time, sensor: 'header', testKey });

    it('leaves out files of L and splits the rest by when they were first seen, in observation order', () => {
        const observations = [seen(C, 'later', 't1'), seen(A, 'by-eager-end'), seen(DOT, 'by-eager-end'), seen(B, 'later')];

        expect(outsideCandidates(observations, [A])).toEqual({ byEagerEnd: [observations[2]], later: [observations[0], observations[3]] });
    });

    it('counts a file seen twice once, at its latest time, whatever the order of the observations (a late load under --isolate stays late)', () => {
        const late = seen(B, 'later', 't1');
        const early = seen(B, 'by-eager-end');
        const again = seen(B, 'by-eager-end');

        expect(outsideCandidates([late, early, again], [])).toEqual({ byEagerEnd: [], later: [late] });
        expect(outsideCandidates([early, late], [])).toEqual({ byEagerEnd: [], later: [late] });
        expect(outsideCandidates([early, again], [])).toEqual({ byEagerEnd: [early], later: [] });
    });

    it('keeps the first of two by-eager-end sightings', () => {
        const first = seen(B, 'by-eager-end', 'first');
        const second = seen(B, 'by-eager-end', 'second');

        expect(outsideCandidates([first, second], [])).toEqual({ byEagerEnd: [first], later: [] });
    });

    it('keeps the first of two later sightings', () => {
        const first = seen(C, 'later', 'first');
        const second = seen(C, 'later', 'second');

        expect(outsideCandidates([first, second], [])).toEqual({ byEagerEnd: [], later: [first] });
    });

    it('is empty for no observations, or only files of L', () => {
        expect(outsideCandidates([], [A])).toEqual({ byEagerEnd: [], later: [] });
        expect(outsideCandidates([seen(A, 'later')], [A])).toEqual({ byEagerEnd: [], later: [] });
    });
});

describe('lostIds', () => {
    it('lists, once and in discovery\'s order, the ids with no hit outside tests or in any test', () => {
        const coverage = { 'static': { '1': 1, '7': 0 }, perTest: { t1: { '3': 2 }, t2: { '2': 0, '4': 1 } } };

        expect(lostIds(['1', '2', '3', '7', '2', '4', '9'], coverage)).toEqual(['2', '7', '9']);
    });

    it('is empty when every reached id has a hit, and lists every id for an empty coverage', () => {
        expect(lostIds(['1', '2'], { 'static': { '1': 3 }, perTest: { t: { '2': 1 } } })).toEqual([]);
        expect(lostIds(['5', '4'], { 'static': {}, perTest: {} })).toEqual(['5', '4']);
        expect(lostIds([], { 'static': { '1': 1 }, perTest: {} })).toEqual([]);
    });
});

describe('watchList', () => {
    it('is E less the list and the files seen, in E\'s order', () => {
        expect(watchList(E, [B], [DOT])).toEqual([A, C]);
        expect(watchList(E, [], [])).toEqual(E);
        expect(watchList(E, E, [])).toEqual([]);
    });
});

describe('timeoutCorrection', () => {
    it('is the extra time when the overhead is larger', () => {
        expect(timeoutCorrection(300, 1000, [200, 100])).toBe(300);
    });

    it('is the overhead (elapsed less the tests\' durations) when it is smaller', () => {
        expect(timeoutCorrection(800, 1000, [250, 150])).toBe(600);
    });

    it('is 0 when the tests took the whole time or more', () => {
        expect(timeoutCorrection(300, 1000, [600, 400])).toBe(0);
        expect(timeoutCorrection(300, 1000, [900, 400])).toBe(0);
    });

    it('rounds down to a whole millisecond', () => {
        expect(timeoutCorrection(300.9, 1000, [])).toBe(300);
        expect(timeoutCorrection(200, 1000.5, [900])).toBe(100);
    });

    it('accepts extra time equal to the elapsed time and zero durations', () => {
        expect(timeoutCorrection(1000, 1000, [])).toBe(1000);
        expect(timeoutCorrection(50, 100, [0])).toBe(50);
    });

    it('is 0 for extra time longer than the dry run it is part of', () => {
        expect(timeoutCorrection(1000.5, 1000, [])).toBe(0);
    });

    it('is 0 for any input that is not a finite, non-negative number', () => {
        for(const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
            expect(timeoutCorrection(bad, 1000, [100])).toBe(0);
            expect(timeoutCorrection(100, bad, [100])).toBe(0);
            expect(timeoutCorrection(100, 1000, [100, bad])).toBe(0);
        }
    });
});

describe('readWitnessReport', () => {
    const TOKEN = '0123456789abcdef';
    const TAB = `${P}/src/tab\there.ts`;
    const W = new Set([A, B, TAB]);
    const line = (payload: string, token = TOKEN): string => `__STRYKER_UNIMPORTED_LOADED__ ${token} ${payload}`;

    it('reads the paths of the preload\'s own line, as formatWitnessLine writes it', () => {
        const stderr = `bun test v1.4.5\nsome output${formatWitnessLine(TOKEN, [B, TAB])}(fail) a test\n`;
        expect(readWitnessReport(stderr, TOKEN, W)).toEqual([B, TAB]);
    });

    it('reads a line at the very start of stderr, and one with no newline after it', () => {
        expect(readWitnessReport(line(JSON.stringify([A])), TOKEN, W)).toEqual([A]);
        expect(readWitnessReport(`x\n${line(JSON.stringify([A]))}`, TOKEN, W)).toEqual([A]);
    });

    it.each([
        ['no line at all', 'bun test v1.4.5\n 1 pass\n'],
        ['the marker inside a line', `test said: ${line(JSON.stringify([A]))}\n`],
        ['another token', `\n${line(JSON.stringify([A]), 'fedcba9876543210')}\n`],
        ['a token that only starts with this one', `\n${line(JSON.stringify([A]), TOKEN.concat('0'))}\n`],
        ['no token', `\n__STRYKER_UNIMPORTED_LOADED__ ${JSON.stringify([A])}\n`],
        ['a payload that is not JSON', `\n${line('[not json')}\n`],
        ['a payload that is not an array', `\n${line(JSON.stringify({ file: A }))}\n`],
        ['an empty array', `\n${line('[]')}\n`],
        ['a non-string entry', `\n${line(JSON.stringify([A, 1]))}\n`],
        ['a path that is not on the watch list', `\n${line(JSON.stringify([A, C]))}\n`],
    ])('reports nothing for %s', (_label, stderr) => {
        expect(readWitnessReport(stderr, TOKEN, W)).toBeUndefined();
    });

    it('skips a signed line that does not qualify and takes the next that does', () => {
        const stderr = `\n${line('[oops')}\n${line(JSON.stringify([C]))}\n${line(JSON.stringify([B]))}\n${line(JSON.stringify([A]))}\n`;
        expect(readWitnessReport(stderr, TOKEN, W)).toEqual([B]);
    });

    it('accepts nothing signed with an empty token', () => {
        expect(readWitnessReport(`\n__STRYKER_UNIMPORTED_LOADED__  ${JSON.stringify([A])}\n`, '', W)).toBeUndefined();
    });
});

describe('readWatchListProblem', () => {
    const TOKEN = 'abc';

    it('reads the problem of the preload\'s own line, as formatWatchListProblem writes it', () => {
        expect(readWatchListProblem(`out${formatWatchListProblem(TOKEN, '/run/w.json: not valid\nJSON')}more\n`, TOKEN)).toBe('/run/w.json: not valid\nJSON');
    });

    it('reads a line at the very start of stderr with no newline after it', () => {
        expect(readWatchListProblem('__STRYKER_WATCH_LIST_UNREADABLE__ abc "ENOENT"', TOKEN)).toBe('ENOENT');
    });

    it.each([
        ['no line', 'nothing here\n'],
        ['the marker inside a line', 'x __STRYKER_WATCH_LIST_UNREADABLE__ abc "ENOENT"\n'],
        ['another token', '\n__STRYKER_WATCH_LIST_UNREADABLE__ abd "ENOENT"\n'],
        ['a payload that is not a JSON string', '\n__STRYKER_WATCH_LIST_UNREADABLE__ abc 42\n'],
        ['a payload that is not JSON', '\n__STRYKER_WATCH_LIST_UNREADABLE__ abc ENOENT\n'],
        ['the witness\'s marker', '\n__STRYKER_UNIMPORTED_LOADED__ abc "ENOENT"\n'],
    ])('reports nothing for %s', (_label, stderr) => {
        expect(readWatchListProblem(stderr, TOKEN)).toBeUndefined();
    });

    it('skips a signed line that does not qualify and takes the next that does', () => {
        expect(readWatchListProblem('\n__STRYKER_WATCH_LIST_UNREADABLE__ abc nope\n__STRYKER_WATCH_LIST_UNREADABLE__ abc 1\n__STRYKER_WATCH_LIST_UNREADABLE__ abc "second"\n__STRYKER_WATCH_LIST_UNREADABLE__ abc "third"\n', TOKEN)).toBe('second');
    });

    it('accepts nothing signed with an empty token', () => {
        expect(readWatchListProblem('\n__STRYKER_WATCH_LIST_UNREADABLE__  "ENOENT"\n', '')).toBeUndefined();
    });
});
