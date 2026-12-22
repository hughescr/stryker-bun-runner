import { describe, expect, it } from 'bun:test';
import { duplicateNumbers } from '../../src/utils/duplicate-suffix.js';

describe('duplicateNumbers', () => {
    it('numbers from 0', () => {
        expect(duplicateNumbers('x', 3, new Set(['x', 'y [0]']))).toEqual([0, 1, 2]);
    });

    it('skips every number that is another test\'s title', () => {
        expect(duplicateNumbers('x', 3, new Set(['x', 'x [0]', 'x [2]']))).toEqual([1, 3, 4]);
    });
});
