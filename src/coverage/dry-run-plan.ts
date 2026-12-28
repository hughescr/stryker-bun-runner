/**
 * The dry run's import plan: which of the files matched by `mutate` the runner
 * imports before the tests, and the records the runner and the coverage preload
 * exchange about it.
 *
 * Terms (the same as in the design of this change):
 * - **E**, the eager list: every file matched by `mutate`, absolute, sorted, as
 *   `resolveEagerModulesFromGlobs` returns it. Its strings are used as they are
 *   everywhere; a list derived from E keeps E's own strings in E's order.
 * - **K**: the files of E kept by `bun.alwaysImport`.
 * - **L**: the list the published run imports before the tests.
 *
 * Everything here is pure and works on whole collections: the runner calls each
 * function once per dry run, never per file. The static scan that answers which
 * files the tests import runs in a separate `bun` process (see import-scan.ts and
 * import-scan-runner.ts); its input and output types are declared here so that
 * both sides share them.
 */

// picomatch ships no types: its declaration is src/types/picomatch.d.ts, named here because the
// declaration bundle (dts-bundle-generator) compiles only what src/index.ts reaches.
// eslint-disable-next-line @typescript-eslint/triple-slash-reference -- an ambient module declaration has no module to import
/// <reference path="../types/picomatch.d.ts" />
import path from 'node:path';
import picomatch from 'picomatch';
import { isPlainRecord } from '../utils/is-plain-record.js';
import { latestSightings, WATCH_LIST_PROBLEM_SENTINEL, WITNESS_SENTINEL } from './preload-logic.js';

/** The `bun.alwaysImport` option: `'all'` keeps every file of E, a list keeps the files its patterns match. */
export type AlwaysImportOption = 'all' | readonly string[];

/** The `bun.importDiscovery` option: `'scan'` lets a static scan settle the list where it can, `'run'` always observes a run first. */
export type ImportDiscoveryOption = 'scan' | 'run';

/**
 * What one `bun test` child of the dry run does, written by the runner (see
 * `writeDryRunPlan` in preload-generator.ts) and read by the coverage preload
 * before any test (`readDryRunPlan` in preload-logic.ts, which refuses any
 * other shape). The child gets the file's path in `DRY_RUN_PLAN_ENV`.
 *
 * - `publish`: the run whose results, timings and coverage are published. The
 *   preload imports `eager` (L) in order before the tests, as earlier versions
 *   imported all of E. When L is shorter than E, `candidates` lists the files of
 *   E outside L, the load sensors watch them, and the preload writes an
 *   {@link ObservationRecord} to `recordFile`. With `candidates` null and a
 *   `recordFile`, it writes the record without sensors (only the failed imports
 *   are of interest then); with both null it writes nothing.
 * - `discover`: a plain run of the tests that publishes nothing. Nothing is
 *   imported first; the sensors watch every file of E, and the preload writes a
 *   {@link DiscoveryRecord} to `recordFile`.
 *
 * Every record carries the plan's `nonce`, a value generated for the launch, so
 * that the runner never takes another launch's record for this one's. Under
 * `--isolate` bun evaluates the preload again for each test file, in the same
 * process: each evaluation merges what it saw into the record an earlier one of
 * the same launch (the same nonce) wrote, so that the record covers the launch.
 */
export interface DryRunPlan {
    readonly mode:       'publish' | 'discover'
    /** L: the files to import before the tests, in this order. Always empty in `discover`. */
    readonly eager:      readonly string[]
    /** The files of E the load sensors watch, or null for no sensors (a published run of all of E). Never null in `discover`. */
    readonly candidates: readonly string[] | null
    /** Where the preload writes its record, or null when it writes none. Never null when `candidates` is not. */
    readonly recordFile: string | null
    /** The value generated for this launch, which its record must carry; null exactly when there is no `recordFile`. */
    readonly nonce:      string | null
}

/** When a sensor first saw a candidate: by the end of the preload's import loop, or later (inside or between the tests). */
export type ObservationTime = 'by-eager-end' | 'later';

/** One candidate a load sensor saw, at its first sighting. */
export interface CandidateObservation {
    /** The candidate's E string (a file seen under its realpath is reported under every E string sharing it). */
    readonly file:    string
    readonly time:    ObservationTime
    /** The sensor that saw it first: the instrumentation header's read of `__stryker__`, or a `require.cache` lookup. */
    readonly sensor:  'header' | 'cache'
    /**
     * The coverage key of the test running at that moment (`<test file>@@test-<n>`,
     * the key the preload records per-test coverage under), or null outside any
     * test. bun does not tell a running process the name of its current test; the
     * runner maps the key to the test's name the way it maps per-test coverage.
     */
    readonly testKey: string | null
}

/** An import of the preload's eager loop that threw: the loop goes on, as earlier versions' did. */
export interface EagerImportFailure {
    /** The E string imported. */
    readonly file:  string
    /** The error's name and message (`TypeError: x is not a function`), or its text when it is not an Error. */
    readonly error: string
}

/** What the preload of a published run writes at its end, when the plan names a `recordFile`. */
export interface ObservationRecord {
    /** The plan's nonce: a record without this launch's value belongs to another launch. */
    readonly nonce:         string
    /** True when the preload's final hook wrote it; a record without it is not evidence of anything. */
    readonly complete:      boolean
    readonly observed:      readonly CandidateObservation[]
    /** Why the sensors cannot be trusted (an unreadable header frame, a replaced accessor, a failed install, ...); empty when they can. */
    readonly problems:      readonly string[]
    /** The imports of the eager loop that threw, in the loop's order. Always empty in `discover`. */
    readonly eagerFailures: readonly EagerImportFailure[]
    /** Milliseconds the sensors' own work took in the child (0 without sensors). */
    readonly sensorMs:      number
}

/** What the preload of a discovery run writes at its end: the observation record plus what the runner accepts the run by. */
export interface DiscoveryRecord extends ObservationRecord {
    /** How many tests began (attempts included); at least bun's pass count for a run that ran to its end. */
    readonly startedTests: number
    /** Every mutant id the instrumented code recorded a hit for, inside or outside tests. */
    readonly reached:      readonly string[]
}

