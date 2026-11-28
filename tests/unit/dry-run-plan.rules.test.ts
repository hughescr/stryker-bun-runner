/**
 * Unit tests for coverage/dry-run-plan, second part: the records the runner
 * reads back, the acceptance of a discovery run (every case round 8 measured),
 * the rules for a published run and their precedence, what the import scan
 * cannot account for, and the time rules.
 */

import { describe, expect, it } from 'bun:test';
import {
    acceptDiscovery,
    budgetWarning,
    type CandidateObservation,
    correctStrykerTimeout,
    decideFromScan,
    type DiscoveryRecord,
    type DiscoveryRunFacts,
    eagerFailuresOf,
    type ObservationRecord,
    oneRunOutcome,
    ownRecord,
    type PublishedRunFacts,
    readDiscoveryRecord,
    readObservationRecord,
    scanLaunchArguments,
    sensorProblems,
    twoRunOutcome,
    unscannedTestFiles
} from '../../src/coverage/dry-run-plan.js';
import { withPollutedObjectPrototype } from '../helpers/polluted-prototype.js';

const P = '/project';
const A = `${P}/src/a.ts`;
const B = `${P}/src/b.ts`;
const C = `${P}/src/c.ts`;
/** E, in E's order. */
const E = [A, B, C];

const observation = (file: string, time: CandidateObservation['time'], testKey: string | null = null): CandidateObservation => ({ file, time, sensor: 'header', testKey });

const RECORD: ObservationRecord = { nonce: 'n0nce', complete: true, observed: [], problems: [], eagerFailures: [], sensorMs: 0.25 };
const DISCOVERY: DiscoveryRecord = { ...RECORD, startedTests: 3, reached: ['1', '2'] };

