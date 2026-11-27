/**
 * Unit tests for discoverTestFiles
 */

import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm, mkdir, writeFile, symlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, it, expect, beforeEach, afterEach, mock } from 'bun:test';
import { discoverTestFiles, expandTestFileEntries, findBuildOutputTestFiles } from '../../src/utils/test-file-discovery.js';
import { resetFsMocks } from '../test-preload.js';

// These tests work on real temp directories, through the preload's pass-through
// fs mocks, which record every call: clear them after each test.
afterEach(() => {
    resetFsMocks();
});

describe('discoverTestFiles (symlink handling)', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-symlink-test-'));
    });

    afterEach(async () => {
        await rm(tmpDir, { recursive: true, force: true });
    });

    it('discovers test files inside a symlinked directory', async () => {
        // Create a real directory with a test file
        const realDir = path.join(tmpDir, 'real-sub');
        await mkdir(realDir);
        await writeFile(path.join(realDir, 'foo.test.ts'), '');

        // Create a symlink pointing to that directory
        const linkDir = path.join(tmpDir, 'link-sub');
        await symlink(realDir, linkDir);

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.some(f => f.includes('foo.test.ts'))).toBe(true);
    });

    it('discovers a symlinked test file directly', async () => {
        // Create a real test file in a subdirectory
        const realFile = path.join(tmpDir, 'real.test.ts');
        await writeFile(realFile, '');

        // Create a symlink to the file in the same dir under a different name
        const subDir = path.join(tmpDir, 'sub');
        await mkdir(subDir);
        const linkedFile = path.join(subDir, 'linked.test.ts');
        await symlink(realFile, linkedFile);

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // Both the real file and the symlinked file should be discovered
        expect(result!.some(f => f.includes('real.test.ts'))).toBe(true);
        expect(result!.some(f => f.includes('linked.test.ts'))).toBe(true);
    });

    it('terminates without hanging when a symlink creates a self-referential loop', async () => {
        // Create a directory that symlinks back to the root (loop)
        const loopLink = path.join(tmpDir, 'loop');
        await symlink(tmpDir, loopLink);

        // Add a real test file so discovery returns something
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');

        // Should resolve without hanging (loop is detected via realpath tracking)
        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.some(f => f.includes('real.test.ts'))).toBe(true);
    });

    it('silently skips a broken symlink and still discovers real test files', async () => {
        // Create a broken symlink (points to a non-existent target)
        const broken = path.join(tmpDir, 'broken-link.test.ts');
        await symlink(path.join(tmpDir, 'does-not-exist.test.ts'), broken);

        // Also create a real test file
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');

        const mockLogger = {
            debug: mock(),
            warn:  mock(),
        };

        const result = await discoverTestFiles(tmpDir, mockLogger);
        expect(result).toBeDefined();
        expect(result!.some(f => f.includes('real.test.ts'))).toBe(true);
        // The broken symlink must not cause an unhandled rejection
        // A debug warning should have been logged for the broken symlink

        expect(mockLogger.debug).toHaveBeenCalledWith(
            expect.stringContaining('broken symlink'),
            expect.stringContaining('broken-link.test.ts')
        );
    });

    it('does not descend into a symlinked directory that resolves to node_modules', async () => {
        // Simulate: vendor → node_modules/some-package/tests (realistic scenario)
        const nodeModules = path.join(tmpDir, 'node_modules', 'some-package', 'tests');
        await mkdir(nodeModules, { recursive: true });
        await writeFile(path.join(nodeModules, 'pkg.test.ts'), '');

        const vendor = path.join(tmpDir, 'vendor');
        await symlink(nodeModules, vendor);

        const mockLogger = {
            debug: mock(),
            warn:  mock(),
        };

        const result = await discoverTestFiles(tmpDir, mockLogger);
        // The symlinked vendor directory resolves into node_modules — must not be descended.
        const discovered = result ?? [];
        expect(discovered.some(f => f.includes('pkg.test.ts'))).toBe(false);

        expect(mockLogger.debug).toHaveBeenCalledWith(
            expect.stringContaining('excluded path'),
            expect.any(String),
            expect.stringContaining('node_modules')
        );
    });

    it('does not descend into a symlinked directory that resolves inside .git', async () => {
        // Simulate: cache → .git/objects
        const gitObjects = path.join(tmpDir, '.git', 'objects');
        await mkdir(gitObjects, { recursive: true });
        await writeFile(path.join(gitObjects, 'obj.test.ts'), '');

        const cache = path.join(tmpDir, 'cache');
        await symlink(gitObjects, cache);

        const result = await discoverTestFiles(tmpDir);
        const discovered = result ?? [];
        expect(discovered.some(f => f.includes('obj.test.ts'))).toBe(false);
    });

    it('does descend into a symlinked directory that resolves to a legitimate test directory', async () => {
        // Regression guard: a symlink to a real test directory MUST be followed.
        const realTests = path.join(tmpDir, 'real-tests');
        await mkdir(realTests);
        await writeFile(path.join(realTests, 'legit.test.ts'), '');

        const linkTests = path.join(tmpDir, 'linked-tests');
        await symlink(realTests, linkTests);

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // Both the original and the symlinked directory should yield the test file.
        expect(result!.some(f => f.includes('legit.test.ts'))).toBe(true);
    });

    // ── handleSymlinkDir: only-via-symlink discovery (kills mutants 1514/1519) ──
    it('discovers test files reachable ONLY through a symlinked directory pointing outside the walk root', async () => {
        // The file must not exist anywhere directly inside tmpDir — it is only reachable
        // through the symlink.  This ensures handleSymlinkDir's ctx.walk() call (L72) is
        // the ONLY path that adds the file.
        // Kills ConditionalExpression 1514 (hasExcludedAncestor → true) and
        // BlockStatement 1519 (removing ctx.walk body): both prevent the file from being found.
        const externalDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-ext-target-'));
        try {
            // File ONLY reachable via symlink (not directly inside tmpDir)
            await writeFile(path.join(externalDir, 'only-via-symlink.test.ts'), '');

            // The symlink itself lives inside tmpDir under a non-excluded name
            const linkToExternal = path.join(tmpDir, 'external-tests');
            await symlink(externalDir, linkToExternal);

            const result = await discoverTestFiles(tmpDir);
            expect(result).toBeDefined();
            // Must be found via the symlink (only path to the file)
            expect(result!.some(f => f.includes('only-via-symlink.test.ts'))).toBe(true);
        } finally {
            await rm(externalDir, { recursive: true, force: true });
        }
    });

    // ── handleSymlinkDir: excluded entry name (mutant 1508/1509) ────────────
    it('skips a symlinked directory whose entry name is an excluded dir (e.g. node_modules)', async () => {
        // A symlink named "node_modules" inside a tmp dir should be skipped because
        // the ENTRY NAME matches the excludedDirs set — regardless of where it points.
        // The test file must only be reachable through the symlink (not via any other path).
        const externalDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-nm-target-'));
        try {
            await writeFile(path.join(externalDir, 'hidden.test.ts'), '');

            // Symlink named "node_modules" — the name itself triggers the exclusion
            const nmLink = path.join(tmpDir, 'node_modules');
            await symlink(externalDir, nmLink);

            // Also add a real test file in tmpDir root so result isn't undefined
            await writeFile(path.join(tmpDir, 'real.test.ts'), '');

            const result = await discoverTestFiles(tmpDir);
            // hidden.test.ts is ONLY reachable via the "node_modules" symlink — must NOT appear
            expect(result).toBeDefined();
            expect(result!.some(f => f.includes('hidden.test.ts'))).toBe(false);
            expect(result!.some(f => f.includes('real.test.ts'))).toBe(true);
        } finally {
            await rm(externalDir, { recursive: true, force: true });
        }
    });

    it('skips a symlink named ".stryker-tmp"', async () => {
        const externalDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-excl-target-'));
        try {
            await writeFile(path.join(externalDir, 'secret.test.ts'), '');

            const strykerLink = path.join(tmpDir, '.stryker-tmp');
            await symlink(externalDir, strykerLink);

            // Real test file so result isn't undefined
            await writeFile(path.join(tmpDir, 'legit.test.ts'), '');

            const result = await discoverTestFiles(tmpDir);
            expect(result).toBeDefined();
            expect(result!.some(f => f.includes('secret.test.ts'))).toBe(false);
            expect(result!.some(f => f.includes('legit.test.ts'))).toBe(true);
        } finally {
            await rm(externalDir, { recursive: true, force: true });
        }
    });

    // ── handleSymlinkFile: non-test-extension symlinked file (mutant 1523/1524) ──
    it('does not include a symlinked file with a non-test extension', async () => {
        const realFile = path.join(tmpDir, 'util.ts');
        await writeFile(realFile, '');

        // Symlink to a non-test file in a sub-dir (it is a symbolic link file)
        const subDir = path.join(tmpDir, 'sub');
        await mkdir(subDir);
        const linkFile = path.join(subDir, 'util-link.ts');
        await symlink(realFile, linkFile);

        // Also add a real test file so discoverTestFiles doesn't return undefined
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // The symlinked non-test file should NOT be included
        expect(result!.every(f => !f.includes('util-link.ts'))).toBe(true);
    });

    // ── handleSymlinkFile: excluded ancestor (mutant 1525) ───────────────────
    it('does not include a symlinked test file whose target is inside node_modules', async () => {
        // A symlink to a test file whose real path passes through node_modules
        const nmDir = path.join(tmpDir, 'node_modules', 'pkg');
        await mkdir(nmDir, { recursive: true });
        const realTestFile = path.join(nmDir, 'hidden.test.ts');
        await writeFile(realTestFile, '');

        // Symlink named like a test file in the root — but pointing into node_modules
        const linkedTestFile = path.join(tmpDir, 'linked.test.ts');
        await symlink(realTestFile, linkedTestFile);

        // Add a real test file so discovery doesn't short-circuit to undefined
        await writeFile(path.join(tmpDir, 'legit.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // The symlinked file resolves into node_modules — must not be included
        expect(result!.every(f => !f.includes('linked.test.ts'))).toBe(true);
        // The real test file IS included
        expect(result!.some(f => f.includes('legit.test.ts'))).toBe(true);
    });

    // ── handleSymlink: stat returns file branch (mutant 1540) ────────────────
    it('discovers a symlinked test file without treating it as a directory', async () => {
        // When stat.isFile() is true for a symlink, it should be handled as a file,
        // not a directory. The result must include exactly one test file entry.
        const realFile = path.join(tmpDir, 'real.test.ts');
        await writeFile(realFile, '');

        const subDir = path.join(tmpDir, 'sub');
        await mkdir(subDir);
        const linkedFile = path.join(subDir, 'linked.test.ts');
        await symlink(realFile, linkedFile);

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // Both real and linked are found (they point to the same content but different paths)
        expect(result!.some(f => f.includes('real.test.ts'))).toBe(true);
        expect(result!.some(f => f.includes('linked.test.ts'))).toBe(true);
        // Should NOT have duplicate entries
        const realCount = result!.filter(f => f.includes('real.test.ts')).length;
        expect(realCount).toBe(1);
    });

    // ── processEntry: regular file without test extension (mutant 1551/1554/1556) ─
    it('discovers regular test files when the walk root itself lies under .stryker-tmp (a Stryker sandbox)', async () => {
        // The excluded-target check applies to symlink targets only: a sandbox's own files
        // all resolve under .stryker-tmp and must still be found.
        const sandbox = path.join(tmpDir, '.stryker-tmp', 'sandbox-1');
        await mkdir(path.join(sandbox, 'tests'), { recursive: true });
        await writeFile(path.join(sandbox, 'tests', 'a.test.ts'), '');

        expect(await discoverTestFiles(sandbox)).toEqual(['tests/a.test.ts']);
    });

    it('does not include a test-named symlink whose target is neither a file nor a directory (a device)', async () => {
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');
        await symlink('/dev/null', path.join(tmpDir, 'device.test.ts'));

        expect(await discoverTestFiles(tmpDir)).toEqual(['real.test.ts']);
    });

    it('does not include a test-named entry that is not a regular file (a FIFO)', async () => {
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');
        await promisify(execFile)('/usr/bin/mkfifo', [path.join(tmpDir, 'pipe.test.ts')]);

        expect(await discoverTestFiles(tmpDir)).toEqual(['real.test.ts']);
    });

    it('ignores regular files without a test extension', async () => {
        // Kills ConditionalExpression mutants at line 134: entry.isFile() && testFileRe.test(entry.name)
        // If entry.isFile() is always true, non-test files would be erroneously included.
        await writeFile(path.join(tmpDir, 'README.md'), '');
        await writeFile(path.join(tmpDir, 'util.ts'), '');
        await writeFile(path.join(tmpDir, 'valid.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.every(f => f.endsWith('.test.ts') || f.endsWith('.spec.ts'))).toBe(true);
        expect(result!.some(f => f.includes('README.md'))).toBe(false);
        expect(result!.some(f => f.includes('util.ts'))).toBe(false);
        expect(result!.some(f => f.includes('valid.test.ts'))).toBe(true);
    });

    it('includes only test files matching the test file regex (entry.isFile && testFileRe.test)', async () => {
        // Kills LogicalOperator mutant 1556: entry.isFile() || testFileRe.test(...) → both sides must be true
        await writeFile(path.join(tmpDir, 'a.test.ts'), '');
        await writeFile(path.join(tmpDir, 'b.spec.js'), '');
        await writeFile(path.join(tmpDir, 'c.ts'), '');        // no test extension
        await writeFile(path.join(tmpDir, 'd.js'), '');        // no test extension

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.length).toBe(2);
        expect(result!.some(f => f.includes('a.test.ts'))).toBe(true);
        expect(result!.some(f => f.includes('b.spec.js'))).toBe(true);
    });

    // ── results array initialised to [] (mutant 1559) ────────────────────────
    it('starts with an empty result set and returns only discovered test files', async () => {
        // Kills ArrayDeclaration mutant 1559: [] → ["Stryker was here"]
        // If results starts non-empty, discovery would return an extra bogus entry.
        await writeFile(path.join(tmpDir, 'one.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.length).toBe(1);
        expect(result![0]).toMatch(/one\.test\.ts$/);
    });

    // ── visitedRealPaths guards against symlink loops (mutant 1569/1570) ─────
    it('returns only real test files and not duplicate paths when loop symlink present', async () => {
        // Kills ConditionalExpression 1569/BlockStatement 1570 — the visited-path
        // guard is what terminates the loop.  Without it, walk() would recurse forever.
        // The test fixture has a loop symlink so any hang signals the guard is broken.
        const loopLink = path.join(tmpDir, 'loop');
        await symlink(tmpDir, loopLink);
        await writeFile(path.join(tmpDir, 'real.test.ts'), '');

        // If visitedRealPaths guard doesn't work, this hangs. A 5-second timeout
        // is sufficient — in practice the loop terminates in <10 ms.
        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        // Only one unique path to real.test.ts (not duplicated through loop)
        const testEntries = result!.filter(f => f.includes('real.test.ts'));
        expect(testEntries.length).toBe(1);
    });

    // ── entries.sort() ensures deterministic walk order (mutant 1575) ────────
    it('returns files in deterministic sorted order regardless of fs readdir ordering', async () => {
        // Kills MethodExpression mutant 1575: entries.sort(...) removed
        // Create files with names that would give different results without sorting
        await writeFile(path.join(tmpDir, 'z.test.ts'), '');
        await writeFile(path.join(tmpDir, 'a.test.ts'), '');
        await writeFile(path.join(tmpDir, 'm.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        const sorted = result!.toSorted((a, b) => a.localeCompare(b));
        expect(result).toEqual(sorted);
    });

    // ── empty results → undefined (mutant 1579/1581) ─────────────────────────
    it('returns undefined when no test files are found in the directory', async () => {
        // Kills ConditionalExpression 1579 and BlockStatement 1581
        // Write only a non-test file
        await writeFile(path.join(tmpDir, 'README.md'), '');

        const result = await discoverTestFiles(tmpDir);
        // No test files → must return undefined, not an empty array
        expect(result).toBeUndefined();
    });

    // ── results.sort() ensures stable top-level sort (mutant 1584) ───────────
    it('returns results in ascending lexicographic order across subdirectories', async () => {
        // Kills MethodExpression mutant 1584: results.sort() removed
        const subA = path.join(tmpDir, 'a-sub');
        const subZ = path.join(tmpDir, 'z-sub');
        await mkdir(subA);
        await mkdir(subZ);
        await writeFile(path.join(subZ, 'z.test.ts'), '');
        await writeFile(path.join(subA, 'a.test.ts'), '');

        const result = await discoverTestFiles(tmpDir);
        expect(result).toBeDefined();
        expect(result!.length).toBe(2);
        // 'a-sub/a.test.ts' < 'z-sub/z.test.ts' alphabetically
        expect(result![0]).toMatch(/a\.test\.ts$/);
        expect(result![1]).toMatch(/z\.test\.ts$/);
    });
});

// ── Bun's own discovery rules ───────────────────────────────────────────────
// Measured on bun 1.4.2 with fixture trees: `bun test` picks up files whose
// name ends in `.test.` / `_test.` / `.spec.` / `_spec.` plus one of
// js, jsx, ts, tsx, mjs, cjs, mts, cts (case-insensitive), walks into `dist`
// and `build`, and skips `node_modules` (case-insensitive) and every
// dot-directory. Discovery must agree, otherwise the explicit positional file
// list silently drops files bun would run.

describe('discoverTestFiles (matches bun discovery rules)', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-bunrules-test-'));
    });

    afterEach(async () => {
        await rm(tmpDir, { recursive: true, force: true });
    });

    it('discovers _test and _spec name forms for every extension', async () => {
        const names: string[] = [];
        for(const form of ['_test', '_spec']) {
            for(const ext of ['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'mts', 'cts']) {
                names.push(`a${form}.${ext}`);
            }
        }
        await Promise.all(names.map(n => writeFile(path.join(tmpDir, n), '')));

        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual([...names].toSorted((a, b) => a.localeCompare(b)));
    });

    it('discovers .test/.spec files with .cts, .cjs and .mts extensions', async () => {
        for(const n of ['a.test.cts', 'b.spec.cjs', 'c.test.mts', 'd.spec.mjs']) {
            // eslint-disable-next-line no-await-in-loop -- tiny fixture
            await writeFile(path.join(tmpDir, n), '');
        }
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['a.test.cts', 'b.spec.cjs', 'c.test.mts', 'd.spec.mjs']);
    });

    it('matches the name form and extension case-insensitively, like bun', async () => {
        await writeFile(path.join(tmpDir, 'b.Test.ts'), '');
        await writeFile(path.join(tmpDir, 'c.SPEC.TS'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['b.Test.ts', 'c.SPEC.TS']);
    });

    it('discovers dotfile-style and empty-stem names bun accepts', async () => {
        await writeFile(path.join(tmpDir, '.dot.test.ts'), '');
        await writeFile(path.join(tmpDir, '_test.ts'), '');
        await writeFile(path.join(tmpDir, '.test.ts'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['.dot.test.ts', '.test.ts', '_test.ts'].toSorted((a, b) => a.localeCompare(b)));
    });

    it('does not match names bun ignores', async () => {
        for(const n of ['a-test.ts', 'atest.ts', 'test.ts', 'spec.ts', 'a.tests.ts', 'a.test.d.ts', 'a.test.json', 'a.test.mdx', 'a.test.ts.map']) {
            // eslint-disable-next-line no-await-in-loop -- tiny fixture
            await writeFile(path.join(tmpDir, n), '');
        }
        await writeFile(path.join(tmpDir, 'ok.test.ts'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['ok.test.ts']);
    });

    it('descends into dist and build (bun does)', async () => {
        await mkdir(path.join(tmpDir, 'dist'));
        await mkdir(path.join(tmpDir, 'build'));
        await writeFile(path.join(tmpDir, 'dist', 'a.test.js'), '');
        await writeFile(path.join(tmpDir, 'build', 'b.test.js'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual([path.join('build', 'b.test.js'), path.join('dist', 'a.test.js')]);
    });

    it('skips every dot-directory, not just a fixed list', async () => {
        await mkdir(path.join(tmpDir, '.hidden', 'deep'), { recursive: true });
        await writeFile(path.join(tmpDir, '.hidden', 'deep', 'h.test.ts'), '');
        await writeFile(path.join(tmpDir, 'ok.test.ts'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['ok.test.ts']);
    });

    it('skips node_modules case-insensitively at any depth', async () => {
        await mkdir(path.join(tmpDir, 'Node_Modules'));
        await mkdir(path.join(tmpDir, 'sub', 'node_modules', 'x'), { recursive: true });
        await writeFile(path.join(tmpDir, 'Node_Modules', 'n.test.ts'), '');
        await writeFile(path.join(tmpDir, 'sub', 'node_modules', 'x', 's.test.ts'), '');
        await writeFile(path.join(tmpDir, 'ok.test.ts'), '');
        const result = await discoverTestFiles(tmpDir);
        expect(result).toEqual(['ok.test.ts']);
    });
});

// ── build-output directories ────────────────────────────────────────────────
// Bun walks `dist` and `build`, so compiled copies of the tests (tsc output)
// are discovered. findBuildOutputTestFiles lets the runner warn about that.

describe('findBuildOutputTestFiles', () => {
    it('returns the files that have a dist or build directory segment', () => {
        const files = [
            'build/a.test.js',
            'dist/b.test.js',
            'packages/x/dist/c.spec.js',
            'src/d.test.ts',
            'tests/e.test.ts',
            'tests/build/f.test.ts',
        ];
        expect(findBuildOutputTestFiles(files)).toEqual([
            'build/a.test.js',
            'dist/b.test.js',
            'packages/x/dist/c.spec.js',
            'tests/build/f.test.ts',
        ]);
    });

    it('matches the directory names case-insensitively', () => {
        expect(findBuildOutputTestFiles(['Dist/a.test.js', 'BUILD/b.test.js'])).toEqual(['Dist/a.test.js', 'BUILD/b.test.js']);
    });

    it('does not match a file whose own name is dist or build, or a longer directory name', () => {
        expect(findBuildOutputTestFiles([
            'src/dist.test.ts',
            'src/build.test.ts',
            'distribution/a.test.ts',
            'rebuild/b.test.ts',
            'src/build-tools/c.test.ts',
        ])).toEqual([]);
    });

    it('returns an empty list for no files', () => {
        expect(findBuildOutputTestFiles([])).toEqual([]);
    });
});

// ── [test].root from bunfig.toml ────────────────────────────────────────────
// Verified on bun 1.4.2: passing files positionally bypasses `[test].root`
// (an `e2e/c.test.ts` outside root = "./src" still ran), while
// `pathIgnorePatterns` IS honoured even for positional files. So discovery
// must start its walk at root; ignore patterns need no reimplementation.

describe('discoverTestFiles (bunfig [test].root)', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-root-test-'));
        await mkdir(path.join(tmpDir, 'src', 'sub'), { recursive: true });
        await mkdir(path.join(tmpDir, 'e2e'));
        await writeFile(path.join(tmpDir, 'src', 'a.test.ts'), '');
        await writeFile(path.join(tmpDir, 'src', 'sub', 'b.test.ts'), '');
        await writeFile(path.join(tmpDir, 'e2e', 'c.test.ts'), '');
        await writeFile(path.join(tmpDir, 'top.test.ts'), '');
    });

    afterEach(async () => {
        await rm(tmpDir, { recursive: true, force: true });
    });

    const allFiles = ['e2e/c.test.ts', 'src/a.test.ts', 'src/sub/b.test.ts', 'top.test.ts'];

    it('without a bunfig walks the whole cwd (default behaviour unchanged)', async () => {
        expect(await discoverTestFiles(tmpDir)).toEqual(allFiles);
    });

    it('without a [test].root key walks the whole cwd', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\ntimeout = 5\n');
        expect(await discoverTestFiles(tmpDir)).toEqual(allFiles);
    });

    it('starts the walk at a relative root ("./src") and leaves files outside it out', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\nroot = "./src"\n');
        // Paths stay relative to cwd (bun reports them that way and positional args resolve against cwd).
        expect(await discoverTestFiles(tmpDir)).toEqual(['src/a.test.ts', 'src/sub/b.test.ts']);
    });

    it('accepts a root without a leading "./"', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\nroot = "src"\n');
        expect(await discoverTestFiles(tmpDir)).toEqual(['src/a.test.ts', 'src/sub/b.test.ts']);
    });

    it('accepts an absolute root', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), `[test]\nroot = "${path.join(tmpDir, 'e2e')}"\n`);
        expect(await discoverTestFiles(tmpDir)).toEqual(['e2e/c.test.ts']);
    });

    it('returns undefined (bun-native fallback) when the root does not exist', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\nroot = "./nope"\n');
        expect(await discoverTestFiles(tmpDir)).toBeUndefined();
    });

    it('ignores a non-string root', async () => {
        await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\nroot = 5\n');
        expect(await discoverTestFiles(tmpDir)).toEqual(allFiles);
    });

    describe('with an explicit source bunfig (bun.bunArgs --config)', () => {
        beforeEach(async () => {
            await writeFile(path.join(tmpDir, 'bunfig.ci.toml'), '[test]\nroot = "./e2e"\n');
        });

        it('takes [test].root from the given file, relative to the project dir', async () => {
            expect(await discoverTestFiles(tmpDir, undefined, 'bunfig.ci.toml')).toEqual(['e2e/c.test.ts']);
        });

        it('takes it from an absolute path', async () => {
            expect(await discoverTestFiles(tmpDir, undefined, path.join(tmpDir, 'bunfig.ci.toml'))).toEqual(['e2e/c.test.ts']);
        });

        it('prefers the given file over <cwd>/bunfig.toml', async () => {
            await writeFile(path.join(tmpDir, 'bunfig.toml'), '[test]\nroot = "./src"\n');
            expect(await discoverTestFiles(tmpDir, undefined, 'bunfig.ci.toml')).toEqual(['e2e/c.test.ts']);
            expect(await discoverTestFiles(tmpDir)).toEqual(['src/a.test.ts', 'src/sub/b.test.ts']);
        });

        it('rejects when the given file is missing', async () => {
            await expect(discoverTestFiles(tmpDir, undefined, 'nope.toml')).rejects.toThrow('nope.toml');
        });
    });
});

