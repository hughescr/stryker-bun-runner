/**
 * The installed Stryker instrumenter, as Stryker's core resolves it, for
 * integration tests that need real instrumented code: the real header (which
 * the load sensors watch), real mutant switches and real `++hitCount` (which
 * the witness rides on).
 */

import path from 'node:path';

/** One mutant the instrumenter placed. */
export interface PlacedMutant {
    readonly id:          string
    readonly fileName:    string
    readonly mutatorName: string
    readonly replacement: string
    /** `Ignored` for a mutant a disable comment turned off: the instrumenter does not place it in the code. */
    readonly status?:     string
}

/** What {@link instrument} returns: each file's instrumented content, and the mutants placed in them. */
export interface Instrumented {
    readonly files:   Readonly<Record<string, string>>
    readonly mutants: readonly PlacedMutant[]
}

interface InstrumenterModule {
    Instrumenter: new (logger: unknown) => {
        instrument(files: { name: string, mutate: boolean, content: string }[], options: unknown): Promise<{ files: { name: string, content: string }[], mutants: PlacedMutant[] }>
    }
}

const SILENT_LOGGER = {
    debug:          () => undefined,
    info:           () => undefined,
    warn:           () => undefined,
    error:          () => undefined,
    trace:          () => undefined,
    fatal:          () => undefined,
    isDebugEnabled: () => false,
    isTraceEnabled: () => false,
    isInfoEnabled:  () => false,
    isWarnEnabled:  () => false,
    isErrorEnabled: () => false,
    isFatalEnabled: () => false,
};

/**
 * Instrument `sources` (absolute file name -> content) in one call, as Stryker
 * does: mutant ids are numbered across all of them.
 *
 * Babel, inside the instrumenter, warns on stderr about the age of its browser
 * data unless BROWSERSLIST_IGNORE_OLD_DATA is set; the caller sets it for the
 * file if the noise matters.
 */
export async function instrument(sources: Readonly<Record<string, string>>): Promise<Instrumented> {
    const core = await Bun.resolve('@stryker-mutator/core', import.meta.dir);
    // ast-grep-ignore: no-test-dynamic-await-import -- core's own copy of the instrumenter, a nested dependency found only by path
    const { Instrumenter } = await import(await Bun.resolve('@stryker-mutator/instrumenter', path.dirname(core))) as InstrumenterModule;
    const files = Object.entries(sources).map(([name, content]) => ({ name, mutate: true, content }));
    const result = await new Instrumenter(SILENT_LOGGER).instrument(files, { plugins: null, excludedMutations: [], ignorers: [], noHeader: false });
    return {
        files:   Object.fromEntries(result.files.map(file => [file.name, file.content])),
        mutants: result.mutants.map(({ id, fileName, mutatorName, replacement, status }) => ({ id, fileName, mutatorName, replacement, ...status === undefined ? {} : { status } })),
    };
}

/** The ids of the mutants of `fileName` with this mutator and replacement (the caller expects one). */
export function mutantIds(instrumented: Instrumented, fileName: string, mutatorName: string, replacement: string): string[] {
    return instrumented.mutants
        .filter(mutant => mutant.fileName === fileName && mutant.mutatorName === mutatorName && mutant.replacement === replacement)
        .map(mutant => mutant.id);
}
