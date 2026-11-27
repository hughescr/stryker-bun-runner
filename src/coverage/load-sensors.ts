/**
 * The dry run's load sensors: which of a list of candidate files (files matched
 * by `mutate` that the preload did not import itself) a `bun test` child loads,
 * and when.
 *
 * Preload side: this module runs live inside the user's test process, bundled
 * into the coverage preload with preload-logic.ts, so it is excluded from this
 * repository's own mutation run for the same reason (stryker.conf.mjs). Every
 * dependency is injected, so the unit tests drive it with stand-ins.
 *
 * Two sensors:
 *
 * - **S1, the header.** Stryker's instrumentation header reads
 *   `globalThis.__stryker__` once each time an instrumented file is evaluated,
 *   before the file's first statement, from inside its function
 *   `stryNS_9fa48`. The sensor replaces that global with an accessor that
 *   returns the very same namespace object and, on a read made from that
 *   function, names the file from a short stack (8 frames).
 * - **S2, the cache.** `file in require.cache` for each unseen candidate, under
 *   its E string and under its realpath, at the three points the preload calls:
 *   when the sensors are installed, at the end of the import loop, and at the
 *   end of the run. These are direct lookups only: the cache's keys are never
 *   listed (on bun 1.4.0 listing 7,700 keys costs 62 ms).
 *
 * Identity: a file is a candidate when it is a candidate's E string or that
 * string's realpath. A header's file may be a `file:` URL (converted with
 * `fileURLToPath`) or carry a query (removed only after the last `/`; a `#` is
 * never removed from a path); when neither spelling matches, its realpath is
 * tried. Two candidates sharing a realpath are both marked.
 *
 * Nothing here ever throws into the caller: a getter that threw would break the
 * instrumented file being evaluated. A failure becomes a recorded problem, and
 * a recorded problem means the runner cannot trust the sensors.
 */

import type { CandidateObservation, ObservationTime } from './dry-run-plan.js';

/** The function of Stryker's instrumentation header that reads `globalThis.__stryker__`. */
export const HEADER_FUNCTION = 'stryNS_9fa48';

/** The global the header reads. */
const NAMESPACE_KEY = '__stryker__';

/** How many stack frames a header read captures: the sensor's own frames, the header's, and margin. */
export const HEADER_STACK_FRAMES = 8;

/** Dependencies of {@link installLoadSensors}. */
export interface LoadSensorDeps {
    /** The object that holds `__stryker__` (`globalThis`). */
    readonly global:        object
    /** The namespace the accessor returns: the preload's own `__stryker__` object. */
    readonly namespace:     unknown
    /** The files to watch, as E strings. */
    readonly candidates:    readonly string[]
    /** `require.cache`. Only `key in cache` is used, never a listing of its keys. */
    readonly cache:         object
    /** `fs.realpathSync`; may throw. */
    readonly realpath:      (file: string) => string
    /** `url.fileURLToPath`; may throw. */
    readonly fileURLToPath: (url: string) => string
    /** The current stack as text, at most {@link HEADER_STACK_FRAMES} frames (see {@link captureStack}); may throw. */
    readonly readStack:     () => string | undefined
    /** A monotonic clock in milliseconds (`performance.now`), to measure the sensors' own cost. */
    readonly now:           () => number
    /** The coverage key of the test running now, or null outside any test. */
    readonly currentTest:   () => string | null
}

/** What the sensors established, from {@link LoadSensors.finish}. */
export interface SensorReport {
    /** The first sighting of each candidate seen, in the order they were seen. */
    readonly observed: CandidateObservation[]
    /** Why the sensors cannot be trusted; empty when they can. Each kind of problem is reported once. */
    readonly problems: string[]
    /** Milliseconds spent in the sensors' own bookkeeping. */
    readonly sensorMs: number
}

