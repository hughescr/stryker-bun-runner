/**
 * The dry run's load sensors (src/coverage/load-sensors.ts), driven with
 * injected stand-ins: a global object, a cache whose keys must never be listed,
 * a realpath table, a stack reader that plays the instrumentation header's
 * frame, and a clock.
 */

import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'bun:test';
import { captureStack, HEADER_FUNCTION, HEADER_STACK_FRAMES, headerFileFromStack, installLoadSensors, type LoadSensorDeps } from '../../src/coverage/load-sensors.js';

/** The frame text bun prints for a header read of the file at `location` (a path or a URL). */
const headerStack = (location: string): string => [
    'Error: stryker-bun-runner load sensor',
    '    at captureStack (/runner/load-sensors.ts:1:1)',
    '    at strykerNamespaceSensor (/runner/load-sensors.ts:2:2)',
    `    at ${HEADER_FUNCTION} (${location}:3:12)`,
    `    at ${location}:8:1`,
].join('\n');

/** A stack of a read made by other code (a test that reads `globalThis.__stryker__` itself). */
const plainStack = [
    'Error: stryker-bun-runner load sensor',
    '    at strykerNamespaceSensor (/runner/load-sensors.ts:2:2)',
    '    at <anonymous> (/project/test/a.test.ts:4:20)',
].join('\n');

/** A test harness: the deps, the cache's contents, and the stack the next read sees. */
interface Harness {
    readonly deps:      LoadSensorDeps
    readonly global:    Record<string, unknown>
    readonly namespace: { marker: string }
    /** Keys the cache holds now. */
    readonly cached:    Set<string>
    /** Every listing of the cache's keys (must stay empty). */
    readonly listings:  string[]
    /** The stack the next read of `__stryker__` sees. */
    stack:              string | undefined
    /** The test running now. */
    test:               string | null
    /** Simulate the header of the file at `location` reading the namespace. */
    header(location: string): unknown
    /** Read the namespace as code other than a header does (with whatever `stack` is now). */
    read(): unknown
}

function harness(candidates: readonly string[], realpaths: Record<string, string> = {}, overrides: Partial<LoadSensorDeps> = {}): Harness {
    const cached = new Set<string>();
    const listings: string[] = [];
    const global: Record<string, unknown> = {};
    const namespace = { marker: 'the preload\'s namespace' };
    global.__stryker__ = namespace;
    let clock = 0;
    const h: Harness = {
        global,
        namespace,
        cached,
        listings,
        stack: undefined,
        test:  null,
        deps:  {
            global,
            namespace,
            candidates,
            cache: new Proxy({}, {
                has(_target, key) {
                    return cached.has(String(key));
                },
                ownKeys() {
                    listings.push('ownKeys');
                    return [];
                },
                getOwnPropertyDescriptor() {
                    listings.push('getOwnPropertyDescriptor');
                    return undefined;
                },
            }),
            realpath: (file) => {
                if(Object.hasOwn(realpaths, file)) {
                    return realpaths[file];
                }
                if(file.startsWith('/missing')) {
                    throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
                }
                return file;
            },
            fileURLToPath: url => fileURLToPath(url),
            readStack:     () => h.stack,
            now:           () => {
                clock += 0.5;
                return clock;
            },
            currentTest: () => h.test,
            ...overrides,
        },
        header(location) {
            h.stack = headerStack(location);
            try {
                return global.__stryker__;
            } finally {
                h.stack = undefined;
            }
        },
        read() {
            return global.__stryker__;
        },
    };
    return h;
}

