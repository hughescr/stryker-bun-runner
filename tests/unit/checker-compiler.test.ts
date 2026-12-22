/**
 * Unit tests for src/checker-compiler: which of a project's compilers the
 * checker-tsconfig helper uses, what it says when it can use none, what the
 * compilers count as an import, and that a native compiler's process is closed
 * on every path and noticed when it dies.
 *
 * Like checker-tsconfig.test.ts, these run the helper on small real projects.
 * A compiler that is broken in some way is a small package in the project that
 * re-exports the parts of the real one it keeps.
 */

import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { chmod, readFile, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, jest, spyOn } from 'bun:test';
import { API as TsrsApi } from 'tsrs/async';
import { API as TypeScriptApi } from 'typescript-7.1/async';
import { withTestFilesExcludedFromTypeCheck } from '../../src/checker-tsconfig.js';
import { BASE_FILES, CHECKED, COMPILER_OPTIONS, COMPILERS, makeCheckerProject, OUTSIDE_GLOBAL, type Packages, PREFIX, REPO_ROOT, TSRS, TYPESCRIPT_6, TYPESCRIPT_7_0, TYPESCRIPT_7_1, USES_APP_NAME } from '../helpers/checker-project.js';
import { trackTimers } from '../helpers/fake-clock.js';
import { resetFsMocks } from '../test-preload.js';

const requireFromRepo = createRequire(path.join(REPO_ROOT, 'package.json'));

/** What the helper adds to {@link CHECKED} when it applies. */
const APPLIED = { ...CHECKED, tsconfigFile: 'tsconfig.stryker-checker.json' };

/** The `files` it lists for BASE_FILES. */
const BASE_ENTRY_POINTS = ['src/a.ts', 'src/b.ts', 'src/entry.ts', 'tests/fixtures/standalone.ts', 'other/outside.test.ts'];

/** The two packages with the native API, as they are in this repo, with the class their processes are started through. */
const NATIVE = [
    { name: 'typescript 7.1', packages: TYPESCRIPT_7_1, api: TypeScriptApi.prototype, label: `typescript ${versionOf('typescript-7.1')} in <cwd>` },
    { name: 'tsrs', packages: TSRS, api: TsrsApi.prototype as unknown as typeof TypeScriptApi.prototype, label: `tsrs ${versionOf('tsrs')} in <cwd>` },
];

let dir: string;
let warn: ReturnType<typeof spyOn<Console, 'warn'>>;
let info: ReturnType<typeof spyOn<Console, 'info'>>;
/** The compiler processes the helper started, each with the promise of its exit code and signal. */
let started: { program: string, child: ChildProcess, exited: Promise<unknown[]> }[];
let spawn: { mockRestore: () => void };

function versionOf(installed: string): string {
    return (requireFromRepo(`${installed}/package.json`) as { version: string }).version;
}

/** Run the helper on a fresh project. */
async function run(files: Readonly<Record<string, string>>, packages: Packages, config: object = CHECKED): Promise<object> {
    dir = await makeCheckerProject(files, packages);
    return withTestFilesExcludedFromTypeCheck(config, { cwd: dir });
}

/** The `files` list of the derived tsconfig. */
async function entryPoints(): Promise<string[]> {
    const text = await readFile(path.join(dir, 'tsconfig.stryker-checker.json'), 'utf8');
    return (JSON.parse(text.replaceAll(/^\/\/.*$/gm, '')) as { files: string[] }).files;
}

/** Everything the helper has logged, with the project dir shown as `<cwd>`. */
function logged(): { warnings: string[], infos: string[] } {
    const lines = (spy: typeof warn | typeof info): string[] => spy.mock.calls.map(call => call.join(' ').replaceAll(dir, '<cwd>'));
    return { warnings: lines(warn), infos: lines(info) };
}

/** Run the helper on BASE_FILES plus `files` and expect the config back unchanged, no derived file and one warning, `reason`. */
async function expectUnchanged(files: Readonly<Record<string, string>>, packages: Packages, reason: unknown): Promise<void> {
    expect(await run({ ...BASE_FILES, ...files }, packages)).toBe(CHECKED);
    expect(await readdir(dir)).not.toContain('tsconfig.stryker-checker.json');
    expect(logged()).toEqual({ warnings: [reason], infos: [] } as ReturnType<typeof logged>);
}