/** The calls the preload makes on installed sensors. */
export interface LoadSensors {
    /** The import loop is over: look the unseen candidates up in the cache; later sightings are `later`. */
    markEagerEnd(): void
    /** The run is over: a last cache lookup, then a check that the accessor is still this one. Call once. */
    finish(): SensorReport
}

/** The problems a run with sensors can have, each reported once. */
type ProblemKind = 'unreadable' | 'replaced' | 'bookkeeping' | 'install';

/** `error` as text, without ever throwing (a thrown value's own `toString` can throw). */
function describe(error: unknown): string {
    try {
        return error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    } catch{
        return 'an error that cannot be described';
    }
}

/**
 * The file a frame line of a header read names, from bun's frame text
 * `at stryNS_9fa48 (<location>:<line>:<column>)`. The location may contain
 * spaces, parentheses and colons; only the trailing line and column numbers are
 * removed.
 *
 * @returns undefined when no frame of the stack is the header's (a read made by
 *   other code); null when the header's frame is there but names no file
 */
export function headerFileFromStack(stack: string): string | null | undefined {
    for(const raw of stack.split('\n')) {
        const line = raw.trim();
        if(!line.startsWith(`at ${HEADER_FUNCTION} `)) {
            continue;
        }
        const rest = line.slice(HEADER_FUNCTION.length + 4);
        const location = rest.startsWith('(') && rest.endsWith(')') ? rest.slice(1, -1) : rest;
        const position = /:\d+(?::\d+)?$/.exec(location);
        if(position === null || position.index === 0) {
            return null;
        }
        return location.slice(0, position.index);
    }
    return undefined;
}

/**
 * The current stack as text, at most {@link HEADER_STACK_FRAMES} frames deep,
 * in V8's default format whatever `Error.prepareStackTrace` a suite installed
 * (source-map-support and the like reformat frames). `Error.stackTraceLimit`
 * and `Error.prepareStackTrace` are put back before this returns.
 *
 * @param errorConstructor - The `Error` constructor captured when the preload loaded
 */
export function captureStack(errorConstructor: ErrorConstructor): string | undefined {
    const ctor = errorConstructor as unknown as { stackTraceLimit: number, prepareStackTrace?: unknown, new(message: string): Error };
    const limit = ctor.stackTraceLimit;
    const prepare = ctor.prepareStackTrace;
    ctor.stackTraceLimit = HEADER_STACK_FRAMES;
    ctor.prepareStackTrace = undefined;
    try {
        const { stack } = new ctor('stryker-bun-runner load sensor');
        return typeof stack === 'string' ? stack : undefined;
    } finally {
        ctor.stackTraceLimit = limit;
        ctor.prepareStackTrace = prepare;
    }
}

/**
 * The sensors' state over the candidates: which spellings name which candidates, and which have been seen.
 * Candidates that share a realpath (E strings that are symlinks to one file) form one group: whatever spelling
 * a sighting comes under, it marks the whole group, since bun evaluates and caches the file once.
 */
class CandidateIndex {
    /** Every known spelling (E string, realpath) of a candidate, to the indices of the candidates its file has (its group). */
    private readonly byKey = new Map<string, readonly number[]>();
    /** Each candidate's realpath, when it differs from its E string; undefined otherwise (or when it cannot be resolved). */
    private readonly reals:   (string | undefined)[];
    /** Each candidate's group: the indices of every candidate with the same realpath (itself included). */
    private readonly groups:  (readonly number[])[];
    private readonly seen:    boolean[];
    public readonly observed: CandidateObservation[] = [];
    public unseen:            number;

