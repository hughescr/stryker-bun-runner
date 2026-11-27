/**
 * Whether `value` is a non-null object that is not an array: what a validator
 * of a JSON object must check before it reads any field. Destructuring a
 * primitive (or `value ?? {}` for null) instead reads its fields from a
 * prototype, so a polluted `Object.prototype` would supply them.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
