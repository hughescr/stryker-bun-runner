/**
 * The preload's side of the dry-run plan (readDryRunPlan, the M-plan line), of
 * the records it writes at the end of a dry-run child (buildDryRunRecord,
 * writePrivateFileAtomically), and of the mutant-run witness (setUpWitness and
 * its lines).
 */

import { lstat, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from 'bun:test';
import type { DryRunPlan } from '../../src/coverage/dry-run-plan.js';
import type { SensorReport } from '../../src/coverage/load-sensors.js';
import {
    buildDryRunRecord,
    describeImportError,
    DRY_RUN_PLAN_ENV,
    formatDryRunPlanMessage,
    formatWatchListProblem,
    formatWitnessLine,
    instrumentedCodeHasRun,
    mergeDryRunRecords,
    moduleCache,
    preloadFs,
    reachedMutantIds,
    readDryRunPlan,
    readEarlierRecord,
    readWatchList,
    setUpWitness,
    startLoadSensors,
    WATCH_LIST_ENV,
    WATCH_LIST_PROBLEM_SENTINEL,
    WITNESS_SENTINEL,
    writePrivateFileAtomically
} from '../../src/coverage/preload-logic.js';
import { withPollutedObjectPrototype } from '../helpers/polluted-prototype.js';
import { resetFsMocks } from '../test-preload.js';

const PUBLISH: DryRunPlan = { mode: 'publish', eager: ['/abs/a.ts'], candidates: null, recordFile: null, nonce: null };
const PUBLISH_WITH_SENSORS: DryRunPlan = { mode: 'publish', eager: ['/abs/a.ts'], candidates: ['/abs/b.ts'], recordFile: '/run/record.json', nonce: 'nonce-p' };
const DISCOVER: DryRunPlan = { mode: 'discover', eager: [], candidates: ['/abs/a.ts', '/abs/b.ts'], recordFile: '/run/record.json', nonce: 'nonce-1' };

/** readDryRunPlan of `value` serialised, through a stand-in reader. */
const readPlanOf = (value: unknown): DryRunPlan => readDryRunPlan('/run/plan.json', () => JSON.stringify(value));

// The real-fs fixtures below go through node:fs/promises, whose shared mocks (tests/test-preload.ts) record every call.
afterEach(() => {
    resetFsMocks();
});

describe('the environment variables', () => {
    it('have the names the runner sets and clears', () => {
        expect(DRY_RUN_PLAN_ENV).toBe('__STRYKER_DRY_RUN_PLAN__');
        expect(WATCH_LIST_ENV).toBe('__STRYKER_WATCH_LIST__');
    });
});

describe('readDryRunPlan', () => {
    it.each([
        ['publish, every file, no sensors', PUBLISH],
        ['publish with sensors', PUBLISH_WITH_SENSORS],
        ['publish, no sensors, a record of the failed imports', { ...PUBLISH, recordFile: '/run/record.json', nonce: 'nonce-p' }],
        ['publish of an empty list', { ...PUBLISH, eager: [] }],
        ['discover', DISCOVER],
    ])('returns a well-formed plan as it is: %s', (_label, plan) => {
        expect(readPlanOf(plan)).toEqual(plan);
    });

    it('reads the file it is given as UTF-8 through the captured readFileSync by default', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-plan-read-')));
        try {
            const file = path.join(dir, 'plan.json');
            await writeFile(file, JSON.stringify({ ...PUBLISH, eager: ['/abs/é tab\t.ts'] }));
            const readSpy = spyOn(preloadFs, 'readFileSync');
            try {
                expect(readDryRunPlan(file).eager).toEqual(['/abs/é tab\t.ts']);
                expect(readSpy).toHaveBeenCalledWith(file, 'utf8');
            } finally {
                readSpy.mockRestore();
            }
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('throws the read error\'s code when the file cannot be read', () => {
        expect(() => readDryRunPlan('/run/plan.json', () => {
            throw Object.assign(new Error('no such file'), { code: 'ENOENT' });
        })).toThrow('ENOENT');
    });

    it('throws when the file is not JSON', () => {
        expect(() => readDryRunPlan('/run/plan.json', () => '{ mode: publish')).toThrow('not valid JSON');
    });

    it.each([
        ['null', null, 'not a JSON object'],
        ['an array', [PUBLISH], 'not a JSON object'],
        ['a string', 'publish', 'not a JSON object'],
        ['an extra field', { ...PUBLISH, extra: 1 }, 'unexpected field "extra"'],
        ['an unknown mode', { ...PUBLISH, mode: 'other' }, 'mode is neither'],
        ['no mode', { eager: [], candidates: null, recordFile: null, nonce: null }, 'mode is neither'],
        ['no eager list', { mode: 'publish', candidates: null, recordFile: null, nonce: null }, 'eager is not an array of paths'],
        ['an eager list that is not an array', { ...PUBLISH, eager: '/abs/a.ts' }, 'eager is not an array of paths'],
        ['a non-string in the eager list', { ...PUBLISH, eager: ['/abs/a.ts', 3] }, 'eager is not an array of paths'],
        ['an empty path in the eager list', { ...PUBLISH, eager: [''] }, 'eager is not an array of paths'],
        ['candidates missing', { mode: 'publish', eager: [], recordFile: null, nonce: null }, 'candidates is neither null nor an array of paths'],
        ['candidates that are not an array', { ...PUBLISH_WITH_SENSORS, candidates: {} }, 'candidates is neither null nor an array of paths'],
        ['a non-string candidate', { ...PUBLISH_WITH_SENSORS, candidates: [null] }, 'candidates is neither null nor an array of paths'],
        ['a recordFile that is not a string', { ...PUBLISH_WITH_SENSORS, recordFile: 3 }, 'recordFile is neither null nor a path'],
        ['an empty recordFile', { ...PUBLISH_WITH_SENSORS, recordFile: '' }, 'recordFile is neither null nor a path'],
        ['recordFile missing', { mode: 'publish', eager: [], candidates: null, nonce: null }, 'recordFile is neither null nor a path'],
        ['a nonce that is not a string', { ...DISCOVER, nonce: 7 }, 'nonce is neither null nor a non-empty string'],
        ['an empty nonce', { ...DISCOVER, nonce: '' }, 'nonce is neither null nor a non-empty string'],
        ['nonce missing', { mode: 'publish', eager: [], candidates: null, recordFile: null }, 'nonce is neither null nor a non-empty string'],
        ['a discover plan that imports something first', { ...DISCOVER, eager: ['/abs/a.ts'] }, 'a discover plan imports nothing first'],
        ['a discover plan without candidates', { ...DISCOVER, candidates: null }, 'a discover plan needs candidates, a recordFile and a nonce'],
        ['a discover plan without a recordFile', { ...DISCOVER, recordFile: null }, 'a discover plan needs candidates, a recordFile and a nonce'],
        ['a discover plan without a nonce', { ...DISCOVER, nonce: null }, 'a discover plan needs candidates, a recordFile and a nonce'],
        ['a publish plan with a nonce and no recordFile', { ...PUBLISH, nonce: 'n' }, 'a plan carries a nonce exactly when it has a recordFile'],
        ['a publish plan with a recordFile and no nonce', { ...PUBLISH_WITH_SENSORS, nonce: null }, 'a plan carries a nonce exactly when it has a recordFile'],
        ['watched candidates without a recordFile', { ...PUBLISH_WITH_SENSORS, recordFile: null, nonce: null }, 'candidates are watched, but there is no recordFile'],
    ])('throws for %s', (_label, value, problem) => {
        expect(() => readPlanOf(value)).toThrow(problem);
    });
});

describe('formatDryRunPlanMessage (M-plan)', () => {
    it('names the file and the problem and says the child stops instead of running the tests', () => {
        expect(formatDryRunPlanMessage('/run/plan.json', 'ENOENT')).toBe(
            '[Stryker] Cannot read the dry-run plan /run/plan.json (ENOENT); stopping instead of running the tests with nothing imported first.'
        );
    });
});

describe('describeImportError', () => {
    it.each([
        ['an Error', new TypeError('x is not a function'), 'TypeError: x is not a function'],
        ['a thrown string', 'boom', 'boom'],
        ['a thrown number', 42, '42'],
        ['an object whose toString throws', { toString: () => { throw new Error('no'); } }, 'an error that cannot be described'],
    ])('describes %s', (_label, error, text) => {
        expect(describeImportError(error)).toBe(text);
    });
});

describe('reachedMutantIds', () => {
    it('lists every id with a positive count, static first, then each test, each once', () => {
        expect(reachedMutantIds({
            'static': { '1': 2, '2': 0 },
            perTest:  { 't@@test-1': { '3': 1, '1': 1 }, 't@@test-2': { '4': 0, '5': 7 } },
        })).toEqual(['1', '3', '5']);
    });

    it('lists nothing for missing coverage or missing buckets', () => {
        expect(reachedMutantIds(undefined)).toEqual([]);
        expect(reachedMutantIds({})).toEqual([]);
    });
});

describe('buildDryRunRecord', () => {
    const sensors: SensorReport = {
        observed: [{ file: '/abs/b.ts', time: 'later', sensor: 'header', testKey: 't@@test-1' }],
        problems: ['globalThis.__stryker__ was redefined during the run'],
        sensorMs: 0.25,
    };
    const eagerFailures = [{ file: '/abs/a.ts', error: 'Error: no' }];

    it('builds the observation record of a published run, with the plan\'s nonce', () => {
        expect(buildDryRunRecord(PUBLISH_WITH_SENSORS, { sensors, eagerFailures, startedTests: 3, coverage: { 'static': { '1': 1 }, perTest: {} } })).toEqual({
            nonce:    'nonce-p',
            complete: true,
            observed: sensors.observed,
            problems: sensors.problems,
            eagerFailures,
            sensorMs: 0.25,
        });
    });

    it('builds an empty observation record when the plan installed no sensors', () => {
        expect(buildDryRunRecord({ ...PUBLISH, recordFile: '/run/r.json', nonce: 'nonce-p' }, { sensors: null, eagerFailures: [], startedTests: 0, coverage: undefined })).toEqual({
            nonce:         'nonce-p',
            complete:      true,
            observed:      [],
            problems:      [],
            eagerFailures: [],
            sensorMs:      0,
        });
    });

    it('adds the nonce, the started tests and the reached ids for a discovery run', () => {
        expect(buildDryRunRecord(DISCOVER, { sensors, eagerFailures: [], startedTests: 4, coverage: { 'static': { '9': 1 }, perTest: { 't@@test-1': { '8': 2 } } } })).toEqual({
            complete:      true,
            observed:      sensors.observed,
            problems:      sensors.problems,
            eagerFailures: [],
            sensorMs:      0.25,
            nonce:         'nonce-1',
            startedTests:  4,
            reached:       ['9', '8'],
        });
    });
});

describe('mergeDryRunRecords (one launch, the preload evaluated once per test file under --isolate)', () => {
    const B_LATER = { file: '/abs/b.ts', time: 'later', sensor: 'header', testKey: 'a@@test-1' } as const;
    const B_EARLY = { file: '/abs/b.ts', time: 'by-eager-end', sensor: 'cache', testKey: null } as const;
    const C_LATER = { file: '/abs/c.ts', time: 'later', sensor: 'header', testKey: 'b@@test-1' } as const;
    const first = { nonce: 'n', complete: true, observed: [B_LATER], problems: ['p'], eagerFailures: [{ file: '/abs/a.ts', error: 'E' }], sensorMs: 0.5, startedTests: 2, reached: ['1', '2'] };
    const second = { nonce: 'n', complete: true, observed: [B_EARLY, C_LATER], problems: ['p', 'q'], eagerFailures: [{ file: '/abs/a.ts', error: 'E' }], sensorMs: 0.25, startedTests: 3, reached: ['2', '3'] };

    it('sums the counts and unites the sets, keeping each file\'s latest sighting: late in one test file is late for the launch', () => {
        expect(mergeDryRunRecords({ value: first }, second)).toEqual({
            nonce:         'n',
            complete:      true,
            observed:      [B_LATER, C_LATER],
            problems:      ['p', 'q'],
            eagerFailures: [{ file: '/abs/a.ts', error: 'E' }],
            sensorMs:      0.75,
            startedTests:  5,
            reached:       ['1', '2', '3'],
        });
    });

    it('keeps a late sighting, with its test, over an earlier record\'s sighting by the end of the import loop', () => {
        const merged = mergeDryRunRecords({ value: { ...first, observed: [B_EARLY] } }, { ...second, observed: [C_LATER, B_LATER] });
        expect(merged.observed).toEqual([C_LATER, B_LATER]);
    });

    it('keeps the first sighting of a file seen at the same time twice', () => {
        const merged = mergeDryRunRecords({ value: { ...first, observed: [B_LATER] } }, { ...second, observed: [{ ...B_LATER, testKey: 'b@@test-9' }] });
        expect(merged.observed).toEqual([B_LATER]);
        const early = mergeDryRunRecords({ value: { ...first, observed: [B_EARLY] } }, { ...second, observed: [{ ...B_EARLY, sensor: 'header' }] });
        expect(early.observed).toEqual([B_EARLY]);
    });

    it('merges a published run\'s record, which has no counts of its own', () => {
        const { startedTests: _s, reached: _r, ...published } = second;
        const { startedTests: _t, reached: _q, ...earlier } = first;
        expect(mergeDryRunRecords({ value: earlier }, published)).toEqual({ ...published, observed: [B_LATER, C_LATER], sensorMs: 0.75 });
    });

    it('returns the new record as it is when there was no earlier record (the launch\'s first write)', () => {
        expect(mergeDryRunRecords(undefined, second)).toBe(second);
    });

    it.each([
        ['an earlier record that could not be read', { problem: 'Error: EACCES: permission denied' }, 'Error: EACCES: permission denied'],
        ['null', { value: null }, 'it is not a JSON object'],
        ['a string', { value: 'record' }, 'it is not a JSON object'],
        ['a list', { value: [first] }, 'it is not a JSON object'],
        ['another launch\'s record', { value: { ...first, nonce: 'other' } }, 'it carries another launch\'s nonce'],
        ['a record without a nonce', { value: { ...first, nonce: undefined } }, 'it carries another launch\'s nonce'],
        ['a record not marked complete', { value: { ...first, complete: false } }, 'it is not marked complete'],
        ['a record with complete as a string', { value: { ...first, complete: 'true' } }, 'it is not marked complete'],
        ['a record without lists', { value: { nonce: 'n', complete: true } }, 'its observed field is malformed'],
    ])('returns the new record with a sensor problem for %s', (_label, earlier, cause) => {
        expect(mergeDryRunRecords(earlier, second)).toEqual({ ...second, problems: ['p', 'q', `an earlier record of this launch could not be read: ${cause}`] });
    });

    it.each([
        ['a sighting that is null', { observed: [null] }, 'observed'],
        ['a sighting that is a list', { observed: [[]] }, 'observed'],
        ['a sighting without a file', { observed: [{ ...B_LATER, file: 1 }] }, 'observed'],
        ['a sighting with an unknown time', { observed: [{ ...B_LATER, time: 'soon' }] }, 'observed'],
        ['a sighting with an unknown sensor', { observed: [{ ...B_LATER, sensor: 'eye' }] }, 'observed'],
        ['a sighting with a numeric test key', { observed: [{ ...B_LATER, testKey: 1 }] }, 'observed'],
        ['a problem that is not a string', { problems: ['p', 2] }, 'problems'],
        ['a failed import that is null', { eagerFailures: [null] }, 'eagerFailures'],
        ['a failed import without a file', { eagerFailures: [{ error: 'E' }] }, 'eagerFailures'],
        ['a failed import without an error text', { eagerFailures: [{ file: '/abs/a.ts', error: 3 }] }, 'eagerFailures'],
        ['no sensors\' time', { sensorMs: undefined }, 'sensorMs'],
        ['a sensors\' time that is a string', { sensorMs: '1' }, 'sensorMs'],
        ['a negative sensors\' time', { sensorMs: -1 }, 'sensorMs'],
        ['an infinite sensors\' time', { sensorMs: Number.POSITIVE_INFINITY }, 'sensorMs'],
        ['no started tests', { startedTests: undefined }, 'startedTests'],
        ['started tests that are a string', { startedTests: '2' }, 'startedTests'],
        ['a fraction of a started test', { startedTests: 1.5 }, 'startedTests'],
        ['negative started tests', { startedTests: -1 }, 'startedTests'],
        ['reached ids that are a string', { reached: '1' }, 'reached'],
        ['no reached ids', { reached: undefined }, 'reached'],
        ['a reached id that is not a string', { reached: ['1', 2] }, 'reached'],
    ])('returns the new record with a sensor problem, and never throws, for an earlier record with %s', (_label, change, field) => {
        expect(mergeDryRunRecords({ value: { ...first, ...change } }, second)).toEqual({
            ...second,
            problems: ['p', 'q', `an earlier record of this launch could not be read: its ${field} field is malformed`],
        });
    });

    it.each([
        // Each list is checked whole, its shape with its entries: a list that is not one names its field.
        ['observations that are a string', { observed: 'x' }, 'observed'],
        ['no observations', { observed: undefined }, 'observed'],
        ['problems that are a string', { problems: 'p' }, 'problems'],
        ['no problems', { problems: undefined }, 'problems'],
        ['failed imports that are an object', { eagerFailures: {} }, 'eagerFailures'],
        ['no failed imports', { eagerFailures: undefined }, 'eagerFailures'],
        // The counts follow the runner's rule (a non-negative safe integer), which refuses the record otherwise.
        ['started tests past the safe integers', { startedTests: 9_007_199_254_740_992 }, 'startedTests'],
        ['infinite started tests', { startedTests: Number.POSITIVE_INFINITY }, 'startedTests'],
        ['started tests that are NaN', { startedTests: Number.NaN }, 'startedTests'],
        ['a sensors\' time that is NaN', { sensorMs: Number.NaN }, 'sensorMs'],
    ])('names the field, never throws, and never takes a default for an earlier record with %s', (_label, change, field) => {
        expect(mergeDryRunRecords({ value: { ...first, ...change } }, second)).toEqual({
            ...second,
            problems: ['p', 'q', `an earlier record of this launch could not be read: its ${field} field is malformed`],
        });
    });

    it('merges the largest safe count of started tests', () => {
        const merged = mergeDryRunRecords({ value: { ...first, startedTests: Number.MAX_SAFE_INTEGER - 3 } }, second);
        expect(merged).toEqual({ ...mergeDryRunRecords({ value: first }, second), startedTests: Number.MAX_SAFE_INTEGER });
    });

    describe('reads only own fields, with Object.prototype polluted by the suite', () => {
        const ownless = (record: Record<string, unknown>, ...fields: string[]): Record<string, unknown> => Object.fromEntries(Object.entries(record).filter(([key]) => !fields.includes(key)));
        const refusal = (cause: string): typeof second => ({ ...second, problems: ['p', 'q', `an earlier record of this launch could not be read: ${cause}`] });

        it.each([
            ['sensorMs', { sensorMs: 12 }, 'its sensorMs field is malformed'],
            ['startedTests', { startedTests: 12 }, 'its startedTests field is malformed'],
            ['reached', { reached: ['9'] }, 'its reached field is malformed'],
            ['observed', { observed: [] }, 'its observed field is malformed'],
            ['problems', { problems: [] }, 'its problems field is malformed'],
            ['eagerFailures', { eagerFailures: [] }, 'its eagerFailures field is malformed'],
            ['complete', { complete: true }, 'it is not marked complete'],
            ['nonce', { nonce: 'n' }, 'it carries another launch\'s nonce'],
        ])('refuses a record without its own %s whatever the prototype supplies', async (field, polluted, cause) => {
            const merged = await withPollutedObjectPrototype(polluted, () => mergeDryRunRecords({ value: ownless(first, field) }, second));
            expect(merged).toEqual(refusal(cause));
        });

        it.each([
            ['file', { file: '/abs/b.ts' }, 'observed'],
            ['time', { time: 'later' }, 'observed'],
            ['sensor', { sensor: 'header' }, 'observed'],
            ['testKey', { testKey: null }, 'observed'],
        ])('refuses a sighting without its own %s whatever the prototype supplies', async (field, polluted, name) => {
            const merged = await withPollutedObjectPrototype(polluted, () => mergeDryRunRecords({ value: { ...first, observed: [ownless(B_LATER, field)] } }, second));
            expect(merged).toEqual(refusal(`its ${name} field is malformed`));
        });

        it.each([
            ['file', { file: '/abs/a.ts' }],
            ['error', { error: 'E' }],
        ])('refuses a failed import without its own %s whatever the prototype supplies', async (field, polluted) => {
            const merged = await withPollutedObjectPrototype(polluted, () => mergeDryRunRecords({ value: { ...first, eagerFailures: [ownless({ file: '/abs/a.ts', error: 'E' }, field)] } }, second));
            expect(merged).toEqual(refusal('its eagerFailures field is malformed'));
        });

        it('merges a well-formed record as it would unpolluted, and treats neither wrapper nor record as a problem or a discovery run through the prototype', async () => {
            const { startedTests: _s, reached: _r, ...published } = second;
            const { startedTests: _t, reached: _q, ...earlier } = first;
            const merged = await withPollutedObjectPrototype({ problem: 'inherited', startedTests: 12, reached: ['9'] }, () => [
                mergeDryRunRecords({ value: first }, second),
                mergeDryRunRecords({ value: earlier }, published),
            ]);
            // The same records unpolluted, which the tests above pin.
            expect(merged).toEqual([mergeDryRunRecords({ value: first }, second), mergeDryRunRecords({ value: earlier }, published)]);
            expect(merged[0]).toMatchObject({ problems: ['p', 'q'], startedTests: 5 });
            expect(Object.keys(merged[1])).not.toContain('startedTests');
        });
    });

    it('checks the started tests and the reached ids only when merging into a discovery run\'s record', () => {
        const { startedTests: _s, reached: _r, ...published } = second;
        const earlier = { ...first, startedTests: 'x', reached: 'y' };
        expect(mergeDryRunRecords({ value: earlier }, published)).toEqual({ ...published, observed: [B_LATER, C_LATER], sensorMs: 0.75 });
    });
});

describe('readEarlierRecord', () => {
    it('reads and parses the record file; no file is undefined, and a file that is not JSON is a problem', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-earlier-record-')));
        try {
            const file = path.join(dir, 'record.json');
            expect(readEarlierRecord(file)).toBeUndefined();
            await writeFile(file, '{"nonce":"n"}');
            expect(readEarlierRecord(file)).toEqual({ value: { nonce: 'n' } });
            await writeFile(file, '{');
            expect(readEarlierRecord(file)).toEqual({ problem: expect.stringMatching(/^it is not JSON \(SyntaxError: .+\)$/) as unknown as string });
            // A directory at the path: a read failure other than a missing file.
            expect(readEarlierRecord(dir)).toEqual({ problem: expect.stringMatching(/^Error: EISDIR/) as unknown as string });
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    it('describes a read failure that is not an Error, and treats only ENOENT as no file', () => {
        const readSpy = spyOn(preloadFs, 'readFileSync');
        try {
            readSpy.mockImplementationOnce(() => {
                throw 'busy';
            });
            expect(readEarlierRecord('/run/r.json')).toEqual({ problem: 'busy' });
            readSpy.mockImplementationOnce(() => {
                throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
            });
            expect(readEarlierRecord('/run/r.json')).toEqual({ problem: 'Error: EACCES: permission denied' });
            readSpy.mockImplementationOnce(() => {
                throw Object.assign(new Error('gone'), { code: 'ENOENT' });
            });
            expect(readEarlierRecord('/run/r.json')).toBeUndefined();
        } finally {
            readSpy.mockRestore();
        }
    });
});

describe('writePrivateFileAtomically (real fs)', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-atomic-')));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it('writes the whole file owner-only and leaves no temporary file behind', async () => {
        const file = path.join(dir, 'record.json');

        writePrivateFileAtomically(file, '{"complete":true}');

        expect(await readFile(file, 'utf8')).toBe('{"complete":true}');
        const stats = await lstat(file);
        expect(stats.mode % 0o1000).toBe(0o600);
        expect(await readdir(dir)).toEqual(['record.json']);
    });

    it('replaces a symlink planted at the path instead of writing through it', async () => {
        const victim = path.join(dir, 'victim');
        await writeFile(victim, 'untouched');
        const file = path.join(dir, 'record.json');
        await symlink(victim, file);

        writePrivateFileAtomically(file, 'new');

        const stats = await lstat(file);
        expect(stats.isSymbolicLink()).toBe(false);
        expect(await readFile(file, 'utf8')).toBe('new');
        expect(await readFile(victim, 'utf8')).toBe('untouched');
    });

    it('replaces a stale temporary file or a symlink planted at the temporary path', async () => {
        const victim = path.join(dir, 'victim');
        await writeFile(victim, 'untouched');
        const file = path.join(dir, 'record.json');
        await symlink(victim, `${file}.tmp`);

        writePrivateFileAtomically(file, 'new');

        expect(await readFile(file, 'utf8')).toBe('new');
        expect(await readFile(victim, 'utf8')).toBe('untouched');
        const left = await readdir(dir);
        expect(left.toSorted((a, b) => a.localeCompare(b))).toEqual(['record.json', 'victim']);
    });

    it('throws when the directory does not exist, and leaves nothing behind', async () => {
        expect(() => {
            writePrivateFileAtomically(path.join(dir, 'missing', 'record.json'), 'x');
        }).toThrow('ENOENT');
        expect(await readdir(dir)).toEqual([]);
    });

    it('still throws the rename\'s error when the temporary file cannot be removed either', () => {
        const renameSpy = spyOn(preloadFs, 'renameSync').mockImplementation(() => {
            throw new Error('EXDEV');
        });
        const unlinkSpy = spyOn(preloadFs, 'unlinkSync').mockImplementation(() => {
            throw new Error('EPERM');
        });
        try {
            expect(() => {
                writePrivateFileAtomically(path.join(dir, 'record.json'), 'x');
            }).toThrow('EXDEV');
        } finally {
            renameSpy.mockRestore();
            unlinkSpy.mockRestore();
        }
    });

    it('throws when the rename fails, and removes the temporary file', async () => {
        const renameSpy = spyOn(preloadFs, 'renameSync').mockImplementation(() => {
            throw new Error('EXDEV');
        });
        try {
            expect(() => {
                writePrivateFileAtomically(path.join(dir, 'record.json'), 'x');
            }).toThrow('EXDEV');
        } finally {
            renameSpy.mockRestore();
        }
        expect(await readdir(dir)).toEqual([]);
    });
});

describe('startLoadSensors (this process, a real header)', () => {
    let dir: string;
    let saved: PropertyDescriptor | undefined;

    beforeEach(async () => {
        dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-sensors-')));
        saved = Object.getOwnPropertyDescriptor(globalThis, '__stryker__');
    });

    afterEach(async () => {
        // Put globalThis.__stryker__ back exactly as it was: under this repository's own
        // mutation run it is Stryker's namespace, which the instrumented sources keep using.
        if(saved === undefined) {
            Reflect.deleteProperty(globalThis, '__stryker__');
        } else {
            Object.defineProperty(globalThis, '__stryker__', saved);
        }
        await rm(dir, { recursive: true, force: true });
    });

    it('names a candidate from the stack of its header, through a path with spaces and parentheses', async () => {
        const file = path.join(dir, 'a (b) c.mjs');
        // The header's shape: a function of this name reads globalThis.__stryker__ once as the file is evaluated.
        await writeFile(file, 'function stryNS_9fa48() { var ns = globalThis.__stryker__ || (globalThis.__stryker__ = {}); stryNS_9fa48 = () => ns; return ns; }\nstryNS_9fa48();\nexport const v = 1;\n');
        const namespace = (saved?.value ?? {}) as Record<string, unknown>;

        const sensors = startLoadSensors([file, path.join(dir, 'never.mjs')], namespace, () => 'k@@test-1');
        sensors.markEagerEnd();
        // ast-grep-ignore: no-test-dynamic-await-import -- the import under test: the load sensors must see it happen
        await import(file);
        const report = sensors.finish();

        expect(report.problems).toEqual([]);
        expect(report.observed).toEqual([{ file, time: 'later', sensor: 'header', testKey: 'k@@test-1' }]);
        expect(report.sensorMs).toBeGreaterThan(0);
        expect(moduleCache()).toHaveProperty([file]);
    });
});

describe('the witness lines', () => {
    const TOKEN = 'abc123';

    it('formats the finding on one line of its own, signed, with the paths as JSON', () => {
        expect(WITNESS_SENTINEL).toBe('__STRYKER_UNIMPORTED_LOADED__');
        expect(formatWitnessLine(TOKEN, ['/a b/c.ts', '/t\tab.ts'])).toBe(`\n__STRYKER_UNIMPORTED_LOADED__ ${TOKEN} ["/a b/c.ts","/t\\tab.ts"]\n`);
    });

    it('formats an unusable watch list on a line with a distinct marker, the problem as a JSON string', () => {
        expect(WATCH_LIST_PROBLEM_SENTINEL).toBe('__STRYKER_WATCH_LIST_UNREADABLE__');
        expect(formatWatchListProblem(TOKEN, 'x: not valid\nJSON')).toBe(`\n__STRYKER_WATCH_LIST_UNREADABLE__ ${TOKEN} "x: not valid\\nJSON"\n`);
    });
});

describe('readWatchList', () => {
    it('returns the entries, tabs and newlines included', () => {
        const entries = [{ file: '/a\tb.ts', realpath: '/a\tb.ts' }, { file: '/c\nd.ts', realpath: '/real/d.ts' }];
        expect(readWatchList('/run/w.json', () => JSON.stringify(entries))).toEqual(entries);
    });

    it('reads the file it is given as UTF-8 through the captured readFileSync by default', () => {
        const readSpy = spyOn(preloadFs, 'readFileSync').mockImplementation((() => '[]') as unknown as typeof preloadFs.readFileSync);
        try {
            expect(readWatchList('/run/w.json')).toEqual([]);
            expect(readSpy).toHaveBeenCalledWith('/run/w.json', 'utf8');
        } finally {
            readSpy.mockRestore();
        }
    });

    const SHAPE = 'not a JSON array of { file, realpath } entries';
    it.each([
        ['an unreadable file', () => {
            throw Object.assign(new Error('gone'), { code: 'ENOENT' });
        }, 'ENOENT'],
        ['text that is not JSON', () => '[{"file":"/a.ts"', 'not valid JSON'],
        ['an object', () => '{"file":"/a.ts","realpath":"/a.ts"}', SHAPE],
        ['a bare path (the list holds entries)', () => '["/a.ts"]', SHAPE],
        ['a null entry', () => '[null]', SHAPE],
        ['an array entry', () => '[["/a.ts","/a.ts"]]', SHAPE],
        ['an entry without a realpath', () => '[{"file":"/a.ts"}]', SHAPE],
        ['an entry without a file', () => '[{"realpath":"/a.ts"}]', SHAPE],
        ['an entry with another field', () => '[{"file":"/a.ts","realpath":"/a.ts","x":1}]', SHAPE],
        ['an entry with a non-string file', () => '[{"file":1,"realpath":"/a.ts"}]', SHAPE],
        ['an entry with an empty realpath', () => '[{"file":"/a.ts","realpath":""}]', SHAPE],
    ])('throws for %s', (_label, read, problem) => {
        expect(() => readWatchList('/run/w.json', read)).toThrow(problem);
    });
});

describe('instrumentedCodeHasRun', () => {
    it.each([
        ['a fresh namespace', { mutantCoverage: { 'static': {}, perTest: {} } }, false],
        ['a namespace with no coverage object', {}, false],
        ['an active mutant a header set', { activeMutant: '3' }, true],
        ['a counted hit', { hitCount: 1 }, true],
        ['a zero hit count', { hitCount: 0 }, false],
        ['static coverage', { mutantCoverage: { 'static': { '1': 1 }, perTest: {} } }, true],
        ['per-test coverage', { mutantCoverage: { 'static': {}, perTest: { t: {} } } }, true],
    ])('%s: %p', (_label, ns, expected) => {
        expect(instrumentedCodeHasRun(ns)).toBe(expected);
    });
});

describe('setUpWitness', () => {
    const TOKEN = 'tok';
    const WATCHED = ['/p/a.ts', '/p/b.ts', '/p/link.ts'];
    /** A cache whose keys must never be listed: the witness only asks for single keys. */
    function cacheOf(keys: string[]): object {
        const present = new Set(keys);
        return new Proxy({}, {
            has:     (_target, key) => present.has(String(key)),
            ownKeys: () => {
                throw new Error('the cache keys were listed');
            },
        });
    }
    /** The list as the runner writes it: link.ts resolves to another path, the others to themselves. */
    const LIST = JSON.stringify(WATCHED.map(file => ({ file, realpath: file === '/p/link.ts' ? '/real/link.ts' : file })));
    /** A list entry of one file that is its own realpath. */
    const single = (file: string): string => JSON.stringify([{ file, realpath: file }]);

    it('reads the list once at setup, and the check reads no file at all', () => {
        const read = mock((_file: string) => LIST);
        const write = mock((_line: string) => {});
        const check = setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf(['/p/b.ts']), read, write })!;

        expect(read).toHaveBeenCalledTimes(1);
        check();
        expect(read).toHaveBeenCalledTimes(1);
        expect(write.mock.calls).toEqual([[formatWitnessLine(TOKEN, ['/p/b.ts'])]]);
    });

    it('finds a watched file cached under its realpath, and reports it under its own spelling', () => {
        const write = mock((_line: string) => {});
        const check = setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf(['/real/link.ts', '/p/a.ts']), read: () => LIST, write })!;

        check();

        expect(write.mock.calls).toEqual([[formatWitnessLine(TOKEN, ['/p/a.ts', '/p/link.ts'])]]);
    });

    it('writes nothing when no watched file is cached', () => {
        const write = mock((_line: string) => {});
        setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf(['/p/other.ts']), read: () => LIST, write })!();

        expect(write).not.toHaveBeenCalled();
    });

    it('looks a file that is its own realpath up once', () => {
        const asked: string[] = [];
        const cache = new Proxy({}, {
            has(_target, key) {
                asked.push(String(key));
                return false;
            },
        });
        setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache, read: () => LIST, write: () => {} })!();

        expect(asked).toEqual(['/p/a.ts', '/p/b.ts', '/p/link.ts', '/real/link.ts']);
    });

    it('is off, reading nothing, when disarmed', () => {
        const read = mock((_file: string) => LIST);
        expect(setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: true, cache: cacheOf(WATCHED), read })).toBeUndefined();
        expect(read).not.toHaveBeenCalled();
    });

    it('is off for an empty list', () => {
        const write = mock((_line: string) => {});
        expect(setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf([]), read: () => '[]', write })).toBeUndefined();
        expect(write).not.toHaveBeenCalled();
    });

    it('reports an unusable list on its own signed line and stays off', () => {
        const write = mock((_line: string) => {});

        expect(setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf([]), read: () => 'nope', write })).toBeUndefined();

        expect(write.mock.calls).toEqual([[formatWatchListProblem(TOKEN, '/run/w.json: not valid JSON')]]);
    });

    it('never throws, at setup or in the check, when writing fails', () => {
        const write = (): void => {
            throw new Error('EPIPE');
        };
        expect(setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf([]), read: () => 'nope', write })).toBeUndefined();
        const check = setUpWitness({ file: '/run/w.json', token: TOKEN, disarmed: false, cache: cacheOf(['/p/a.ts']), read: () => single('/p/a.ts'), write })!;
        expect(check).not.toThrow();
    });

    it('writes straight to fd 2 and reads through the captured primitives by default', async () => {
        const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-witness-')));
        const writeSpy = spyOn(preloadFs, 'writeSync').mockImplementation(() => 0);
        try {
            const file = path.join(dir, 'w.json');
            await writeFile(file, JSON.stringify([{ file: '/p/link.ts', realpath: '/p/target.ts' }]));

            const check = setUpWitness({ file, token: TOKEN, disarmed: false, cache: cacheOf(['/p/target.ts']) })!;
            check();

            expect(writeSpy).toHaveBeenCalledWith(2, formatWitnessLine(TOKEN, ['/p/link.ts']));
        } finally {
            writeSpy.mockRestore();
            await rm(dir, { recursive: true, force: true });
        }
    });
});
