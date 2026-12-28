/**
 * Unit tests for coverage/dry-run-messages: the exact text of every message of
 * the dry run's import plan, in each of its forms.
 */

import { describe, expect, it } from 'bun:test';
import {
    budgetMessage,
    discoveryAfterFailedRunMessage,
    discoveryFailedMessage,
    displayError,
    displayName,
    eagerFailureMessage,
    handOffProblemMessage,
    importListOneRunMessage,
    importListTwoRunMessage,
    HANDED_INCREMENTAL_ADVICE,
    INCREMENTAL_ADVICE,
    lateLoadEntries,
    lateLoadMessage,
    listOverflow,
    listText,
    LISTED_ENTRIES,
    loadedByListMessage,
    lostMessage,
    missMessage,
    namedMessage,
    projectPath,
    publishedFailedMessage,
    refuseMessage,
    scanMessage,
    scanUnusableMessage,
    shownPath,
    staleRegistryMessage,
    unpublishedCampaignMessage,
    witnessMessage,
    type HandedSummary
} from '../../src/coverage/dry-run-messages.js';

const ADVICE = ' Results saved before the change are reused: run once with --force over the whole mutate scope, not only the files named here.';
const SEEN = 'If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.';
/** M1's advice when it concerns hand-offs: bun.alwaysImport for a package's loads, and what does cover a file only a worker or a child runs. */
const WORKER_CHILD = 'A file that only a worker or a child process runs is not covered by that: it needs the call that starts it written in a form '
  + 'the runner reads (the file\'s path written out in the call), or coverageAnalysis: \'off\'.';
const SEEN_OTHERS = `If the tests do load one of the others in a way the runner cannot see (through a package), add it to bun.alwaysImport. ${WORKER_CHILD}`;
const HANDED_ADVICE = ' Results for these files that an earlier run saved are reused: run once with --force after upgrading, and again whenever the tests that drive the worker or the child change.';
const twelve = Array.from({ length: 12 }, (_, index) => `f${index}.ts`);

describe('projectPath', () => {
    it('makes a file inside the project relative, with / separators', () => {
        expect(projectPath('/p/src/a.ts', '/p')).toBe('src/a.ts');
    });

    it('keeps a file outside the project, the project directory itself and its parent absolute', () => {
        expect(projectPath('/q/a.ts', '/p/r')).toBe('/q/a.ts');
        expect(projectPath('/p', '/p')).toBe('/p');
        expect(projectPath('/p', '/p/r')).toBe('/p');
    });

    it('makes a file whose first segment only starts with two dots relative: it is inside the project', () => {
        expect(projectPath('/p/..x/a.ts', '/p')).toBe('..x/a.ts');
    });
});

describe('listText and listOverflow', () => {
    it('shows up to ten entries in full', () => {
        expect(LISTED_ENTRIES).toBe(10);
        expect(listText(['a', 'b'])).toBe('a, b');
        expect(listText(twelve.slice(0, 10))).toBe('f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, f8.ts, f9.ts');
        expect(listOverflow(twelve.slice(0, 10))).toEqual([]);
    });

    it('shows the first ten of more, with a count of the rest, which go to debug', () => {
        expect(listText(twelve)).toBe('f0.ts, f1.ts, f2.ts, f3.ts, f4.ts, f5.ts, f6.ts, f7.ts, f8.ts, f9.ts and 2 more');
        expect(listOverflow(twelve)).toEqual(['f10.ts', 'f11.ts']);
    });
});

describe('INCREMENTAL_ADVICE', () => {
    it('says to run once with --force over the whole scope', () => {
        expect(INCREMENTAL_ADVICE).toBe(ADVICE);
    });
});

