/**
 * Variables that change what bun prints (see bench/README.md). FORCE_COLOR also breaks the
 * inspector-URL scrape, and colours even a number a child prints with console.log.
 */
const OUTPUT_CHANGING_ENV = ['CLAUDECODE', 'AGENT', 'AI_AGENT', 'REPL_ID', 'CURSOR_TRACE_ID', 'GITHUB_ACTIONS', 'FORCE_COLOR', 'NO_COLOR'];

/**
 * Remove those variables, so that every bun child the tests start prints the same wherever the suite
 * runs: a terminal, an AI agent's shell or CI. tests/test-preload.ts calls it once, before any test
 * file loads. A test of one of the variables sets it itself. They are deleted, not emptied: bun takes
 * an empty FORCE_COLOR as set.
 *
 * Bun.spawn and Bun.spawnSync give a child the environment bun started with unless they are passed
 * one, so a test that starts bun with them passes `env: process.env` (node:child_process does not need it).
 */
export function removeOutputChangingEnv(): void {
    for(const name of OUTPUT_CHANGING_ENV) {
        Reflect.deleteProperty(process.env, name);
    }
}

/**
 * Remember process.env as it is now. The returned function puts it back: keys
 * added since are deleted, changed or removed keys get their old values. It
 * edits process.env in place, never replacing the object (assigning a plain
 * object to process.env detaches it from the real environment that child
 * processes inherit).
 *
 * Take it in the beforeEach (or beforeAll) of the test (or file) that changes
 * the environment and call it in the matching afterEach (or afterAll).
 */
export function rememberEnv(): () => void {
    const saved = { ...process.env };
    return () => {
        for(const key of Object.keys(process.env)) {
            if(!Object.hasOwn(saved, key)) {
                Reflect.deleteProperty(process.env, key);
            }
        }
        for(const [key, value] of Object.entries(saved)) {
            if(process.env[key] !== value) {
                process.env[key] = value;
            }
        }
    };
}