/** The warning for `reason`. */
function notApplied(reason: string): string {
    return `${PREFIX}not applied: ${reason}`;
}

/** The files of a CommonJS `typescript` package whose entry point is `source`. */
function typescriptShim(source: string): Record<string, string> {
    return { 'node_modules/typescript/package.json': '{ "name": "typescript", "main": "index.js" }', 'node_modules/typescript/index.js': source };
}

/** The import specifier of `entry` of the real package this repo installs as `installed`. */
function real(installed: string, entry: string): string {
    return JSON.stringify(pathToFileURL(requireFromRepo.resolve(`${installed}/${entry}`)).href);
}

/** The files of a package with the native API's entry points, `version` and `source` as its `./async`; by default all of the real tsrs's. */
function nativePackage(name: 'typescript' | 'tsrs', version: string, source = `export * from ${real('tsrs', 'async')};\n`): Record<string, string> {
    const root = `node_modules/${name}`;
    return {
        [`${root}/package.json`]: JSON.stringify({ name, version, type: 'module', exports: { '.': './version.cjs', './package.json': './package.json', './async': './async.js', './ast/is': './is.js' } }),
        [`${root}/version.cjs`]:  `exports.version = ${JSON.stringify(version)};\n`,
        [`${root}/async.js`]:     source,
        [`${root}/is.js`]:        `export * from ${real('tsrs', 'ast/is')};\n`,
    };
}

beforeEach(() => {
    dir = '';
    started = [];
    warn = spyOn(console, 'warn').mockImplementation(() => undefined);
    info = spyOn(console, 'info').mockImplementation(() => undefined);
    // The API takes child_process from here, past the module mock in tests/test-preload.ts.
    // eslint-disable-next-line n-js/no-unsupported-features/node-builtins -- tests run in Bun, which has it
    const childProcess = process.getBuiltinModule('node:child_process');
    const realSpawn = childProcess.spawn;
    spawn = spyOn(childProcess, 'spawn').mockImplementation(((program: string, ...rest: [string[], object]) => {
        const child = realSpawn(program, ...rest);
        started.push({ program, child, exited: once(child, 'exit') });
        return child;
    }) as typeof realSpawn);
});

afterEach(async () => {
    spawn.mockRestore();
    warn.mockRestore();
    info.mockRestore();
    if(dir !== '') {
        await rm(dir, { recursive: true, force: true });
    }
    // Undo the calls the helper's real-fs work recorded on the fs mocks.
    resetFsMocks();
});