describe('importListOneRunMessage (M1, one run)', () => {
    it('counts the files by why they are imported, and names the rest only as not imported by the runner', () => {
        expect(importListOneRunMessage({ matched: 30, left: ['src/main.tsx'], incremental: false }, { statically: 7, named: 6, always: 0 })).toBe(
            'Dry run: of the 30 files matched by mutate, the runner imports 13 before the tests: 7 that the test files or preloads import statically and 6 that they reach only through a literal import() or require(). '
            + `It does not import the other 1 itself: src/main.tsx. ${SEEN}`
        );
    });

    it('counts the files kept by bun.alwaysImport separately', () => {
        expect(importListOneRunMessage({ matched: 5, left: ['a.ts', 'b.ts'], incremental: true }, { statically: 1, named: 1, always: 1 })).toBe(
            'Dry run: of the 5 files matched by mutate, the runner imports 3 before the tests: 1 that the test files or preloads import statically, 1 that they reach only through a literal import() or require() and 1 kept by bun.alwaysImport. '
            + `It does not import the other 2 itself: a.ts, b.ts. ${SEEN}${ADVICE}`
        );
    });

    /** The files handed to a worker or a child process, credited to every test. */
    const toEvery = (...every: string[]): HandedSummary => ({ started: [], testFiles: 0, every });
    /** The files handed to a worker or a child process, credited to the tests of `testFiles` test files that start them. */
    const toTests = (testFiles: number, ...started: string[]): HandedSummary => ({ started, testFiles, every: [] });
    const HEAD = 'Dry run: of the 4 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. It does not import the other 3 itself: a.ts, w.ts, c.ts.';
    const ONE = { statically: 1, named: 0, always: 0 };

    it('says which of the files not imported the tests hand to a worker or a child process, whose mutants are reported as covered by every test, and advises only on the others', () => {
        expect(importListOneRunMessage({ matched: 4, left: ['a.ts', 'w.ts', 'c.ts'], handed: toEvery('w.ts', 'c.ts'), incremental: false }, ONE)).toBe(
            `${HEAD} The tests hand 2 of them to a worker or a child process (w.ts, c.ts), so their mutants are reported as covered by every test. ${SEEN_OTHERS}`
        );
        // Every file left out is handed: no alwaysImport advice; with incremental, both pieces of advice on saved results.
        expect(importListOneRunMessage({ matched: 2, left: ['w.ts'], handed: toEvery('w.ts'), incremental: true }, ONE)).toBe(
            'Dry run: of the 2 files matched by mutate, the runner imports 1 before the tests: 1 that the test files or preloads import statically. '
            + 'It does not import the other 1 itself: w.ts. The tests hand 1 of them to a worker or a child process (w.ts), so its mutants are reported as covered by every test.'
            + `${HANDED_ADVICE}${ADVICE}`
        );
        expect(HANDED_INCREMENTAL_ADVICE).toBe(HANDED_ADVICE);
        // incremental without a handed file: no word on them.
        expect(importListOneRunMessage({ matched: 2, left: ['w.ts'], handed: toEvery(), incremental: true }, ONE)).not.toContain('earlier run saved');
        // None handed: no such sentence, as when the list is absent.
        expect(importListOneRunMessage({ matched: 2, left: ['w.ts'], handed: toEvery(), incremental: false }, ONE))
            .toBe(importListOneRunMessage({ matched: 2, left: ['w.ts'], incremental: false }, ONE));
    });

    it('says of files credited to the tests that start them how many test files those are, in the singular for one', () => {
        expect(importListOneRunMessage({ matched: 4, left: ['a.ts', 'w.ts', 'c.ts'], handed: toTests(3, 'w.ts', 'c.ts'), incremental: false }, ONE)).toBe(
            `${HEAD} The tests hand 2 of them to a worker or a child process (w.ts, c.ts), so their mutants are reported as covered by the tests in 3 test files that start them. ${SEEN_OTHERS}`
        );
        expect(importListOneRunMessage({ matched: 4, left: ['a.ts', 'w.ts', 'c.ts'], handed: toTests(1, 'w.ts'), incremental: true }, ONE)).toBe(
            `${HEAD} The tests hand 1 of them to a worker or a child process (w.ts), so its mutants are reported as covered by the tests in 1 test file that start it.${HANDED_ADVICE} `
            + `${SEEN_OTHERS}${ADVICE}`
        );
    });

    it('says which files are credited each way when some are credited to the tests that start them and some to every test', () => {
        const both: HandedSummary = { started: ['w.ts'], testFiles: 2, every: ['a.ts', 'c.ts'] };
        expect(importListOneRunMessage({ matched: 4, left: ['a.ts', 'w.ts', 'c.ts'], handed: both, incremental: true }, ONE)).toBe(
            `${HEAD} The tests hand 3 of them to a worker or a child process: the mutants of 1 (w.ts) are reported as covered by the tests in 2 test files that start it, `
            + `and those of 2 (a.ts, c.ts) as covered by every test.${HANDED_ADVICE}${ADVICE}`
        );
        expect(importListOneRunMessage({ matched: 4, left: ['a.ts', 'w.ts', 'c.ts'], handed: { started: ['w.ts', 'c.ts'], testFiles: 1, every: ['a.ts'] }, incremental: false }, ONE)).toBe(
            `${HEAD} The tests hand 3 of them to a worker or a child process: the mutants of 2 (w.ts, c.ts) are reported as covered by the tests in 1 test file that start them, `
            + 'and those of 1 (a.ts) as covered by every test.'
        );
    });

    it('bounds the lists of handed files as its other lists', () => {
        const many = Array.from({ length: 30 }, (_, index) => `f${index}.ts`);
        const others = many.map(file => `g${file}`);
        const message = importListOneRunMessage({ matched: 61, left: [...many, ...others], handed: { started: many, testFiles: 4, every: others }, incremental: false }, ONE);
        expect(message).toContain(`the mutants of 30 (${listText(many)}) are reported as covered by the tests in 4 test files that start them, and those of 30 (${listText(others)}) as covered by every test`);
        expect(listText(many)).not.toContain('f29.ts');
    });

    it('leaves out the reasons with no file', () => {
        expect(importListOneRunMessage({ matched: 3, left: ['c.ts'], incremental: false }, { statically: 0, named: 0, always: 2 })).toBe(
            `Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests: 2 kept by bun.alwaysImport. It does not import the other 1 itself: c.ts. ${SEEN}`
        );
        expect(importListOneRunMessage({ matched: 3, left: ['c.ts'], incremental: false }, { statically: 0, named: 2, always: 0 })).toBe(
            `Dry run: of the 3 files matched by mutate, the runner imports 2 before the tests: 2 that they reach only through a literal import() or require(). It does not import the other 1 itself: c.ts. ${SEEN}`
        );
    });

    it('says so when it imports none', () => {
        expect(importListOneRunMessage({ matched: 2, left: ['a.ts', 'b.ts'], incremental: false }, { statically: 0, named: 0, always: 0 })).toBe(
            `Dry run: of the 2 files matched by mutate, the runner imports none before the tests. It does not import any of them itself: a.ts, b.ts. ${SEEN}`
        );
    });
});

