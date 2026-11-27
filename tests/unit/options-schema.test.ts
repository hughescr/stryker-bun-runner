/**
 * The bun.dryRunOutputFile option as the JSON schema Stryker validates the options with declares it.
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
