/**
 * The TypeScript compiler behind `withTestFilesExcludedFromTypeCheck` (checker-tsconfig.ts): one small
 * interface over the two APIs a project's compiler can have.
 *
 * - Classic: the JavaScript API that `typescript` 6 and earlier export from the package root. It runs
 *   in this process.
 * - Native: the API that `typescript` and `tsrs`, both from 7.1 on, export from `./async`. It starts a
 *   compiler process, so every {@link Compiler} must be closed. (`./sync`, the same API without
 *   promises, does not work under Bun: it needs the file descriptor of a child's pipe, which Bun does
 *   not expose.)
 *
 * `typescript` 7.0 has neither, only a preview of the native API under other names.
 *
 * Only the parts of the native API used here are declared, as structural types, so that neither this
 * module nor the published type declarations depend on tsrs or on a second typescript.
 */

import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type * as TypeScript from 'typescript';

type TS = typeof TypeScript;

/** The classic compiler answers at once, the native one with a promise. */
type Awaitable<T> = T | Promise<T>;

/** What a program is made from. */
export interface ProgramInput {
    readonly fileNames: readonly string[]
    /** Compiler options, in the form the compiler that read them takes them back. */
    readonly options:   Readonly<Record<string, unknown>>
}

/** A tsconfig as the compiler reads it, with `extends`, `files`, `include` and `exclude` applied. */
export interface CompilerProject extends ProgramInput {
    readonly hasErrors:            boolean
    readonly hasProjectReferences: boolean
}

/** What decides whether a project file can be left out of the program. */
export interface FileFacts {
    readonly fileName:          string
    /**
     * Absolute paths of the files it imports: every form of import, `require()` and JSDoc type
     * imports in a JavaScript file (in a TypeScript file they are no imports) and the name of a
     * `declare module` augmentation.
     */
    readonly imports:           readonly string[]
    /**
     * Whether it shapes the types of files that do not import it: a global script (no imports or
     * exports), or a module with a `declare global` or `declare module "x"` augmentation. Leaving such
     * a file out changes what the rest of the program means, even when only tests import it.
     */
    readonly affectsOtherFiles: boolean
}

/** A type error. */
export interface TypeCheckError {
    readonly fileName: string
    /** Offset in the file. */
    readonly start:    number | undefined
    readonly code:     number
    /** The error as the compiler's command line prints it, on one line. */
    readonly describe: () => string
}

/** The files and types that follow from a {@link ProgramInput}. */
export interface CompilerProgram {
    /** Every file in the program, those that only an import brought in and the library files included. */
    fileNames:      () => Awaitable<readonly string[]>
    /** The facts about each of `fileNames` that is in the program: a file the config lists may not exist. */
    inspectFiles:   (fileNames: readonly string[]) => Awaitable<FileFacts[]>
    /** The type errors in `fileNames`, in the same order. */
    findTypeErrors: (fileNames: readonly string[]) => Awaitable<TypeCheckError[]>
}

/** A compiler. Its methods, and those of its programs, throw a {@link CompilerFailure} when the native compiler fails. */
export interface Compiler {
    /** The project the tsconfig at `configPath` describes, or undefined when there is no such file. */
    readConfig:    (configPath: string) => Awaitable<CompilerProject | undefined>
    /** The project the tsconfig `json` describes, read as if it were the file at `configPath`. */
    parseConfig:   (json: object, configPath: string) => Awaitable<CompilerProject>
    createProgram: (input: ProgramInput) => Awaitable<CompilerProgram>
    /** Let go of the compiler; no other method may be called after it. Never fails. */
    close:         () => Awaitable<void>
}

/** A usable compiler, or why there is none (the reason, to log). */
export type LoadedCompiler = { compiler: Compiler } | { problem: string };

/** The native compiler, once started, reported an error of its own or its process ended. */
export class CompilerFailure extends Error {}

/** The classic API functions this module calls: a `typescript` export without all of them cannot be used through it. */
const CLASSIC_API = [
    'createProgram',
    'formatDiagnostic',
    'getParsedCommandLineOfConfigFile',
    'isExternalModule',
    'isStringLiteral',
    'parseJsonConfigFileContent',
    'resolveModuleName',
];