describe('importListTwoRunMessage (M1, two runs)', () => {
    it('names the files a first run was seen to load', () => {
        expect(importListTwoRunMessage({ matched: 30, left: ['src/main.tsx'], incremental: false }, { observed: 13, always: 0 }, 'second', 'first')).toBe(
            'Dry run: of the 30 files matched by mutate, the runner imports 13 before the tests of the second run: the 13 that a first run of the tests was seen to load. '
            + `It does not import the other 1 itself: src/main.tsx. ${SEEN}`
        );
    });

    it('counts the files kept by bun.alwaysImport separately, and names the runs of a three-run dry run', () => {
        expect(importListTwoRunMessage({ matched: 5, left: ['x.ts'], incremental: true }, { observed: 3, always: 1 }, 'third', 'second')).toBe(
            'Dry run: of the 5 files matched by mutate, the runner imports 4 before the tests of the third run: 3 that a second run of the tests was seen to load and 1 kept by bun.alwaysImport. '
            + `It does not import the other 1 itself: x.ts. ${SEEN}${ADVICE}`
        );
    });

    it('says which of the files not imported the tests hand to a worker or a child process', () => {
        const handed: HandedSummary = { started: [], testFiles: 0, every: ['w.ts'] };
        expect(importListTwoRunMessage({ matched: 3, left: ['x.ts', 'w.ts'], handed, incremental: false }, { observed: 1, always: 0 }, 'second', 'first')).toBe(
            'Dry run: of the 3 files matched by mutate, the runner imports 1 before the tests of the second run: the 1 that a first run of the tests was seen to load. '
            + `It does not import the other 2 itself: x.ts, w.ts. The tests hand 1 of them to a worker or a child process (w.ts), so its mutants are reported as covered by every test. ${SEEN_OTHERS}`
        );
        expect(importListTwoRunMessage({ matched: 3, left: ['x.ts', 'w.ts'], handed, incremental: true }, { observed: 1, always: 0 }, 'second', 'first')).toContain(
            `covered by every test.${HANDED_ADVICE} ${SEEN_OTHERS}${ADVICE}`
        );
        expect(importListTwoRunMessage({ matched: 3, left: ['x.ts', 'w.ts'], handed: { started: ['w.ts'], testFiles: 2, every: [] }, incremental: false }, { observed: 1, always: 0 }, 'second', 'first')).toContain(
            'The tests hand 1 of them to a worker or a child process (w.ts), so its mutants are reported as covered by the tests in 2 test files that start it. If the tests'
        );
    });

    it('says so when it imports none', () => {
        expect(importListTwoRunMessage({ matched: 2, left: ['a.ts', 'b.ts'], incremental: false }, { observed: 0, always: 0 }, 'second', 'first')).toBe(
            `Dry run: of the 2 files matched by mutate, the runner imports none before the tests of the second run. It does not import any of them itself: a.ts, b.ts. ${SEEN}`
        );
    });

    it('keeps bun.alwaysImport for a package\'s loads when the scan was not started, and says that it does not cover a worker or a child', () => {
        expect(importListTwoRunMessage({ matched: 2, left: ['a.ts'], handOffsUnread: 'notStarted', incremental: true }, { observed: 1, always: 0 }, 'second', 'first')).toBe(
            'Dry run: of the 2 files matched by mutate, the runner imports 1 before the tests of the second run: the 1 that a first run of the tests was seen to load. '
            + 'It does not import the other 1 itself: a.ts. If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport. '
            + `${WORKER_CHILD}${ADVICE}`
        );
        // A scan that started but read no hand-off has a warning of its own for a file only a worker or a child runs.
        expect(importListTwoRunMessage({ matched: 2, left: ['a.ts'], handOffsUnread: 'failed', incremental: false }, { observed: 1, always: 0 }, 'second', 'first')).toEndWith(
            ' a.ts. If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport.'
        );
        // When the scan answered, the advice is that of earlier versions.
        expect(importListTwoRunMessage({ matched: 2, left: ['a.ts'], incremental: false }, { observed: 1, always: 0 }, 'second', 'first')).toEndWith(` a.ts. ${SEEN}`);
    });
});

describe('handOffProblemMessage (M-unread)', () => {
    const files = (...credited: string[]): Parameters<typeof handOffProblemMessage>[1] => ({ credited, matched: 5, overLimit: false });
    const HEAD = 'The import scan could not fully read which mutated files the tests run in a worker or a child process: it was slow.';
    const TAIL = ' A mutant of a file that the tests load, and that a worker or a child process runs too, may be reported as NoCoverage or Survived although a test would kill it. '
      + 'If the machine was busy, run again when it is not; if this recurs, please report it at https://github.com/hughescr/stryker-bun-runner/issues.';

    it('names the limit and the files whose mutants every test is credited with, and what that costs', () => {
        expect(handOffProblemMessage('it was slow', files('a.ts', 'b.ts'), false)).toBe(
            `${HEAD} No test was seen to load 2 of the 5 files matched by mutate (a.ts, b.ts), and a worker or a child process may run them, `
            + `so their mutants are reported as covered by every test: Stryker runs the whole suite for each, also in a file that no test runs.${TAIL}`
        );
        expect(handOffProblemMessage('it was slow', files('a.ts'), false)).toContain('load 1 of the 5 files matched by mutate (a.ts), and a worker or a child process may run it, so its mutants are');
    });

    it('says with incremental that saved results are reused, and leaves what Stryker does to the other warning when the mutants are too many to credit to each test', () => {
        expect(handOffProblemMessage('it was slow', files('a.ts'), true)).toContain(`in a file that no test runs.${HANDED_INCREMENTAL_ADVICE} A mutant of a file`);
        expect(handOffProblemMessage('it was slow', files(), true)).toBe(`${HEAD}${TAIL}`);
        expect(handOffProblemMessage('it was slow', { ...files('a.ts'), overLimit: true }, false)).toBe(
            `${HEAD} No test was seen to load 1 of the 5 files matched by mutate (a.ts), and a worker or a child process may run it, so its mutants are reported as covered by every test.${TAIL}`
        );
    });

    it('says only what may be wrong when there is no such file, with the control characters of the reason escaped', () => {
        expect(handOffProblemMessage('it was slow', files(), false)).toBe(`${HEAD}${TAIL}`);
        expect(handOffProblemMessage('a\u001Bb', files(), false)).not.toContain('\u001B');
    });
});

