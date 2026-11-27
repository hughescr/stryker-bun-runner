/**
 * Run `run` while `Object.prototype` carries `fields` (non-enumerable, so that
 * the test framework's own `for…in` walks do not see them), and remove them
 * again however `run` ends. For tests of validators that must not read a
 * field a primitive or null inherits.
 */
export async function withPollutedObjectPrototype<T>(fields: Readonly<Record<string, unknown>>, run: () => T | Promise<T>): Promise<T> {
    const names = Object.keys(fields);
    for(const name of names) {
        Object.defineProperty(Object.prototype, name, { value: fields[name], configurable: true, writable: true, enumerable: false });
    }
    try {
        return await run();
    } finally {
        for(const name of names) {
            delete (Object.prototype as Record<string, unknown>)[name];
        }
    }
}
