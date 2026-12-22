import { describe, expect, it } from 'bun:test';
import { buildPrintedNames, buildPrintedTestIndex, testsPrintedAs } from '../../src/utils/printed-test-names.js';

describe('buildPrintedNames', () => {
    it('keeps the names an id does not say, and those of ids that end like a numbered one', () => {
        const names = buildPrintedNames(['same', 'a_b', 'x [0]', 'x [1]', 'y [12]', 'z [1] z', 'unknown'], ['same', 'a\tb', 'x', 'x [1]', 'y [12]', 'z [1] z', undefined]);

        expect([...names]).toEqual([['a_b', 'a\tb'], ['x [0]', 'x'], ['x [1]', 'x [1]'], ['y [12]', 'y [12]']]);
    });
});

describe('testsPrintedAs', () => {
    /** The ids credited for a line, given each test's id and what bun prints for it. */
    function credited(line: string, tests: Record<string, string>): readonly string[] {
        return testsPrintedAs(line, buildPrintedTestIndex(new Set(Object.keys(tests)), new Map(Object.entries(tests))));
    }

    it.each([
        ['with its time', 'x [0.03ms]'],
        ['without a time', 'x'],
        ['after a retry', 'x (attempt 2) [12ms]'],
        ['after many retries', 'x (attempt 12)'],
        ['in a repeat', 'x (run 3) [0.03ms]'],
        ['in a repeat of a retry', 'x (attempt 2) (run 13)'],
    ])('credits a test %s', (_how, line) => {
        expect(credited(line, { x: 'x', y: 'y' })).toEqual(['x']);
    });

    it.each([
        ['a time inside the name', 'x [0.03ms] y', 'x y'],
        ['an attempt inside the name', 'x (attempt 2) y', 'x y'],
        ['a run inside the name', 'x (run 2) y', 'x y'],
        ['another name', 'z', 'x'],
        ['another case', 'X', 'x'],
        ['a space more', ' x', 'x'],
        ['the normalized form of a known name', 'a_b', 'a\tb'],
    ])('credits nobody for %s', (_what, line, name) => {
        expect(credited(line, { id: name })).toEqual([]);
    });

    it.each([
        ['x (attempt 2)', { x: 'x', twin: 'x (attempt 2)' }],
        ['x (run 2)', { x: 'x', twin: 'x (run 2)' }],
        ['x (attempt 2) (run 2)', { x: 'x (attempt 2)', twin: 'x' }],
        ['x [0.03ms]', { x: 'x', twin: 'x [0.03ms]' }],
        ['red', { red: 'red', twin: '\u001B[31mred\u001B[0m' }],
    ])('credits nobody for %s when two tests of different names can print it', (line, tests) => {
        expect(credited(line, tests)).toEqual([]);
    });

    it('credits every test of one name', () => {
        expect(credited('x [1ms]', { 'x [0]': 'x', 'x [1]': 'x', 'x [2]': 'x [2]' })).toEqual(['x [0]', 'x [1]']);
    });

    it('reads a missing title of a describe block as left out, or as a title', () => {
        const tests = { 'a > (unnamed) > x [0]': 'a > x', 'a > y': 'a > y' };

        expect(credited('a > x', tests)).toEqual(['a > (unnamed) > x [0]']);
        expect(credited('a > (unnamed) > x', tests)).toEqual(['a > (unnamed) > x [0]']);
        expect(credited('(unnamed)', { '(unnamed)': '(unnamed)' })).toEqual(['(unnamed)']);
    });

    it('credits a test whose title holds colour codes', () => {
        expect(credited('red', { id: '\u001B[31mred\u001B[0m' })).toEqual(['id']);
    });

    describe('a name over several lines', () => {
        it('is never credited: the rest of it is not read', () => {
            expect(credited('x', { id: 'x\ny' })).toEqual([]);
        });

        it('makes an untimed line that can be its start credit nobody', () => {
            expect(credited('x', { x: 'x', id: 'x\ny' })).toEqual([]);
        });

        it('does not start on a line that ends in bun\'s time', () => {
            expect(credited('x [1ms]', { x: 'x', id: 'x\ny' })).toEqual(['x']);
        });

        it('can hold a time itself', () => {
            expect(credited('x [1ms]', { x: 'x', id: 'x [1ms]\ny' })).toEqual([]);
        });
    });

    describe('without recorded names', () => {
        const guessing = (line: string, ...ids: string[]): readonly string[] => testsPrintedAs(line, buildPrintedTestIndex(new Set(ids), new Map()));

        it('reads an id as the name, and a numbered one as the name with or without its number', () => {
            expect(guessing('x [1ms]', 'x [0]', 'x [1]')).toEqual(['x [0]', 'x [1]']);
            expect(guessing('x [1] [1ms]', 'x [0]', 'x [1]')).toEqual(['x [1]']);
        });

        it('credits nobody when another id\'s name fits too', () => {
            expect(guessing('x (attempt 2)', 'x', 'x (attempt 2)')).toEqual([]);
        });

        it('credits nobody when no id fits', () => {
            expect(guessing('x', 'y', 'z')).toEqual([]);
            expect(guessing('Stryker was here', 'x', 'x [1]')).toEqual([]);
        });

        it('does not take a numbered id for the name of a test that has no number', () => {
            expect(guessing('x', 'x', 'x [1]')).toEqual(['x']);
        });

        it('compares the normalized line', () => {
            expect(guessing('a\tb [1ms]', 'a_b')).toEqual(['a_b']);
        });
    });
});