/** The exports of the native API's `./async` this module uses, and the methods it calls on the first two. */
const NATIVE_EXPORTS = ['API', 'Program', 'formatDiagnostics'];
const NATIVE_API_METHODS = ['close', 'createProgram', 'getTimingInfo', 'parseCommandLine', 'parseConfigFile', 'parseJsonConfigFileContent'];
const NATIVE_PROGRAM_METHODS = ['getResolvedModuleFromModuleSpecifier', 'getSemanticDiagnostics', 'getSourceFile', 'getSourceFileNames'];

/** First release of `typescript`, and of `tsrs`, with the native API. */
const FIRST_NATIVE_RELEASE = 7.1;

/** How often a request the native compiler has not answered yet is backed by a check that its process is still there. */
const LIVENESS_CHECK_MS = 10_000;

/**
 * What a program of the classic API records about a file: the same as {@link NativeSourceFile}, which
 * makes it public. TypeScript's own type declarations leave it out.
 */
interface ClassicFileRecords {
    imports:             readonly TypeScript.StringLiteralLike[]
    moduleAugmentations: readonly (TypeScript.StringLiteral | TypeScript.Identifier)[]
}

/** A parsed tsconfig in the native API. */
interface NativeProject {
    fileNames:          string[]
    options:            Record<string, unknown>
    errors:             readonly unknown[]
    projectReferences?: readonly unknown[]
}

interface NativeSourceFile {
    /** The string literals of its imports. */
    imports:                 readonly object[]
    /** The names of its `declare module "x"` (string literals) and `declare global` (an identifier) augmentations. */
    moduleAugmentations:     readonly object[]
    /** Undefined in a global script. */
    externalModuleIndicator: unknown
}

interface NativeDiagnostic {
    fileName: string
    pos:      number
    code:     number
}

interface NativeProgram {
    getResolvedModuleFromModuleSpecifier: (specifier: object, fileName: string) => Promise<{ resolvedFileName: string } | undefined>
    getSemanticDiagnostics:               (fileNames: readonly string[]) => Promise<readonly NativeDiagnostic[]>
    getSourceFile:                        (fileName: string) => Promise<NativeSourceFile | undefined>
    getSourceFileNames:                   () => Promise<readonly string[]>
}

interface NativeApi {
    close:                      () => Promise<void>
    createProgram:              (fileNames: readonly string[], options: object) => Promise<NativeProgram>
    getTimingInfo:              () => Promise<unknown>
    parseCommandLine:           (args: readonly string[]) => Promise<unknown>
    parseConfigFile:            (configPath: string) => Promise<NativeProject>
    parseJsonConfigFileContent: (json: object, options: { configFileName: string }) => Promise<NativeProject>
}

/** The native API's `./async` entry point. */
interface NativeModule {
    API:               { new (options: { cwd: string, collectTiming: boolean }): NativeApi, prototype: NativeApi }
    Program:           { prototype: NativeProgram }
    formatDiagnostics: (diagnostics: readonly NativeDiagnostic[], host: TypeScript.FormatDiagnosticsHost) => string
}

/** The one function used from the native API's `./ast/is`. */
interface NativeNodeTests {
    isStringLiteral: (node: object) => boolean
}

/** Formats an error on one line, with file names relative to `cwd`. */
function formatHost(cwd: string): TypeScript.FormatDiagnosticsHost {
    return { getCurrentDirectory: () => cwd, getCanonicalFileName: file => file, getNewLine: () => ' ' };
}

/** The first line of what an error says: the native compilers' own messages can have several. */
function reasonOf(error: unknown): string {
    return String(error instanceof Error ? error.message : error).split('\n', 1)[0];
}

/** Whether `value` has a function under every one of `names`. */
function hasFunctions(value: unknown, names: readonly string[]): boolean {
    const candidate = value as Partial<Record<string, unknown>> | null | undefined;
    return names.every(name => typeof candidate?.[name] === 'function');
}