describe('headerFileFromStack', () => {
    it.each([
        ['a plain path', '/p/src/a.ts'],
        ['spaces and parentheses', '/p/d (x) y/a b.ts'],
        ['a colon followed by digits inside the path', '/p/v:1/a.ts'],
        ['a closing parenthesis at the end of the name', '/p/a).ts'],
        ['a file: URL', 'file:///p/src/a%20b.ts'],
        ['a query', '/p/src/a.ts?v=1'],
        ['a hash', '/p/src/a#b.ts'],
    ])('reads the file of the header frame: %s', (_label, location) => {
        expect(headerFileFromStack(headerStack(location))).toBe(location);
    });

    it('reads a frame with a line number only', () => {
        expect(headerFileFromStack(`Error\n    at ${HEADER_FUNCTION} (/p/a.ts:3)`)).toBe('/p/a.ts');
    });

    it('reads a frame without parentheses', () => {
        expect(headerFileFromStack(`Error\n    at ${HEADER_FUNCTION} /p/a.ts:3:1`)).toBe('/p/a.ts');
    });

    it('returns undefined when no frame is the header\'s', () => {
        expect(headerFileFromStack(plainStack)).toBeUndefined();
        // The function's name inside a path is not the header's frame.
        expect(headerFileFromStack(`Error\n    at <anonymous> (/p/${HEADER_FUNCTION}.ts:1:1)`)).toBeUndefined();
    });

    it.each([
        ['no position', `Error\n    at ${HEADER_FUNCTION} (native)`],
        ['a position and no file', `Error\n    at ${HEADER_FUNCTION} (:3:12)`],
        ['unknown', `Error\n    at ${HEADER_FUNCTION} (unknown)`],
    ])('returns null when the header\'s frame names no file: %s', (_label, stack) => {
        expect(headerFileFromStack(stack)).toBeNull();
    });
});

describe('captureStack', () => {
    it('captures at most the header\'s frame budget, in the default format, and puts Error\'s settings back', () => {
        const ctor = Error as ErrorConstructor & { prepareStackTrace?: unknown };
        const limit = Error.stackTraceLimit;
        const prepare = ctor.prepareStackTrace;
        ctor.prepareStackTrace = () => 'reformatted';
        Error.stackTraceLimit = 1;
        try {
            // Not a tail call (strict-mode JSC would drop the frames of one): the result is used after the call returns.
            const deep = (n: number): string => {
                const stack = n === 0 ? captureStack(Error) : deep(n - 1);
                return `${stack}`;
            };
            const stack = deep(20);
            expect(stack).not.toBe('reformatted');
            expect(stack.split('\n').filter(line => line.trim().startsWith('at '))).toHaveLength(HEADER_STACK_FRAMES);
            expect(Error.stackTraceLimit).toBe(1);
            expect(ctor.prepareStackTrace).toBeInstanceOf(Function);
        } finally {
            Error.stackTraceLimit = limit;
            ctor.prepareStackTrace = prepare;
        }
    });

    it('returns undefined when the error has no string stack', () => {
        // captureStack sets stackTraceLimit on the constructor it is given, so it is a plain writable property here.
        const NoStack = Object.assign(class {
            public readonly stack = undefined;
        }, { stackTraceLimit: 10 });
        expect(captureStack(NoStack as unknown as ErrorConstructor)).toBeUndefined();
    });
});