    constructor(private readonly files: readonly string[], realpath: (file: string) => string) {
        this.seen = files.map(() => false);
        this.unseen = files.length;
        this.reals = files.map((file) => {
            try {
                const real = realpath(file);
                return real === file ? undefined : real;
            } catch{
                return undefined;
            }
        });
        const byIdentity = new Map<string, number[]>();
        for(const [index, file] of files.entries()) {
            const identity = this.reals[index] ?? file;
            const group = byIdentity.get(identity);
            if(group === undefined) {
                byIdentity.set(identity, [index]);
            } else {
                group.push(index);
            }
        }
        this.groups = files.map((file, index) => byIdentity.get(this.reals[index] ?? file)!);
        for(const [index, file] of files.entries()) {
            this.add(file, this.groups[index]);
            const real = this.reals[index];
            if(real !== undefined) {
                this.add(real, this.groups[index]);
            }
        }
    }

    private add(key: string, group: readonly number[]): void {
        const known = this.byKey.get(key);
        if(known === undefined) {
            this.byKey.set(key, group);
        } else if(known !== group) {
            // A key that is one candidate's E string and another group's realpath: it names both groups.
            this.byKey.set(key, [...new Set([...known, ...group])]);
        }
    }

    /** The candidates `key` names exactly, or undefined. */
    public lookup(key: string): readonly number[] | undefined {
        return this.byKey.get(key);
    }

    /** Record the first sighting of each of `indices` not seen yet. */
    public observe(indices: readonly number[], time: ObservationTime, sensor: CandidateObservation['sensor'], testKey: string | null): void {
        for(const index of indices) {
            if(!this.seen[index]) {
                this.seen[index] = true;
                this.unseen--;
                this.observed.push({ file: this.files[index], time, sensor, testKey });
            }
        }
    }

    /**
     * S2: each unseen candidate found in `cache` under its E string or its realpath, with the rest of its group.
     * A group is added once per sweep, and its other members are not looked up once it is found, so that many
     * spellings of one realpath cost one pass, not one pass per spelling.
     */
    public cached(cache: object): number[] {
        const found: number[] = [];
        const swept = new Set<readonly number[]>();
        for(const [index, file] of this.files.entries()) {
            const group = this.groups[index];
            const real = this.reals[index];
            if(!this.seen[index] && !swept.has(group) && (file in cache || (real !== undefined && real in cache))) {
                swept.add(group);
                found.push(...group);
            }
        }
        return found;
    }
}

/**
 * The candidates a header read's `file` names: its own spelling; then, for a
 * `file:` URL, the path it converts to, or, for a path, the path without a
 * query after its last `/`; then that path's realpath.
 *
 * @returns null when `file` is a `file:` URL that names no path
 */
function candidatesOf(index: CandidateIndex, file: string, deps: LoadSensorDeps): readonly number[] | null {
    const exact = index.lookup(file);
    if(exact !== undefined) {
        return exact;
    }
    let plain: string;
    if(file.startsWith('file:')) {
        try {
            plain = deps.fileURLToPath(file);
        } catch{
            return null;
        }
    } else {
        const lastSlash = file.lastIndexOf('/');
        const query = file.indexOf('?', lastSlash + 1);
        plain = query === -1 ? file : file.slice(0, query);
    }
    const spelled = index.lookup(plain);
    if(spelled !== undefined) {
        return spelled;
    }
    let real: string;
    try {
        real = deps.realpath(plain);
    } catch{
        // Not a file on disk under that name: not a candidate under any spelling the sensors know.
        return [];
    }
    return index.lookup(real) ?? [];
}

/**
 * Install S1 and S2 for `deps.candidates` and return the calls the preload
 * makes later. Call it before the import loop: the first cache lookup happens
 * here, and finds candidates that a project preload already loaded.
 *
 * The accessor keeps `globalThis.__stryker__` working exactly as the data
 * property it replaces: it returns `deps.namespace` until something assigns
 * another value, and that value afterwards. It does nothing to the namespace
 * object itself, so the preload's own accessors on it (`hitCount`) are untouched.
 *
 * Never throws. A failure to install is reported by {@link LoadSensors.finish}.
 */