/** The input file of the import scan helper. Every path is absolute. */
export interface ImportScanInput {
    /** E, in E's order. */
    readonly eager:          readonly string[]
    /** The test files bun will run, the project's `[test].preload` files and the user's `--preload` files. */
    readonly roots:          readonly string[]
    /**
     * The roots that are test files and not also preloads: a file of H whose hand-offs only
     * these can reach is credited to their tests; one that another root can reach, to every
     * test (see the scan's attribution of H).
     */
    readonly tests:          readonly string[]
    /** K, as E strings. */
    readonly always:         readonly string[]
    /**
     * The files of `bun.ignoreUnreadableLaunches`: a launch the scan recognises in one of them but whose script it
     * cannot read starts no file of H. Absent when the option is not set.
     */
    readonly ignoredFiles?:  readonly string[]
    /** The project's applicable tsconfig, or null when it has none. */
    readonly tsconfig:       string | null
    /** The project directory: a file whose real path is inside it and has no `node_modules` segment below it is project code. */
    readonly projectDir:     string
    /** What reading H may cost; the helper's own defaults (HAND_OFF_BUDGET in import-scan.ts) when absent. */
    readonly handOffBudget?: HandOffBudget
}

/**
 * The budget of the import scan's hand-off work (H), kept apart from the scan's answer: over
 * any of its limits, or on any error, H is discarded (empty, with a note) and the answer, its
 * sets, its reasons and its statistics are what they are without it.
 */
export interface HandOffBudget {
    /** Wall time in milliseconds of all the hand-off work: reading hand-offs in the files the answer reads, the walk over H's closure, and reading the mutant ids of H's files. */
    readonly wallMs: number
    /** How many files the walk over H's closure may visit. */
    readonly files:  number
    /** How many mutant ids H's files may hold in all. */
    readonly ids:    number
}

/** A file of H, and the ids of the mutants its instrumented code holds (read from its tokens by the helper; see instrumentedMutantIds in import-scan.ts). */
export interface HandedFile {
    /** An E string. */
    readonly file:       string
    /** Each id once, in the order of the file's first call of it. */
    readonly ids:        readonly string[]
    /**
     * The test files (strings of the input's `tests`, in its order) that can start a
     * hand-off leading to the file: a test file whose own code, or code it can load, holds
     * such a hand-off. Absent when the scan could not tell which test files can, or none is
     * known and a root that is not a test file (a preload) can reach such a hand-off: every
     * test may then start one.
     */
    readonly launchers?: readonly string[]
    /** Beside {@link launchers} only: a root that is not a test file can reach such a hand-off too, so every test may start one as well. */
    readonly every?:     true
    /**
     * Set by the runner, never by the scan: H could not be read, and no test was seen to load this file, so a worker or
     * a child may run it for all the runner knows. It has no {@link launchers}: every test is credited with it.
     */
    readonly unread?:    true
}

/**
 * What the import scan answers (printed as JSON by the helper).
 * - `full`: M0, B and K together cover E; nothing would be left out.
 * - `static`: something is left out and no reason was found why project code could load it.
 * - `dynamic`: a reason was found (`reasons`), so the list has to be observed by a run.
 */
export type ImportScanAnswer = 'full' | 'static' | 'dynamic';

/** The import scan's result. Lists of files are E strings in E's order. */
export interface ImportScanResult {
    readonly answer:          ImportScanAnswer
    /** M0: files of E in the static import closure of the roots. */
    readonly mandatory:       readonly string[]
    /** B: files of E reached only through a string-literal `import()` or `require()` written in a root file (and what those import statically). */
    readonly named:           readonly string[]
    /**
     * H: files of E that a root, or project code the roots reach, hands to a worker or a
     * child process by a literal path, and what those import statically or load with a
     * literal `require()` or `import()`, each with its mutant ids and the test files that
     * can start it, in E's order. It changes neither the answer nor the list: at
     * publication, the mutants of a file of H are credited to the tests of those test
     * files, or to every test (see handedCredits). Empty when the hand-off work went over
     * its budget or failed ({@link handOffProblem} and a note say why).
     */
    readonly handed:          readonly HandedFile[]
    /** Why the hand-off work was cut short or failed before all of H was found, so that a file's absence from {@link handed} says nothing; absent when H was read. */
    readonly handOffProblem?: string
    /** Why the answer is `dynamic`: the first decisive reason. Empty otherwise. */
    readonly reasons:         readonly string[]
    /** Facts worth logging at debug that do not change the answer. */
    readonly notes:           readonly string[]
    /** How many files the scan read for its answer (the hand-off work's own files not counted). */
    readonly scannedFiles:    number
    /** Time spent inside the helper on the answer, in milliseconds (the hand-off work not counted; the parent measures the whole launch itself). */
    readonly elapsedMs:       number
}

/** Why the dry run needs neither a scan nor a shortened list: E is empty, or K covers E. */
export type LegacyReason = 'empty' | 'always-covers';

/** The files of L by the reason each is there, each list in E's order and disjoint from the ones before it. */
export interface ListSources {
    /** Imported statically by the roots (M0). */
    readonly statically: readonly string[]
    /** Named by a root in a literal `import()` or `require()` (B), and not in M0. */
    readonly named:      readonly string[]
    /** Kept by `bun.alwaysImport` (K) alone. */
    readonly always:     readonly string[]
}

/** Today's dry run, unchanged and without a scan (see {@link legacyReason}). */
export interface LegacyDecision {
    readonly kind:   'legacy'
    readonly reason: LegacyReason
}

/** One run with `list` imported first: all of E without sensors (`full`), or a shortened list with sensors (`static`). */
export interface ListDecision {
    readonly kind:    'full' | 'static'
    /** L, in E's order. */
    readonly list:    readonly string[]
    readonly sources: ListSources
}

/** A discovery run first. `cause` says whether the scan found a reason or `bun.importDiscovery: 'run'` asked for it. */
export interface DynamicDecision {
    readonly kind:    'dynamic'
    readonly cause:   'scan' | 'importDiscovery'
    readonly reasons: readonly string[]
    /** What the scan established all the same (for the messages); the list comes from the discovery run. */
    readonly sources: ListSources
}