/** A parsed tsconfig, which both APIs describe with the same fields. */
function toProject({ fileNames, options, errors, projectReferences }: NativeProject | TypeScript.ParsedCommandLine): CompilerProject {
    // An empty `references` list is an empty array in the native API and left out in the classic one.
    return { fileNames, options, hasErrors: errors.length > 0, hasProjectReferences: Boolean(projectReferences?.length) };
}

/** A program of the classic API. */
function classicProgram(ts: TS, program: TypeScript.Program, options: TypeScript.CompilerOptions, cwd: string): CompilerProgram {
    // Whether an import resolves as `import` or as `require`: the conditions in a package.json can send
    // the two to different files. TypeScript before 4.7 has no such distinction, and no such function.
    const { getModeForUsageLocation } = ts as Partial<TS>;
    const resolve = (file: TypeScript.SourceFile, specifier: TypeScript.StringLiteralLike): TypeScript.ResolvedModuleFull | undefined =>
        ts.resolveModuleName(specifier.text, file.fileName, options, ts.sys, undefined, undefined, getModeForUsageLocation?.(file, specifier, options)).resolvedModule;
    const inspectFile = (fileName: string): FileFacts | undefined => {
        const file = program.getSourceFile(fileName) as (TypeScript.SourceFile & ClassicFileRecords) | undefined;
        if(file === undefined) {
            return undefined;
        }
        // Its imports include those the compiler adds itself, for tslib or a JSX runtime. They have
        // position -1, being nowhere in the file, and the native API leaves them out.
        const written = file.imports.filter(specifier => specifier.pos !== -1);
        const specifiers = [...written, ...file.moduleAugmentations.filter(name => ts.isStringLiteral(name))];
        const resolved = specifiers.map(specifier => resolve(file, specifier));
        return {
            fileName,
            imports:           resolved.map(module => module?.resolvedFileName).filter(target => target !== undefined),
            affectsOtherFiles: !ts.isExternalModule(file) || file.moduleAugmentations.length > 0,
        };
    };
    return {
        fileNames:      () => program.getSourceFiles().map(file => file.fileName),
        inspectFiles:   fileNames => fileNames.map(fileName => inspectFile(fileName)).filter(facts => facts !== undefined),
        findTypeErrors: fileNames => fileNames.flatMap(fileName => program.getSemanticDiagnostics(program.getSourceFile(fileName)).map(error => ({
            fileName,
            start:    error.start,
            code:     error.code,
            describe: () => ts.formatDiagnostic(error, formatHost(cwd)).trim(),
        }))),
    };
}

/** A compiler over `ts`, the classic API. */
function classicCompiler(ts: TS, cwd: string): Compiler {
    // Each program reuses what it can of the one before it.
    let latest: TypeScript.Program | undefined;
    return {
        readConfig: (configPath) => {
            const parsed = ts.getParsedCommandLineOfConfigFile(configPath, undefined, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => undefined });
            return parsed && toProject(parsed);
        },
        // A copy, since it adds a compileOnSave to the object it reads.
        parseConfig:   (json, configPath) => toProject(ts.parseJsonConfigFileContent({ ...json }, ts.sys, path.dirname(configPath), undefined, configPath)),
        createProgram: ({ fileNames, options }) => {
            const compilerOptions = options as TypeScript.CompilerOptions;
            latest = ts.createProgram({ rootNames: fileNames, options: compilerOptions, oldProgram: latest });
            return classicProgram(ts, latest, compilerOptions, cwd);
        },
        close: () => undefined,
    };
}

/**
 * The answer to `request`, or a rejection when the compiler process ends before it answers.
 *
 * TypeScript's client (unlike tsrs's) never settles a request that was in flight when the process
 * ended, but it refuses a new one, so a cheap request is made now and then while waiting. It is
 * getTimingInfo() because every other one first waits for the compiler's start, which is itself a
 * request that can be lost.
 */