export function installLoadSensors(deps: LoadSensorDeps): LoadSensors {
    const problems = new Map<ProblemKind, string>();
    const problem = (kind: ProblemKind, text: string): void => {
        if(!problems.has(kind)) {
            problems.set(kind, text);
        }
    };
    let sensorMs = 0;
    let time: ObservationTime = 'by-eager-end';
    let finished = false;
    let busy = false;
    let index: CandidateIndex | undefined;
    /** The accessor's getter, once it is installed. */
    let installed: (() => unknown) | undefined;

    /** Add the time since `started` (undefined: the clock failed) to the sensors' cost. */
    const addElapsed = (started: number | undefined): void => {
        try {
            if(started !== undefined) {
                sensorMs += deps.now() - started;
            }
        } catch (error) {
            problem('bookkeeping', `the load sensors failed: ${describe(error)}`);
        }
    };
    /** Time `work` on the sensors' clock; a failure in it (or in the clock) is a bookkeeping problem. */
    const measured = (work: () => void): void => {
        let started: number | undefined;
        try {
            started = deps.now();
            work();
        } catch (error) {
            problem('bookkeeping', `the load sensors failed: ${describe(error)}`);
        } finally {
            addElapsed(started);
        }
    };
    const lookUpCache = (testKey: string | null): void => {
        if(index !== undefined && index.unseen > 0) {
            index.observe(index.cached(deps.cache), time, 'cache', testKey);
        }
    };

    try {
        const candidates = new CandidateIndex(deps.candidates, deps.realpath);
        index = candidates;
        let current: unknown = deps.namespace;
        /** Record what the stack of one read of `__stryker__` shows. */
        const record = (stack: string | undefined): void => {
            const file = stack === undefined ? null : headerFileFromStack(stack);
            if(file === undefined) {
                return; // A read made by other code than the header: nothing to record.
            }
            const found = file === null ? null : candidatesOf(candidates, file, deps);
            if(found === null) {
                const frame = stack?.split('\n').find(line => line.includes(HEADER_FUNCTION))?.trim() ?? 'no stack';
                problem('unreadable', `an instrumented file was evaluated but its path could not be read from the stack (${frame})`);
                return;
            }
            if(found.length > 0) {
                candidates.observe(found, time, 'header', time === 'later' ? deps.currentTest() : null);
            }
        };
        const getter = function strykerNamespaceSensor(): unknown {
            // Once every candidate is seen there is nothing left to learn, and no stack is taken.
            if(!finished && !busy && candidates.unseen > 0) {
                busy = true;
                let started: number | undefined;
                try {
                    started = deps.now();
                    // The stack is taken right here, so the header's frame is the next one but the reader's own.
                    record(deps.readStack());
                } catch (error) {
                    problem('bookkeeping', `the load sensors failed: ${describe(error)}`);
                } finally {
                    busy = false;
                    addElapsed(started);
                }
            }
            return current;
        };
        Object.defineProperty(deps.global, NAMESPACE_KEY, {
            configurable: true,
            enumerable:   true,
            get:          getter,
            set(value: unknown) {
                current = value;
            },
        });
        installed = getter;
        measured(() => {
            lookUpCache(null);
        });
    } catch (error) {
        problem('install', `the load sensors could not be installed: ${describe(error)}`);
    }

    return {
        markEagerEnd(): void {
            measured(() => {
                lookUpCache(null);
            });
            time = 'later';
        },
        finish(): SensorReport {
            measured(() => {
                lookUpCache(null);
            });
            finished = true;
            try {
                if(installed !== undefined && Object.getOwnPropertyDescriptor(deps.global, NAMESPACE_KEY)?.get !== installed) {
                    problem('replaced', 'globalThis.__stryker__ was redefined during the run');
                }
            } catch (error) {
                problem('replaced', `globalThis.__stryker__ could not be checked at the end of the run: ${describe(error)}`);
            }
            return { observed: index?.observed ?? [], problems: [...problems.values()], sensorMs };
        },
    };
}