describe('scanMessage and scanUnusableMessage (M-scan)', () => {
    const summary = {
        answer:       'static',
        wallMs:       15.6,
        scannedFiles: 40,
        matched:      30,
        statically:   ['a.ts'],
        named:        ['b.ts', 'c.ts'],
        handed:       [],
        always:       [],
        reasons:      [],
        notes:        [],
        next:         'static' as const,
    };

    it('gives the answer, the sets and what follows, as earlier versions did for a project without hand-offs', () => {
        // The line of earlier versions, byte for byte: no files handed and no note of the hand-off work add nothing to it.
        expect(scanMessage(summary)).toBe(
            'Import scan: static in 16 ms over 40 files; of the 30 files matched by mutate, 1 imported statically [a.ts], 2 named in import() or require() [b.ts, c.ts], '
            + '0 kept by bun.alwaysImport []. One run of the tests, with those files imported first and the rest watched.'
        );
        expect(scanMessage({ ...summary, notes: ['tsconfig: /p/tsconfig.json'] })).toBe(
            'Import scan: static in 16 ms over 40 files; of the 30 files matched by mutate, 1 imported statically [a.ts], 2 named in import() or require() [b.ts, c.ts], '
            + '0 kept by bun.alwaysImport []; notes: tsconfig: /p/tsconfig.json. One run of the tests, with those files imported first and the rest watched.'
        );
    });

    it('names the files handed to a worker or a child process when there are some, or when a note of the hand-off work says something of them', () => {
        const sets = '1 imported statically [a.ts], 2 named in import() or require() [b.ts, c.ts], ';
        expect(scanMessage({ ...summary, handed: ['g.ts'] })).toContain(`${sets}1 handed to a worker or a child process [g.ts], 0 kept by bun.alwaysImport []. One run`);
        expect(scanMessage({ ...summary, notes: ['hand-offs not read: reading them took more than 250 ms'] })).toContain(
            `${sets}0 handed to a worker or a child process [], 0 kept by bun.alwaysImport []; notes: hand-offs not read: reading them took more than 250 ms. One run`
        );
        expect(scanMessage({ ...summary, notes: ['tsconfig: /p/t.json', 'hand-offs read in 3 ms over 2 files'] })).toContain(`${sets}0 handed to a worker or a child process [], 0 kept`);
    });

    it('separates the files of each set, and the notes, with commas and semicolons', () => {
        expect(scanMessage({ ...summary, statically: ['a.ts', 'e.ts'], named: ['b.ts', 'c.ts'], handed: ['g.ts', 'h.ts'], always: ['d.ts', 'f.ts'], notes: ['n1', 'n2'] })).toBe(
            'Import scan: static in 16 ms over 40 files; of the 30 files matched by mutate, 2 imported statically [a.ts, e.ts], 2 named in import() or require() [b.ts, c.ts], '
            + '2 handed to a worker or a child process [g.ts, h.ts], 2 kept by bun.alwaysImport [d.ts, f.ts]; notes: n1; n2. One run of the tests, with those files imported first and the rest watched.'
        );
    });

    it('adds the reasons and notes, and says what follows each answer', () => {
        expect(scanMessage({ ...summary, answer: 'dynamic', reasons: ['r1', 'r2'], notes: ['n'], next: 'dynamic', always: ['d.ts'] })).toBe(
            'Import scan: dynamic in 16 ms over 40 files; of the 30 files matched by mutate, 1 imported statically [a.ts], 2 named in import() or require() [b.ts, c.ts], '
            + '1 kept by bun.alwaysImport [d.ts]; reasons: r1; r2; notes: n. A plain run of the tests is observed first, then the run that publishes results.'
        );
        expect(scanMessage({ ...summary, answer: 'full', next: 'full' })).toContain('. One run of the tests, with every file matched by mutate imported first.');
    });

    it('says why there is no usable answer, whether the scan was started, and that no hand-off is read', () => {
        expect(scanUnusableMessage('the scan helper did not finish within 10000 ms', true)).toBe(
            'The import scan gave no usable answer: the scan helper did not finish within 10000 ms. A plain run of the tests is observed first, then the run that publishes results. '
            + 'Files handed to a worker or a child process are not read.'
        );
        expect(scanUnusableMessage('bun.bunArgs contains "--define"', false)).toBe(
            'The import scan was not started: bun.bunArgs contains "--define". A plain run of the tests is observed first, then the run that publishes results. '
            + 'Files handed to a worker or a child process are not read.'
        );
    });

    it('escapes the control characters of the reasons, the notes and the reason there is no usable answer', () => {
        expect(scanMessage({ ...summary, answer: 'dynamic', reasons: ['cannot scan a\nb.js', 'r\u001B2'], notes: ['tsconfig: /p/t\rc.json'], next: 'dynamic' })).toContain(
            String.raw`; reasons: cannot scan a\x0ab.js; r\x1b2; notes: tsconfig: /p/t\x0dc.json. A plain run`
        );
        expect(scanUnusableMessage('the scan helper exited with code 1: \u001B[31mboom\n[Stryker] forged', true)).toBe(
            String.raw`The import scan gave no usable answer: the scan helper exited with code 1: \x1b[31mboom\x0a[Stryker] forged. A plain run of the tests is observed first, then the run that publishes results. Files handed to a worker or a child process are not read.`
        );
    });
});

