/**
 * Small real projects for the tests of src/checker-tsconfig.ts and
 * src/checker-compiler.ts, each in a temp dir with one or more of this repo's
 * own compilers linked into its node_modules: the behaviour under test is the
 * compilers' own config parsing, module resolution and type checking.
 */

import { mkdir, mkdtemp, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const REPO_ROOT = path.resolve(import.meta.dir, '../..');

/** Packages to link into a project: the name each has there → its directory in this repo's node_modules. */
export type Packages = Readonly<Record<string, string>>;

export const TYPESCRIPT_6: Packages = { typescript: 'typescript' };
/** TypeScript 7.0, which this repo installs for the checker's native mode. */
export const TYPESCRIPT_7_0: Packages = { typescript: '@typescript/native' };
export const TYPESCRIPT_7_1: Packages = { typescript: 'typescript-7.1' };
export const TSRS: Packages = { tsrs: 'tsrs' };

/** Every compiler the helper can use, each as the only one in the project. `program` is part of the path of the process it starts, if it starts one. */
export const COMPILERS: { name: string, packages: Packages, program?: string }[] = [
    { name: 'typescript 6', packages: TYPESCRIPT_6 },
    { name: 'typescript 7.1', packages: TYPESCRIPT_7_1, program: '/@typescript/typescript-' },
    { name: 'tsrs', packages: TSRS, program: '/@tsrs/' },
];

/**
 * `lib` is spelled out because the default for an ES2022 target adds the DOM
 * and web-worker declarations, which no project here uses. Parsing and binding
 * them is most of the work in each of the several TypeScript programs a test
 * builds (the helper's own and the ones the test checks), enough that a test
 * could outrun bun's 5 s test timeout on a busy machine.
 */
export const COMPILER_OPTIONS = {
    strict:           true,
    target:           'ES2022',
    lib:              ['ES2022'],
    module:           'ESNext',
    moduleResolution: 'bundler',
    types:            [],
    noEmit:           true,
    skipLibCheck:     true,
};

/** The one thing the helper requires of a config: the TypeScript checker. */
export const CHECKED = { checkers: ['typescript'] };

/** Start of every line the helper logs. */
export const PREFIX = '[Stryker] withTestFilesExcludedFromTypeCheck: ';

/** A project with src, Bun tests under tests/ (the bunfig root), a preload, helpers and a stray test outside the root. */
export const BASE_FILES: Record<string, string> = {
    'tsconfig.json':                JSON.stringify({ compilerOptions: COMPILER_OPTIONS, include: ['src', 'tests', 'other'] }),
    'bunfig.toml':                  '[test]\nroot = "tests"\npreload = ["./tests/setup.ts"]\n',
    'src/a.ts':                     'export const a = 1;\n',
    'src/b.ts':                     'import { a } from \'./a.js\';\nexport const b: number = a;\n',
    'src/entry.ts':                 'import { b } from \'./b.js\';\nexport const entry: number = b;\n',
    'tests/a.test.ts':              'import { entry } from \'../src/entry.js\';\nimport { helper } from \'./helpers/helper.js\';\nimport \'not-installed\';\nvoid [entry, helper];\n',
    'tests/setup.ts':               'import { a } from \'../src/a.js\';\nvoid a;\n',
    'tests/helpers/helper.ts':      'import { a } from \'../../src/a.js\';\nimport { deep } from \'./deep.js\';\nexport const helper: number = a + deep;\n',
    'tests/helpers/deep.ts':        'export const deep = 2;\n',
    'tests/fixtures/standalone.ts': 'export const standalone = 3;\n',
    'other/outside.test.ts':        'import { a } from \'../src/a.js\';\nvoid a;\n',
};

/** A src file that needs the global `APP_NAME`, declared wherever the test supplies it. */
export const USES_APP_NAME = 'import { a } from \'./a.js\';\nexport const b: number = a + Number(globalThis.APP_NAME);\n';

/** A global that only a test's triple-slash reference declares, from a package outside the project's files: with {@link USES_APP_NAME}, leaving the tests out adds a type error. */
export const OUTSIDE_GLOBAL: Record<string, string> = {
    'node_modules/custom-types/index.d.ts': 'declare var APP_NAME: string;\n',
    'tests/setup.ts':                       '/// <reference types="custom-types" />\nglobalThis.APP_NAME = \'x\';\n',
};

/** Write `files` (relative path → content) into a fresh project dir with `packages` linked in. The test removes it. */
export async function makeCheckerProject(files: Readonly<Record<string, string>>, packages: Packages): Promise<string> {
    // realpath: the compilers resolve imports to real paths, so the project path must be one too.
    const root = await realpath(await mkdtemp(path.join(process.env.TMPDIR ?? tmpdir(), 'checker-tsconfig-')));
    await mkdir(path.join(root, 'node_modules'));
    await Promise.all([
        ...Object.entries(packages).map(async ([name, installed]) => symlink(path.join(REPO_ROOT, 'node_modules', installed), path.join(root, 'node_modules', name))),
        ...Object.entries(files).map(async ([file, content]) => {
            await mkdir(path.dirname(path.join(root, file)), { recursive: true });
            await writeFile(path.join(root, file), content);
        }),
    ]);
    return root;
}