describe('expandTestFileEntries', () => {
    let tmpDir: string;

    beforeEach(async () => {
        tmpDir = await realpath(await mkdtemp(path.join(process.env.TMPDIR ?? '/tmp', 'stryker-expand-test-')));
        await mkdir(path.join(tmpDir, 'tests', 'sub'), { recursive: true });
        await mkdir(path.join(tmpDir, 'tests', 'node_modules'), { recursive: true });
        await writeFile(path.join(tmpDir, 'tests', 'b.test.ts'), '');
        await writeFile(path.join(tmpDir, 'tests', 'sub', 'a.spec.js'), '');
        await writeFile(path.join(tmpDir, 'tests', 'helper.ts'), '');
        await writeFile(path.join(tmpDir, 'tests', 'node_modules', 'dep.test.ts'), '');
        await writeFile(path.join(tmpDir, 'plain.ts'), '');
    });

    afterEach(async () => {
        await rm(tmpDir, { recursive: true, force: true });
    });

    it('keeps a file entry as it is (whatever its name) and expands a directory as bun does, absolute, each once, in the entries\' order', async () => {
        expect(await expandTestFileEntries(['plain.ts', './tests', path.join(tmpDir, 'tests', 'b.test.ts')], tmpDir)).toEqual({
            files: [path.join(tmpDir, 'plain.ts'), path.join(tmpDir, 'tests', 'b.test.ts'), path.join(tmpDir, 'tests', 'sub', 'a.spec.js')],
        });
    });

    it('gives nothing for no entries', async () => {
        expect(await expandTestFileEntries([], tmpDir)).toEqual({ files: [] });
    });

    it('names an entry that is neither a file nor a directory', async () => {
        expect(await expandTestFileEntries(['tests', 'missing.test.ts', 'gone/'], tmpDir)).toEqual({
            problem: 'the test file entry missing.test.ts is neither an existing file nor an existing directory',
        });
    });
});