/** How the runner proceeds after the scan. */
export type ScanDecision = LegacyDecision | ListDecision | DynamicDecision;

/** The files of E that `bun.alwaysImport` keeps, and the patterns that matched none of them. */
export interface AlwaysSelection {
    /** K, in E's order. */
    readonly files:     readonly string[]
    /** The patterns that matched no file of E, in the option's order: the runner warns about them. */
    readonly unmatched: readonly string[]
}

/**
 * Select K: the files of E kept by `bun.alwaysImport`.
 *
 * `'all'` keeps every file. A pattern list is matched against the
 * project-relative, `/`-separated path of each file of E, with dot segments
 * matched like any other (`.config/x.ts`); nothing is globbed again, so a pattern
 * can only keep a file that `mutate` already matched. A file is kept when any
 * pattern matches it.
 *
 * @param eagerList - E
 * @param option - The option's value; undefined when it is not set
 * @param projectDir - The directory the relative paths are taken from
 */
export function selectAlways(eagerList: readonly string[], option: AlwaysImportOption | undefined, projectDir: string): AlwaysSelection {
    if(option === 'all') {
        return { files: [...eagerList], unmatched: [] };
    }
    const patterns = option ?? [];
    const relative = eagerList.map(file => path.relative(projectDir, file).split(path.sep).join('/'));
    const matched = new Set<string>();
    const unmatched: string[] = [];
    for(const pattern of patterns) {
        const matches = picomatch(pattern, { dot: true });
        const hits = eagerList.filter((_file, index) => matches(relative[index]));
        if(hits.length === 0) {
            unmatched.push(pattern);
        }
        for(const file of hits) {
            matched.add(file);
        }
    }
    return { files: eagerList.filter(file => matched.has(file)), unmatched };
}

/**
 * The files of E that are in any of `sets`, as E's own strings in E's order.
 * Every list the preload imports is built this way, so its order is always E's.
 */
export function selectList(eagerList: readonly string[], sets: readonly ReadonlySet<string>[]): string[] {
    return eagerList.filter(file => sets.some(set => set.has(file)));
}

/**
 * Whether the dry run is today's, with no scan at all: E is empty, or K covers
 * E (`bun.alwaysImport: 'all'`, or patterns that keep every file). The runner
 * checks this before it starts the scan helper.
 *
 * @returns the reason, or null when the scan is needed
 */
export function legacyReason(eagerList: readonly string[], always: readonly string[]): LegacyReason | null {
    if(eagerList.length === 0) {
        return 'empty';
    }
    const kept = new Set(always);
    return eagerList.every(file => kept.has(file)) ? 'always-covers' : null;
}

/**
 * Decide the dry run's shape from the scan's result.
 *
 * In order: {@link legacyReason}; `full` when M0, B and K cover E (whatever the
 * scan's reasons, and also under `importDiscovery: 'run'`: with nothing left out
 * there is nothing to discover); `dynamic` when the scan answered anything but
 * `static` or gave a reason; `dynamic` under `importDiscovery: 'run'`; otherwise
 * `static` with L = E filtered to M0, B and K.
 *
 * The coverage is computed here from the scan's sets, not taken from its answer,
 * so a helper that answered `full` without the sets to show it gets `dynamic`.
 *
 * @param importDiscovery - The option's value; undefined is its default, `'scan'`
 */
export function decideFromScan(
    scan: ImportScanResult,
    eagerList: readonly string[],
    always: readonly string[],
    importDiscovery: ImportDiscoveryOption | undefined
): ScanDecision {
    const legacy = legacyReason(eagerList, always);
    if(legacy !== null) {
        return { kind: 'legacy', reason: legacy };
    }
    const mandatory = new Set(scan.mandatory);
    const named = new Set(scan.named);
    const kept = new Set(always);
    const sources: ListSources = {
        statically: eagerList.filter(file => mandatory.has(file)),
        named:      eagerList.filter(file => named.has(file) && !mandatory.has(file)),
        always:     eagerList.filter(file => kept.has(file) && !mandatory.has(file) && !named.has(file)),
    };
    const list = selectList(eagerList, [mandatory, named, kept]);
    if(list.length === eagerList.length) {
        return { kind: 'full', list, sources };
    }
    if(scan.answer !== 'static' || scan.reasons.length > 0) {
        const reasons = scan.reasons.length > 0 ? scan.reasons : [`the scan answered ${scan.answer} without a reason`];
        return { kind: 'dynamic', cause: 'scan', reasons, sources };
    }
    if(importDiscovery === 'run') {
        return { kind: 'dynamic', cause: 'importDiscovery', reasons: ['bun.importDiscovery is \'run\''], sources };
    }
    return { kind: 'static', list, sources };
}

/**
 * The plan of a published run that imports `list` (L) before the tests. When L
 * is shorter than E, the files of E outside it are the sensors' candidates and
 * the preload writes its {@link ObservationRecord} to `recordFile`. When L is all
 * of E, the plan is earlier versions' run with no sensors; the preload still
 * writes a record (without observations) when L is not empty, so that the
 * runner can report the imports that threw. An empty L asks for no record. A
 * plan that asks for a record carries `nonce`, which the record must carry back.
 */
export function publishPlan(eagerList: readonly string[], list: readonly string[], recordFile: string, nonce: string): DryRunPlan {
    const imported = new Set(list);
    const candidates = eagerList.filter(file => !imported.has(file));
    if(candidates.length === 0) {
        return list.length === 0
            ? { mode: 'publish', eager: [], candidates: null, recordFile: null, nonce: null }
            : { mode: 'publish', eager: [...list], candidates: null, recordFile, nonce };
    }
    return { mode: 'publish', eager: [...list], candidates, recordFile, nonce };
}

/** The plan of a discovery run: nothing imported first, every file of E watched, the record signed with `nonce`. */
export function discoveryPlan(eagerList: readonly string[], recordFile: string, nonce: string): DryRunPlan {
    return { mode: 'discover', eager: [], candidates: [...eagerList], recordFile, nonce };
}