describe('installLoadSensors', () => {
    describe('S1, the header accessor', () => {
        it('returns the very same namespace on every read and leaves the namespace object untouched', () => {
            const h = harness(['/p/a.ts']);
            const descriptorsBefore = Object.getOwnPropertyDescriptors(h.namespace);
            installLoadSensors(h.deps);

            expect(h.global.__stryker__).toBe(h.namespace);
            expect(h.header('/p/a.ts')).toBe(h.namespace);
            expect(Object.getOwnPropertyDescriptors(h.namespace)).toEqual(descriptorsBefore);
        });

        it('keeps an assigned value, as the data property it replaces would', () => {
            const h = harness(['/p/a.ts']);
            installLoadSensors(h.deps);
            const other = { other: true };

            h.global.__stryker__ = other;

            expect(h.global.__stryker__).toBe(other);
        });

        it('records a candidate whose header reads the namespace during the import loop as by-eager-end, outside any test', () => {
            const h = harness(['/p/a.ts', '/p/b.ts']);
            const sensors = installLoadSensors(h.deps);
            h.test = 'ignored@@test-1';
            h.header('/p/b.ts');
            sensors.markEagerEnd();

            expect(sensors.finish().observed).toEqual([{ file: '/p/b.ts', time: 'by-eager-end', sensor: 'header', testKey: null }]);
        });

        it('records a later load with the test running at that moment, or none between tests', () => {
            const h = harness(['/p/a.ts', '/p/b.ts']);
            const sensors = installLoadSensors(h.deps);
            sensors.markEagerEnd();
            h.test = 'test/x.test.ts@@test-2';
            h.header('/p/a.ts');
            h.test = null;
            h.header('/p/b.ts');

            expect(sensors.finish().observed).toEqual([
                { file: '/p/a.ts', time: 'later', sensor: 'header', testKey: 'test/x.test.ts@@test-2' },
                { file: '/p/b.ts', time: 'later', sensor: 'header', testKey: null },
            ]);
        });

        it('records only the first sighting of a candidate', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a.ts');
            sensors.markEagerEnd();
            h.test = 't@@test-1';
            h.header('/p/a.ts');

            expect(sensors.finish().observed).toEqual([{ file: '/p/a.ts', time: 'by-eager-end', sensor: 'header', testKey: null }]);
        });

        it('ignores a header of a recognised file outside the candidates, and reads by other code', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('/p/not-a-candidate.ts');
            h.stack = plainStack;
            expect(h.read()).toBe(h.namespace);

            const report = sensors.finish();
            expect(report.observed).toEqual([]);
            expect(report.problems).toEqual([]);
        });

        it('takes no stack once every candidate is seen', () => {
            let reads = 0;
            const h = harness(['/p/a.ts'], {}, {});
            const sensors = installLoadSensors({ ...h.deps, readStack: () => {
                reads++;
                return h.stack;
            } });
            h.header('/p/a.ts');
            h.header('/p/b.ts');
            h.header('/p/c.ts');

            expect(reads).toBe(1);
            expect(sensors.finish().observed).toHaveLength(1);
        });

        it('stops recording once finished', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            sensors.finish();
            h.header('/p/a.ts');

            expect(sensors.finish().observed).toEqual([]);
        });
    });

    describe('identity', () => {
        it('matches a header under the candidate\'s E string', () => {
            const h = harness(['/p/a b (1).ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a b (1).ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a b (1).ts']);
        });

        it('matches a header under the candidate\'s realpath', () => {
            const h = harness(['/link/a.ts'], { '/link/a.ts': '/real/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/real/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/link/a.ts']);
        });

        it('resolves a header path that is neither spelling through realpath (a symlink of another name)', () => {
            const h = harness(['/p/a.ts'], { '/p/other-name.ts': '/p/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/p/other-name.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a.ts']);
        });

        it('converts a file: URL with fileURLToPath (percent-encoding, a hash that is a fragment)', () => {
            const h = harness(['/p/a b.ts', '/p/c#d.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('file:///p/a%20b.ts');
            h.header('file:///p/c%23d.ts#fragment');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a b.ts', '/p/c#d.ts']);
        });

        it('removes a query after the last / only', () => {
            const h = harness(['/p/a.ts', '/p/q?x/b.ts', '/p/r']);
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a.ts?v=1');
            h.header('/p/q?x/b.ts?v=2');
            // A ? before the last / belongs to a directory name: /p/r is not this file.
            h.header('/p/r?y/c.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a.ts', '/p/q?x/b.ts']);
        });

        it('never removes a # from a path', () => {
            const h = harness(['/p/a#b.ts', '/p/a']);
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a#b.ts');
            // Not a candidate itself: it would name /p/a if the # and what follows were cut off.
            h.header('/p/a#c.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a#b.ts']);
        });

        it('marks both candidates that share a realpath', () => {
            const h = harness(['/p/a.ts', '/p/alias.ts'], { '/p/alias.ts': '/p/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/a.ts', '/p/alias.ts']);
        });

        it('marks both when two candidates are links to a third path', () => {
            const h = harness(['/l1/a.ts', '/l2/a.ts'], { '/l1/a.ts': '/real/a.ts', '/l2/a.ts': '/real/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/real/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/l1/a.ts', '/l2/a.ts']);
        });

        it('marks every candidate that shares the realpath when the header names one link by its E string', () => {
            const h = harness(['/l1/a.ts', '/l2/a.ts', '/p/b.ts'], { '/l1/a.ts': '/real/a.ts', '/l2/a.ts': '/real/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/l2/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/l1/a.ts', '/l2/a.ts']);
        });

        it('marks the link when the header names the real file by its E string', () => {
            const h = harness(['/p/alias.ts', '/p/a.ts'], { '/p/alias.ts': '/p/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/p/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/p/alias.ts', '/p/a.ts']);
        });

        it('ignores a header file that is no candidate and does not resolve', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('/missing/x.ts');
            const report = sensors.finish();
            expect(report.observed).toEqual([]);
            expect(report.problems).toEqual([]);
        });

        it('keeps a candidate whose realpath cannot be resolved under its E string', () => {
            const h = harness(['/missing/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('/missing/a.ts');
            expect(sensors.finish().observed.map(o => o.file)).toEqual(['/missing/a.ts']);
        });
    });

    describe('S2, the cache', () => {
        it('finds candidates already cached when installed (a project preload loaded them) as by-eager-end', () => {
            const h = harness(['/p/a.ts', '/p/b.ts']);
            h.cached.add('/p/a.ts');
            const sensors = installLoadSensors(h.deps);
            sensors.markEagerEnd();

            expect(sensors.finish().observed).toEqual([{ file: '/p/a.ts', time: 'by-eager-end', sensor: 'cache', testKey: null }]);
        });

        it('finds candidates cached by the end of the import loop as by-eager-end, and at the end of the run as later', () => {
            const h = harness(['/p/a.ts', '/p/b.ts', '/p/c.ts']);
            const sensors = installLoadSensors(h.deps);
            h.cached.add('/p/a.ts');
            sensors.markEagerEnd();
            h.test = 'not used';
            h.cached.add('/p/b.ts');

            expect(sensors.finish().observed).toEqual([
                { file: '/p/a.ts', time: 'by-eager-end', sensor: 'cache', testKey: null },
                { file: '/p/b.ts', time: 'later', sensor: 'cache', testKey: null },
            ]);
        });

        it('finds a candidate cached under its realpath', () => {
            const h = harness(['/link/a.ts'], { '/link/a.ts': '/real/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.cached.add('/real/a.ts');
            expect(sensors.finish().observed.map(o => [o.file, o.sensor])).toEqual([['/link/a.ts', 'cache']]);
        });

        it('marks every candidate that shares the realpath when the cache holds one link\'s E string', () => {
            const h = harness(['/l1/a.ts', '/l2/a.ts', '/p/b.ts'], { '/l1/a.ts': '/real/a.ts', '/l2/a.ts': '/real/a.ts' });
            const sensors = installLoadSensors(h.deps);
            h.cached.add('/l2/a.ts');
            sensors.markEagerEnd();
            expect(sensors.finish().observed).toEqual([
                { file: '/l1/a.ts', time: 'by-eager-end', sensor: 'cache', testKey: null },
                { file: '/l2/a.ts', time: 'by-eager-end', sensor: 'cache', testKey: null },
            ]);
        });

        it('looks a group of spellings of one realpath up once it is found, not once per spelling', () => {
            const links = Array.from({ length: 1000 }, (_, n) => `/l${n}/a.ts`);
            const lookups: string[] = [];
            const cached = new Set([links[0], '/real/b.ts']);
            const cache = new Proxy({}, { has: (_target, key) => {
                lookups.push(String(key));
                return cached.has(String(key));
            } });
            const realpaths = Object.fromEntries([...links.map(link => [link, '/real/a.ts']), ['/p/b.ts', '/real/b.ts'], ['/q/b.ts', '/real/b.ts']]);
            const h = harness([...links, '/p/b.ts', '/q/b.ts'], realpaths, { cache });
            const sensors = installLoadSensors(h.deps);

            // The first spelling of each group is found (b's under its realpath); the others are not looked up.
            expect(lookups).toEqual([links[0], '/p/b.ts', '/real/b.ts']);
            const observed = sensors.finish().observed;
            expect(observed).toHaveLength(1002);
            expect(new Set(observed.map(o => o.file)).size).toBe(1002);
            expect(lookups).toHaveLength(3);
        });

        it('never lists the cache\'s keys', () => {
            const h = harness(['/p/a.ts', '/p/b.ts'], { '/p/b.ts': '/real/b.ts' });
            const sensors = installLoadSensors(h.deps);
            h.header('/p/zzz.ts');
            sensors.markEagerEnd();
            sensors.finish();
            expect(h.listings).toEqual([]);
        });
    });

    describe('problems', () => {
        it('reports a header read whose file cannot be read from the stack, once', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.stack = `Error\n    at ${HEADER_FUNCTION} (native)`;
            expect(h.read()).toBe(h.namespace);
            expect(h.read()).toBe(h.namespace);

            expect(sensors.finish().problems).toEqual([`an instrumented file was evaluated but its path could not be read from the stack (at ${HEADER_FUNCTION} (native))`]);
        });

        it('reports a header read with no stack at all', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.stack = undefined;
            expect(h.read()).toBe(h.namespace);

            expect(sensors.finish().problems).toEqual(['an instrumented file was evaluated but its path could not be read from the stack (no stack)']);
        });

        it('reports a header whose file: URL names no path', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            h.header('file://remote-host/p/a.ts');

            expect(sensors.finish().problems).toEqual([expect.stringMatching(/^an instrumented file was evaluated but its path could not be read/)]);
        });

        it('reports an accessor that is no longer the runner\'s at the end of the run', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            Object.defineProperty(h.global, '__stryker__', { value: {}, configurable: true, writable: true });

            expect(sensors.finish().problems).toEqual(['globalThis.__stryker__ was redefined during the run']);
        });

        it('reports an accessor that was deleted', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors(h.deps);
            delete h.global.__stryker__;

            expect(sensors.finish().problems).toEqual(['globalThis.__stryker__ was redefined during the run']);
        });

        it('turns a throwing bookkeeping step into a problem and still returns the namespace', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors({ ...h.deps, currentTest: () => {
                throw new TypeError('no test');
            } });
            sensors.markEagerEnd();

            expect(h.header('/p/a.ts')).toBe(h.namespace);
            expect(sensors.finish().problems).toEqual(['the load sensors failed: TypeError: no test']);
        });

        it('turns a throwing stack reader into a problem', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors({ ...h.deps, readStack: () => {
                throw new Error('stack');
            } });

            expect(h.global.__stryker__).toBe(h.namespace);
            expect(sensors.finish().problems).toEqual(['the load sensors failed: Error: stack']);
        });

        it('turns a throwing cache lookup into a problem', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors({ ...h.deps, cache: new Proxy({}, { has: () => {
                throw new Error('cache');
            } }) });

            expect(sensors.finish().problems).toEqual(['the load sensors failed: Error: cache']);
        });

        it('survives a thrown value whose description throws', () => {
            const h = harness(['/p/a.ts']);
            const undescribable = {
                toString: () => {
                    throw new Error('again');
                },
            };
            const sensors = installLoadSensors({ ...h.deps, readStack: () => {
                throw undescribable;
            } });

            expect(h.global.__stryker__).toBe(h.namespace);
            expect(sensors.finish().problems).toEqual(['the load sensors failed: an error that cannot be described']);
        });

        it('turns a failing clock into a problem', () => {
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors({ ...h.deps, now: () => {
                throw new Error('clock');
            } });

            expect(h.header('/p/a.ts')).toBe(h.namespace);
            expect(sensors.finish().problems).toEqual(['the load sensors failed: Error: clock']);
        });

        it('turns a clock that fails only on its second reading into a problem', () => {
            const h = harness(['/p/a.ts']);
            let readings = 0;
            const sensors = installLoadSensors({ ...h.deps, now: () => {
                readings++;
                if(readings === 2) {
                    throw new Error('clock went away');
                }
                return readings;
            } });

            expect(sensors.finish().problems).toEqual(['the load sensors failed: Error: clock went away']);
        });

        it('reports an accessor that cannot even be checked at the end of the run', () => {
            const h = harness(['/p/a.ts']);
            let checking = false;
            const global = new Proxy(h.global, {
                getOwnPropertyDescriptor: (target, key) => {
                    if(checking) {
                        throw new Error('no descriptor');
                    }
                    return Reflect.getOwnPropertyDescriptor(target, key);
                },
            });
            const sensors = installLoadSensors({ ...h.deps, global });
            checking = true;

            expect(sensors.finish().problems).toEqual(['globalThis.__stryker__ could not be checked at the end of the run: Error: no descriptor']);
        });

        it('reports a failure to install, without throwing, and observes nothing', () => {
            const h = harness(['/p/a.ts']);
            Object.defineProperty(h.global, '__stryker__', { value: h.namespace, configurable: false });
            const sensors = installLoadSensors(h.deps);

            const report = sensors.finish();
            expect(report.problems).toEqual([expect.stringMatching(/^the load sensors could not be installed: TypeError/)]);
            expect(report.observed).toEqual([]);
        });

        it('does not take a stack again while its own bookkeeping reads the namespace', () => {
            let reads = 0;
            const h = harness(['/p/a.ts']);
            const sensors = installLoadSensors({ ...h.deps, readStack: () => {
                reads++;
                h.read();
                return h.stack;
            } });
            h.header('/p/a.ts');

            expect(reads).toBe(1);
            expect(sensors.finish().observed).toHaveLength(1);
        });
    });

    it('measures its own time on the injected clock', () => {
        const h = harness(['/p/a.ts']);
        const sensors = installLoadSensors(h.deps);
        h.header('/p/a.ts');
        sensors.markEagerEnd();

        // Each of the four timed steps (install lookup, the header read, the loop end, the final lookup) advances the clock by 0.5 between its two readings.
        expect(sensors.finish().sensorMs).toBe(2);
    });
});
