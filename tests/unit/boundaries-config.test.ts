/**
 * The module boundary policy (boundaries.config.mjs) and the mutation config
 * (stryker.conf.mjs) agree: every file of a module the policy calls live, one
 * that runs in a process the runner starts, is left out of mutation. A file
 * added to a live module but not to the mutate exclusions would record its own
 * mutants as covered by whatever test is running.
 *
 * stryker.conf.mjs is read as text: importing it loads the built plugin and
 * writes the derived checker tsconfig.
 */

import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import picomatch from 'picomatch';
import { liveModules } from '../../boundaries.config.mjs';

const ROOT = path.join(import.meta.dir, '..', '..');

/** The `mutate` patterns of stryker.conf.mjs, in order. */
async function mutatePatterns(): Promise<string[]> {
    const text = await Bun.file(path.join(ROOT, 'stryker.conf.mjs')).text();
    const list = /^ *mutate: *\[(?<items>[^\]]*)\]/m.exec(text)?.groups?.items;
    if(list === undefined) {
        throw new Error('stryker.conf.mjs has no `mutate: [...]` list');
    }
    return [...list.matchAll(/'(?<pattern>[^']*)'/g)].map(match => match.groups!.pattern);
}

/** Whether Stryker mutates `file`: the last of `patterns` that matches it decides, and a `!` pattern excludes. */
function isMutated(file: string, patterns: readonly string[]): boolean {
    let mutated = false;
    for(const pattern of patterns) {
        const negated = pattern.startsWith('!');
        if(picomatch(negated ? pattern.slice(1) : pattern)(file)) {
            mutated = !negated;
        }
    }
    return mutated;
}

describe('boundaries.config.mjs and stryker.conf.mjs', () => {
    const liveFiles = Object.values(liveModules).flat();

    it('names live files that exist', async () => {
        expect(liveFiles.length).toBeGreaterThan(0);
        const missing: string[] = [];
        for(const file of liveFiles) {
            // eslint-disable-next-line no-await-in-loop -- a handful of files
            if(!await Bun.file(path.join(ROOT, file)).exists()) {
                missing.push(file);
            }
        }
        expect(missing).toEqual([]);
    });

    it('leaves every file of a live module out of mutation', async () => {
        const patterns = await mutatePatterns();

        expect(liveFiles.filter(file => isMutated(file, patterns))).toEqual([]);
    });

    it('still mutates the runner side, so the check reads the patterns as Stryker does', async () => {
        const patterns = await mutatePatterns();

        expect(['src/bun-test-runner.ts', 'src/coverage/import-scan-runner.ts', 'src/utils/test-name.ts'].filter(file => !isMutated(file, patterns))).toEqual([]);
    });
});