describe('readObservationRecord', () => {
    it('reads a complete record whose sightings and failed imports name files of E', () => {
        const record: ObservationRecord = {
            nonce:         'n0nce',
            complete:      true,
            observed:      [observation(B, 'later', 'a.test.ts@@test-1'), { file: C, time: 'by-eager-end', sensor: 'cache', testKey: null }],
            problems:      ['x'],
            eagerFailures: [{ file: A, error: 'TypeError: boom' }],
            sensorMs:      0,
        };

        expect(readObservationRecord(JSON.stringify(record), E)).toEqual({ record });
    });

    it.each([
        ['text that is not JSON', '{', 'is not valid JSON'],
        ['a JSON array', '[]', 'is not a JSON object'],
        ['null', 'null', 'is not a JSON object'],
        ['a number', '3', 'is not a JSON object'],
        ['a record without a nonce', JSON.stringify({ ...RECORD, nonce: undefined }), 'has no nonce'],
        ['a record with an empty nonce', JSON.stringify({ ...RECORD, nonce: '' }), 'has no nonce'],
        ['a record with a numeric nonce', JSON.stringify({ ...RECORD, nonce: 7 }), 'has no nonce'],
        ['a record not marked complete', JSON.stringify({ ...RECORD, complete: false }), 'is not marked complete'],
        ['a record with complete as a string', JSON.stringify({ ...RECORD, complete: 'true' }), 'is not marked complete'],
        ['an observed list that is not a list', JSON.stringify({ ...RECORD, observed: {} }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['a sighting of a file outside E', JSON.stringify({ ...RECORD, observed: [observation('/elsewhere.ts', 'later')] }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['a sighting with an unknown time', JSON.stringify({ ...RECORD, observed: [{ ...observation(A, 'later'), time: 'soon' }] }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['a sighting with an unknown sensor', JSON.stringify({ ...RECORD, observed: [{ ...observation(A, 'later'), sensor: 'eye' }] }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['a sighting with a numeric test key', JSON.stringify({ ...RECORD, observed: [{ ...observation(A, 'later'), testKey: 1 }] }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['a sighting that is null', JSON.stringify({ ...RECORD, observed: [null] }), 'has an observed list that is not a list of sightings of files matched by mutate'],
        ['problems that are not strings', JSON.stringify({ ...RECORD, problems: [1] }), 'has problems that are not a list of strings'],
        ['problems that are not a list', JSON.stringify({ ...RECORD, problems: 'x' }), 'has problems that are not a list of strings'],
        ['eagerFailures that are not a list', JSON.stringify({ ...RECORD, eagerFailures: {} }), 'has eagerFailures that are not a list of failed imports of files matched by mutate'],
        ['a failed import of a file outside E', JSON.stringify({ ...RECORD, eagerFailures: [{ file: '/x.ts', error: 'e' }] }), 'has eagerFailures that are not a list of failed imports of files matched by mutate'],
        ['a failed import without an error text', JSON.stringify({ ...RECORD, eagerFailures: [{ file: A, error: 3 }] }), 'has eagerFailures that are not a list of failed imports of files matched by mutate'],
        ['a failed import that is null', JSON.stringify({ ...RECORD, eagerFailures: [null] }), 'has eagerFailures that are not a list of failed imports of files matched by mutate'],
        ['a sensorMs that is not a number', JSON.stringify({ ...RECORD, sensorMs: '1' }), 'has a sensorMs that is not a non-negative number'],
        ['a negative sensorMs', JSON.stringify({ ...RECORD, sensorMs: -1 }), 'has a sensorMs that is not a non-negative number'],
    ])('refuses %s', (_case, text, problem) => {
        expect(readObservationRecord(text, E)).toEqual({ problem });
    });

    it.each([
        ['null', null],
        ['a number', 5],
        ['a string', 'x'],
        ['an array', []],
    ])('refuses a sighting or a failed import that is %s although Object.prototype carries every field', async (_case, entry) => {
        const polluted = { file: A, time: 'later', sensor: 'header', testKey: null, error: 'boom' };
        const reads = await withPollutedObjectPrototype(polluted, () => [
            readObservationRecord(JSON.stringify({ ...RECORD, observed: [entry] }), E),
            readObservationRecord(JSON.stringify({ ...RECORD, eagerFailures: [entry] }), E),
        ]);

        expect(reads).toEqual([
            { problem: 'has an observed list that is not a list of sightings of files matched by mutate' },
            { problem: 'has eagerFailures that are not a list of failed imports of files matched by mutate' },
        ]);
    });

    it('refuses an infinite sensorMs (JSON cannot hold one, so a forged object is checked)', () => {
        // JSON.stringify writes Infinity as null, which is not a number either.
        expect(readObservationRecord(JSON.stringify({ ...RECORD, sensorMs: Number.POSITIVE_INFINITY }), E)).toEqual({ problem: 'has a sensorMs that is not a non-negative number' });
        expect(readObservationRecord('{"nonce":"n","complete":true,"observed":[],"problems":[],"eagerFailures":[],"sensorMs":1e999}', E)).toEqual({ problem: 'has a sensorMs that is not a non-negative number' });
    });
});

describe('ownRecord', () => {
    it('keeps the record of the launch that generated the nonce, and anything already a problem', () => {
        expect(ownRecord({ record: RECORD }, 'n0nce')).toEqual({ record: RECORD });
        expect(ownRecord({ problem: 'was not written' }, 'n0nce')).toEqual({ problem: 'was not written' });
    });

    it('refuses a record that carries another launch\'s nonce', () => {
        expect(ownRecord({ record: RECORD }, 'other')).toEqual({ problem: 'carries another launch\'s nonce' });
    });
});

describe('readDiscoveryRecord', () => {
    it('reads a discovery record', () => {
        expect(readDiscoveryRecord(JSON.stringify(DISCOVERY), E)).toEqual({ record: DISCOVERY });
    });

    it('passes on the problem of the observation part', () => {
        expect(readDiscoveryRecord('', E)).toEqual({ problem: 'is not valid JSON' });
    });

    it.each([
        ['without a nonce', { ...DISCOVERY, nonce: undefined }, 'has no nonce'],
        ['with an empty nonce', { ...DISCOVERY, nonce: '' }, 'has no nonce'],
        ['with a numeric nonce', { ...DISCOVERY, nonce: 7 }, 'has no nonce'],
        ['with a fractional startedTests', { ...DISCOVERY, startedTests: 1.5 }, 'has a startedTests that is not a count'],
        ['with a negative startedTests', { ...DISCOVERY, startedTests: -1 }, 'has a startedTests that is not a count'],
        ['with a string startedTests', { ...DISCOVERY, startedTests: '3' }, 'has a startedTests that is not a count'],
        ['with a reached list holding a number', { ...DISCOVERY, reached: [1] }, 'has a reached list that is not a list of mutant ids'],
        ['without a reached list', { ...DISCOVERY, reached: undefined }, 'has a reached list that is not a list of mutant ids'],
    ])('refuses a record %s', (_case, record, problem) => {
        expect(readDiscoveryRecord(JSON.stringify(record), E)).toEqual({ problem });
    });

    it('accepts zero started tests', () => {
        expect(readDiscoveryRecord(JSON.stringify({ ...DISCOVERY, startedTests: 0 }), E)).toEqual({ record: { ...DISCOVERY, startedTests: 0 } });
    });
});

describe('acceptDiscovery', () => {
    /** A complete green natural run: 3 passing tests, the record of this launch. */
    const green: DiscoveryRunFacts = {
        exitCode:            0,
        signal:              null,
        timedOut:            false,
        memoryLimitExceeded: false,
        spawnError:          undefined,
        summaryPrinted:      true,
        summaryPassed:       3,
        summaryFailed:       0,
        summaryErrors:       0,
        record:              { record: DISCOVERY },
        nonce:               'n0nce',
    };

    it('accepts a complete green natural run (the record counts as many starts as passes)', () => {
        expect(acceptDiscovery(green)).toEqual({ kind: 'accepted', record: DISCOVERY });
    });

    it('accepts skipped and todo tests: they are not passes, so the summary passes stay at or below the starts (round 8: disc-skip)', () => {
        expect(acceptDiscovery({ ...green, summaryPassed: 1 })).toEqual({ kind: 'accepted', record: DISCOVERY });
    });

    it('accepts a retried test: it starts more often than it passes (round 8: disc-retry)', () => {
        const retried = { ...DISCOVERY, startedTests: 5 };
        expect(acceptDiscovery({ ...green, record: { record: retried } })).toEqual({ kind: 'accepted', record: retried });
    });

    it('rejects a failing test (round 8)', () => {
        expect(acceptDiscovery({ ...green, exitCode: 1, summaryFailed: 1 })).toEqual({ kind: 'rejected', reasons: ['bun exited with code 1', '1 failing test(s)'] });
    });

    it('rejects an error outside tests (round 8: a registration error)', () => {
        expect(acceptDiscovery({ ...green, exitCode: 1, summaryErrors: 2 })).toEqual({ kind: 'rejected', reasons: ['bun exited with code 1', '2 error(s) outside tests'] });
    });

    it('rejects a failing count alone, even with exit code 0', () => {
        expect(acceptDiscovery({ ...green, summaryFailed: 1, summaryErrors: 1 })).toEqual({ kind: 'rejected', reasons: ['1 failing test(s)', '1 error(s) outside tests'] });
    });

    it('rejects exit code 0 without a summary and without a record (round 8: process.exit(0) in a test)', () => {
        expect(acceptDiscovery({ ...green, summaryPrinted: false, summaryPassed: 0, record: { problem: 'was not written' } })).toEqual({
            kind:    'rejected',
            reasons: ['bun printed no summary', 'no completion record of this run (the record was not written)'],
        });
    });

    it('rejects a missing record (round 8)', () => {
        expect(acceptDiscovery({ ...green, record: { problem: 'was not written' } })).toEqual({ kind: 'rejected', reasons: ['no completion record of this run (the record was not written)'] });
    });

    it('rejects a truncated record (round 8)', () => {
        expect(acceptDiscovery({ ...green, record: readDiscoveryRecord(JSON.stringify(DISCOVERY).slice(0, 20), E) })).toEqual({
            kind:    'rejected',
            reasons: ['no completion record of this run (the record is not valid JSON)'],
        });
    });

    it('rejects a stale record, or one of another launch: another nonce (round 8)', () => {
        expect(acceptDiscovery({ ...green, nonce: 'other' })).toEqual({ kind: 'rejected', reasons: ['no completion record of this run (the record carries another launch\'s nonce)'] });
    });

    it('rejects a record counting fewer starts than bun\'s passes (a forged summary)', () => {
        expect(acceptDiscovery({ ...green, summaryPassed: 4 })).toEqual({ kind: 'rejected', reasons: ['the completion record counts 3 test start(s), fewer than bun\'s 4 passing test(s)'] });
    });

    it('does not compare the starts with a summary bun never printed', () => {
        expect(acceptDiscovery({ ...green, summaryPrinted: false, summaryPassed: 9 })).toEqual({ kind: 'rejected', reasons: ['bun printed no summary'] });
    });

    it('rejects a child killed by a signal (round 8: exit 137)', () => {
        expect(acceptDiscovery({ ...green, exitCode: null, signal: 'SIGKILL', summaryPrinted: false, record: { problem: 'was not written' } })).toEqual({
            kind:    'rejected',
            reasons: ['it was terminated by signal SIGKILL', 'bun printed no summary', 'no completion record of this run (the record was not written)'],
        });
    });

    it('rejects a child the runner killed at bun.timeout, whatever its signal (round 8)', () => {
        expect(acceptDiscovery({ ...green, exitCode: null, signal: 'SIGTERM', timedOut: true })).toEqual({ kind: 'rejected', reasons: ['the runner killed it at bun.timeout'] });
    });

    it('rejects a child the runner killed for its memory', () => {
        expect(acceptDiscovery({ ...green, timedOut: true, memoryLimitExceeded: true })).toEqual({ kind: 'rejected', reasons: ['the runner killed it for exceeding bun.maxChildRss'] });
    });

    it('rejects a child that could not be started with that reason alone for its end', () => {
        expect(acceptDiscovery({ ...green, exitCode: null, spawnError: 'spawn bun ENOENT', timedOut: true, summaryPrinted: false, record: { problem: 'was not written' } })).toEqual({
            kind:    'rejected',
            reasons: ['bun test could not be started (spawn bun ENOENT)', 'bun printed no summary', 'no completion record of this run (the record was not written)'],
        });
    });

    it('rejects an exit code of null with no signal, saying so', () => {
        expect(acceptDiscovery({ ...green, exitCode: null })).toEqual({ kind: 'rejected', reasons: ['bun exited with code null'] });
    });

    it('refuses a run that is otherwise accepted when its sensors report problems (M-refuse, not M-P1)', () => {
        const record = { ...DISCOVERY, problems: ['an instrumented file was evaluated but its path could not be read'] };
        expect(acceptDiscovery({ ...green, record: { record } })).toEqual({ kind: 'refused', problems: ['an instrumented file was evaluated but its path could not be read'] });
    });

    it('rejects rather than refuses a failing run whose sensors also report problems', () => {
        const record = { ...DISCOVERY, problems: ['p'] };
        expect(acceptDiscovery({ ...green, exitCode: 1, summaryFailed: 1, record: { record } })).toEqual({ kind: 'rejected', reasons: ['bun exited with code 1', '1 failing test(s)'] });
    });
});

/** A published run's facts: L = [A], so B and C are watched, green, with a record. */
const facts = (record: PublishedRunFacts['record'], green = true, list: string[] = [A]): PublishedRunFacts => ({ list, watched: list.length < E.length, record, green });

describe('sensorProblems', () => {
    it('has none when the plan asked for no record', () => {
        expect(sensorProblems(facts(undefined))).toEqual([]);
    });

    it('takes the record\'s own problems', () => {
        expect(sensorProblems(facts({ record: { ...RECORD, problems: ['a', 'b'] } }, false))).toEqual(['a', 'b']);
    });

    it('counts an unusable record of a green watched run as a problem', () => {
        expect(sensorProblems(facts({ problem: 'was not written' }))).toEqual(['the published run\'s observation record was not written']);
    });

    it('does not count an unusable record of a run that is not green: its failure decides', () => {
        expect(sensorProblems(facts({ problem: 'was not written' }, false))).toEqual([]);
    });

    it('does not count an unusable record of a run that watched nothing (L = E): only failed imports were asked for', () => {
        expect(sensorProblems(facts({ problem: 'was not written' }, true, E))).toEqual([]);
    });
});

describe('eagerFailuresOf', () => {
    it('reads the failed imports of a record, and none of a missing or unusable one', () => {
        const failure = { file: A, error: 'Error: x' };
        expect(eagerFailuresOf({ record: { ...RECORD, eagerFailures: [failure] } })).toEqual([failure]);
        expect(eagerFailuresOf({ problem: 'was not written' })).toEqual([]);
        expect(eagerFailuresOf(undefined)).toEqual([]);
    });
});

describe('oneRunOutcome', () => {
    it('publishes a green run that saw nothing outside L', () => {
        expect(oneRunOutcome(facts({ record: RECORD }), [], [])).toEqual({ kind: 'publish' });
    });

    it('refuses first: sensor problems win over a miss and a failure (rule 3.5)', () => {
        const record = { ...RECORD, problems: ['replaced'], observed: [observation(B, 'later')] };
        expect(oneRunOutcome(facts({ record }, false), ['x.test.ts'], [A])).toEqual({ kind: 'refuse', problems: ['replaced'] });
    });

    it('treats a candidate outside L seen at any time as a miss, in the order eager-end then later', () => {
        const record = { ...RECORD, observed: [observation(C, 'later', 't@@test-1'), observation(B, 'by-eager-end')] };
        expect(oneRunOutcome(facts({ record }), [], [])).toEqual({ kind: 'miss', files: [observation(B, 'by-eager-end'), observation(C, 'later', 't@@test-1')], testFiles: [] });
    });

    it('treats a test file that was not scanned as a miss', () => {
        expect(oneRunOutcome(facts({ record: RECORD }), ['other.test.ts'], [])).toEqual({ kind: 'miss', files: [], testFiles: ['other.test.ts'] });
    });

    it('treats a run that both fails and shows a missed file as the missed file (rule 3.5)', () => {
        const record = { ...RECORD, observed: [observation(B, 'later')] };
        expect(oneRunOutcome(facts({ record }, false), [], [A])).toEqual({ kind: 'miss', files: [observation(B, 'later')], testFiles: [] });
    });

    it('sends a run that is not green to discovery when there are named files (step 3c)', () => {
        expect(oneRunOutcome(facts({ record: RECORD }, false), [], [A])).toEqual({ kind: 'failed', discover: true });
    });

    it('returns a run that is not green as it is without named files', () => {
        expect(oneRunOutcome(facts({ record: RECORD }, false), [], [])).toEqual({ kind: 'failed', discover: false });
    });

    it('sees no candidates in an unusable record of a failed run, and judges the failure', () => {
        expect(oneRunOutcome(facts({ problem: 'was not written' }, false), [], [])).toEqual({ kind: 'failed', discover: false });
    });

    it('sees no candidates of files of L', () => {
        expect(oneRunOutcome(facts({ record: { ...RECORD, observed: [observation(A, 'later')] } }), [], [])).toEqual({ kind: 'publish' });
    });
});

describe('twoRunOutcome', () => {
    it('publishes a green run, with the candidates seen by the end of the import loop (M-G3a)', () => {
        const record = { ...RECORD, observed: [observation(B, 'by-eager-end')] };
        expect(twoRunOutcome(facts({ record }), [])).toEqual({ kind: 'publish', early: [observation(B, 'by-eager-end')] });
    });

    it('refuses first: sensor problems win over a late load, a failure and lost ids', () => {
        const record = { ...RECORD, problems: ['p'], observed: [observation(B, 'later')] };
        expect(twoRunOutcome(facts({ record }, false), ['7'])).toEqual({ kind: 'refuse', problems: ['p'] });
    });

    it('refuses a green watched run without a usable record', () => {
        expect(twoRunOutcome(facts({ problem: 'is not valid JSON' }), [])).toEqual({ kind: 'refuse', problems: ['the published run\'s observation record is not valid JSON'] });
    });

    it('treats a candidate first seen later as M-G3b, ahead of a failure of the same run (rule 3.5)', () => {
        const record = { ...RECORD, observed: [observation(B, 'by-eager-end'), observation(C, 'later', 'x@@test-2')] };
        expect(twoRunOutcome(facts({ record }, false), ['7'])).toEqual({ kind: 'late', files: [observation(C, 'later', 'x@@test-2')] });
    });

    it('returns a run that is not green as failed (M-P2), ahead of lost ids', () => {
        expect(twoRunOutcome(facts({ record: RECORD }, false), ['7'])).toEqual({ kind: 'failed' });
    });

    it('refuses lost ids of a green run (M-lost)', () => {
        expect(twoRunOutcome(facts({ record: RECORD }), ['7', '8'])).toEqual({ kind: 'lost', ids: ['7', '8'] });
    });

    it('publishes a run with no record asked for (L = E) and nothing early', () => {
        expect(twoRunOutcome(facts(undefined, true, E), [])).toEqual({ kind: 'publish', early: [] });
    });
});

describe('unscannedTestFiles', () => {
    it('lists, once each and in first-seen order, the test files that are not roots; relative ones resolved against the project', () => {
        expect(unscannedTestFiles(['a.test.ts', undefined, 'b.test.ts', 'a.test.ts', '/project/c.test.ts', 'd.test.ts', 'b.test.ts'], ['/project/a.test.ts', '/project/c.test.ts'], P))
            .toEqual(['b.test.ts', 'd.test.ts']);
    });

    it('lists nothing when every test file was a root', () => {
        expect(unscannedTestFiles(['tests/x.test.ts'], ['/project/tests/x.test.ts'], P)).toEqual([]);
    });
});

describe('scanLaunchArguments', () => {
    it('finds no preload in an empty command line and environment', () => {
        expect(scanLaunchArguments([], {}, P)).toEqual({ preloads: [] });
    });

    it('collects every spelling of a preload, resolved against the project directory, in order', () => {
        expect(scanLaunchArguments(['--preload', './a.ts', '--preload=b.ts', '-r', '/abs/c.ts', '-rd.ts', '-r=e.ts', '--require', 'f.ts', '--import=g.ts'], {}, P)).toEqual({
            preloads: ['/project/a.ts', '/project/b.ts', '/abs/c.ts', '/project/d.ts', '/project/e.ts', '/project/f.ts', '/project/g.ts'],
        });
    });

    it('drops only the `=` that follows a preload flag, keeping any in the file name', () => {
        expect(scanLaunchArguments(['--preload=a=b.ts', '-rdir=x/c.ts', '-r=d=e.ts'], {}, P)).toEqual({
            preloads: ['/project/a=b.ts', '/project/dir=x/c.ts', '/project/d=e.ts'],
        });
    });

    it('accepts the flags known not to change what loads, with and without their values', () => {
        expect(scanLaunchArguments([
            '--smol', '--only', '--todo', '--randomize', '--seed', '7', '--seed=8', '--timeout', '5000', '--timeout=50', '--bail', '--bail=2', '--dots', '--isolate',
            '--no-isolate', '--only-failures', '--reporter=junit', '--reporter-outfile', 'out.xml', '--env-file=.env', '--silent',
            '--no-install', '--prefer-offline', '--prefer-latest', '--expose-gc', '--zero-fill-buffers', '--no-deprecation', '--throw-deprecation', '--no-macros',
            '--no-orphans', '--update-timings', '--timings=t.json', '--elide-lines=3', '--console-depth=4', '--unhandled-rejections=strict', '--max-http-header-size=9',
            '--dns-result-order=ipv4first', '--title=x',
        ], {}, P)).toEqual({ preloads: [] });
    });

    it('reads a bare --bail as a flag of its own, not one that takes the next argument as its value', () => {
        // --bail's count is optional and given as `--bail=2`; bare, the argument after it is the next one.
        expect(scanLaunchArguments(['--bail', '--preload', './p.ts'], {}, P)).toEqual({ preloads: ['/project/p.ts'] });
    });

    it.each([
        ['--conditions=browser'],
        ['--conditions'],
        ['--define'],
        ['--loader=.txt:js'],
        ['--tsconfig-override=x.json'],
        ['--jsx-import-source=preact'],
        ['--main-fields=module'],
        ['--extension-order=.ts'],
        ['--install=force'],
        ['-i'],
        ['tests/'],
        ['--'],
        ['--unknown-flag'],
        ['--reporters=junit'],
        // bun skips the test files these match even when the runner names them.
        ['--path-ignore-patterns=x'],
        ['--path-ignore-patterns'],
        // A preload flag followed by more letters, with no `=`, is another flag, not a preload.
        ['--preloaded'],
        ['--requirements'],
        ['--import-meta'],
        // A value flag with more letters, with no `=`, is another flag: only an exact name or `name=` is neutral.
        ['--timeouts'],
        ['--seeds'],
    ])('does not account for %s in bun.bunArgs', (arg) => {
        expect(scanLaunchArguments([arg], {}, P)).toEqual({ problem: `bun.bunArgs contains "${arg}", which can change what the tests load or how their imports resolve, and the import scan cannot account for it` });
    });

    it('names a preload without a file it can resolve', () => {
        expect(scanLaunchArguments(['--preload'], {}, P)).toEqual({ problem: 'bun.bunArgs contains "--preload" without a file the import scan can name' });
        expect(scanLaunchArguments(['--preload', '--smol'], {}, P)).toEqual({ problem: 'bun.bunArgs contains "--preload" without a file the import scan can name' });
        expect(scanLaunchArguments(['--preload='], {}, P)).toEqual({ problem: 'bun.bunArgs contains "--preload=" without a file the import scan can name' });
        expect(scanLaunchArguments(['-r'], {}, P)).toEqual({ problem: 'bun.bunArgs contains "-r" without a file the import scan can name' });
    });

    it('skips the value of a value flag even when it looks like a positional argument', () => {
        expect(scanLaunchArguments(['--timeout', '9', '--preload', 'p.ts'], {}, P)).toEqual({ preloads: ['/project/p.ts'] });
    });

    it('reads BUN_OPTIONS like bun.bunArgs, split on whitespace', () => {
        expect(scanLaunchArguments([], { BUN_OPTIONS: '  --smol\t--timeout=9  ' }, P)).toEqual({ preloads: [] });
        expect(scanLaunchArguments([], { BUN_OPTIONS: '--conditions=x' }, P)).toEqual({
            problem: 'the BUN_OPTIONS environment variable contains "--conditions=x", which can change what the tests load or how their imports resolve, and the import scan cannot account for it',
        });
    });

    it('does not account for a preload given through BUN_OPTIONS', () => {
        expect(scanLaunchArguments([], { BUN_OPTIONS: '--preload ./setup.ts' }, P)).toEqual({ problem: 'the BUN_OPTIONS environment variable adds a preload, which the import scan cannot account for' });
    });

    it('checks BUN_OPTIONS before bun.bunArgs', () => {
        expect(scanLaunchArguments(['--define'], { BUN_OPTIONS: '-r x.ts' }, P)).toEqual({ problem: 'the BUN_OPTIONS environment variable adds a preload, which the import scan cannot account for' });
    });

    it.each(['--require', '-r', '--import=x.mjs', '--loader=l.mjs', '--experimental-loader', '--conditions=dev', '-C'])('does not account for %s in NODE_OPTIONS', (token) => {
        expect(scanLaunchArguments([], { NODE_OPTIONS: `--max-old-space-size=4096 ${token}` }, P)).toEqual({
            problem: `the NODE_OPTIONS environment variable contains "${token}", which the import scan cannot account for`,
        });
    });

    it('accepts NODE_OPTIONS that neither load code nor change resolution', () => {
        expect(scanLaunchArguments(['--preload', 'p.ts'], { NODE_OPTIONS: '--max-old-space-size=4096 --require-module' }, P)).toEqual({ preloads: ['/project/p.ts'] });
    });
});

describe('decideFromScan with bun.importDiscovery unset', () => {
    it('takes the default, \'scan\'', () => {
        const scan = { answer: 'static' as const, mandatory: [A], named: [], handed: [], reasons: [], notes: [], scannedFiles: 1, elapsedMs: 1 };
        expect(decideFromScan(scan, E, [], undefined)).toEqual({ kind: 'static', list: [A], sources: { statically: [A], named: [], always: [] } });
    });
});

describe('correctStrykerTimeout', () => {
    it('takes the correction off once', () => {
        expect(correctStrykerTimeout(5000, 1200)).toEqual({ timeoutMs: 3800, applied: true });
        expect(correctStrykerTimeout(5000, 0)).toEqual({ timeoutMs: 5000, applied: true });
    });

    it.each([
        ['missing', undefined],
        ['not a number', '100'],
        ['not finite', Number.POSITIVE_INFINITY],
        ['NaN', Number.NaN],
        ['negative', -1],
        ['as long as the timeout', 5000],
        ['longer than the timeout', 5001],
    ])('leaves the timeout as Stryker gave it when the correction is %s', (_case, correction) => {
        expect(correctStrykerTimeout(5000, correction)).toEqual({ timeoutMs: 5000, applied: false });
    });

    it('applies a correction just below the timeout', () => {
        expect(correctStrykerTimeout(5000, 4999)).toEqual({ timeoutMs: 1, applied: true });
    });
});

describe('budgetWarning', () => {
    it('says nothing while at least as much remains as was used', () => {
        expect(budgetWarning(150_000, 300_000)).toBeUndefined();
        expect(budgetWarning(100_000, 300_000)).toBeUndefined();
    });

    it('warns when less remains than was used, suggesting a whole number of minutes covering twice the time used', () => {
        expect(budgetWarning(150_001, 300_000)).toEqual({ usedMs: 150_001, remainingMs: 149_999, suggestedMinutes: 6 });
        expect(budgetWarning(200_000, 300_000)).toEqual({ usedMs: 200_000, remainingMs: 100_000, suggestedMinutes: 7 });
    });

    it('rounds the suggestion up to a whole minute', () => {
        expect(budgetWarning(60_000, 90_000)).toEqual({ usedMs: 60_000, remainingMs: 30_000, suggestedMinutes: 2 });
        expect(budgetWarning(60_001, 90_000)).toEqual({ usedMs: 60_001, remainingMs: 29_999, suggestedMinutes: 3 });
    });

    it('never reports a negative remainder', () => {
        expect(budgetWarning(400_000, 300_000)).toEqual({ usedMs: 400_000, remainingMs: 0, suggestedMinutes: 14 });
    });

    it.each([
        ['no budget', undefined],
        ['a zero budget', 0],
        ['a negative budget', -5],
        ['an infinite budget', Number.POSITIVE_INFINITY],
        ['a NaN budget', Number.NaN],
    ])('says nothing with %s', (_case, budget) => {
        expect(budgetWarning(1000, budget)).toBeUndefined();
    });

    it('says nothing for a time used that is not finite', () => {
        expect(budgetWarning(Number.NaN, 1000)).toBeUndefined();
        expect(budgetWarning(Number.POSITIVE_INFINITY, 1000)).toBeUndefined();
    });
});
