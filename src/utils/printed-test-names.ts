/**
 * Which dry-run test a mutant run's `(fail)` line names.
 *
 * Bun prints a name as it is. An id is that name normalized and possibly numbered, so different
 * names can share an id's text, and a line is compared with what bun prints for each test instead.
 * Crediting the wrong test is worse than crediting none (Stryker's incremental mode reuses the
 * credit), so a line that fits tests of different names credits none of them.
 */

import { stripAnsi } from './strip-ansi.js';
import { hasUnnamedLevel, normalizeTestName } from './test-name.js';

/** The number that tells tests with the same name apart in their ids (see duplicate-suffix.ts). */
export const NUMBERED_NAME_RE = / \[\d+\]$/;

/** The timing that ends a result line; bun leaves it out for a test that took at most 10 µs. */
export const RESULT_TIMING_RE = / \[[0-9.]+ms\]$/;
/** What bun prints after the name of a test it ran more than once (`retry`, `repeats`), in this order. */
const ATTEMPT_NOTE = / \(attempt \d+\)$/;
const RUN_NOTE = / \(run \d+\)$/;

interface PrintedTest {
    readonly id:      string
    /** The whole name as bun prints it, after its file. */
    readonly name:    string
    /** Whether the name goes on after its first line, the only one the runner reads. */
    readonly cut:     boolean
    /** Whether the name was made from the id, because the dry run recorded none. */
    readonly guessed: boolean
}

/** The dry run's tests by the line that bun prints for them (its first, without colour codes). */
export type PrintedTestIndex = ReadonlyMap<string, readonly PrintedTest[]>;

/**
 * What bun prints for each test, for the ids that do not say it: those that differ from it, and
 * those that end like a numbered one.
 *
 * @param printed - What bun prints for each of `ids`, in the same order; undefined when unknown
 */
export function buildPrintedNames(ids: readonly string[], printed: readonly (string | undefined)[]): Map<string, string> {
    const printedNames = new Map<string, string>();
    for(const [i, id] of ids.entries()) {
        const name = printed[i];
        if(name !== undefined && (name !== id || NUMBERED_NAME_RE.test(id))) {
            printedNames.set(id, name);
        }
    }
    return printedNames;
}

/**
 * @param ids - The dry-run test ids
 * @param printedNames - See {@link buildPrintedNames}. An id without an entry is what bun prints, or
 *          that with a number. One with a missing title is also what a title '(unnamed)' would print (tests with the same name all get one, so not beside an id without it).
 */
export function buildPrintedTestIndex(ids: ReadonlySet<string>, printedNames: ReadonlyMap<string, string>): PrintedTestIndex {
    const index = new Map<string, PrintedTest[]>();
    for(const id of ids) {
        const recorded = printedNames.get(id);
        const unnumbered = id.replace(NUMBERED_NAME_RE, '');
        const isAlsoUnnumbered = recorded === undefined ? !ids.has(unnumbered) : hasUnnamedLevel(id);
        const name = recorded ?? id;
        for(const printed of new Set([name, isAlsoUnnumbered ? unnumbered : name])) {
            const [firstLine, ...rest] = printed.split('\n');
            const line = stripAnsi(firstLine);
            const test = { id, name: printed, cut: rest.length > 0, guessed: recorded === undefined };
            const sameLine = index.get(line);
            if(sameLine) {
                sameLine.push(test);
            } else {
                index.set(line, [test]);
            }
        }
    }
    return index;
}

/**
 * The ids of the tests that `line` names: one, or several that have the very same name, which
 * nothing in the output tells apart. None when no test has that name, when tests of different names
 * fit, or when the name can be one that spans lines: the output does not say where such a name ends.
 *
 * @param line - A result line after its `(fail)`, with the file it is under before it
 */
export function testsPrintedAs(line: string, index: PrintedTestIndex): readonly string[] {
    const untimed = line.replace(RESULT_TIMING_RE, '');
    const withoutRun = untimed.replace(RUN_NOTE, '');
    const readings = new Set([line, untimed, withoutRun, withoutRun.replace(ATTEMPT_NOTE, '')]);
    const fitting = [...readings].flatMap(reading => [
        // Bun's timing comes after the whole name, so a name that goes on after this line has none here.
        ...(index.get(reading) ?? []).filter(test => !test.cut || reading === line),
        // A name made from an id has the id's normalized text.
        ...(index.get(normalizeTestName(reading)) ?? []).filter(test => test.guessed),
    ]);
    const names = new Set(fitting.map(test => test.name));
    return names.size === 1 && !fitting[0].cut ? [...new Set(fitting.map(test => test.id))] : [];
}