/** Candidates seen outside L, split by when they were seen. Each list keeps the order of the observations. */
export interface OutsideCandidates {
    /** Seen only by the end of the import loop: a file of L imported it. */
    readonly byEagerEnd: readonly CandidateObservation[]
    /** First seen later, in at least one evaluation of the preload: inside a test, or between tests. */
    readonly later:      readonly CandidateObservation[]
}

/**
 * Classify the candidates a published run's sensors saw outside L.
 *
 * A file observed more than once (once per evaluation of the preload under
 * `--isolate`) counts once, at its latest time ({@link latestSightings}: `later`
 * wins over `by-eager-end`, whatever the order of the observations), so a late
 * load in any evaluation stays late; the observation kept is the first one at
 * that time. Files of L are left out.
 */
export function outsideCandidates(observations: readonly CandidateObservation[], list: readonly string[]): OutsideCandidates {
    const imported = new Set(list);
    const kept = latestSightings(observations.filter(observation => !imported.has(observation.file)));
    return {
        byEagerEnd: kept.filter(observation => observation.time === 'by-eager-end'),
        later:      kept.filter(observation => observation.time === 'later'),
    };
}

/** The raw coverage of a published run: hit counts outside tests and per test. */
export interface RawCoverage {
    readonly 'static': Readonly<Record<string, number>>
    readonly perTest:  Readonly<Record<string, Readonly<Record<string, number>>>>
}

/**
 * Mutant ids that discovery reached and the published run did not (rule 3.3:
 * the dry run is then an Error). A hit is a count above zero, outside a test or
 * in any test. Each id is reported once, in the order discovery listed it.
 */
export function lostIds(reachedInDiscovery: readonly string[], rawCoverage: RawCoverage): string[] {
    const hit = new Set<string>();
    for(const counts of [rawCoverage.static, ...Object.values(rawCoverage.perTest)]) {
        for(const [id, count] of Object.entries(counts)) {
            if(count > 0) {
                hit.add(id);
            }
        }
    }
    return [...new Set(reachedInDiscovery)].filter(id => !hit.has(id));
}

/**
 * The files the mutant runs watch (W): files of E that the published run neither
 * imported first nor saw load. In E's order.
 */
export function watchList(eagerList: readonly string[], list: readonly string[], seen: readonly string[]): string[] {
    const known = new Set([...list, ...seen]);
    return eagerList.filter(file => !known.has(file));
}

/** A time in milliseconds that can be right: a finite number, not negative. */
function isDuration(value: number): boolean {
    return Number.isFinite(value) && value >= 0;
}

/**
 * How much to take off each mutant run's timeout for the dry run's extra work
 * (rule 3.6): `min(d, h)`, rounded down to a whole millisecond.
 *
 * Stryker sizes mutant timeouts from the dry run's wall time less the time its
 * tests took, so the scan, a discarded attempt and a discovery run would
 * otherwise lengthen every mutant timeout. `d` (`extraMs`) is the time spent on
 * that work; `h` is the dry run's own overhead, `elapsedMs` less the published
 * tests' durations (never below 0), so the correction never takes off more than
 * Stryker added.
 *
 * A correction that is too large would turn slow survivors into Timeouts, so any
 * input that cannot be right gives 0, today's timeout: a value that is not a
 * finite number or is negative, or extra time longer than the whole dry run it
 * is part of.
 *
 * @param extraMs - d: monotonic time spent on the scan, a discarded attempt and discovery
 * @param elapsedMs - Time inside this dryRun call
 * @param publishedTestDurations - The published tests' durations, in milliseconds
 */
export function timeoutCorrection(extraMs: number, elapsedMs: number, publishedTestDurations: readonly number[]): number {
    if(!isDuration(extraMs) || !isDuration(elapsedMs) || extraMs > elapsedMs || !publishedTestDurations.every(duration => isDuration(duration))) {
        return 0;
    }
    const testsMs = publishedTestDurations.reduce((sum, duration) => sum + duration, 0);
    const overheadMs = Math.max(0, elapsedMs - testsMs);
    return Math.floor(Math.min(extraMs, overheadMs));
}

/**
 * The payloads of the stderr lines that start with `<marker> <token> `, in the
 * order they appear: the text after that prefix up to the end of its line. A
 * line counts only when the prefix starts it, so text that merely contains the
 * marker does not, and only with this run's token, so output that happens to have
 * the line's shape (a test printing a captured log, say) is not taken for it. The
 * token guards against such accidents, not against project code that sets out to
 * forge the line: a project preload that runs before the runner's can read the
 * token from the environment. An empty token signs nothing.
 */
function signedPayloads(stderr: string, marker: string, token: string): string[] {
    // Stryker disable next-line ArrayDeclaration: equivalent — both readers JSON.parse every payload and skip one that does not parse, as "Stryker was here" does not
    const payloads: string[] = [];
    if(token === '') {
        return payloads;
    }
    const prefix = `${marker} ${token} `;
    let from = 0;
    for(;;) {
        const at = stderr.indexOf(prefix, from);
        if(at === -1) {
            return payloads;
        }
        const end = stderr.indexOf('\n', at);
        if(at === 0 || stderr[at - 1] === '\n') {
            payloads.push(stderr.slice(at + prefix.length, end === -1 ? stderr.length : end));
        }
        from = at + prefix.length;
    }
}

/**
 * The files a mutant run's witness reported loaded before the active mutant
 * first executed, from the child's stderr; undefined when it reported none.
 *
 * Only the preload's own line counts: `__STRYKER_UNIMPORTED_LOADED__ <token>
 * <JSON array of paths>` at the start of a line, carrying `token` (this run's
 * hit-limit token), whose array is not empty and holds only files of
 * `watched`, the list the run was given. Any other line, including one with
 * the marker and the token whose payload does not parse or names a file off
 * the list, is ignored. When several lines qualify, the first wins.
 *
 * @param token - The run's hit-limit token: the witness signs its line with it
 * @param watched - The watch list the run was given, as a set the runner builds once per campaign
 */