describe('the compiler the helper uses', () => {
    const programs = (): string[] => started.map(({ program }) => /\/(?<scope>@typescript|@tsrs)\//.exec(program)?.groups?.scope ?? program);

    it.each([
        { installed: 'typescript 6', packages: TYPESCRIPT_6, expected: [] },
        { installed: 'typescript 7.1', packages: TYPESCRIPT_7_1, expected: ['@typescript'] },
        { installed: 'tsrs', packages: TSRS, expected: ['@tsrs'] },
        { installed: 'tsrs and typescript 6', packages: { ...TYPESCRIPT_6, ...TSRS }, expected: ['@tsrs'] },
        { installed: 'tsrs and typescript 7.0', packages: { ...TYPESCRIPT_7_0, ...TSRS }, expected: ['@tsrs'] },
        { installed: 'tsrs and typescript 7.1', packages: { ...TYPESCRIPT_7_1, ...TSRS }, expected: ['@tsrs'] },
    ])('with $installed installed', async ({ packages, expected }: { packages: Packages, expected: readonly string[] }) => {
        expect(await run(BASE_FILES, packages)).toEqual(APPLIED);
        expect(programs()).toEqual([...expected]);
        expect(await entryPoints()).toEqual(BASE_ENTRY_POINTS);
        expect(logged().warnings).toEqual([]);
    });

    it('is a prerelease of 7.1 or later that has the API', async () => {
        for(const files of [nativePackage('tsrs', '7.1.0-beta'), nativePackage('typescript', '7.2.0-dev.20261201'), nativePackage('typescript', '8.0.0')]) {
            // eslint-disable-next-line no-await-in-loop -- one project at a time: `dir` is the current one
            expect(await run({ ...BASE_FILES, ...files }, {})).toEqual(APPLIED);
            // eslint-disable-next-line no-await-in-loop -- as above
            await rm(dir, { recursive: true });
        }
        expect(programs()).toEqual(['@tsrs', '@tsrs', '@tsrs']);
        expect(logged().warnings).toEqual([]);
    });

    it('is typescript 6, without a warning, beside a tsrs from before 7.1', async () => {
        expect(await run({ ...BASE_FILES, ...nativePackage('tsrs', '0.25.0-ts7.1.0-beta') }, TYPESCRIPT_6)).toEqual(APPLIED);
        expect(started).toEqual([]);
        expect(await entryPoints()).toEqual(BASE_ENTRY_POINTS);
        expect(logged().warnings).toEqual([]);
    });

    it('is typescript 6, without a warning, beside a tsrs that cannot be loaded', async () => {
        expect(await run({ ...BASE_FILES, ...nativePackage('tsrs', '7.1.0', 'throw new Error("broken");\n') }, TYPESCRIPT_6)).toEqual(APPLIED);
        expect(started).toEqual([]);
        expect(logged().warnings).toEqual([]);
    });

    it('is a typescript that has the classic API but no version', async () => {
        const shim = typescriptShim(`const ts = { ...require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'typescript'))}) };\ndelete ts.version;\nmodule.exports = ts;\n`);
        expect(await run({ ...BASE_FILES, ...shim }, {})).toEqual(APPLIED);
        expect(await entryPoints()).toEqual(BASE_ENTRY_POINTS);
        expect(logged().warnings).toEqual([]);
    });

    it('is a typescript from before 4.7, which has no getModeForUsageLocation()', async () => {
        const shim = typescriptShim(`const ts = { ...require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'typescript'))}) };\ndelete ts.getModeForUsageLocation;\nmodule.exports = ts;\n`);
        expect(await run({ ...BASE_FILES, ...shim }, {})).toEqual(APPLIED);
        expect(await entryPoints()).toEqual(BASE_ENTRY_POINTS);
        expect(logged().warnings).toEqual([]);
    });

    describe('when tsrs cannot start its compiler process', () => {
        let previous: string | undefined;

        beforeEach(() => {
            previous = process.env.TSRS_BINARY;
            process.env.TSRS_BINARY = '/nonexistent/tsrs';
        });

        afterEach(() => {
            if(previous === undefined) {
                delete process.env.TSRS_BINARY;
            } else {
                process.env.TSRS_BINARY = previous;
            }
        });

        it('is the typescript beside it, without a warning, and tsrs is closed', async () => {
            const close = spyOn(TsrsApi.prototype, 'close');
            try {
                expect(await run(BASE_FILES, { ...TYPESCRIPT_6, ...TSRS })).toEqual(APPLIED);
                expect(close).toHaveBeenCalledTimes(1);
            } finally {
                close.mockRestore();
            }
            expect(started).toEqual([]);
            expect(await entryPoints()).toEqual(BASE_ENTRY_POINTS);
            expect(logged().warnings).toEqual([]);
        });

        it('is typescript 7.1 beside it just the same', async () => {
            expect(await run(BASE_FILES, { ...TYPESCRIPT_7_1, ...TSRS })).toEqual(APPLIED);
            expect(programs()).toEqual(['@typescript']);
            expect(logged().warnings).toEqual([]);
        });

        it('is none, and the warning says so, when there is no typescript', async () => {
            await expectUnchanged({}, TSRS, notApplied(`typescript cannot be loaded from <cwd>; install it there, or tsrs 7.1 or later (tsrs ${versionOf('tsrs')} in <cwd> cannot be used: TSRS_BINARY is set to /nonexistent/tsrs, which does not exist.)`));
        });

        it('is none when its process ends without an answer', async () => {
            const program = await makeCheckerProject({ 'tsrs.sh': '#!/bin/sh\nexit 3\n' }, {});
            try {
                process.env.TSRS_BINARY = path.join(program, 'tsrs.sh');
                await chmod(process.env.TSRS_BINARY, 0o700);
                await expectUnchanged({}, TSRS, expect.stringContaining(`(tsrs ${versionOf('tsrs')} in <cwd> cannot be used: API server connection lost: `));
                expect(started).toHaveLength(1);
            } finally {
                await rm(program, { recursive: true });
            }
        });
    });
});

describe('without a usable compiler the config is returned unchanged, and the warning says why', () => {
    const cannotLoad = notApplied('typescript cannot be loaded from <cwd>; install it there, or tsrs 7.1 or later');
    const previewOnly = (version: string): string => notApplied(`typescript ${version} in <cwd> has only a preview of TypeScript 7's compiler API; install typescript 7.1 or later, or tsrs 7.1 or later beside it, or typescript 6`);

    it('when typescript throws while loading', async () => {
        await expectUnchanged(typescriptShim('throw new Error("broken");\n'), {}, cannotLoad);
    });

    it('when typescript is 7.0', async () => {
        await expectUnchanged({}, TYPESCRIPT_7_0, previewOnly(versionOf('@typescript/native')));
        expect(started).toEqual([]);
    });

    it('when typescript is 7.0 and tsrs is too old', async () => {
        await expectUnchanged(nativePackage('tsrs', '0.25.0-ts7.1.0-beta'), TYPESCRIPT_7_0, `${previewOnly(versionOf('@typescript/native'))} (tsrs 0.25.0-ts7.1.0-beta in <cwd> is older than 7.1)`);
    });

    it.each([
        ['null', 'module.exports = null;\n'],
        ['undefined', 'module.exports = undefined;\n'],
        ['an object without the compiler API and without a version', 'exports.name = "shim";\n'],
        ['an object without the compiler API whose version is below 7', 'exports.version = "6.9.3";\n'],
        ['no compiler API and a version that does not start with its major number', 'exports.version = "v7.1.2";\n'],
        ['all of the compiler API this helper calls but one', `const ts = { ...require(${JSON.stringify(path.join(REPO_ROOT, 'node_modules', 'typescript'))}) };\ndelete ts.resolveModuleName;\nmodule.exports = ts;\n`],
    ])('when typescript exports %s', async (_what, source) => {
        await expectUnchanged(typescriptShim(source), {}, cannotLoad);
    });

    it('when typescript is a 7.1 prerelease without the ./async entry', async () => {
        await expectUnchanged(typescriptShim('exports.version = "7.1.0-dev.20260801";\n'), {}, expect.stringMatching(/^\[Stryker\] withTestFilesExcludedFromTypeCheck: not applied: typescript 7\.1\.0-dev\.20260801 in <cwd> cannot be used: .*typescript\/async/));
    });

    it.each([
        ['an export', `export { API, Program } from ${real('tsrs', 'async')};\n`],
        ['a method of API', `export { Program, formatDiagnostics } from ${real('tsrs', 'async')};\nexport class API { parseCommandLine() {} }\n`],
        ['a method of Program', `export { API, formatDiagnostics } from ${real('tsrs', 'async')};\nexport class Program {}\n`],
    ])('when a prerelease lacks %s this helper uses', async (_what, source) => {
        await expectUnchanged(nativePackage('typescript', '7.1.0-beta', source), {}, notApplied('typescript 7.1.0-beta in <cwd> cannot be used: its compiler API lacks functions this helper calls'));
        expect(started).toEqual([]);
    });
});

describe.each(COMPILERS)('what $name reads from the project', ({ packages }) => {
    const options = { ...COMPILER_OPTIONS, allowJs: true };

    /** What imports `./targets/<name>.js`, one importer per form. */
    const FORMS: Record<string, string> = {
        'static.ts':      'import \'./targets/static.js\';\n',
        'dynamic.ts':     'void import(\'./targets/dynamic.js\');\nexport {};\n',
        'template.ts':    'void import(`./targets/template.js`);\nexport {};\n',
        'type.ts':        'import type { T } from \'./targets/type.js\';\nexport type U = T;\n',
        'typeOf.ts':      'export type U = import(\'./targets/typeOf.js\').T;\n',
        'equals.cts':     'import equals = require(\'./targets/equals.js\');\nvoid equals;\n',
        'reexport.ts':    'export * from \'./targets/reexport.js\';\n',
        // The name of an augmentation counts as an import but, unlike one, does not bring the file in: the reference does.
        'augment.ts':     '/// <reference path="./targets/augment.ts" />\nexport {};\ndeclare module \'./targets/augment.js\' {\n    export const more: number;\n}\n',
        'require.js':     'void require(\'./targets/require.js\');\n',
        'requireJsx.jsx': 'void require(\'./targets/requireJsx.js\');\n',
        'requireCjs.cjs': 'void require(\'./targets/requireCjs.js\');\n',
        'requireMjs.mjs': 'void require(\'./targets/requireMjs.js\');\n',
        'jsdocType.js':   '/** @type {import(\'./targets/jsdocType.js\').T} */\nexport const typed = 1;\n',
        'jsdocTag.js':    '/** @import { T } from \'./targets/jsdocTag.js\' */\nexport {};\n',
    };

    /** Forms that are no import: their targets stay entry points. */
    const NOT_FORMS: Record<string, string> = {
        'comment.ts':        '// import \'./targets/comment.js\';\nexport const text = "import \'./targets/comment.js\'";\n',
        'requireTs.ts':      'declare function require(name: string): unknown;\nvoid require(\'./targets/requireTs.js\');\nexport {};\n',
        'requireDots.js.ts': 'declare function require(name: string): unknown;\nvoid require(\'./targets/requireDots.js\');\nexport {};\n',
        'jsdocTs.ts':        '/** @type {import(\'./targets/jsdocTs.js\').T} */\nexport const typed = 1;\n',
        'define.js':         'define([\'./targets/define.js\'], () => undefined);\n',
    };

    it('counts every form of import, and require() and JSDoc type imports only in JavaScript files', async () => {
        const importers = { ...FORMS, ...NOT_FORMS };
        const target = (importer: string): string => `forms/targets/${importer.split('.')[0]}.ts`;
        await run({
            ...Object.fromEntries(Object.entries(importers).map(([name, source]) => [`forms/${name}`, source])),
            ...Object.fromEntries(Object.keys(importers).map(name => [target(name), 'export type T = 1;\nexport const value = 1;\n'])),
            'forms/a.test.ts': 'export {};\n',
            'tsconfig.json':   JSON.stringify({ compilerOptions: options, include: ['forms'] }),
        }, packages);

        expect(logged().warnings).toEqual([]);
        const listed = await entryPoints();
        expect(listed).toHaveLength(new Set(listed).size);
        expect(new Set(listed)).toEqual(new Set([...Object.keys(importers).map(name => `forms/${name}`), ...Object.keys(NOT_FORMS).map(name => target(name))]));
    });

    it.each([
        { form: 'import in an ES module', user: 'user.ts', source: 'import {} from \'#only\';\n', other: 'cjs.cts' },
        { form: 'import in a CommonJS file', user: 'user.cts', source: 'import {} from \'#only\';\n', other: 'esm.ts' },
        { form: 'import = require() in an ES module', user: 'user.ts', source: 'import only = require(\'#only\');\nvoid only;\n', other: 'esm.ts' },
        { form: 'import() in a CommonJS file', user: 'user.cts', source: 'void import(\'#only\');\nexport {};\n', other: 'cjs.cts' },
        { form: 'import type with a resolution-mode', user: 'user.ts', source: 'import type {} from \'#only\' with { \'resolution-mode\': \'require\' };\n', other: 'esm.ts' },
    ])('resolves $form under the package.json condition that applies to it', async ({ user, source, other }) => {
        await run({
            'package.json':    JSON.stringify({ type: 'module', imports: { '#only': { 'import': './targets/esm.ts', require: './targets/cjs.cts' } } }),
            'tsconfig.json':   JSON.stringify({ compilerOptions: { ...COMPILER_OPTIONS, module: 'NodeNext', moduleResolution: 'NodeNext' }, include: ['src', 'targets', 'tests'] }),
            [`src/${user}`]:   source,
            'targets/esm.ts':  'export {};\n',
            'targets/cjs.cts': 'export {};\n',
            'tests/a.test.ts': 'export {};\n',
        }, packages);

        expect(logged().warnings).toEqual([]);
        // The target it imports comes in through the import; the other one has to be listed.
        expect(await entryPoints()).toEqual([`src/${user}`, `targets/${other}`]);
    });

    it.each([
        { module: 'tslib', compilerOptions: { importHelpers: true } },
        { module: 'react/jsx-runtime', compilerOptions: { jsx: 'react-jsx' } },
        { module: 'react/jsx-dev-runtime', compilerOptions: { jsx: 'react-jsxdev' } },
    ])('does not count the import of $module the compiler adds, so a local stand-in stays listed', async ({ module, compilerOptions }) => {
        await run({
            'tsconfig.json':    JSON.stringify({ compilerOptions: { ...COMPILER_OPTIONS, ...compilerOptions, paths: { [module]: ['./shims/runtime.ts'] } }, include: ['src', 'shims', 'tests'] }),
            'src/main.tsx':     'export const main = 1;\n',
            'shims/runtime.ts': 'export const runtime = 1;\n',
            'tests/a.test.tsx': 'export {};\n',
        }, packages);

        expect(logged().warnings).toEqual([]);
        expect(await entryPoints()).toEqual(['src/main.tsx', 'shims/runtime.ts']);
    });

    it('takes an empty list of project references for none', async () => {
        expect(await run({ ...BASE_FILES, 'tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src', 'tests'], references: [] }) }, packages)).toEqual(APPLIED);
        expect(logged().warnings).toEqual([]);
    });

    it('takes a directory in place of the tsconfig for a missing one', async () => {
        expect(await run(BASE_FILES, packages, { ...CHECKED, tsconfigFile: 'src' })).toEqual({ ...CHECKED, tsconfigFile: 'src' });
        expect(logged()).toEqual({ warnings: [notApplied('src not found; set tsconfigFile')], infos: [] });
    });

    it.each([
        ['below a regular file', 'src/a.ts/tsconfig.json'],
        ['with a name that is too long', `${'x'.repeat(300)}.json`],
    ])('takes a tsconfig path %s for a missing one', async (_where, tsconfigFile) => {
        const config = { ...CHECKED, tsconfigFile };
        expect(await run(BASE_FILES, packages, config)).toBe(config);
        expect(logged()).toEqual({ warnings: [notApplied(`${tsconfigFile} not found; set tsconfigFile`)], infos: [] });
    });

    it('keeps a file the tsconfig lists that does not exist, for the checker to report', async () => {
        expect(await run({ ...BASE_FILES, 'tsconfig.json': JSON.stringify({ compilerOptions: COMPILER_OPTIONS, files: ['src/a.ts', 'src/missing.ts', 'tests/a.test.ts'] }) }, packages)).toEqual(APPLIED);
        expect(await entryPoints()).toEqual(['src/a.ts', 'src/missing.ts']);
    });
});