describe('missMessage (M-miss)', () => {
    const discarded = 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results.';

    it('names one file loaded outside the list', () => {
        expect(missMessage(['src/late.ts'], [], false)).toBe(
            `src/late.ts was loaded during the dry run, but the scan of the test files' imports found no route to it. ${discarded} `
            + 'To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to \'run\'.'
        );
    });

    it('lists several files, with the incremental advice', () => {
        expect(missMessage(['a.ts', 'b.ts'], [], true)).toBe(
            `2 files matched by mutate were loaded during the dry run, but the scan of the test files' imports found no route to them: a.ts, b.ts. ${discarded} `
            + `To avoid that, add those files to bun.alwaysImport or set bun.importDiscovery to 'run'.${ADVICE}`
        );
    });

    it('names a test file the scan did not read, with the remedy that applies to it, and the incremental advice', () => {
        expect(missMessage([], ['t.test.ts'], true)).toBe(`t.test.ts ran tests but was not among the test files the runner scanned. ${discarded} To avoid that, set bun.importDiscovery to 'run'.${ADVICE}`);
        expect(missMessage([], ['t.test.ts', 'u.test.ts'], false)).toBe(
            `2 test files ran tests but were not among the test files the runner scanned: t.test.ts, u.test.ts. ${discarded} To avoid that, set bun.importDiscovery to 'run'.`
        );
    });

    it('names both kinds together', () => {
        expect(missMessage(['a.ts'], ['t.test.ts'], false)).toBe(
            'a.ts was loaded during the dry run, but the scan of the test files\' imports found no route to it. t.test.ts ran tests but was not among the test files the runner scanned. '
            + `${discarded} To avoid that, add the file to bun.alwaysImport or set bun.importDiscovery to 'run'.`
        );
    });
});

describe('namedMessage (M-named)', () => {
    it('lists the named files the plain run did not load as the likely cause', () => {
        expect(namedMessage(6, ['src/main.tsx'], [], false)).toBe(
            'The first run of the dry run failed while the runner imported first, among others, 6 files that test files or preloads reach only through a literal import() or require(). '
            + 'A plain run of the tests then passed without loading 1 of them, the likely cause: src/main.tsx. The runner no longer imports it. '
            + 'This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to \'run\'.'
        );
        expect(namedMessage(1, ['a.ts', 'b.ts'], [], true)).toBe(
            'The first run of the dry run failed while the runner imported first, among others, 1 file that test files or preloads reach only through a literal import() or require(). '
            + 'A plain run of the tests then passed without loading 2 of them, the likely cause: a.ts, b.ts. The runner no longer imports them. '
            + `This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to 'run'.${ADVICE}`
        );
    });

    it('says which of them the runner still imports because bun.alwaysImport keeps them', () => {
        expect(namedMessage(3, ['a.ts', 'b.ts'], ['b.ts'], false)).toContain(
            'A plain run of the tests then passed without loading 2 of them, the likely cause: a.ts, b.ts. The runner no longer imports them, except 1 that bun.alwaysImport keeps: b.ts. '
        );
        expect(namedMessage(3, ['a.ts'], ['a.ts'], false)).toContain('the likely cause: a.ts. bun.alwaysImport keeps it, so the runner still imports it first. ');
        expect(namedMessage(3, ['a.ts', 'b.ts'], ['a.ts', 'b.ts'], false)).toContain('the likely cause: a.ts, b.ts. bun.alwaysImport keeps them, so the runner still imports them first. ');
    });

    it('says so when the plain run loaded every named file', () => {
        expect(namedMessage(2, [], [], true)).toBe(
            'The first run of the dry run failed while the runner imported first, among others, 2 files that test files or preloads reach only through a literal import() or require(). '
            + 'A plain run of the tests then passed, loading every one of them, so importing them is not shown to be the cause. This took three runs.'
        );
    });
});

describe('discoveryFailedMessage and discoveryAfterFailedRunMessage (M-P1)', () => {
    it('names the run and every reason, and the run that was not made', () => {
        expect(discoveryFailedMessage('first', ['bun exited with code 1', '1 failing test(s)'])).toBe(
            'stryker-bun-runner: the first run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: bun exited with code 1; 1 failing test(s). '
            + 'The second run was not made.'
        );
        expect(discoveryFailedMessage('second', ['bun printed no summary'])).toBe(
            'stryker-bun-runner: the second run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: bun printed no summary. '
            + 'The third run was not made.'
        );
    });

    it('says the first run\'s result is returned after a failed first run', () => {
        expect(discoveryAfterFailedRunMessage(['x', 'y'])).toBe(
            'The second run of the dry run (a plain run of the tests, with no mutated file imported first, made because the first run failed) did not complete cleanly either: x; y. '
            + 'The first run\'s result is returned.'
        );
    });
});