async function whileAlive<T>(api: NativeApi, request: Promise<T>): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    const lost = new Promise<never>((_resolve, reject) => {
        timer = setInterval(() => {
            api.getTimingInfo().catch(reject);
        }, LIVENESS_CHECK_MS);
    });
    try {
        return await Promise.race([request, lost]);
    } finally {
        clearInterval(timer);
    }
}

/** Waits for a request to the native compiler as {@link whileAlive} does, and throws a {@link CompilerFailure} when it fails. */
type Ask = <T>(request: Promise<T>) => Promise<T>;

/**
 * A program of the native API. The client sends all the requests made in one turn as one message, so
 * the files are asked about together, never one after the other.
 */
function nativeProgram(program: NativeProgram, { formatDiagnostics }: NativeModule, { isStringLiteral }: NativeNodeTests, ask: Ask, cwd: string): CompilerProgram {
    const inspectFile = async (fileName: string): Promise<FileFacts | undefined> => {
        const file = await program.getSourceFile(fileName);
        if(file === undefined) {
            return undefined;
        }
        const specifiers = [...file.imports, ...file.moduleAugmentations.filter(name => isStringLiteral(name))];
        const resolved = await Promise.all(specifiers.map(specifier => program.getResolvedModuleFromModuleSpecifier(specifier, fileName)));
        return {
            fileName,
            imports:           resolved.map(module => module?.resolvedFileName).filter(target => target !== undefined),
            affectsOtherFiles: file.externalModuleIndicator === undefined || file.moduleAugmentations.length > 0,
        };
    };
    return {
        fileNames:    () => ask(program.getSourceFileNames()),
        inspectFiles: async (fileNames) => {
            const files = await ask(Promise.all(fileNames.map(fileName => inspectFile(fileName))));
            return files.filter(facts => facts !== undefined);
        },
        findTypeErrors: async (fileNames) => {
            const errors = await ask(program.getSemanticDiagnostics(fileNames));
            return errors.map(error => ({
                fileName: error.fileName,
                start:    error.pos,
                code:     error.code,
                describe: () => formatDiagnostics([error], formatHost(cwd)).trim(),
            }));
        },
    };
}

/** Whether `file` is a file: like the classic API, false whatever the reason that it cannot be reached. */
function isFile(file: string): boolean {
    try {
        // eslint-disable-next-line n/no-sync -- one file, while the config loads
        return statSync(file).isFile();
    } catch{
        return false;
    }
}

/** Close the native API, which ends its process. */
async function closeNative(api: NativeApi): Promise<void> {
    try {
        await api.close();
    } catch{
        // The answers it gave still hold, and there is nothing left to do with it.
    }
}

/** A compiler over `api`, a native compiler that has started; `label` names it in the errors it throws. */
function nativeCompiler(api: NativeApi, module: NativeModule, nodeTests: NativeNodeTests, label: string, cwd: string): Compiler {
    const ask: Ask = async (request) => {
        try {
            return await whileAlive(api, request);
        } catch (error) {
            throw new CompilerFailure(`${label} failed: ${reasonOf(error)}`);
        }
    };
    return {
        readConfig: async (configPath) => {
            // Checked here because the native API throws for a missing file, as it does when it fails.
            if(!isFile(configPath)) {
                return undefined;
            }
            return toProject(await ask(api.parseConfigFile(configPath)));
        },
        parseConfig:   async (json, configPath) => toProject(await ask(api.parseJsonConfigFileContent(json, { configFileName: configPath }))),
        createProgram: async ({ fileNames, options }) => nativeProgram(await ask(api.createProgram(fileNames, options)), module, nodeTests, ask, cwd),
        close:         () => closeNative(api),
    };
}

/**
 * Start the native compiler of `packageName`, resolved by `load`. A problem instead when its API cannot
 * be loaded or lacks something used here (an early prerelease), or its process does not start and
 * answer: the program itself is in a package per platform, which may not be installed.
 */