describe.each(NATIVE)('the process of $name', ({ packages, api, label }) => {
    const { close: realClose, createProgram: realCreateProgram, parseCommandLine: realParseCommandLine } = api;
    let close: ReturnType<typeof spyOn<typeof api, 'close'>>;

    beforeEach(() => {
        close = spyOn(api, 'close');
    });

    afterEach(() => {
        close.mockRestore();
    });

    /** Expect the helper to have started one process and closed its API once, and wait for the process to end by itself. */
    async function expectClosed(): Promise<void> {
        expect(close).toHaveBeenCalledTimes(1);
        expect(started).toHaveLength(1);
        expect(await started[0].exited).toEqual([0, null]);
    }

    it('is closed, and ends, when the helper succeeds', async () => {
        expect(await run(BASE_FILES, packages)).toEqual(APPLIED);
        await expectClosed();
    });

    it('is started with one request, which names no file or option', async () => {
        const parseCommandLine = spyOn(api, 'parseCommandLine');
        try {
            expect(await run(BASE_FILES, packages)).toEqual(APPLIED);
            expect(parseCommandLine.mock.calls).toEqual([[[]]]);
        } finally {
            parseCommandLine.mockRestore();
        }
        await expectClosed();
    });

    it.each<[string, Record<string, string>]>([
        ['the tsconfig is missing', { 'tsconfig.json': '' }],
        ['the tsconfig has errors', { 'tsconfig.json': '{ "compilerOptions": { "target": "nope" } }' }],
        ['there are no test files', { 'tsconfig.json': '{ "include": ["src"] }' }],
        ['nothing would be left', { 'tsconfig.json': '{ "include": ["tests/a.test.ts"] }' }],
        ['there would be new type errors', { ...OUTSIDE_GLOBAL, 'src/b.ts': USES_APP_NAME }],
        ['the derived file is somebody else\'s', { 'tsconfig.stryker-checker.json': '{}' }],
    ])('is closed, and ends, when %s', async (what, files) => {
        const config = what === 'the tsconfig is missing' ? { ...CHECKED, tsconfigFile: 'missing.json' } : CHECKED;
        expect(await run({ ...BASE_FILES, ...files }, packages, config)).toBe(config);
        expect(logged().warnings).toHaveLength(1);
        await expectClosed();
    });

    it('is closed, and ends, when something other than the compiler throws, which is not hidden', async () => {
        // `mutate` patterns are strings; this one makes reading them throw.
        await expect(run(BASE_FILES, packages, { ...CHECKED, mutate: [7] })).rejects.toThrow(TypeError);
        expect(logged()).toEqual({ warnings: [], infos: [] });
        await expectClosed();
    });

    it('is closed, and ends, when a request fails, and the warning quotes the first line of the error', async () => {
        const createProgram = spyOn(api, 'createProgram').mockRejectedValueOnce(new Error('out of luck\ngoroutine 1'));
        try {
            await expectUnchanged({}, packages, notApplied(`${label} failed: out of luck`));
        } finally {
            createProgram.mockRestore();
        }
        await expectClosed();
    });

    it('is closed, and ends, when a request fails with something that is not an Error', async () => {
        const createProgram = spyOn(api, 'createProgram').mockRejectedValueOnce('plain text');
        try {
            await expectUnchanged({}, packages, notApplied(`${label} failed: plain text`));
        } finally {
            createProgram.mockRestore();
        }
        await expectClosed();
    });

    it('does not spoil the result when closing it fails', async () => {
        close.mockImplementationOnce(async function(this: typeof api) {
            await realClose.call(this);
            throw new Error('cannot close');
        });
        expect(await run(BASE_FILES, packages)).toEqual(APPLIED);
        await expectClosed();
    });

    describe('while a request is unanswered', () => {
        let timers: ReturnType<typeof trackTimers>;

        beforeEach(() => {
            jest.useFakeTimers();
            timers = trackTimers();
        });

        afterEach(() => {
            timers.restore();
            jest.useRealTimers();
        });

        it.each([
            ['starting', 'parseCommandLine', 'cannot be used'],
            ['working', 'createProgram', 'failed'],
        ] as const)('is noticed when it dies while %s, though the request never settles', async (_when, method, outcome) => {
            const { promise: died, resolve: noteDeath } = Promise.withResolvers<undefined>();
            const request = spyOn(api, method).mockImplementationOnce(async function(this: typeof api) {
                // Any answer shows that the process is up.
                await realParseCommandLine.call(this, []);
                started[0].child.kill('SIGKILL');
                await once(started[0].child, 'close');
                noteDeath(undefined);
                // What TypeScript's client does with a request the process had not answered.
                return new Promise<never>(() => { /* never settles */ });
            });
            try {
                const result = run(BASE_FILES, packages);
                await died;
                jest.advanceTimersByTime(10_000);

                expect(await result).toBe(CHECKED);
            } finally {
                request.mockRestore();
            }
            expect(logged().infos).toEqual([]);
            expect(logged().warnings).toHaveLength(1);
            expect(logged().warnings[0]).toContain(`${label} ${outcome}: Connection is `);
            expect(close).toHaveBeenCalledTimes(1);
            expect(timers.pending()).toBe(0);
        });

        it('is waited for as long as it lives', async () => {
            const { promise: asked, resolve: noteRequest } = Promise.withResolvers<undefined>();
            const { promise: allowed, resolve: allowAnswer } = Promise.withResolvers<undefined>();
            const createProgram = spyOn(api, 'createProgram').mockImplementationOnce(async function(this: typeof api, ...args) {
                noteRequest(undefined);
                await allowed;
                return realCreateProgram.apply(this, args);
            });
            try {
                const result = run(BASE_FILES, packages);
                await asked;
                jest.advanceTimersByTime(60_000);
                allowAnswer(undefined);

                expect(await result).toEqual(APPLIED);
            } finally {
                createProgram.mockRestore();
            }
            expect(logged().warnings).toEqual([]);
            expect(new Set(timers.delays)).toEqual(new Set([10_000]));
            expect(timers.pending()).toBe(0);
        });
    });
});