describe('publishedFailedMessage (M-P2)', () => {
    it('names the imports as the likely cause, and the imports that threw', () => {
        expect(publishedFailedMessage('second', 'first', ['a.ts', 'b.ts'], 2, ['b.ts: TypeError: boom'])).toBe(
            'The second run of the dry run failed although the first, a plain run of the same tests, passed. '
            + 'The second run imports the 2 mutated files the plain run loaded before the tests, so that their module-level code is not credited to whichever test loads them first; '
            + 'one of those imports probably broke the tests: a.ts, b.ts. Imports that threw: b.ts: TypeError: boom. Make that file importable before the tests, or remove it from mutate.'
        );
    });

    it('leaves out the imports that threw when none did', () => {
        expect(publishedFailedMessage('third', 'second', ['a.ts'], 1, [])).toBe(
            'The third run of the dry run failed although the second, a plain run of the same tests, passed. '
            + 'The third run imports the 1 mutated file the plain run loaded before the tests, so that their module-level code is not credited to whichever test loads them first; '
            + 'one of those imports probably broke the tests: a.ts. Make that file importable before the tests, or remove it from mutate.'
        );
    });

    it('counts apart the files that only bun.alwaysImport keeps', () => {
        expect(publishedFailedMessage('second', 'first', ['a.ts', 'b.ts', 'c.ts'], 1, [])).toContain(
            'The second run imports 1 mutated file the plain run loaded and 2 files kept by bun.alwaysImport before the tests, '
        );
    });

    it('does not blame an import when nothing was imported', () => {
        expect(publishedFailedMessage('second', 'first', [], 0, [])).toBe(
            'The second run of the dry run failed although the first, a plain run of the same tests, passed. '
            + 'It imported no mutated file first, so the difference is not an import: a test that does not pass on every run can do this.'
        );
    });
});

describe('loadedByListMessage (M-G3a)', () => {
    it('names one file, what was seen and what can cause it', () => {
        expect(loadedByListMessage(['src/x.ts'])).toBe(
            'src/x.ts was not loaded in the plain run of the tests, but in the run that publishes it was loaded before the tests, while the runner imported its list first '
            + '(a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this). It ran before the tests, as in earlier versions.'
        );
    });

    it('lists several', () => {
        expect(loadedByListMessage(['a.ts', 'b.ts'])).toBe(
            'a.ts, b.ts were not loaded in the plain run of the tests, but in the run that publishes they were loaded before the tests, while the runner imported its list first '
            + '(a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this). They ran before the tests, as in earlier versions.'
        );
    });
});

describe('lateLoadMessage (M-G3b)', () => {
    it('names one file and where it loaded', () => {
        expect(lateLoadMessage([{ file: 'src/x.ts', test: 'suite > loads x', sensor: 'header' }], 'second', 'first', false)).toBe(
            'stryker-bun-runner: src/x.ts was loaded during the second run of the dry run (inside test "suite > loads x") but not during the first, '
            + 'so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.'
        );
        expect(lateLoadMessage([{ file: 'src/x.ts', test: null, sensor: 'header' }], 'third', 'second', true)).toBe(
            'stryker-bun-runner: src/x.ts was loaded during the third run of the dry run (after the imports, outside a test) but not during the second, '
            + `so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.${ADVICE}`
        );
    });

    it('does not say outside a test for a file the module-cache lookup found: it cannot tell when it loaded', () => {
        expect(lateLoadMessage([{ file: 'src/x.ts', test: null, sensor: 'cache' }], 'second', 'first', false)).toBe(
            'stryker-bun-runner: src/x.ts was loaded during the second run of the dry run (after the imports) but not during the first, '
            + 'so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.'
        );
    });

    it('quotes a test title with its quotes and control characters escaped', () => {
        expect(lateLoadMessage([{ file: 'src/x.ts', test: 'say "hi"\n(fail) forged', sensor: 'header' }], 'second', 'first', false)).toContain(String.raw`(inside test "say \"hi\"\n(fail) forged")`);
    });

    it('gives the list\'s entries, each file with where it loaded, for the debug line of the rest', () => {
        expect(lateLoadEntries([{ file: 'a.ts', test: 't1', sensor: 'header' }, { file: 'b.ts', test: null, sensor: 'cache' }])).toEqual(['a.ts (inside test "t1")', 'b.ts (after the imports)']);
    });

    it('lists several files with where each loaded', () => {
        expect(lateLoadMessage([{ file: 'a.ts', test: 't1', sensor: 'header' }, { file: 'b.ts', test: null, sensor: 'header' }], 'second', 'first', false)).toBe(
            'stryker-bun-runner: 2 files matched by mutate were loaded during the second run of the dry run but not during the first, '
            + 'so the runner had not imported them before the tests: a.ts (inside test "t1"), b.ts (after the imports, outside a test). Add them to bun.alwaysImport. No mutant was scored.'
        );
    });
});

