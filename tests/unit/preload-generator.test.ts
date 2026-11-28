/**
 * Unit tests for coverage/preload-generator
 * Tests preload script generation and cleanup
 */

import { chmod, lstat, mkdir, mkdtemp, readFile as fsReadFile, realpath, symlink, writeFile as fsWriteFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, spyOn, type Mock } from 'bun:test';
import * as tinyglobby from 'tinyglobby';
import type { DryRunPlan } from '../../src/coverage/dry-run-plan.js';
import {
    generatePreloadScript,
    cleanupPreloadScript,
    dryRunPlanFileFor,
    resolveEagerModulesFromGlobs,
    resolvePreloadTemplate,
    withoutSelectedTestFiles,
    writeDryRunPlan,
    writeWatchList
} from '../../src/coverage/preload-generator.js';
import { UnsafeTempDirError } from '../../src/utils/private-temp-dir.js';
import { mockMkdir, mockReadFile, mockWriteFile, mockUnlink, resetFsMocks } from '../test-preload.js';

describe('generatePreloadScript', () => {
    /** A private mkdtemp root per test; the preload's tempDir is created inside it for real. */
    let root: string;
    let tempDir: string;
    let coverageFile: string;

    beforeEach(async () => {
        // Resolved: the directory checks refuse a symlink above the directory (macOS's /var -> /private/var).
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-preload-test-')));
        tempDir = path.join(root, 'run');
        coverageFile = path.join(tempDir, 'coverage.json');

        // Setup default return values. mkdir stays real: the directory checks run against the kernel.
        mockReadFile.mockResolvedValue('// preload script content');
        mockWriteFile.mockResolvedValue(undefined);
    });

    afterEach(async () => {
        // Reset all fs mocks to pass-through state for next test
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    describe('directory creation', () => {
        it('should create the temp directory privately (mode 0700, non-recursive) before writing', async () => {
            await generatePreloadScript({ tempDir, coverageFile });

            expect(mockMkdir).toHaveBeenCalledWith(tempDir, { mode: 0o700 });
            const st = await lstat(tempDir);
            expect(st.isDirectory()).toBe(true);
            // Low nine bits (rwxrwxrwx) of the mode
            expect(st.mode % 0o1000).toBe(0o700);
            expect(mockMkdir.mock.invocationCallOrder[0]).toBeLessThan(mockWriteFile.mock.invocationCallOrder[0]);
        });

        it('should refuse a temp directory that other users can access, writing nothing', async () => {
            await mkdir(tempDir);
            // ast-grep-ignore: file-permissions -- deliberately unsafe: the input under test
            await chmod(tempDir, 0o777);

            const err = await generatePreloadScript({ tempDir, coverageFile }).catch((e: unknown) => e);

            expect(err).toBeInstanceOf(UnsafeTempDirError);
            expect(mockWriteFile).not.toHaveBeenCalled();
        });

        it('should refuse a symlink in place of the temp directory, writing nothing', async () => {
            const elsewhere = path.join(root, 'elsewhere');
            await mkdir(elsewhere, { mode: 0o700 });
            await symlink(elsewhere, tempDir);

            const err = await generatePreloadScript({ tempDir, coverageFile }).catch((e: unknown) => e);

            expect(err).toBeInstanceOf(UnsafeTempDirError);
            expect(mockWriteFile).not.toHaveBeenCalled();
        });
    });

    describe('private file write (real fs)', () => {
        it('should write the preload with mode 0600, replacing a planted symlink instead of following it', async () => {
            // Real writes here: undo the no-op writeFile and canned readFile this
            // describe's own beforeEach set up for this test.
            resetFsMocks();
            mockReadFile.mockImplementationOnce(() => Promise.resolve('// real preload'));
            await mkdir(tempDir, { mode: 0o700 });
            const victim = path.join(root, 'victim.ts');
            await fsWriteFile(victim, '// victim');
            const preloadPath = path.join(tempDir, `stryker-coverage-preload-${process.pid}.ts`);
            await symlink(victim, preloadPath);

            const result = await generatePreloadScript({ tempDir, coverageFile });

            expect(result).toBe(preloadPath);
            const st = await lstat(preloadPath);
            expect(st.isSymbolicLink()).toBe(false);
            expect(st.mode % 0o1000).toBe(0o600);
            expect(await fsReadFile(preloadPath, 'utf8')).toBe('// real preload');
            expect(await fsReadFile(victim, 'utf8')).toBe('// victim');
        });
    });

    describe('template reading and copying', () => {
        it('should replace __PRELOAD_LOGIC_PATH__ placeholder with actual path - line 47 mutation', async () => {
            // Kills mutation on line 47: StringLiteral path change
            // The template placeholder must be replaced with the correct preload-logic.js path
            const templateContent = 'import * as logic from "__PRELOAD_LOGIC_PATH__";\n// rest of template';
            mockReadFile.mockResolvedValue(templateContent);

            await generatePreloadScript({ tempDir, coverageFile });

            // Verify the placeholder was replaced with actual path
            expect(mockWriteFile).toHaveBeenCalled();

            const [, writtenContent] = mockWriteFile.mock.calls[0];

            // The placeholder should be REPLACED, not present in output
            expect(writtenContent).not.toContain('__PRELOAD_LOGIC_PATH__');

            // The actual path should be present and point to preload-logic (extension varies: .ts for source, .js for bundled)
            expect(writtenContent).toMatch(/preload-logic\.(js|ts)/);
            expect(writtenContent).toMatch(/coverage\/preload-logic\.(js|ts)/);
        });

        it.each(['$&', '$`', '$\'', '$$', '$1'])('should insert a logic path containing %s literally, not as a replacement pattern', async (pattern) => {
            mockReadFile.mockResolvedValue('before __PRELOAD_LOGIC_PATH__ after');
            const moduleDir = path.join(root, `we${pattern}ird`, 'src', 'coverage');

            await generatePreloadScript({ tempDir, coverageFile }, moduleDir);

            const [, writtenContent] = mockWriteFile.mock.calls[0] as [string, string];
            expect(writtenContent).toBe(`before ${path.join(moduleDir, 'preload-logic.ts')} after`);
        });

        it('should read template from templates directory', async () => {
            const templateContent = '// preload template';
            mockReadFile.mockResolvedValue(templateContent);

            await generatePreloadScript({ tempDir, coverageFile });

            // Verify readFile was called with path to template
            expect(mockReadFile).toHaveBeenCalled();

            const [templatePath, encoding] = mockReadFile.mock.calls[0];
            expect(templatePath).toContain('templates');
            expect(templatePath).toContain('coverage-preload.ts');
            expect(encoding).toBe('utf8');
        });

        it('should write template content to temp location', async () => {
            const templateContent = '// preload template content';
            mockReadFile.mockResolvedValue(templateContent);

            await generatePreloadScript({ tempDir, coverageFile });

            expect(mockWriteFile).toHaveBeenCalled();

            const [targetPath, content, options] = mockWriteFile.mock.calls[0];
            expect(targetPath).toBe(path.join(tempDir, `stryker-coverage-preload-${process.pid}.ts`));
            expect(content).toBe(templateContent);
            // Exclusive create (never through an existing file or symlink), owner-only
            expect(options).toEqual({ encoding: 'utf8', flag: 'wx', mode: 0o600 });
        });

        it('should return path to generated preload script', async () => {
            const result = await generatePreloadScript({ tempDir, coverageFile });

            expect(result).toBe(path.join(tempDir, `stryker-coverage-preload-${process.pid}.ts`));
        });
    });

    describe('path resolution', () => {
        it('should resolve template path relative to module location', async () => {
            await generatePreloadScript({ tempDir, coverageFile });

            const [templatePath] = mockReadFile.mock.calls[0];
            // Should reference templates/coverage-preload.ts
            expect(templatePath).toContain('templates/coverage-preload.ts');
        });

        it('should generate unique preload script name', async () => {
            const result = await generatePreloadScript({ tempDir, coverageFile });

            expect(result).toContain(`stryker-coverage-preload-${process.pid}.ts`);
        });
    });

    describe('error handling', () => {
        it('should propagate error if directory creation fails', async () => {
            mockMkdir.mockRejectedValue(new Error('Permission denied'));

            const err = await generatePreloadScript({ tempDir, coverageFile }).catch((e: unknown) => e);
            expect((err as Error).message).toContain('Permission denied');
        });

        it('should propagate error if template reading fails', async () => {
            mockReadFile.mockRejectedValue(new Error('Template not found'));

            const err = await generatePreloadScript({ tempDir, coverageFile }).catch((e: unknown) => e);
            expect((err as Error).message).toContain('Template not found');
        });

        it('should propagate error if writing fails', async () => {
            mockReadFile.mockResolvedValue('// content');
            mockWriteFile.mockRejectedValue(new Error('Disk full'));

            const err = await generatePreloadScript({ tempDir, coverageFile }).catch((e: unknown) => e);
            expect((err as Error).message).toContain('Disk full');
        });
    });

    describe('options handling', () => {
        it('should write preload script to custom tempDir', async () => {
            const customTempDir = path.join(root, 'custom');
            const templateContent = '// preload template';
            mockReadFile.mockResolvedValue(templateContent);

            await generatePreloadScript({
                tempDir: customTempDir,
                coverageFile,
            });

            // Verify the script is actually written to the custom directory
            expect(mockWriteFile).toHaveBeenCalled();

            const [targetPath, content] = mockWriteFile.mock.calls[0];
            expect(targetPath).toBe(path.join(customTempDir, `stryker-coverage-preload-${process.pid}.ts`));
            expect(content).toBe(templateContent);
        });

        it('should not inject coverageFile path into template content', async () => {
            const templateContent = '// preload template without coverage path';
            mockReadFile.mockResolvedValue(templateContent);

            // coverageFile is provided at runtime via env var, not injected into template
            await generatePreloadScript({
                tempDir,
                coverageFile: '/custom/coverage.json',
            });

            // Verify template content is written unchanged (coverageFile NOT injected)
            expect(mockWriteFile).toHaveBeenCalled();

            const [, writtenContent] = mockWriteFile.mock.calls[0];
            expect(writtenContent).toBe(templateContent);
            expect(writtenContent).not.toContain('/custom/coverage.json');
        });

        it('should write template content unchanged', async () => {
            const templateContent = '// preload template\nconsole.log("test");';
            mockReadFile.mockResolvedValue(templateContent);

            await generatePreloadScript({
                tempDir,
                coverageFile,
            });

            // Verify template content is written unchanged
            expect(mockWriteFile).toHaveBeenCalled();

            const [, writtenContent] = mockWriteFile.mock.calls[0];
            expect(writtenContent).toBe(templateContent);
        });
    });

    describe('the dry-run plan', () => {
        /** The plan that reproduces earlier versions' dry run: every file of the list, no sensors. */
        const fullPlan = (eager: string[]): DryRunPlan => ({ mode: 'publish', eager, candidates: null, recordFile: null, nonce: null });

        it('should write no plan file when no plan is given', async () => {
            const preloadPath = await generatePreloadScript({ tempDir, coverageFile });

            expect(mockWriteFile.mock.calls.map(call => call[0])).toEqual([preloadPath]);
        });

        // Every bun test child parses the preload, but only the dry run imports the
        // eager modules. Inlined, the list cost each mutant run ~1.4 µs per mutated
        // file (bun 1.4.2: +7 ms per child at 5,000 files), so it lives in a file of
        // its own that only the dry run reads.
        it('should keep the plan\'s paths out of the preload source', async () => {
            mockReadFile.mockResolvedValue('// template');

            const preloadPath = await generatePreloadScript({ tempDir, coverageFile, dryRunPlan: fullPlan(['/abs/src/a.ts', '/abs/src/b.ts']) });

            const [writtenPath, writtenContent] = mockWriteFile.mock.calls[0] as [string, string];
            expect(writtenPath).toBe(preloadPath);
            expect(writtenContent).toBe('// template');
        });

        it('should write the plan as JSON beside the preload, owner-only and exclusively created', async () => {
            // Backslashes (Windows-style paths) must survive the JSON round trip.
            const plan = fullPlan(['/abs/src/a.ts', String.raw`C:\src\foo.ts`]);

            const preloadPath = await generatePreloadScript({ tempDir, coverageFile, dryRunPlan: plan });

            expect(mockWriteFile).toHaveBeenCalledTimes(2);
            const [planPath, planContent, options] = mockWriteFile.mock.calls[1] as [string, string, unknown];
            expect(planPath).toBe(dryRunPlanFileFor(preloadPath));
            expect(path.dirname(planPath)).toBe(tempDir);
            expect(JSON.parse(planContent)).toEqual(plan);
            expect(options).toEqual({ encoding: 'utf8', flag: 'wx', mode: 0o600 });
        });

        it('should write a plan with an empty list too: the dry run then imports nothing, as the plan says', async () => {
            const preloadPath = await generatePreloadScript({ tempDir, coverageFile, dryRunPlan: fullPlan([]) });

            expect(mockWriteFile).toHaveBeenCalledTimes(2);
            expect(mockWriteFile.mock.calls[1][0]).toBe(dryRunPlanFileFor(preloadPath));
            expect(JSON.parse(mockWriteFile.mock.calls[1][1] as string)).toEqual(fullPlan([]));
        });
    });
});

describe('dryRunPlanFileFor', () => {
    it.each(['ts', 'js'])('names a JSON file beside a .%s preload, distinct from it', (extension) => {
        const preloadPath = `/tmp/run/stryker-coverage-preload-123.${extension}`;
        expect(dryRunPlanFileFor(preloadPath)).toBe('/tmp/run/stryker-coverage-preload-123.dry-run-plan.json');
    });

    it('takes only the extension at the end of the name off, not a .js or .ts earlier in the path', () => {
        expect(dryRunPlanFileFor('/tmp/a.js-run/stryker-coverage-preload-123.ts')).toBe('/tmp/a.js-run/stryker-coverage-preload-123.dry-run-plan.json');
    });
});

describe('writeDryRunPlan and writeWatchList (real fs)', () => {
    let root: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-plan-write-')));
    });

    afterEach(async () => {
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    it('writes the plan as JSON, mode 0600, replacing a planted symlink instead of following it', async () => {
        const victim = path.join(root, 'victim.json');
        await fsWriteFile(victim, 'untouched');
        const file = path.join(root, 'plan.json');
        await symlink(victim, file);
        const plan: DryRunPlan = { mode: 'discover', eager: [], candidates: ['/abs/a.ts'], recordFile: '/run/record.json', nonce: 'n1' };

        await writeDryRunPlan(file, plan);

        expect(JSON.parse(await fsReadFile(file, 'utf8'))).toEqual(plan);
        const stats = await lstat(file);
        expect(stats.isSymbolicLink()).toBe(false);
        expect(stats.mode % 0o1000).toBe(0o600);
        expect(await fsReadFile(victim, 'utf8')).toBe('untouched');
    });

    it('writes the watch list as JSON entries that keep tabs and newlines in paths, each with its realpath, owner-only', async () => {
        const file = path.join(root, 'watch.json');
        const paths = ['/abs/tab\there.ts', '/abs/new\nline.ts', '/abs/plain.ts'];
        const resolve = async (watched: string): Promise<string> => (watched === '/abs/plain.ts' ? '/real/plain.ts' : watched);

        await writeWatchList(file, paths, resolve);

        expect(JSON.parse(await fsReadFile(file, 'utf8'))).toEqual([
            { file: '/abs/tab\there.ts', realpath: '/abs/tab\there.ts' },
            { file: '/abs/new\nline.ts', realpath: '/abs/new\nline.ts' },
            { file: '/abs/plain.ts', realpath: '/real/plain.ts' },
        ]);
        const stats = await lstat(file);
        expect(stats.mode % 0o1000).toBe(0o600);
    });

    it('resolves realpaths with the real filesystem by default, and keeps a path that cannot be resolved as its own', async () => {
        const target = path.join(root, 'target.ts');
        await fsWriteFile(target, '');
        const link = path.join(root, 'link.ts');
        await symlink(target, link);
        const missing = path.join(root, 'missing.ts');
        const file = path.join(root, 'watch.json');

        await writeWatchList(file, [link, missing, target]);

        expect(JSON.parse(await fsReadFile(file, 'utf8'))).toEqual([
            { file: link, realpath: target },
            { file: missing, realpath: missing },
            { file: target, realpath: target },
        ]);
    });
});

describe('resolvePreloadTemplate', () => {
    it('points a source checkout at the TypeScript template and logic module, generating a .ts preload', () => {
        expect(resolvePreloadTemplate('/work/repo/src/coverage')).toEqual({
            templatePath:     '/work/repo/src/templates/coverage-preload.ts',
            preloadLogicPath: '/work/repo/src/coverage/preload-logic.ts',
            extension:        'ts',
        });
    });

    it.each(['/work/repo/dist', '/usr/lib/node_modules/@hughescr/stryker-bun-runner/dist', '/work/repo/dist/coverage'])(
        'points a built package (%s) at the prebuilt single-file JavaScript template with no separate logic module',
        (moduleDir) => {
            expect(resolvePreloadTemplate(moduleDir)).toEqual({
                templatePath:     path.join(moduleDir, 'templates/coverage-preload.js'),
                preloadLogicPath: undefined,
                extension:        'js',
            });
        }
    );
});

describe('generatePreloadScript from a built package layout', () => {
    let root: string;
    let tempDir: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-preload-dist-test-')));
        tempDir = path.join(root, 'run');
        mockWriteFile.mockResolvedValue(undefined);
    });

    afterEach(async () => {
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    it('reads the prebuilt bundle, substitutes nothing in it, and writes a .js preload with the plan beside it', async () => {
        mockReadFile.mockResolvedValue('import "bun:test";\n// __PRELOAD_LOGIC_PATH__ stays: nothing to fill in');
        const plan: DryRunPlan = { mode: 'publish', eager: ['/abs/a.ts'], candidates: null, recordFile: null, nonce: null };

        const result = await generatePreloadScript({ tempDir, coverageFile: path.join(tempDir, 'c.json'), dryRunPlan: plan }, '/pkg/dist');

        expect(result).toBe(path.join(tempDir, `stryker-coverage-preload-${process.pid}.js`));
        expect(mockReadFile.mock.calls[0][0]).toBe('/pkg/dist/templates/coverage-preload.js');
        const [target, content] = mockWriteFile.mock.calls[0] as [string, string];
        expect(target).toBe(result);
        expect(content).toBe('import "bun:test";\n// __PRELOAD_LOGIC_PATH__ stays: nothing to fill in');
        expect(mockWriteFile.mock.calls[1][0]).toBe(path.join(tempDir, `stryker-coverage-preload-${process.pid}.dry-run-plan.json`));
    });
});

describe('cleanupPreloadScript', () => {
    afterEach(() => {
        // Reset all fs mocks to pass-through state for next test
        resetFsMocks();
    });

    it('should delete the preload script', async () => {
        mockUnlink.mockResolvedValue(undefined);

        const preloadPath = '/tmp/stryker-coverage-preload.ts';
        await cleanupPreloadScript(preloadPath);

        expect(mockUnlink).toHaveBeenCalledWith(preloadPath);
    });

    it('should delete the dry-run plan beside the preload too', async () => {
        mockUnlink.mockResolvedValue(undefined);

        const preloadPath = '/tmp/stryker-coverage-preload.ts';
        await cleanupPreloadScript(preloadPath);

        expect(mockUnlink).toHaveBeenCalledWith('/tmp/stryker-coverage-preload.dry-run-plan.json');
    });

    it('should still delete the dry-run plan when the preload is already gone', async () => {
        mockUnlink.mockRejectedValueOnce(new Error('ENOENT: no such file or directory'));
        mockUnlink.mockResolvedValueOnce(undefined);

        const preloadPath = '/tmp/stryker-coverage-preload.ts';
        await cleanupPreloadScript(preloadPath);

        expect(mockUnlink).toHaveBeenCalledWith(dryRunPlanFileFor(preloadPath));
    });

    it('should not throw error if file does not exist', async () => {
        mockUnlink.mockRejectedValue(new Error('ENOENT: no such file or directory'));

        await expect(cleanupPreloadScript('/nonexistent/preload.ts')).resolves.toBeUndefined();

        expect(mockUnlink.mock.calls).toEqual([['/nonexistent/preload.ts'], [dryRunPlanFileFor('/nonexistent/preload.ts')]]);
    });

    it('should not throw error on permission errors', async () => {
        mockUnlink.mockRejectedValue(new Error('EACCES: permission denied'));

        await expect(cleanupPreloadScript('/tmp/preload.ts')).resolves.toBeUndefined();

        expect(mockUnlink.mock.calls).toEqual([['/tmp/preload.ts'], [dryRunPlanFileFor('/tmp/preload.ts')]]);
    });

    it('should silently ignore any deletion errors', async () => {
        mockUnlink.mockRejectedValue(new Error('Some random error'));

        await expect(cleanupPreloadScript('/tmp/preload.ts')).resolves.toBeUndefined();

        expect(mockUnlink.mock.calls).toEqual([['/tmp/preload.ts'], [dryRunPlanFileFor('/tmp/preload.ts')]]);
    });

    it('should handle multiple cleanup calls', async () => {
        mockUnlink.mockResolvedValue(undefined);

        const preloadPath = '/tmp/preload.ts';
        await cleanupPreloadScript(preloadPath);
        await cleanupPreloadScript(preloadPath);

        // The preload and its eager module list, each time
        expect(mockUnlink).toHaveBeenCalledTimes(4);
    });

    it('should handle paths with special characters', async () => {
        mockUnlink.mockResolvedValue(undefined);

        const specialPath = '/tmp/stryker (test) [1]/preload.ts';
        await cleanupPreloadScript(specialPath);

        expect(mockUnlink).toHaveBeenCalledWith(specialPath);
    });
});

// ============================================================================
// resolveEagerModulesFromGlobs — uses real filesystem via a temp directory
// ============================================================================
describe('resolveEagerModulesFromGlobs', () => {
    let fixtureDir: string;
    // Spy on the glob the module under test calls; set only by tests that control its output order
    let globSpy: Mock<(typeof tinyglobby)['glob']> | undefined;

    // Helper: create a file (and its parent dirs) inside fixtureDir
    const mkfile = async (rel: string): Promise<string> => {
        const abs = path.join(fixtureDir, rel);
        await mkdir(path.join(abs, '..'), { recursive: true });
        await fsWriteFile(abs, '// fixture', 'utf8');
        return abs;
    };

    beforeEach(async () => {
        // Each test gets its own isolated temp directory so tests don't interfere.
        fixtureDir = path.join(tmpdir(), `stryker-eager-test-${Date.now()}-${process.pid}`);
        await mkdir(fixtureDir, { recursive: true });
    });

    afterEach(async () => {
        // Clean up fixture dir, and the calls these real-fs tests recorded on the shared fs mocks
        globSpy?.mockRestore();
        globSpy = undefined;
        await rm(fixtureDir, { recursive: true, force: true });
        resetFsMocks();
    });

    it('should return empty array for empty mutate globs', async () => {
        const result = await resolveEagerModulesFromGlobs([]);
        expect(result).toEqual([]);
    });

    it('should return empty array for all-negation mutate globs', async () => {
        await mkfile('src/a.ts');
        // Only negation patterns, no positive — nothing to match
        const result = await resolveEagerModulesFromGlobs(['!src/**/*.ts'], fixtureDir);
        expect(result).toEqual([]);
    });

    it('should resolve a basic glob pattern to sorted absolute paths', async () => {
        const absA = await mkfile('src/a.ts');
        const absB = await mkfile('src/b.ts');

        const result = await resolveEagerModulesFromGlobs(['src/**/*.ts'], fixtureDir);

        expect(result).toEqual([path.resolve(absA), path.resolve(absB)]);
    });

    it('should sort results ascending by absolute path whatever order the glob returns them in', async () => {
        // The order tinyglobby returns depends on the filesystem's readdir order, so a test on
        // real files cannot tell a missing sort from a lucky directory order. Feed the glob a
        // fixed, deliberately unsorted list instead.
        const z = path.join(fixtureDir, 'src/z.ts');
        const a = path.join(fixtureDir, 'src/a.ts');
        const m = path.join(fixtureDir, 'src/m.ts');
        globSpy = spyOn(tinyglobby, 'glob').mockResolvedValue([z, a, m]);

        const result = await resolveEagerModulesFromGlobs(['src/**/*.ts'], fixtureDir);

        expect(globSpy).toHaveBeenCalledTimes(1);
        expect(result).toEqual([a, m, z]);
    });

    it('should handle negation patterns to exclude specific files', async () => {
        const absA = await mkfile('src/a.ts');
        await mkfile('src/b.ts');  // excluded

        const result = await resolveEagerModulesFromGlobs(
            ['src/**/*.ts', '!src/b.ts'],
            fixtureDir
        );

        expect(result).toEqual([path.resolve(absA)]);
    });

    it('should filter out .d.ts declaration files', async () => {
        const absA = await mkfile('src/a.ts');
        await mkfile('src/a.d.ts');   // excluded (declaration file)
        await mkfile('src/a.d.mts');  // excluded (declaration file)

        const result = await resolveEagerModulesFromGlobs(['src/**/*.ts'], fixtureDir);

        // Only a.ts should be included, not declaration files
        expect(result).toEqual([path.resolve(absA)]);
    });

    it('keeps every code extension Stryker mutates, .jsx, .mts and .cts included, from Stryker\'s default mutate', async () => {
        // c.D.ts: an upper-case D is part of the stem, so it is a code file, not a declaration file.
        const kept = ['a.cjs', 'a.js', 'a.jsx', 'a.mjs', 'a.mts', 'a.ts', 'a.tsx', 'b.cts', 'c.D.ts'];
        for(const name of kept) {
            // eslint-disable-next-line no-await-in-loop -- a handful of empty files
            await mkfile(`src/${name}`);
        }
        // Not code files, declaration files of the new extensions, and test files of the new extensions:
        // b.TEST.mts has a code extension and a test suffix in upper case, which the case-insensitive guard leaves out
        // (a stem of its own, as on a case-insensitive file system a.TEST.mts would be a.test.mts).
        for(const name of ['a.json', 'a.vue', 'a.d.mts', 'a.d.cts', 'a.test.mts', 'a.spec.jsx', 'a_test.cts', 'b.TEST.mts']) {
            // eslint-disable-next-line no-await-in-loop -- as above
            await mkfile(`src/${name}`);
        }

        // Stryker's default mutate (the schema's default in @stryker-mutator/core), less its test exclusions.
        const result = await resolveEagerModulesFromGlobs(['src/**/*.+(cjs|mjs|js|ts|mts|cts|jsx|tsx|html|vue|svelte|json)'], fixtureDir);

        expect(result).toEqual(kept.map(name => path.join(fixtureDir, 'src', name)));
    });

    it('never eager-imports test modules matched beside source modules', async () => {
        const source = await mkfile('src/calculator.ts');
        await mkfile('src/calculator.test.ts');
        await mkfile('src/calculator.spec.ts');

        const result = await resolveEagerModulesFromGlobs(['src/**/*.ts'], fixtureDir);

        expect(result).toEqual([path.resolve(source)]);
    });

    it('never eager-imports _test/_spec modules or cts/cjs/uppercase test modules (bun runs them too)', async () => {
        const source = await mkfile('src/calculator.ts');
        await mkfile('src/calculator_test.ts');
        await mkfile('src/calculator_spec.ts');
        await mkfile('src/calculator.test.cjs');
        await mkfile('src/calculator.Spec.TS');

        const result = await resolveEagerModulesFromGlobs(['src/**/*'], fixtureDir);

        expect(result).toEqual([path.resolve(source)]);
    });

    it('should filter out .json files', async () => {
        const absA = await mkfile('src/a.ts');
        await mkfile('src/config.json');

        const result = await resolveEagerModulesFromGlobs(['src/**/*'], fixtureDir);

        // JSON files should be excluded even if glob matches them
        expect(result).toEqual([path.resolve(absA)]);
    });

    it('should include .tsx files', async () => {
        const absA = await mkfile('src/Component.tsx');

        const result = await resolveEagerModulesFromGlobs(['src/**/*.tsx'], fixtureDir);

        expect(result).toEqual([path.resolve(absA)]);
    });

    it('should include .js and .mjs files', async () => {
        const absA = await mkfile('src/a.js');
        const absB = await mkfile('src/b.mjs');

        const result = await resolveEagerModulesFromGlobs(['src/**/*.{js,mjs}'], fixtureDir);

        // Both should be included, sorted
        expect(result.map(p => path.resolve(p))).toEqual([path.resolve(absA), path.resolve(absB)].toSorted((a, b) => a.localeCompare(b)));
    });

    it('should strip Stryker mutation-range suffix from glob patterns', async () => {
        const absA = await mkfile('src/a.ts');

        // Stryker mutation-range syntax: src/a.ts:1:3-2:5
        const result = await resolveEagerModulesFromGlobs(['src/a.ts:1:3-2:5'], fixtureDir);

        expect(result).toEqual([path.resolve(absA)]);
    });

    it('should return empty array when no files match', async () => {
        // No files created
        const result = await resolveEagerModulesFromGlobs(['src/**/*.ts'], fixtureDir);
        expect(result).toEqual([]);
    });

    it('should deduplicate paths when multiple patterns match the same file', async () => {
        const absA = await mkfile('src/a.ts');

        // Two patterns both match a.ts
        const result = await resolveEagerModulesFromGlobs(
            ['src/**/*.ts', 'src/a.ts'],
            fixtureDir
        );

        // tinyglobby deduplicates, so absA should appear only once
        expect(result).toEqual([path.resolve(absA)]);
    });
});

describe('withoutSelectedTestFiles', () => {
    let root: string;

    beforeEach(async () => {
        root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-selected-tests-')));
    });

    afterEach(async () => {
        resetFsMocks();
        await rm(root, { recursive: true, force: true });
    });

    it('takes out the files of E that are selected test files, whatever their extension, keeping E\'s order and strings', async () => {
        const eager = ['/p/src/a.ts', '/p/src/checks.mts', '/p/src/b.ts', '/p/src/check.ts', '/p/src/c.cjs'];
        const resolve = async (file: string): Promise<string> => file;

        const split = await withoutSelectedTestFiles(eager, ['/p/src/check.ts', '/p/tests/x.test.ts', '/p/src/checks.mts'], resolve);

        expect(split).toEqual({ kept: ['/p/src/a.ts', '/p/src/b.ts', '/p/src/c.cjs'], removed: ['/p/src/checks.mts', '/p/src/check.ts'] });
    });

    it('with no selected test file, keeps all of E and resolves nothing', async () => {
        const eager = ['/p/src/a.ts', '/p/src/b.ts'];
        const resolved: string[] = [];
        const resolve = async (file: string): Promise<string> => {
            resolved.push(file);
            return file;
        };

        const split = await withoutSelectedTestFiles(eager, [], resolve);

        expect(split).toEqual({ kept: eager, removed: [] });
        expect(split.kept).not.toBe(eager);
        expect(resolved).toEqual([]);
    });

    it('compares realpaths too: an E string that is a link to a selected test file, and a selected spelling that is a link to a file of E', async () => {
        const eager = ['/p/src/link.ts', '/p/src/real.ts', '/p/src/other.ts', '/p/src/a.ts'];
        const links: Record<string, string> = { '/p/src/link.ts': '/p/tests/checks.ts', '/p/alias/real.ts': '/p/src/real.ts' };
        const resolve = async (file: string): Promise<string> => links[file] ?? file;

        const split = await withoutSelectedTestFiles(eager, ['/p/tests/checks.ts', '/p/alias/real.ts'], resolve);

        expect(split).toEqual({ kept: ['/p/src/other.ts', '/p/src/a.ts'], removed: ['/p/src/link.ts', '/p/src/real.ts'] });
    });

    it('resolves with the real filesystem by default, and keeps a path that cannot be resolved as its own', async () => {
        const test = path.join(root, 'checks.mts');
        await fsWriteFile(test, '');
        const link = path.join(root, 'link.mts');
        await symlink(test, link);
        const source = path.join(root, 'a.mts');
        await fsWriteFile(source, '');
        const missing = path.join(root, 'missing.mts');
        const gone = path.join(root, 'gone.mts');

        // E holds the link and two missing files; the selection names the target and one of the missing files.
        const split = await withoutSelectedTestFiles([source, link, missing, gone], [test, missing]);

        expect(split).toEqual({ kept: [source, gone], removed: [link, missing] });
    });
});

describe('eager-import determinism guard', () => {
    // The coverage-mapper's static-wins rule (stabilizeCoverage) relies on this
    // template block: every mutated module is imported during preload while
    // currentTestId is undefined, so module-init mutants land deterministically
    // in the RAW static bucket. If this block is removed, module-level coverage
    // attribution becomes nondeterministic again — do not delete it without
    // reworking coverage-mapper.ts.
    it('template eagerly imports the plan\'s EAGER_MODULES during coverage collection', async () => {
        const templateSource = await Bun.file(new URL('../../src/templates/coverage-preload.ts', import.meta.url)).text();
        // The plan is read from the plan variable only outside a mutant run.
        expect(templateSource).toMatch(/const planFile: string \| undefined = process\.env\[DRY_RUN_PLAN_ENV\];/);
        expect(templateSource).toMatch(/if\s*\(planFile !== undefined && !activeMutant\)\s*\{[^}]*readDryRunPlan\(planFile\)/);
        // Whitespace-tolerant: proves the list is taken from the plan, and the
        // for-loop runs, only inside the coverage-collection block (no closing
        // brace may intervene), so a mutant run never imports it, without
        // tripping on a pure reformat of the template.
        expect(templateSource).toMatch(/if\s*\(shouldCollectCoverage && plan !== null\)\s*\{[^}]*const EAGER_MODULES: string\[\] = plan\.eager;[^}]*for\s*\(const modPath of EAGER_MODULES\)/);
        expect(templateSource).toContain('await import(modPath);');
        // Read once: nothing outside that block touches the list.
        expect(templateSource.match(/\bplan\.eager\b/g)).toHaveLength(1);
    });

    it('template stops before any test when the plan cannot be read, with the M-plan line', async () => {
        const templateSource = await Bun.file(new URL('../../src/templates/coverage-preload.ts', import.meta.url)).text();
        // The catch of the plan read prints the line and exits, with nothing but comments in between.
        const start = templateSource.indexOf('plan = readDryRunPlan(planFile);');
        const end = templateSource.indexOf('process.exit(1);', start);
        expect(start).toBeGreaterThan(-1);
        expect(end).toBeGreaterThan(start);
        const statements = templateSource.slice(start, end).split('\n').map(text => text.trim()).filter(text => text !== '' && !text.startsWith('//'));
        expect(statements).toHaveLength(3);
        expect(statements.slice(0, 2)).toEqual(['plan = readDryRunPlan(planFile);', '} catch (error) {']);
        expect(statements[2]).toStartWith('preloadFs.writeSync(2, `');
        expect(statements[2]).toContain('formatDryRunPlanMessage(planFile, error instanceof Error ? error.message : String(error))');
    });
});

describe('coverage write-failure diagnostic', () => {
    // The runner surfaces only stderr lines that START with '[Stryker Coverage]'
    // (bun-test-runner.ts extractPreloadCoverageDiagnostics). console.error(prefix, err)
    // puts bun's code frame on that line and the actual ENOENT/EACCES text several
    // lines below it, where it would be lost — so the template must format the
    // file and error message into the prefixed line itself.
    it('template logs a failed coverage write on one [Stryker Coverage] line naming the file and the error message', async () => {
        const templateSource = await Bun.file(new URL('../../src/templates/coverage-preload.ts', import.meta.url)).text();
        expect(templateSource).toMatch(/console\.error\(`\[Stryker Coverage\] Failed to write coverage to \$\{coverageFile\}: \$\{[^`]*error\.message[^`]*\}`\)/);
    });
});