export function readWitnessReport(stderr: string, token: string, watched: ReadonlySet<string>): string[] | undefined {
    for(const payload of signedPayloads(stderr, WITNESS_SENTINEL, token)) {
        let value: unknown;
        try {
            value = JSON.parse(payload);
        } catch{
            // value stays undefined, which the check below skips
        }
        // watched holds only strings, so watched.has() is false for any entry that is not one.
        if(Array.isArray(value) && value.length > 0 && value.every((file: unknown) => watched.has(file as string))) {
            return value as string[];
        }
    }
    return undefined;
}

/**
 * Why a mutant run's witness stayed off because its watch list could not be
 * used, from the child's stderr: the problem the preload reported on a
 * `__STRYKER_WATCH_LIST_UNREADABLE__ <token> <JSON string>` line carrying
 * `token`; undefined when there is no such line (or its payload is not a JSON
 * string). The first qualifying line wins.
 */
export function readWatchListProblem(stderr: string, token: string): string | undefined {
    for(const payload of signedPayloads(stderr, WATCH_LIST_PROBLEM_SENTINEL, token)) {
        try {
            const value: unknown = JSON.parse(payload);
            if(typeof value === 'string') {
                return value;
            }
        } catch{
            // Not the preload's line: look further.
        }
    }
    return undefined;
}

// ============================================================================
// The records, read back by the runner
// ============================================================================

/** A record file read back: the record, or what is wrong with it (said so that it completes "the record …"). */
export type RecordRead<T> = { readonly record: T } | { readonly problem: string };

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.every(entry => typeof entry === 'string');