describe('eagerFailureMessage (M-eager)', () => {
    it('names the file and the error', () => {
        expect(eagerFailureMessage('src/main.tsx', 'TypeError: x is not a function')).toBe(
            'Importing src/main.tsx before the tests failed: TypeError: x is not a function. The dry run continued, as earlier versions did without saying so. '
            + 'A test that loads this file afterwards gets the same error.'
        );
    });

    it('redacts an inspector address in the error and escapes its control characters', () => {
        const shown = String.raw`Error: cannot reach ws://127.0.0.1:6499/[redacted]\x0a[Stryker] forged line`;
        expect(eagerFailureMessage('src/a.ts', 'Error: cannot reach ws://127.0.0.1:6499/abcdef0123\n[Stryker] forged line\u001B[31m')).toBe(
            `Importing src/a.ts before the tests failed: ${shown}. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.`
        );
    });
});

describe('displayName, shownPath and displayError', () => {
    it.each([
        ['a plain path', 'src/a.ts', 'src/a.ts'],
        ['single spaces between words', 'src/dir with (parens) and space/h.ts', 'src/dir with (parens) and space/h.ts'],
        ['a comma', 'src/a,b.ts', '"src/a,b.ts"'],
        ['a double quote', 'say "hi"', String.raw`"say \"hi\""`],
        ['a single quote', 'it\'s', '"it\'s"'],
        ['a newline', 'a\nb', String.raw`"a\nb"`],
        ['a tab', 'a\tb', String.raw`"a\tb"`],
        ['two spaces', 'a  b', '"a  b"'],
        ['a leading space', ' a', '" a"'],
        ['an escape character', 'a\u001Bb', String.raw`"a\u001bb"`],
        ['a C1 control character', 'a\u0085b', String.raw`"a\x85b"`],
    ])('shows %s', (_label, name, shown) => {
        expect(displayName(name)).toBe(shown);
    });

    it('shows a path relative to the project, quoted when it must be', () => {
        expect(shownPath('/p/src/a,b.ts', '/p')).toBe('"src/a,b.ts"');
        expect(shownPath('/p/src/a.ts', '/p')).toBe('src/a.ts');
    });

    it('takes colours and secrets out of error text and escapes what could break the line', () => {
        expect(displayError('\u001B[31mError\u001B[0m: see https://debug.bun.sh/#127.0.0.1:6499/secret\r\nnext')).toBe(String.raw`Error: see https://debug.bun.sh/#[redacted]\x0d\x0anext`);
    });
});

describe('lostMessage (M-lost)', () => {
    it('names the mutants, their files and the files left out', () => {
        expect(lostMessage({ ids: ['7', '8'], files: ['src/pick.ts'], imported: 3, always: 0, leftOut: ['src/seed.ts', 'src/other.ts'], published: 'second', incremental: false })).toBe(
            'stryker-bun-runner: 2 mutants in src/pick.ts (ids 7, 8) were reached when the tests ran on their own, and not reached when the 3 files the tests load were imported first, in the second run. '
            + '2 files matched by mutate were left out of that import because the run of the tests on their own did not load them: src/seed.ts, src/other.ts. '
            + 'Either module-level code depends on one of the files left out (add it to bun.alwaysImport), or the tests do not execute the same code on every run '
            + '(a random order without a seed can do this). bun.alwaysImport: \'all\' imports every mutated file first, in one run, as earlier versions did. No mutant was scored.'
        );
    });

    it('speaks of one mutant and one file left out, without the files when they are not known', () => {
        expect(lostMessage({ ids: ['7'], files: [], imported: 1, always: 0, leftOut: ['src/seed.ts'], published: 'third', incremental: true })).toBe(
            'stryker-bun-runner: 1 mutant (ids 7) was reached when the tests ran on their own, and not reached when the 1 file the tests load was imported first, in the third run. '
            + '1 file matched by mutate was left out of that import because the run of the tests on their own did not load it: src/seed.ts. '
            + 'Either module-level code depends on one of the files left out (add it to bun.alwaysImport), or the tests do not execute the same code on every run '
            + `(a random order without a seed can do this). bun.alwaysImport: 'all' imports every mutated file first, in one run, as earlier versions did. No mutant was scored.${ADVICE}`
        );
    });

    it('counts apart the files that only bun.alwaysImport kept', () => {
        expect(lostMessage({ ids: ['7'], files: [], imported: 3, always: 1, leftOut: ['src/seed.ts'], published: 'second', incremental: false })).toStartWith(
            'stryker-bun-runner: 1 mutant (ids 7) was reached when the tests ran on their own, and not reached when 2 files the tests load and 1 file kept by bun.alwaysImport were imported first, in the second run. '
        );
        expect(lostMessage({ ids: ['7'], files: [], imported: 3, always: 2, leftOut: ['src/seed.ts'], published: 'second', incremental: false })).toStartWith(
            'stryker-bun-runner: 1 mutant (ids 7) was reached when the tests ran on their own, and not reached when 1 file the tests load and 2 files kept by bun.alwaysImport were imported first, in the second run. '
        );
    });
});

describe('refuseMessage (M-refuse)', () => {
    it('names every problem and the remedy', () => {
        expect(refuseMessage(['globalThis.__stryker__ was redefined during the run', 'p2'], false)).toBe(
            'stryker-bun-runner: cannot tell which mutated files the tests load: globalThis.__stryker__ was redefined during the run; p2. '
            + 'Set bun.alwaysImport to \'all\' to import every mutated file first, as earlier versions did. No mutant was scored.'
        );
        expect(refuseMessage(['p'], true)).toBe(
            `stryker-bun-runner: cannot tell which mutated files the tests load: p. Set bun.alwaysImport to 'all' to import every mutated file first, as earlier versions did. No mutant was scored.${ADVICE}`
        );
    });
});

