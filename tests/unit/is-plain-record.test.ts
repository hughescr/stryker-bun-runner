/**
 * Unit tests for utils/is-plain-record: the guard every record validator runs
 * before it reads a field.
 */

import { describe, expect, it } from 'bun:test';
import { isPlainRecord } from '../../src/utils/is-plain-record.js';

describe('isPlainRecord', () => {
    it.each([
        ['null', null],
        ['undefined', undefined],
        ['a number', 1],
        ['a string', 'text'],
        ['a boolean', true],
        ['an array', []],
        ['an array of objects', [{ a: 1 }]],
    ])('is false for %s', (_case, value) => {
        expect(isPlainRecord(value)).toBe(false);
    });

    it.each([
        ['an empty object', {}],
        ['an object with fields', { file: '/a.ts' }],
        ['an object without a prototype', Object.create(null) as object],
    ])('is true for %s', (_case, value) => {
        expect(isPlainRecord(value)).toBe(true);
    });
});