/** Whether `value` is a whole number that can count something. */
function isCount(value: unknown): value is number {
    return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether `value` is a {@link CandidateObservation} of a file of E. */
function isObservation(value: unknown, eager: ReadonlySet<string>): value is CandidateObservation {
    if(!isPlainRecord(value)) {
        return false;
    }
    const { file, time, sensor, testKey } = value;
    return typeof file === 'string' && eager.has(file)
      && (time === 'by-eager-end' || time === 'later')
      && (sensor === 'header' || sensor === 'cache')
      && (testKey === null || typeof testKey === 'string');
}

/** Whether `value` is an {@link EagerImportFailure} of a file of E. */
function isEagerFailure(value: unknown, eager: ReadonlySet<string>): value is EagerImportFailure {
    if(!isPlainRecord(value)) {
        return false;
    }
    const { file, error } = value;
    return typeof file === 'string' && eager.has(file) && typeof error === 'string';
}

/** The JSON object a record file holds, or what is wrong with it. */
function recordObject(text: string): { readonly value: Record<string, unknown> } | { readonly problem: string } {
    let value: unknown;
    try {
        value = JSON.parse(text);
    } catch{
        return { problem: 'is not valid JSON' };
    }
    if(typeof value !== 'object' || value === null || Array.isArray(value)) {
        return { problem: 'is not a JSON object' };
    }
    return { value: value as Record<string, unknown> };
}

/** What is wrong with the fields an {@link ObservationRecord} has, or undefined when nothing is. */
function observationProblem(value: Record<string, unknown>, eager: ReadonlySet<string>): string | undefined {
    if(typeof value.nonce !== 'string' || value.nonce === '') {
        return 'has no nonce';
    }
    if(value.complete !== true) {
        return 'is not marked complete';
    }
    if(!Array.isArray(value.observed) || !value.observed.every(entry => isObservation(entry, eager))) {
        return 'has an observed list that is not a list of sightings of files matched by mutate';
    }
    if(!isStringList(value.problems)) {
        return 'has problems that are not a list of strings';
    }
    if(!Array.isArray(value.eagerFailures) || !value.eagerFailures.every(entry => isEagerFailure(entry, eager))) {
        return 'has eagerFailures that are not a list of failed imports of files matched by mutate';
    }
    if(!Number.isFinite(value.sensorMs) || (value.sensorMs as number) < 0) {
        return 'has a sensorMs that is not a non-negative number';
    }
    return undefined;
}

/**
 * Read the {@link ObservationRecord} a published run's preload wrote, checking
 * every field: it carries a nonce, it is marked complete, every sighting and
 * every failed import names a file of E, and the rest have their types.
 * Whether the nonce is this launch's is {@link ownRecord}'s question.
 *
 * @param eagerList - E: a record naming any other file is not this run's
 */
export function readObservationRecord(text: string, eagerList: readonly string[]): RecordRead<ObservationRecord> {
    const parsed = recordObject(text);
    if('problem' in parsed) {
        return parsed;
    }
    const problem = observationProblem(parsed.value, new Set(eagerList));
    return problem === undefined ? { record: parsed.value as unknown as ObservationRecord } : { problem };
}

/** `read` when it is the record of the launch that generated `nonce`; a record carrying another value is a problem. */
export function ownRecord<T extends ObservationRecord>(read: RecordRead<T>, nonce: string): RecordRead<T> {
    return 'problem' in read || read.record.nonce === nonce ? read : { problem: 'carries another launch\'s nonce' };
}

/**
 * Read the {@link DiscoveryRecord} a discovery run's preload wrote: an
 * {@link ObservationRecord} (see {@link readObservationRecord}) with a count of
 * started tests and a list of reached mutant ids. Whether the nonce is this
 * launch's is {@link acceptDiscovery}'s question.
 */
export function readDiscoveryRecord(text: string, eagerList: readonly string[]): RecordRead<DiscoveryRecord> {
    const observation = readObservationRecord(text, eagerList);
    if('problem' in observation) {
        return observation;
    }
    const { startedTests, reached } = observation.record as unknown as Record<string, unknown>;
    if(!isCount(startedTests)) {
        return { problem: 'has a startedTests that is not a count' };
    }
    if(!isStringList(reached)) {
        return { problem: 'has a reached list that is not a list of mutant ids' };
    }
    return { record: observation.record as DiscoveryRecord };
}

// ============================================================================
// Accepting a discovery run
// ============================================================================

/** What the runner knows of a discovery run once its child has exited: how it ended, bun's summary, and the record. */
export interface DiscoveryRunFacts {
    readonly exitCode:            number | null
    readonly signal:              string | null
    /** The runner killed the child: at bun.timeout, or for exceeding bun.maxChildRss (see `memoryLimitExceeded`). */
    readonly timedOut:            boolean
    readonly memoryLimitExceeded: boolean
    /** Set when the child could not be started at all. */
    readonly spawnError:          string | undefined
    /** From the console parser: whether bun printed its summary, and its counts. */
    readonly summaryPrinted:      boolean
    readonly summaryPassed:       number
    readonly summaryFailed:       number
    readonly summaryErrors:       number
    readonly record:              RecordRead<DiscoveryRecord>
    /** The nonce the runner generated for this launch. */
    readonly nonce:               string
}

/**
 * The verdict on a discovery run: accepted with its record; rejected, with every
 * reason (M-P1); or refused because its sensors cannot be trusted (M-refuse).
 */
export type DiscoveryVerdict
    = | { readonly kind: 'accepted', readonly record: DiscoveryRecord }
      | { readonly kind: 'rejected', readonly reasons: readonly string[] }
      | { readonly kind: 'refused', readonly problems: readonly string[] };

/** Why the way the child ended is not a natural, complete end. */
function endReasons(facts: DiscoveryRunFacts): string[] {
    if(facts.spawnError !== undefined) {
        return [`bun test could not be started (${facts.spawnError})`];
    }
    if(facts.timedOut) {
        return [facts.memoryLimitExceeded ? 'the runner killed it for exceeding bun.maxChildRss' : 'the runner killed it at bun.timeout'];
    }
    if(facts.signal !== null) {
        return [`it was terminated by signal ${facts.signal}`];
    }
    return facts.exitCode === 0 ? [] : [`bun exited with code ${String(facts.exitCode)}`];
}

/** Why bun's summary does not show a green run. */
function summaryReasons(facts: DiscoveryRunFacts): string[] {
    if(!facts.summaryPrinted) {
        return ['bun printed no summary'];
    }
    const reasons: string[] = [];
    if(facts.summaryFailed > 0) {
        reasons.push(`${facts.summaryFailed} failing test(s)`);
    }
    if(facts.summaryErrors > 0) {
        reasons.push(`${facts.summaryErrors} error(s) outside tests`);
    }
    return reasons;
}

/** Why the record is not this launch's complete record of the run bun summarised. */
function recordReasons(facts: DiscoveryRunFacts): string[] {
    if('problem' in facts.record) {
        return [`no completion record of this run (the record ${facts.record.problem})`];
    }
    const { nonce, startedTests } = facts.record.record;
    if(nonce !== facts.nonce) {
        return ['no completion record of this run (the record carries another launch\'s nonce)'];
    }
    if(facts.summaryPrinted && startedTests < facts.summaryPassed) {
        return [`the completion record counts ${startedTests} test start(s), fewer than bun's ${facts.summaryPassed} passing test(s)`];
    }
    return [];
}

/**
 * Whether a discovery run is a complete, green, natural run of the tests whose
 * observations the runner may use (the design's section 2.2). Accepted only when
 * all hold: the child exited by itself with code 0 (not killed by the runner, not
 * ended by a signal, not unstartable); bun printed its summary, with no failing
 * test and no error outside tests; the record exists, is well formed, is marked
 * complete and carries this launch's nonce; and it counts at least as many test
 * starts as bun's summary counts passing tests (a retried test starts more than
 * once, so more is fine). Every failed condition is listed.
 *
 * A run that meets them all but whose record reports sensor problems is refused
 * rather than rejected: the run was fine, the observation of it cannot be used.
 */
export function acceptDiscovery(facts: DiscoveryRunFacts): DiscoveryVerdict {
    const reasons = [...endReasons(facts), ...summaryReasons(facts), ...recordReasons(facts)];
    if(reasons.length > 0) {
        return { kind: 'rejected', reasons };
    }
    // recordReasons gave none, so the record was read.
    const { record } = facts.record as { readonly record: DiscoveryRecord };
    return record.problems.length > 0 ? { kind: 'refused', problems: record.problems } : { kind: 'accepted', record };
}

// ============================================================================
// The rules for a published run
// ============================================================================

/** What a published run left that the rules decide on. */
export interface PublishedRunFacts {
    /** L, the list the run imported first. */
    readonly list:    readonly string[]
    /** Whether the plan watched candidates (L shorter than E). */
    readonly watched: boolean
    /** The run's record: read, or what is wrong with it; undefined when its plan asked for none. */
    readonly record:  RecordRead<ObservationRecord> | undefined
    /** Whether the run is green: complete, with no failed test. */
    readonly green:   boolean
}

/**
 * Why the load sensors of a published run cannot be trusted (M-refuse): the
 * problems its record reports. A run that watched candidates and is green but
 * left no usable record cannot show what it saw either. A run that is not green
 * and left no record (killed, crashed) is judged by its failure instead: its
 * sensors were not shown to be wrong, it just never finished.
 */
export function sensorProblems(facts: PublishedRunFacts): string[] {
    if(facts.record === undefined) {
        return [];
    }
    if('problem' in facts.record) {
        return facts.watched && facts.green ? [`the published run's observation record ${facts.record.problem}`] : [];
    }
    return [...facts.record.record.problems];
}

/** The candidates the run's sensors saw outside L (none when its record cannot be read). */
function outsideOf(facts: PublishedRunFacts): OutsideCandidates {
    return facts.record === undefined || 'problem' in facts.record
        ? { byEagerEnd: [], later: [] }
        : outsideCandidates(facts.record.record.observed, facts.list);
}

/** The imports of the run's eager loop that threw (none when its record cannot be read). */
export function eagerFailuresOf(record: RecordRead<ObservationRecord> | undefined): readonly EagerImportFailure[] {
    return record === undefined || 'problem' in record ? [] : record.record.eagerFailures;
}

/** What the one-run path does with its run (the design's step 3, first match wins). */
export type OneRunOutcome
    /** 3a: the sensors cannot be trusted: Error (M-refuse). */
    = | { readonly kind: 'refuse', readonly problems: readonly string[] }
    /** 3b: a candidate outside L loaded, or a test file ran that was not scanned: warn (M-miss), discard, discovery. */
      | { readonly kind: 'miss', readonly files: readonly CandidateObservation[], readonly testFiles: readonly string[] }
    /** 3c: not green. With named files (B), discard and go to discovery, keeping the result; without, return it. */
      | { readonly kind: 'failed', readonly discover: boolean }
    /** 3d: publish. */
      | { readonly kind: 'publish' };

/**
 * Judge the one run of the `full` or `static` shape (the design's step 3 and rule
 * 3.5): sensors unusable, then a missed candidate or an unscanned test file
 * (which wins over a failure of the same run), then a run that is not green, then
 * publication.
 *
 * @param unscannedTestFiles - Test files the run reported tests for that were not roots of the scan
 * @param named - B: the files of L that only a root's literal `import()` or `require()` put there
 */
export function oneRunOutcome(facts: PublishedRunFacts, unscanned: readonly string[], named: readonly string[]): OneRunOutcome {
    const problems = sensorProblems(facts);
    if(problems.length > 0) {
        return { kind: 'refuse', problems };
    }
    const outside = outsideOf(facts);
    const files = [...outside.byEagerEnd, ...outside.later];
    if(files.length > 0 || unscanned.length > 0) {
        return { kind: 'miss', files, testFiles: [...unscanned] };
    }
    if(!facts.green) {
        return { kind: 'failed', discover: named.length > 0 };
    }
    return { kind: 'publish' };
}

/** What the two-run path does with its published run (the design's section 3). */
export type TwoRunOutcome
    /** Rule 3.5's first: the sensors cannot be trusted: Error (M-refuse). */
    = | { readonly kind: 'refuse', readonly problems: readonly string[] }
    /** Rule 3.1: candidates outside L first seen after the import loop: Error (M-G3b). */
      | { readonly kind: 'late', readonly files: readonly CandidateObservation[] }
    /** Rule 3.4: the run is not green: its own result, with M-P2. */
      | { readonly kind: 'failed' }
    /** Rule 3.3: mutant ids discovery reached that this run did not: Error (M-lost). */
      | { readonly kind: 'lost', readonly ids: readonly string[] }
    /** Publish; `early` are the candidates outside L a file of L imported (M-G3a). */
      | { readonly kind: 'publish', readonly early: readonly CandidateObservation[] };

/**
 * Judge the published run of the two-run path (rule 3.5): sensors unusable, then
 * a candidate first seen late (which wins over a failure of the same run), then a
 * run that is not green, then lost ids, then publication with the candidates seen
 * by the end of the import loop.
 *
 * @param lost - The ids of {@link lostIds}; the caller computes them only for a green run whose L is shorter than E
 */
export function twoRunOutcome(facts: PublishedRunFacts, lost: readonly string[]): TwoRunOutcome {
    const problems = sensorProblems(facts);
    if(problems.length > 0) {
        return { kind: 'refuse', problems };
    }
    const outside = outsideOf(facts);
    if(outside.later.length > 0) {
        return { kind: 'late', files: outside.later };
    }
    if(!facts.green) {
        return { kind: 'failed' };
    }
    if(lost.length > 0) {
        return { kind: 'lost', ids: [...lost] };
    }
    return { kind: 'publish', early: outside.byEagerEnd };
}

/**
 * The test files a run reported tests for that are not among the scan's roots,
 * each once, in the order first reported. A test's file is project-relative (or
 * absolute); tests without one are left out.
 *
 * @param roots - The scan's roots, absolute
 * @param projectDir - The directory relative test files are resolved against
 */
export function unscannedTestFiles(testFiles: readonly (string | undefined)[], roots: readonly string[], projectDir: string): string[] {
    const scanned = new Set(roots);
    const unscanned = new Set<string>();
    for(const file of testFiles) {
        if(file !== undefined && !scanned.has(path.resolve(projectDir, file))) {
            unscanned.add(file);
        }
    }
    return [...unscanned];
}

// ============================================================================
// What the import scan cannot account for
// ============================================================================

/**
 * `bun` flags that take no value and change neither what the tests load nor how imports resolve.
 * `--isolate` is one: bun then evaluates each test file, and the preload, in a fresh global
 * object, which loads the same files per test file; the dry run's records merge what each
 * evaluation saw (see DryRunPlan).
 */
const SCAN_NEUTRAL_FLAGS = new Set([
    '--bail', '--dots', '--expose-gc', '--isolate', '--no-deprecation', '--no-install', '--no-isolate', '--no-macros', '--no-orphans', '--only',
    '--only-failures', '--prefer-latest', '--prefer-offline', '--randomize', '--silent', '--smol', '--throw-deprecation', '--todo', '--update-timings',
    '--zero-fill-buffers',
]);

/**
 * `bun` flags that take a value (`--x=v` or `--x v`) and change neither what the tests load nor
 * how imports resolve. Not `--path-ignore-patterns`: bun skips the test files it matches even when
 * the runner names them, and the runner does not reproduce bun's matching.
 */
const SCAN_NEUTRAL_VALUE_FLAGS = new Set([
    '--bail', '--console-depth', '--dns-result-order', '--elide-lines', '--env-file', '--max-http-header-size', '--reporter',
    '--reporter-outfile', '--seed', '--timeout', '--timings', '--title', '--unhandled-rejections',
]);

/** `bun` spellings of a preload: the file runs before the tests, so it is a root of the scan. */
const PRELOAD_FLAGS = ['--preload', '--require', '--import', '-r'];

/** `NODE_OPTIONS` flags that load code or change resolution. */
const NODE_LOADING_FLAGS = ['--require', '-r', '--import', '--loader', '--experimental-loader', '--conditions', '-C'];

/** The file of a preload flag at `args[index]`, and how many tokens it took; undefined when the token is not one. */
function preloadAt(args: readonly string[], index: number): { readonly file: string | undefined, readonly tokens: number } | undefined {
    const arg = args[index];
    if(PRELOAD_FLAGS.includes(arg)) {
        const value = args.at(index + 1);
        return { file: value === undefined || value.startsWith('-') ? undefined : value, tokens: 2 };
    }
    const flag = PRELOAD_FLAGS.find(spelling => arg.startsWith(spelling.startsWith('--') ? `${spelling}=` : spelling));
    if(flag === undefined) {
        return undefined;
    }
    const value = arg.slice(flag.length).replace(/^=/, '');
    return { file: value === '' ? undefined : value, tokens: 1 };
}

/** How many tokens a scan-neutral flag at `args[index]` takes, or 0 when it is not one. */
function neutralTokens(args: readonly string[], index: number): number {
    const arg = args[index];
    if(SCAN_NEUTRAL_FLAGS.has(arg)) {
        return 1;
    }
    if(SCAN_NEUTRAL_VALUE_FLAGS.has(arg)) {
        return 2;
    }
    const equals = arg.indexOf('=');
    return equals !== -1 && SCAN_NEUTRAL_VALUE_FLAGS.has(arg.slice(0, equals)) ? 1 : 0;
}

/** The preloads in `args`, or the first argument the scan cannot account for, described as coming from `source`. */
function readScanArguments(args: readonly string[], source: string, cwd: string): { readonly preloads: string[] } | { readonly problem: string } {
    const preloads: string[] = [];
    for(let index = 0; index < args.length;) {
        const preload = preloadAt(args, index);
        if(preload !== undefined) {
            if(preload.file === undefined) {
                return { problem: `${source} contains "${args[index]}" without a file the import scan can name` };
            }
            preloads.push(path.resolve(cwd, preload.file));
            index += preload.tokens;
            continue;
        }
        const tokens = neutralTokens(args, index);
        if(tokens === 0) {
            return { problem: `${source} contains "${args[index]}", which can change what the tests load or how their imports resolve, and the import scan cannot account for it` };
        }
        index += tokens;
    }
    return { preloads };
}

/**
 * The preloads that `bun.bunArgs` adds to the dry run's `bun test` (roots of the
 * import scan), or the reason the scan's answer could not be trusted for this
 * command line and environment, which makes the dry run observe a plain run first.
 *
 * Every argument must be one the scan can account for: a preload (`--preload`,
 * `-r`, `--require`, `--import`, resolved against `cwd`) or a flag known to change
 * neither what the tests load nor how imports resolve. Anything else is a reason:
 * a flag such as `--conditions`, `--define`, `--loader`, `--tsconfig-override` or
 * `--jsx-import-source`, an unknown flag, and a positional argument (a test-file
 * filter). The environment the child inherits is read the same way:
 * `BUN_OPTIONS` (which bun reads as more arguments) may hold only neutral flags,
 * not even a preload, whose spelling there the runner cannot resolve as bun does;
 * `NODE_OPTIONS` may hold no flag that loads code or changes resolution.
 *
 * @param bunArgs - `bun.bunArgs` as spawned (the user's `--config` already removed)
 * @param env - The environment of the `bun test` child
 * @param cwd - The project directory
 */
export function scanLaunchArguments(bunArgs: readonly string[], env: Readonly<Record<string, string | undefined>>, cwd: string): { readonly preloads: string[] } | { readonly problem: string } {
    const bunOptions = (env.BUN_OPTIONS ?? '').split(/\s/).filter(token => token !== '');
    const fromEnv = readScanArguments(bunOptions, 'the BUN_OPTIONS environment variable', cwd);
    if('problem' in fromEnv) {
        return fromEnv;
    }
    if(fromEnv.preloads.length > 0) {
        return { problem: 'the BUN_OPTIONS environment variable adds a preload, which the import scan cannot account for' };
    }
    // Stryker disable next-line StringLiteral: equivalent — no word of a replaced default is a loading flag
    const nodeOptions = env.NODE_OPTIONS ?? '';
    // An empty token (between two spaces) is no loading flag either.
    const nodeOption = nodeOptions.split(/\s/).find(token => NODE_LOADING_FLAGS.some(flag => token === flag || token.startsWith(`${flag}=`)));
    if(nodeOption !== undefined) {
        return { problem: `the NODE_OPTIONS environment variable contains "${nodeOption}", which the import scan cannot account for` };
    }
    return readScanArguments(bunArgs, 'bun.bunArgs', cwd);
}

// ============================================================================
// Time
// ============================================================================

/**
 * Stryker's per-mutant timeout with the dry run's stored correction (see
 * {@link timeoutCorrection}) taken off, once. The correction is applied only when
 * it is a finite number, not negative and below the timeout; otherwise the
 * timeout is used as Stryker gave it, and `applied` is false so that the runner
 * can say so.
 *
 * @param correctionMs - The stored correction, as read (undefined when there is none)
 */
export function correctStrykerTimeout(strykerTimeoutMs: number, correctionMs: unknown): { readonly timeoutMs: number, readonly applied: boolean } {
    const correction = correctionMs as number;
    if(Number.isFinite(correction) && correction >= 0 && correction < strykerTimeoutMs) {
        return { timeoutMs: strykerTimeoutMs - correction, applied: true };
    }
    return { timeoutMs: strykerTimeoutMs, applied: false };
}

/** What M-budget says: the time used and left, and the `dryRunTimeoutMinutes` to suggest. */
export interface BudgetWarning {
    readonly usedMs:           number
    readonly remainingMs:      number
    readonly suggestedMinutes: number
}

/**
 * Whether the dry run is about to start another run of the tests with less of
 * Stryker's dry-run budget left than it has used (rule 3.6): if the next run took
 * as long as everything so far, it would not fit. The suggestion is the smallest
 * whole number of minutes that covers twice the time used, which is always more
 * than the budget when this warns.
 *
 * @param budgetMs - Stryker's dry-run timeout (`dryRunTimeoutMinutes`, in ms); a value that is not a positive finite number gives no warning
 * @returns The warning, or undefined when there is none to give
 */
export function budgetWarning(usedMs: number, budgetMs: number | undefined): BudgetWarning | undefined {
    // Number.isFinite also refuses undefined.
    const budget = budgetMs!;
    if(!Number.isFinite(budget) || budget <= 0 || !Number.isFinite(usedMs)) {
        return undefined;
    }
    const remainingMs = budget - usedMs;
    if(remainingMs >= usedMs) {
        return undefined;
    }
    return { usedMs, remainingMs: Math.max(0, remainingMs), suggestedMinutes: Math.ceil((2 * usedMs) / 60_000) };
}