describe('budgetMessage (M-budget)', () => {
    it('gives the time used and left, in seconds, and the minutes to raise the budget to', () => {
        expect(budgetMessage(200_000, 100_000, 5, 7)).toBe(
            'The dry run has used 200.0 s and 100.0 s remain of dryRunTimeoutMinutes (5); it now runs the tests again. If the initial test run times out, raise dryRunTimeoutMinutes to at least 7.'
        );
        expect(budgetMessage(1234, 0, 0.025, 1)).toBe(
            'The dry run has used 1.2 s and 0.0 s remain of dryRunTimeoutMinutes (0.025); it now runs the tests again. If the initial test run times out, raise dryRunTimeoutMinutes to at least 1.'
        );
    });
});

describe('unpublishedCampaignMessage (M-publish)', () => {
    it('names the file, the cause and what the mutant runs would miss, with the remedies', () => {
        expect(unpublishedCampaignMessage('/run/watch-list-g.json', 'ENOSPC: no space left', 1)).toBe(
            'stryker-bun-runner: cannot write /run/watch-list-g.json (ENOSPC: no space left). The mutant runs need it to watch the 1 file matched by mutate that the dry run '
            + 'neither imported before the tests nor saw load, so the dry run stops here. No mutant was scored. '
            + 'Make the run\'s temporary directory writable, or set bun.alwaysImport to \'all\' to import every mutated file first, as earlier versions did.'
        );
        expect(unpublishedCampaignMessage('/run/registry.json', 'EXDEV', 3)).toContain('to watch the 3 files matched by mutate that');
    });

    it('escapes the control characters of the path and the cause, and takes colours and inspector addresses out of the cause', () => {
        expect(unpublishedCampaignMessage('/run/a\nb.json', '\u001B[31mEACCES\u001B[0m at ws://127.0.0.1:1/secret\r\n', 2)).toStartWith(
            String.raw`stryker-bun-runner: cannot write /run/a\x0ab.json (EACCES at ws://127.0.0.1:1/[redacted]\x0d\x0a). The mutant runs need it to watch the 2 files`
        );
    });
});

describe('staleRegistryMessage (M-stale)', () => {
    it('names the file, the cause and the registry left in place, with the remedies', () => {
        expect(staleRegistryMessage('/run/registry.json.tmp', 'ENOSPC: no space left', '/run/registry.json')).toBe(
            'stryker-bun-runner: cannot write /run/registry.json.tmp (ENOSPC: no space left), so /run/registry.json still holds an earlier dry run\'s test names, '
            + 'test file selection, durations and coverage by test file. The mutant runs of the other workers would use them for this run, so the dry run stops here. No mutant was scored. '
            + 'Make the run\'s temporary directory writable, or remove /run/registry.json.'
        );
    });

    it('escapes the control characters of both paths and the cause, and takes colours and inspector addresses out of the cause', () => {
        const message = staleRegistryMessage('/run/a\nb.tmp', '\u001B[31mEACCES\u001B[0m at ws://127.0.0.1:1/secret\r\n', '/run/c\td.json');
        expect(message).toStartWith(String.raw`stryker-bun-runner: cannot write /run/a\x0ab.tmp (EACCES at ws://127.0.0.1:1/[redacted]\x0d\x0a), so /run/c\x09d.json still holds`);
        expect(message).toEndWith(String.raw`or remove /run/c\x09d.json.`);
    });
});

describe('witnessMessage (M-witness)', () => {
    it('states the observation, the stop and the remedy for one file', () => {
        expect(witnessMessage({ files: ['src/flag.ts'], mutantId: '12', scope: '1 covering test(s): a.test.ts > t', incremental: false })).toBe(
            'stryker-bun-runner: src/flag.ts was present in bun\'s module cache in this mutant run (mutant 12, tests: 1 covering test(s): a.test.ts > t) when the mutant first executed, '
            + 'and the dry run neither imported it before the tests nor saw it load. '
            + 'The coverage plan for this run may be incomplete, so the run is stopped: Stryker writes no final report and no incremental file for it '
            + '(results already reported for earlier mutants, and files from earlier runs, are left as they are). '
            + 'Add src/flag.ts to bun.alwaysImport, or set bun.importDiscovery to \'run\', and run again; '
            + 'a mock.module() of that file that only some tests make has the same effect and the same remedy.'
        );
    });

    it('speaks of several files, and adds --force with incremental', () => {
        expect(witnessMessage({ files: ['a.ts', 'b.ts'], mutantId: '3', scope: 'the whole suite', incremental: true })).toBe(
            'stryker-bun-runner: a.ts, b.ts were present in bun\'s module cache in this mutant run (mutant 3, tests: the whole suite) when the mutant first executed, '
            + 'and the dry run neither imported them before the tests nor saw them load. '
            + 'The coverage plan for this run may be incomplete, so the run is stopped: Stryker writes no final report and no incremental file for it '
            + '(results already reported for earlier mutants, and files from earlier runs, are left as they are). '
            + 'Add a.ts, b.ts to bun.alwaysImport, or set bun.importDiscovery to \'run\', and run again with --force over the whole mutate scope, not only the files named here; '
            + 'a mock.module() of those files that only some tests make has the same effect and the same remedy.'
        );
    });
});