async function startNative(packageName: string, version: string, load: NodeJS.Require, cwd: string): Promise<LoadedCompiler> {
    const label = `${packageName} ${version} in ${cwd}`;
    // An import(), since the entry points are ES modules, which not every supported Node can require().
    const importEntry = async (entry: string): Promise<unknown> => import(pathToFileURL(load.resolve(`${packageName}/${entry}`)).href);
    try {
        const [module, nodeTests] = await Promise.all([importEntry('async'), importEntry('ast/is')]) as [NativeModule, NativeNodeTests];
        if(!hasFunctions(module, NATIVE_EXPORTS) || !hasFunctions(module.API.prototype, NATIVE_API_METHODS) || !hasFunctions(module.Program.prototype, NATIVE_PROGRAM_METHODS)) {
            return { problem: `${label} cannot be used: its compiler API lacks functions this helper calls` };
        }
        // collectTiming makes getTimingInfo() a request to the compiler process (see whileAlive).
        const api = new module.API({ cwd, collectTiming: true });
        try {
            await whileAlive(api, api.parseCommandLine([]));
        } catch (error) {
            await closeNative(api);
            throw error;
        }
        return { compiler: nativeCompiler(api, module, nodeTests, label, cwd) };
    } catch (error) {
        return { problem: `${label} cannot be used: ${reasonOf(error)}` };
    }
}

/**
 * The project's tsrs, or why it cannot be used, or undefined when none is installed. A prerelease of
 * 7.1 counts as 7.1; before that, tsrs had version numbers such as 0.25.0-ts7.1.0-beta, which do not.
 */
async function loadTsrs(load: NodeJS.Require, cwd: string): Promise<LoadedCompiler | undefined> {
    let version: string;
    try {
        ({ version } = load('tsrs/package.json') as { version: string });
    } catch{
        return undefined;
    }
    if(Number.parseFloat(version) >= FIRST_NATIVE_RELEASE) {
        return startNative('tsrs', version, load, cwd);
    }
    return { problem: `tsrs ${version} in ${cwd} is older than 7.1` };
}

/**
 * The project's typescript, through whichever API it has, or why it cannot be used. What it exports
 * decides, not its version: only an export without the classic API (a null export, a shim, or
 * TypeScript 7, whose package root exports its version and nothing else) is judged by its version.
 */
async function loadTypeScript(load: NodeJS.Require, cwd: string): Promise<LoadedCompiler> {
    const cannotLoad = { problem: `typescript cannot be loaded from ${cwd}; install it there, or tsrs 7.1 or later` };
    let exported: { version?: unknown } | null | undefined;
    try {
        exported = load('typescript') as typeof exported;
    } catch{
        // Then it exports nothing, which ends in `cannotLoad`.
    }
    if(hasFunctions(exported, CLASSIC_API)) {
        return { compiler: classicCompiler(exported as TS, cwd) };
    }
    const version = String(exported?.version);
    // NaN, which is neither, when that is no version.
    const release = Number.parseFloat(version);
    if(release >= FIRST_NATIVE_RELEASE) {
        return startNative('typescript', version, load, cwd);
    }
    if(release >= 7) {
        return { problem: `typescript ${version} in ${cwd} has only a preview of TypeScript 7's compiler API; install typescript 7.1 or later, or tsrs 7.1 or later beside it, or typescript 6` };
    }
    return cannotLoad;
}

/**
 * The compiler installed in the project at `cwd`: tsrs 7.1 or later, else typescript 7.1 or later, else
 * typescript 6 or earlier. A tsrs that is too old, cannot be loaded or does not start is passed over
 * for typescript, and mentioned only in the problem, when typescript cannot be used either.
 */
export async function loadCompiler(cwd: string): Promise<LoadedCompiler> {
    const load = createRequire(path.resolve(cwd, 'package.json'));
    const tsrs = await loadTsrs(load, cwd);
    if(tsrs !== undefined && 'compiler' in tsrs) {
        return tsrs;
    }
    const typescript = await loadTypeScript(load, cwd);
    if(tsrs === undefined || 'compiler' in typescript) {
        return typescript;
    }
    return { problem: `${typescript.problem} (${tsrs.problem})` };
}
