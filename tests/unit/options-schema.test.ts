/**
 * The bun.dryRunOutputFile, bun.alwaysImport and bun.importDiscovery options as
 * the JSON schema Stryker validates the options with declares them.
 */

import { describe, expect, it } from 'bun:test';
import { strykerValidationSchema } from '../../src/index.js';

describe('the bun.dryRunOutputFile option in the validation schema', () => {
    const bun = strykerValidationSchema.properties.bun;
    const option = bun.properties.dryRunOutputFile;

    it('is a non-empty string, with no default: without it nothing is written', () => {
        expect(option.type).toBe('string');
        expect(option.minLength).toBe(1);
        expect('default' in option).toBe(false);
    });

    it('says in its description what the file is, where a relative path resolves, and what is removed from it', () => {
        expect(option.description).toBe(
            'A file to write the dry run\'s complete `bun test` output (stdout and stderr) to when the dry run\'s data-completeness check fails; without it nothing is written. '
            + 'A relative path resolves against the directory Stryker was started in, not the sandbox. The file is replaced by each failure and created with mode 0600. '
            + 'Colour codes, inspector addresses and this run\'s tokens are removed from it; anything else the tests print is saved as printed, so check it before sharing it.'
        );
    });

    it('leaves the schema closed to unknown options', () => {
        expect(bun.additionalProperties).toBe(false);
        expect(Object.keys(bun.properties)).toContain('dryRunOutputFile');
    });
});

describe('the bun.alwaysImport option in the validation schema', () => {
    const bun = strykerValidationSchema.properties.bun;
    const option = bun.properties.alwaysImport;

    it('is either the string \'all\' or a list of non-empty patterns that are not negated, with no default', () => {
        expect(option.oneOf).toEqual([
            { type: 'string', 'enum': ['all'] },
            { type: 'array', items: { type: 'string', minLength: 1, pattern: '^[^!]' } },
        ]);
        expect('default' in option).toBe(false);
        const pattern = new RegExp(option.oneOf[1].items?.pattern ?? '');
        expect(['src/**', './src/a.ts', '.config/x.ts'].map(entry => pattern.test(entry))).toEqual([true, true, true]);
        expect(pattern.test('!src/main.ts')).toBe(false);
    });

    it('says in its description what it keeps, what the patterns are matched against, and what is reported', () => {
        expect(option.description).toBe(
            'Files matched by mutate that the dry run imports before the tests even when no test loads them, so that their module-level code runs before any test. '
            + '\'all\' imports every file mutate matches, in one run of the tests. A list holds glob patterns, matched against the project-relative paths of the files mutate matches (dot paths included); '
            + 'a file is kept when any pattern matches it. Negated patterns (!...) are not supported. A pattern that matches none of those files is reported at warn.'
        );
    });

    it('is part of the closed bun options', () => {
        expect(bun.additionalProperties).toBe(false);
        expect(Object.keys(bun.properties)).toContain('alwaysImport');
    });
});

describe('the bun.importDiscovery option in the validation schema', () => {
    const bun = strykerValidationSchema.properties.bun;
    const option = bun.properties.importDiscovery;

    it('is \'scan\' or \'run\', \'scan\' by default', () => {
        expect(option.type).toBe('string');
        expect(option.enum).toEqual(['scan', 'run']);
        expect(option.default).toBe('scan');
    });

    it('says in its description what each value does', () => {
        expect(option.description).toBe(
            'How the dry run establishes which mutated files the tests load. \'scan\' (default): the runner reads the imports of the test files and preloads, '
            + 'and runs the tests once when that settles it; otherwise it first observes a plain run of the tests. '
            + '\'run\': a plain run of the tests is always observed first, unless the files the tests import, with alwaysImport, already cover every mutated file.'
        );
    });

    it('is part of the closed bun options', () => {
        expect(Object.keys(bun.properties)).toContain('importDiscovery');
    });
});
