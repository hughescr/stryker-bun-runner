/**
 * The texts of the dry run's import-plan messages (the design's section 9, with
 * its wording corrections). Each builder is pure and takes paths already made
 * project-relative ({@link projectPath}); the runner decides the log level and
 * logs the part of a long list a message leaves out at debug
 * ({@link listOverflow}).
 *
 * The messages say what was observed and what the runner does, never more: of a
 * file the runner does not import, only that it does not import it; of a failed
 * run, which imports are the likely cause, not which one broke it.
 */

import path from 'node:path';
import { cleanDiagnosticText, escapeControlCharacters } from '../utils/redact-secrets.js';

/** How many entries a message lists before it only counts the rest. */
export const LISTED_ENTRIES = 10;

/** `file` relative to `projectDir`, with `/` separators; a file outside it keeps its absolute path. */
export function projectPath(file: string, projectDir: string): string {
    const relative = path.relative(projectDir, file);
    return relative === '' || relative === '..' || relative.startsWith(`..${path.sep}`) ? file : relative.split(path.sep).join('/');
}

/** A name a list could not show plainly: a comma or a quote, a control character, or whitespace other than single spaces between words. */
// ast-grep-ignore: no-control-regex -- finding control characters is the point
const NEEDS_QUOTES_RE = /[,"']|[^\S ]| {2}|^ | $|[\u0000-\u001F\u007F-\u009F]/;

/** `text` in double quotes, with quotes, backslashes and control characters escaped. */
function quoted(text: string): string {
    // JSON escapes the quotes, the backslashes and C0; what it leaves of C1 is escaped after.
    return escapeControlCharacters(JSON.stringify(text));
}

/**
 * A path or a test title as a message shows it: as it is, or quoted ({@link quoted}) when it
 * holds a comma, a quote, a control character, or whitespace other than single spaces
 * between words, so that it can neither run into the next entry of a list nor break the
 * log line.
 */
export function displayName(name: string): string {
    return NEEDS_QUOTES_RE.test(name) ? quoted(name) : name;
}

/** {@link projectPath}, as a message shows it ({@link displayName}). */
export function shownPath(file: string, projectDir: string): string {
    return displayName(projectPath(file, projectDir));
}

/** An error's text as a message shows it: without ANSI colours, inspector addresses or secrets (see redact-secrets.ts), and with control characters escaped. */
export function displayError(text: string): string {
    return escapeControlCharacters(cleanDiagnosticText(text));
}

/** The first {@link LISTED_ENTRIES} of `entries`, comma-separated, with a count of the rest. */
export function listText(entries: readonly string[]): string {
    const shown = entries.slice(0, LISTED_ENTRIES).join(', ');
    const more = entries.length - LISTED_ENTRIES;
    return more > 0 ? `${shown} and ${more} more` : shown;
}

/** The entries {@link listText} leaves out, for a debug line. */
export function listOverflow(entries: readonly string[]): string[] {
    return entries.slice(LISTED_ENTRIES);
}

/** `n` with its noun, singular for one. */
function count(n: number, singular: string, plural = `${singular}s`): string {
    return `${n} ${n === 1 ? singular : plural}`;
}

/** `a`, `a and b`, `a, b and c`. */
function joinParts(parts: readonly string[]): string {
    if(parts.length <= 1) {
        // Stryker disable next-line StringLiteral: equivalent — join never uses its separator for no part or one
        return parts.join('');
    }
    return `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`;
}

/** An ordinal for a run of the dry run: the first, second or third launch of the tests. */
export type RunOrdinal = 'first' | 'second' | 'third';

/**
 * The advice the messages that name a remedy add when Stryker's `incremental`
 * option is set: a changed import list does not make Stryker run again the
 * mutants that only execute while a file loads, so their saved results stay.
 */
export const INCREMENTAL_ADVICE = ' Results saved before the change are reused: run once with --force over the whole mutate scope, not only the files named here.';

/** {@link INCREMENTAL_ADVICE} when `incremental`, else nothing. */
function incrementalAdvice(incremental: boolean): string {
    return incremental ? INCREMENTAL_ADVICE : '';
}

/**
 * {@link INCREMENTAL_ADVICE} for the mutants of files handed to a worker or a child process,
 * which M1 adds when Stryker's `incremental` option is set: Stryker reuses the result an
 * earlier run saved for them (NoCoverage from a version that did not credit them, or
 * Survived) unless it sees a change in the mutant or in a test it records as covering it
 * (for those credited to every test, with ignoreStatic, every test that ran; without it, none).
 */
export const HANDED_INCREMENTAL_ADVICE = ' Results for these files that an earlier run saved are reused: run once with --force after upgrading, and again whenever the tests that drive the worker or the child change.';

/** The last sentence of M1 (a project whose tests hand no file to a worker or a child process, as far as the runner read). */
const UNSEEN_LOAD_ADVICE = 'If the tests do load one of those in a way the runner cannot see (through a package, a worker or a child process), add it to bun.alwaysImport.';
/**
 * The sentence after M1's bun.alwaysImport advice when the message concerns hand-offs: importing a file in the test
 * process does not cover what runs in a worker or a child, so that advice is for a package's loads only.
 */
const WORKER_CHILD_ADVICE = 'A file that only a worker or a child process runs is not covered by that: it needs the call that starts it written in a form '
  + 'the runner reads (the file\'s path written out in the call), or coverageAnalysis: \'off\'.';
/** The end of M1 when it names some of the files as handed to a worker or a child process: the advice is for the others only. */
const UNSEEN_LOAD_ADVICE_OTHERS = `If the tests do load one of the others in a way the runner cannot see (through a package), add it to bun.alwaysImport. ${WORKER_CHILD_ADVICE}`;
const PACKAGE_LOAD_ADVICE = 'If the tests do load one of those in a way the runner cannot see (through a package), add it to bun.alwaysImport.';
/**
 * The end of M1 when no file handed to a worker or a child process was read: the scan was not started, or it was and did
 * not get to them ({@link handOffProblemMessage} then says what that means for a file only a worker or a child runs).
 */
const UNSEEN_LOAD_ADVICES_UNREAD = { notStarted: `${PACKAGE_LOAD_ADVICE} ${WORKER_CHILD_ADVICE}`, failed: PACKAGE_LOAD_ADVICE } as const;
/** The end of M-scan when the scan did not run or gave no usable answer. */
const HAND_OFFS_UNREAD = 'Files handed to a worker or a child process are not read.';

/**
 * The files of E not imported that the tests hand to a worker or a child process (H) and that hold a mutant id,
 * project-relative and in E's order, by how publication credits their mutants (see handedCredits).
 */
export interface HandedSummary {
    /** Those credited to the tests of the test files that start them alone. */
    readonly started:   readonly string[]
    /** How many test files start those, all of them together. */
    readonly testFiles: number
    /** Those credited to every test (reported as static, and, with ignoreStatic, to each test as well, so that it runs every test too). */
    readonly every:     readonly string[]
}

/** What M1 needs to know about the list the published run imports. */
export interface ImportListSummary {
    /** How many files `mutate` matched (E). */
    readonly matched:         number
    /** The files of E not imported, project-relative, in E's order. */
    readonly left:            readonly string[]
    /** Those of `left` that the tests hand to a worker or a child process, by how their mutants are credited; none when absent. */
    readonly handed?:         HandedSummary
    /**
     * Why no file handed to a worker or a child process was read, when none was: the import scan was not started, or it
     * was and did not get to them (their mutants are then covered by every test, see {@link handOffProblemMessage}).
     */
    readonly handOffsUnread?: 'notStarted' | 'failed'
    readonly incremental:     boolean
}

/**
 * M-unread (warn): the import scan started, but a limit or a failure (`problem`) kept it from
 * reading which files the tests hand to a worker or a child process, so the mutants of the
 * files no test was seen to load are covered by every test, not by none.
 *
 * @param files - Those files that hold a mutant, project-relative (`credited`), how many files `mutate` matched (E), and
 * whether the mutants were too many to credit to each test (`overLimit`): another warning then says what Stryker does with them
 */
export function handOffProblemMessage(problem: string, files: { readonly credited: readonly string[], readonly matched: number, readonly overLimit: boolean }, incremental: boolean): string {
    const { credited, matched, overLimit } = files;
    const head = `The import scan could not fully read which mutated files the tests run in a worker or a child process: ${escapeControlCharacters(problem)}.`;
    const one = credited.length === 1;
    const cost = overLimit ? '' : ': Stryker runs the whole suite for each, also in a file that no test runs';
    const every = credited.length === 0
        ? ''
        : ` No test was seen to load ${credited.length} of the ${matched} files matched by mutate (${listText(credited)}), and a worker or a child process may run ${one ? 'it' : 'them'}, `
          + `so ${one ? 'its' : 'their'} mutants are reported as covered by every test${cost}.${incremental ? HANDED_INCREMENTAL_ADVICE : ''}`;
    return `${head}${every} A mutant of a file that the tests load, and that a worker or a child process runs too, may be reported as NoCoverage or Survived although a test would kill it. `
      + 'If the machine was busy, run again when it is not; if this recurs, please report it at https://github.com/hughescr/stryker-bun-runner/issues.';
}

/** "the tests in N test file(s) that start it/them". */
function startersText(testFiles: number, one: boolean): string {
    return `the tests in ${count(testFiles, 'test file')} that start ${one ? 'it' : 'them'}`;
}

/**
 * M1's sentence on the files not imported that the tests hand to a worker or a child
 * process: those whose mutants are reported as covered by the tests that start them (in
 * how many test files), and those whose mutants are reported as covered by every test
 * (Stryker then runs every test against them, with ignoreStatic too: publication then credits
 * each test with them as well as `static`, up to a bound past which it warns), with {@link HANDED_INCREMENTAL_ADVICE} when
 * `incremental`; empty without any.
 */
function handedText(handed: HandedSummary, incremental: boolean): string {
    const { started, every, testFiles } = handed;
    const total = started.length + every.length;
    if(total === 0) {
        return '';
    }
    const advice = incremental ? HANDED_INCREMENTAL_ADVICE : '';
    const head = ` The tests hand ${total} of them to a worker or a child process`;
    if(started.length > 0 && every.length > 0) {
        return `${head}: the mutants of ${started.length} (${listText(started)}) are reported as covered by ${startersText(testFiles, started.length === 1)}, `
          + `and those of ${every.length} (${listText(every)}) as covered by every test.${advice}`;
    }
    const one = total === 1;
    const by = every.length === 0 ? startersText(testFiles, one) : 'every test';
    return `${head} (${listText(every.length === 0 ? started : every)}), so ${one ? 'its' : 'their'} mutants are reported as covered by ${by}.${advice}`;
}

/** The end of M1: the files not imported, those of them the tests hand to a worker or a child process, and the advice for the rest. */
function leftOutText(summary: ImportListSummary, imported: number): string {
    const verb = imported === 0 ? 'It does not import any of them itself' : `It does not import the other ${summary.left.length} itself`;
    const handed = summary.handed ?? { started: [], testFiles: 0, every: [] };
    const named = handed.started.length + handed.every.length;
    // No advice for a file M1 has just named as handed: importing it in the test process is what must not happen.
    // With H empty and unread, bun.alwaysImport is no remedy for a file only a worker or a child runs.
    const unseen = summary.handOffsUnread === undefined ? UNSEEN_LOAD_ADVICE : UNSEEN_LOAD_ADVICES_UNREAD[summary.handOffsUnread];
    const others = named === 0 ? ` ${unseen}` : ` ${UNSEEN_LOAD_ADVICE_OTHERS}`;
    const advice = named === summary.left.length ? '' : others;
    return `${verb}: ${listText(summary.left)}.${handedText(handed, summary.incremental)}${advice}${incrementalAdvice(summary.incremental)}`;
}

/**
 * M1 for the one-run path (info): how many files of E the runner imports first,
 * counted by why (the test files or preloads import them statically, reach them
 * only through a literal `import()` or `require()`, or `bun.alwaysImport` alone
 * keeps them), and the files it does not import itself.
 */
export function importListOneRunMessage(summary: ImportListSummary, sources: { readonly statically: number, readonly named: number, readonly always: number }): string {
    const imported = sources.statically + sources.named + sources.always;
    const parts: string[] = [];
    if(sources.statically > 0) {
        parts.push(`${sources.statically} that the test files or preloads import statically`);
    }
    if(sources.named > 0) {
        parts.push(`${sources.named} that they reach only through a literal import() or require()`);
    }
    if(sources.always > 0) {
        parts.push(`${sources.always} kept by bun.alwaysImport`);
    }
    const head = imported === 0
        ? `Dry run: of the ${summary.matched} files matched by mutate, the runner imports none before the tests.`
        : `Dry run: of the ${summary.matched} files matched by mutate, the runner imports ${imported} before the tests: ${joinParts(parts)}.`;
    return `${head} ${leftOutText(summary, imported)}`;
}

/**
 * M1 for the two-run path (info): how many files of E the published run imports
 * first, those a plain run of the tests was seen to load and those
 * `bun.alwaysImport` keeps, and the files it does not import itself.
 *
 * @param published - Which run publishes (the second, or the third after a discarded attempt)
 * @param discovery - Which run observed the loads
 */
export function importListTwoRunMessage(summary: ImportListSummary, sources: { readonly observed: number, readonly always: number }, published: RunOrdinal, discovery: RunOrdinal): string {
    const imported = sources.observed + sources.always;
    const observed = sources.always === 0 ? `the ${sources.observed}` : `${sources.observed}`;
    const parts = [`${observed} that a ${discovery} run of the tests was seen to load`];
    if(sources.always > 0) {
        parts.push(`${sources.always} kept by bun.alwaysImport`);
    }
    const head = imported === 0
        ? `Dry run: of the ${summary.matched} files matched by mutate, the runner imports none before the tests of the ${published} run.`
        : `Dry run: of the ${summary.matched} files matched by mutate, the runner imports ${imported} before the tests of the ${published} run: ${joinParts(parts)}.`;
    return `${head} ${leftOutText(summary, imported)}`;
}

/** What the import scan found, for M-scan. */
export interface ScanSummary {
    readonly answer:       string
    readonly wallMs:       number
    readonly scannedFiles: number
    readonly matched:      number
    readonly statically:   readonly string[]
    readonly named:        readonly string[]
    readonly handed:       readonly string[]
    readonly always:       readonly string[]
    readonly reasons:      readonly string[]
    readonly notes:        readonly string[]
    /** What the runner does next. */
    readonly next:         'full' | 'static' | 'dynamic'
}

/** What the runner does after the scan, in M-scan's words. */
const SCAN_NEXT: Readonly<Record<ScanSummary['next'], string>> = {
    full:     'One run of the tests, with every file matched by mutate imported first.',
    'static': 'One run of the tests, with those files imported first and the rest watched.',
    dynamic:  'A plain run of the tests is observed first, then the run that publishes results.',
};

/** The start of each note of the scan's hand-off work ("hand-offs read in …", "hand-offs not read: …"). */
const HAND_OFF_NOTE = 'hand-offs ';

/**
 * M-scan (debug): the scan's answer, its sets (in full: the message is a debug one) and its reasons and notes, with their
 * control characters escaped. The files handed to a worker or a child process are a set of their own only when there are
 * some, or a note of the hand-off work: a project without hand-offs gets the line of earlier versions.
 */
export function scanMessage(scan: ScanSummary): string {
    const handed = scan.handed.length > 0 || scan.notes.some(note => note.startsWith(HAND_OFF_NOTE))
        ? `${scan.handed.length} handed to a worker or a child process [${scan.handed.join(', ')}], `
        : '';
    const sets = `${scan.statically.length} imported statically [${scan.statically.join(', ')}], ${scan.named.length} named in import() or require() [${scan.named.join(', ')}], `
      + `${handed}${scan.always.length} kept by bun.alwaysImport [${scan.always.join(', ')}]`;
    const reasons = scan.reasons.length === 0 ? '' : `; reasons: ${escapeControlCharacters(scan.reasons.join('; '))}`;
    const notes = scan.notes.length === 0 ? '' : `; notes: ${escapeControlCharacters(scan.notes.join('; '))}`;
    return `Import scan: ${scan.answer} in ${Math.round(scan.wallMs)} ms over ${scan.scannedFiles} files; of the ${scan.matched} files matched by mutate, ${sets}${reasons}${notes}. ${SCAN_NEXT[scan.next]}`;
}

/**
 * M-scan when the runner did not start the scan, or could not use its answer: the reason, with its control characters
 * escaped (at debug for the first, info for the second), and that no file handed to a worker or a child process is read.
 */
export function scanUnusableMessage(reason: string, started: boolean): string {
    const what = started ? 'The import scan gave no usable answer' : 'The import scan was not started';
    return `${what}: ${escapeControlCharacters(reason)}. ${SCAN_NEXT.dynamic} ${HAND_OFFS_UNREAD}`;
}

/** The common end of M-miss: what the runner does next, not how it will end. */
const MISS_DISCARDED = 'The run is discarded, and the dry run starts again with a plain run of the tests that observes what they load; if that run is accepted, the runner attempts a third run to publish the results.';

/**
 * M-miss (warn): files of E outside the one run's list loaded during it, or test
 * files ran that the scan did not read, so the run is discarded.
 *
 * @param files - The candidates seen, project-relative
 * @param testFiles - The unscanned test files, project-relative
 */
export function missMessage(files: readonly string[], testFiles: readonly string[], incremental: boolean): string {
    const sentences: string[] = [];
    if(files.length === 1) {
        sentences.push(`${files[0]} was loaded during the dry run, but the scan of the test files' imports found no route to it.`);
    } else if(files.length > 0) {
        sentences.push(`${files.length} files matched by mutate were loaded during the dry run, but the scan of the test files' imports found no route to them: ${listText(files)}.`);
    }
    if(testFiles.length === 1) {
        sentences.push(`${testFiles[0]} ran tests but was not among the test files the runner scanned.`);
    } else if(testFiles.length > 0) {
        sentences.push(`${testFiles.length} test files ran tests but were not among the test files the runner scanned: ${listText(testFiles)}.`);
    }
    sentences.push(MISS_DISCARDED);
    if(files.length > 0) {
        const which = files.length === 1 ? 'the file' : 'those files';
        sentences.push(`To avoid that, add ${which} to bun.alwaysImport or set bun.importDiscovery to 'run'.${incrementalAdvice(incremental)}`);
    } else {
        sentences.push(`To avoid that, set bun.importDiscovery to 'run'.${incrementalAdvice(incremental)}`);
    }
    return sentences.join(' ');
}

/**
 * M-named (warn): the first run, with the files the test files or preloads reach
 * only through a literal `import()` or `require()` (a named file, or a static
 * dependency of one) imported first, failed; a plain run then passed. It lists
 * those files the plain run did not load as the likely cause, without saying
 * which import broke the run, and which of them the runner still imports because
 * `bun.alwaysImport` keeps them.
 *
 * @param namedCount - How many such files the first run imported
 * @param notLoaded - Those files the plain run did not load, project-relative
 * @param kept - Those of `notLoaded` that bun.alwaysImport keeps, project-relative
 */
export function namedMessage(namedCount: number, notLoaded: readonly string[], kept: readonly string[], incremental: boolean): string {
    const head = `The first run of the dry run failed while the runner imported first, among others, ${count(namedCount, 'file')} that test files or preloads reach only through a literal import() or require().`;
    if(notLoaded.length === 0) {
        return `${head} A plain run of the tests then passed, loading every one of them, so importing them is not shown to be the cause. This took three runs.`;
    }
    let imports = notLoaded.length === 1 ? 'The runner no longer imports it.' : 'The runner no longer imports them.';
    if(kept.length === notLoaded.length) {
        imports = `bun.alwaysImport keeps ${notLoaded.length === 1 ? 'it' : 'them'}, so the runner still imports ${notLoaded.length === 1 ? 'it' : 'them'} first.`;
    } else if(kept.length > 0) {
        imports = `The runner no longer imports them, except ${kept.length} that bun.alwaysImport keeps: ${listText(kept)}.`;
    }
    return `${head} A plain run of the tests then passed without loading ${notLoaded.length} of them, the likely cause: ${listText(notLoaded)}. ${imports} `
      + `This took three runs; remove the import() or require() that never runs, or set bun.importDiscovery to 'run'.${incrementalAdvice(incremental)}`;
}

/**
 * M-P1 (Error): the plain run of the tests did not complete cleanly, so the run
 * that would publish results was not made. The runner adds bun's own output.
 *
 * @param discovery - Which run of the dry run the plain run was
 * @param reasons - Every reason it was rejected (see acceptDiscovery)
 */
export function discoveryFailedMessage(discovery: RunOrdinal, reasons: readonly string[]): string {
    const next: RunOrdinal = discovery === 'first' ? 'second' : 'third';
    return `stryker-bun-runner: the ${discovery} run of the dry run (a plain run of the tests, with no mutated file imported first) did not complete cleanly: ${reasons.join('; ')}. The ${next} run was not made.`;
}

/** M-P1's variant after a failed first run with named files (step 3c): the first run's own result is returned. */
export function discoveryAfterFailedRunMessage(reasons: readonly string[]): string {
    return 'The second run of the dry run (a plain run of the tests, with no mutated file imported first, made because the first run failed) '
      + `did not complete cleanly either: ${reasons.join('; ')}. The first run's result is returned.`;
}

/**
 * M-P2 (error, beside the published run's own result): the run that imports what
 * the tests load first failed although the plain run passed.
 *
 * @param imported - L, project-relative
 * @param observed - How many files of L the plain run loaded; the rest bun.alwaysImport alone keeps
 * @param failures - The imports that threw, as `file: error`
 */
export function publishedFailedMessage(published: RunOrdinal, discovery: RunOrdinal, imported: readonly string[], observed: number, failures: readonly string[]): string {
    if(imported.length === 0) {
        return `The ${published} run of the dry run failed although the ${discovery}, a plain run of the same tests, passed. `
          + 'It imported no mutated file first, so the difference is not an import: a test that does not pass on every run can do this.';
    }
    const always = imported.length - observed;
    const which = always === 0
        ? `the ${count(observed, 'mutated file')} the plain run loaded`
        : `${count(observed, 'mutated file')} the plain run loaded and ${count(always, 'file')} kept by bun.alwaysImport`;
    const threw = failures.length === 0 ? '' : ` Imports that threw: ${listText(failures)}.`;
    return `The ${published} run of the dry run failed although the ${discovery}, a plain run of the same tests, passed. `
      + `The ${published} run imports ${which} before the tests, so that their module-level code is not credited to whichever test loads them first; `
      + `one of those imports probably broke the tests: ${listText(imported)}.${threw} Make that file importable before the tests, or remove it from mutate.`;
}

/**
 * M-G3a (warn): files outside L the plain run did not load were loaded before the
 * tests of the run that publishes, while the runner imported L first. It names
 * what can cause that, not which did: a file of L (one bun.alwaysImport alone keeps
 * included), or a preload.
 */
export function loadedByListMessage(files: readonly string[]): string {
    const cause = '(a file imported first, including one only bun.alwaysImport keeps, or a preload can cause this)';
    if(files.length === 1) {
        return `${files[0]} was not loaded in the plain run of the tests, but in the run that publishes it was loaded before the tests, while the runner imported its list first ${cause}. `
          + 'It ran before the tests, as in earlier versions.';
    }
    return `${listText(files)} were not loaded in the plain run of the tests, but in the run that publishes they were loaded before the tests, while the runner imported its list first ${cause}. `
      + 'They ran before the tests, as in earlier versions.';
}

/**
 * A file loaded late in the published run, and what the sensor that saw it can
 * say about where: the instrumentation header fires as the file is evaluated,
 * inside a test (its name) or outside any (null); the module-cache lookup that
 * sees a file without a header only runs at fixed points, so it cannot tell.
 */
export interface LateLoad {
    readonly file:   string
    readonly test:   string | null
    readonly sensor: 'header' | 'cache'
}

/** Where a late load happened, in M-G3b's words; the test's title is always quoted, with its quotes and control characters escaped. */
function lateWhere(load: LateLoad): string {
    if(load.test !== null) {
        return `inside test ${quoted(load.test)}`;
    }
    return load.sensor === 'header' ? 'after the imports, outside a test' : 'after the imports';
}

/** The entries of M-G3b's list, each file with where it loaded: what the message lists, and what the runner logs at debug of the rest ({@link listOverflow}). */
export function lateLoadEntries(loads: readonly LateLoad[]): string[] {
    return loads.map(load => `${load.file} (${lateWhere(load)})`);
}

/** M-G3b (Error): files the plain run did not load were loaded after the import loop of the published run. */
export function lateLoadMessage(loads: readonly LateLoad[], published: RunOrdinal, discovery: RunOrdinal, incremental: boolean): string {
    if(loads.length === 1) {
        return `stryker-bun-runner: ${loads[0].file} was loaded during the ${published} run of the dry run (${lateWhere(loads[0])}) but not during the ${discovery}, `
          + `so the runner had not imported it before the tests. Add it to bun.alwaysImport. No mutant was scored.${incrementalAdvice(incremental)}`;
    }
    const listed = listText(lateLoadEntries(loads));
    return `stryker-bun-runner: ${loads.length} files matched by mutate were loaded during the ${published} run of the dry run but not during the ${discovery}, `
      + `so the runner had not imported them before the tests: ${listed}. Add them to bun.alwaysImport. No mutant was scored.${incrementalAdvice(incremental)}`;
}

/** M-eager (warn): an import of the eager loop threw, and the run went on, as earlier versions' did. The error is shown as {@link displayError} shows it. */
export function eagerFailureMessage(file: string, error: string): string {
    return `Importing ${file} before the tests failed: ${displayError(error)}. The dry run continued, as earlier versions did without saying so. A test that loads this file afterwards gets the same error.`;
}

/** What M-lost reports. */
export interface LostReport {
    /** The lost mutant ids, in discovery's order. */
    readonly ids:         readonly string[]
    /** The files those mutants are in, project-relative; empty when they could not be told. */
    readonly files:       readonly string[]
    /** How many files the published run imported first (L). */
    readonly imported:    number
    /** How many of them only bun.alwaysImport kept (the plain run did not load them). */
    readonly always:      number
    /** The files of E left out of L, project-relative. */
    readonly leftOut:     readonly string[]
    readonly published:   RunOrdinal
    readonly incremental: boolean
}

/** What M-lost says the published run imported first: the files the tests load, and apart from them those only bun.alwaysImport kept. */
function lostImportedText(report: LostReport): string {
    if(report.always === 0) {
        return `the ${count(report.imported, 'file')} the tests load ${report.imported === 1 ? 'was' : 'were'}`;
    }
    return `${count(report.imported - report.always, 'file')} the tests load and ${count(report.always, 'file')} kept by bun.alwaysImport were`;
}

/** M-lost (Error): mutants the plain run reached and the published run did not. */
export function lostMessage(report: LostReport): string {
    const where = report.files.length === 0 ? '' : ` in ${listText(report.files)}`;
    const verb = report.ids.length === 1 ? 'was' : 'were';
    return `stryker-bun-runner: ${count(report.ids.length, 'mutant')}${where} (ids ${listText(report.ids)}) ${verb} reached when the tests ran on their own, `
      + `and not reached when ${lostImportedText(report)} imported first, in the ${report.published} run. `
      + `${count(report.leftOut.length, 'file')} matched by mutate ${report.leftOut.length === 1 ? 'was' : 'were'} left out of that import because the run of the tests on their own did not load ${report.leftOut.length === 1 ? 'it' : 'them'}: ${listText(report.leftOut)}. `
      + 'Either module-level code depends on one of the files left out (add it to bun.alwaysImport), or the tests do not execute the same code on every run '
      + '(a random order without a seed can do this). bun.alwaysImport: \'all\' imports every mutated file first, in one run, as earlier versions did. '
      + `No mutant was scored.${incrementalAdvice(report.incremental)}`;
}

/** M-refuse (Error): the load sensors cannot be trusted. */
export function refuseMessage(problems: readonly string[], incremental: boolean): string {
    return `stryker-bun-runner: cannot tell which mutated files the tests load: ${problems.join('; ')}. `
      + `Set bun.alwaysImport to 'all' to import every mutated file first, as earlier versions did. No mutant was scored.${incrementalAdvice(incremental)}`;
}

/**
 * M-publish (Error): the dry run left files out of its import list, and the files its
 * mutant runs need to watch them (the watch list, the registry that names it) could
 * not be written.
 *
 * @param file - The file that could not be written; shown with its control characters escaped
 * @param cause - Why, as the error said; shown as {@link displayError} shows it
 * @param watched - How many files the mutant runs would have watched
 */
export function unpublishedCampaignMessage(file: string, cause: string, watched: number): string {
    return `stryker-bun-runner: cannot write ${escapeControlCharacters(file)} (${displayError(cause)}). The mutant runs need it to watch the ${count(watched, 'file')} matched by mutate that the dry run `
      + 'neither imported before the tests nor saw load, so the dry run stops here. No mutant was scored. '
      + 'Make the run\'s temporary directory writable, or set bun.alwaysImport to \'all\' to import every mutated file first, as earlier versions did.';
}

/**
 * M-stale (Error): a green dry run could not write its registry, and an earlier run's
 * registry is still in place, which other workers would load for this campaign.
 *
 * @param file - The file that could not be written; shown with its control characters escaped
 * @param cause - Why, as the error said; shown as {@link displayError} shows it
 * @param registry - The registry left in place; shown with its control characters escaped
 */
export function staleRegistryMessage(file: string, cause: string, registry: string): string {
    return `stryker-bun-runner: cannot write ${escapeControlCharacters(file)} (${displayError(cause)}), so ${escapeControlCharacters(registry)} still holds an earlier dry run's test names, `
      + 'test file selection, durations and coverage by test file. The mutant runs of the other workers would use them for this run, so the dry run stops here. No mutant was scored. '
      + `Make the run's temporary directory writable, or remove ${escapeControlCharacters(registry)}.`;
}

/** Seconds, to one decimal place. */
function seconds(ms: number): string {
    return (ms / 1000).toFixed(1);
}

/**
 * M-budget (warn): another run of the tests starts with less of Stryker's
 * dry-run budget left than was used.
 *
 * @param budgetMinutes - `dryRunTimeoutMinutes` as configured
 */
export function budgetMessage(usedMs: number, remainingMs: number, budgetMinutes: number, suggestedMinutes: number): string {
    return `The dry run has used ${seconds(usedMs)} s and ${seconds(remainingMs)} s remain of dryRunTimeoutMinutes (${budgetMinutes}); it now runs the tests again. `
      + `If the initial test run times out, raise dryRunTimeoutMinutes to at least ${suggestedMinutes}.`;
}

/** What M-witness reports. */
export interface WitnessReport {
    /** The watched files found loaded, project-relative. */
    readonly files:       readonly string[]
    readonly mutantId:    string
    /** The tests the mutant run selected, in words (see the runner's witness scope). */
    readonly scope:       string
    readonly incremental: boolean
}

/**
 * M-witness (Error; rejects the mutant run, then every `init` of the campaign):
 * a watched file was in bun's module cache when the active mutant first executed.
 * It states the observation (a file a test replaced with `mock.module` is in the
 * cache too, and bun gives no cheap way to tell it from a loaded one), and
 * promises only what was measured of the stop.
 */
export function witnessMessage(report: WitnessReport): string {
    const one = report.files.length === 1;
    const files = listText(report.files);
    const force = report.incremental ? ' with --force over the whole mutate scope, not only the files named here' : '';
    return `stryker-bun-runner: ${files} ${one ? 'was' : 'were'} present in bun's module cache in this mutant run (mutant ${report.mutantId}, tests: ${report.scope}) when the mutant first executed, `
      + `and the dry run neither imported ${one ? 'it' : 'them'} before the tests nor saw ${one ? 'it' : 'them'} load. `
      + 'The coverage plan for this run may be incomplete, so the run is stopped: Stryker writes no final report and no incremental file for it '
      + '(results already reported for earlier mutants, and files from earlier runs, are left as they are). '
      + `Add ${files} to bun.alwaysImport, or set bun.importDiscovery to 'run', and run again${force}; `
      + `a mock.module() of ${one ? 'that file' : 'those files'} that only some tests make has the same effect and the same remedy.`;
}
