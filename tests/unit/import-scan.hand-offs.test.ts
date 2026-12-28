/**
 * Unit tests for coverage/import-scan's reading of the files that code hands to
 * a worker or a child process (issue #6), in this process: every recognised
 * form and its near misses on bun's transpiled output, and what the scan makes
 * of the paths over real files (which candidates they name, what is followed,
 * and that nothing about them is ever a reason).
 */

import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from 'bun:test';
import type { ImportScanInput } from '../../src/coverage/dry-run-plan.js';
import { analyseOutput, instrumentationHeaderSource, printedCredit, readHandOffs, readLaunches, scanImports, scanInTwoParts, tokenize, type HandOff } from '../../src/coverage/import-scan.js';
import { instrument } from '../helpers/instrumenter.js';
import { resetFsMocks } from '../test-preload.js';

/** What the scan reads from `source` as bun transpiles it (TypeScript loader, as for a .ts file): its hand-off records and its first unknown. */
function handOffsOf(source: string): { handed: HandOff[], unknown: string | undefined } {
    const transpiler = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: true });
    // eslint-disable-next-line n/no-sync -- bun's transpiler, called the way the helper calls it
    const output = transpiler.transformSync(source);
    const facts = analyseOutput(output, new Bun.Transpiler({ loader: 'js' }).scan(output).imports);
    const handOff = ({ specifier, how, cwd, asWritten, node, packageScript }: HandOff): HandOff => ({
        specifier, how, ...cwd === undefined ? {} : { cwd }, ...asWritten === undefined ? {} : { asWritten }, ...node === undefined ? {} : { node }, ...packageScript === undefined ? {} : { packageScript },
    });
    return {
        handed:  facts.records.flatMap(record => (record.kind === 'handed' ? [handOff(record)] : [])),
        unknown: facts.unknown,
    };
}

const handed = (source: string): HandOff[] => handOffsOf(source).handed;
/** A plain path, relative to the child's working directory (`.`: the project directory). */
const path_ = (specifier: string, cwd = '.'): HandOff => ({ specifier, how: 'path', cwd });
const url = (specifier: string): HandOff => ({ specifier, how: 'url' });
/** A hand-off whose file is the path as written: a command that is itself a path. */
const written = (entry: HandOff): HandOff => ({ ...entry, asWritten: true });
/** The script of node, which node resolves as its main entry. */
const nodeScript = (entry: HandOff): HandOff => ({ ...entry, node: true });
/** A bare word in bun's script slot, which bun runs as a package.json script of that name when there is one. */
const scriptWord = (specifier: string, cwd = '.'): HandOff => ({ ...path_(specifier, cwd), packageScript: true });

/** Expect every source to hand nothing off, as `read` reads it. */
function expectNone(sources: readonly string[], read: (source: string) => HandOff[] = handed): void {
    for(const source of sources) {
        expect({ source, handed: read(source) }).toEqual({ source, handed: [] });
    }
}

describe('readHandOffs: the first argument of a worker', () => {
    it('reads the global Worker with a literal, a URL of import.meta.url (with .href or .pathname), a template, and both resolves', () => {
        expect(handed('new Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('new Worker(new URL("./w.ts", import.meta.url));')).toEqual([url('./w.ts')]);
        expect(handed('new Worker(new URL(`./w.ts`, import.meta.url).pathname);')).toEqual([url('./w.ts')]);
        expect(handed('new Worker(`./w.js`);')).toEqual([path_('./w.js')]);
        expect(handed('new Worker(import.meta.resolve("./w"));')).toEqual([{ specifier: './w', how: 'import' }]);
        expect(handed('new Worker(require.resolve("./w"));')).toEqual([{ specifier: './w', how: 'require' }]);
        expect(handed('new globalThis.Worker("./w.js");')).toEqual([path_('./w.js')]);
    });

    it('reads only the first argument: the options are ignored, and a path elsewhere is not handed', () => {
        expect(handed('const w = new Worker(new URL(\'./w.ts\', import.meta.url).href, { type: "module", name: "./x.js" });')).toEqual([url('./w.ts')]);
        expectNone(['new Worker(file, { name: "./w.js" });', 'new Worker(file, "./w.js");']);
    });

    it('reads nothing from a worker whose options may hold eval, which runs its first argument as code', () => {
        expect(handed('new Worker("./w.js", { eval: false });')).toEqual([path_('./w.js')]);
        expect(handed('import { Worker } from "node:worker_threads";\nnew Worker("./w.js", { workerData: 1 });')).toEqual([path_('./w.js')]);
        expectNone([
            'new Worker("./w.js", { eval: true });',
            'import { Worker } from "node:worker_threads";\nnew Worker("./w.js", { eval: true });',
            'new Worker("./w.js", { eval: flag });',
            'new Worker("./w.js", { eval });',
            'new Worker("./w.js", { "eval": 1 });',
            'new Worker("./w.js", { ["eval"]: true });',
            'new Worker("./w.js", { ...options });',
            'new Worker("./w.js", options);',
            'new Worker("./w.js", { eval: false, eval: true });',
        ]);
    });

    it('reads Worker from node:worker_threads as a named import, an alias, a namespace, a default import and a require', () => {
        expect(handed('import { Worker } from "node:worker_threads";\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import { Worker as W } from "worker_threads";\nnew W("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import * as wt from "node:worker_threads";\nnew wt.Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import wt from "node:worker_threads";\nnew wt.Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import wt, { isMainThread } from "node:worker_threads";\nif (isMainThread) new wt.Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('const { Worker } = require("node:worker_threads");\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('const { Worker: W } = require("node:worker_threads");\nnew W("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('const wt = require("worker_threads");\nnew wt.Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('const W = require("worker_threads").Worker;\nnew W("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('new (globalThis.x)();\nimport { "Worker" as W } from "node:worker_threads";\nnew W("./w.js");')).toEqual([path_('./w.js')]);
    });

    it('reads the pool shape: a worker started inside a function or a class of project code', () => {
        const pool = [
            'export class Pool {',
            '    private readonly workers: Worker[] = [];',
            '    start(size: number): void {',
            '        for (let i = 0; i < size; i++) {',
            '            this.workers.push(new Worker(new URL("./worker.ts", import.meta.url), { smol: true }));',
            '        }',
            '    }',
            '}',
        ].join('\n');

        expect(handed(pool)).toEqual([url('./worker.ts')]);
    });

    it('reads a worker inside an if whose head names Worker: a head is not a parameter list, and a comparison is not an assignment', () => {
        expect(handed('if (typeof Worker !== "undefined") { new Worker("./w.js"); }')).toEqual([path_('./w.js')]);
        expect(readHandOffs(tokenize('if (Worker == null) {} new Worker("./w.js");'))).toEqual([path_('./w.js')]);
    });

    it('reads nothing from an expression that is only partly a path form', () => {
        expectNone([
            'new Worker("./w" + ext);',
            'new Worker(new URL("./w.ts", import.meta.url).toString());',
            'new Worker(new URL("./w.ts", import.meta.url).host);',
            'new Worker(import.meta.resolve(name));',
            'new Worker(new URL("./w.js", base));',
            'new Worker(new URL("./w.js", import.meta.url, x));',
            'new Worker(import.meta.resolve("./w") + "");',
            'new Worker(require.resolve("./w", opts));',
            'new Worker(file);',
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template with a substitution
            'new Worker(`./${name}.js`);',
            'new Worker(new URL(name, import.meta.url));',
        ]);
    });
});

describe('readHandOffs: fork', () => {
    it('reads the first argument, relative to the child\'s working directory', () => {
        expect(handed('import { fork } from "node:child_process";\nfork("./c.js");')).toEqual([path_('./c.js')]);
        expect(handed('import { fork } from "node:child_process";\nfork("./c.js", ["--x", "src/a.ts"]);')).toEqual([path_('./c.js')]);
        expect(handed('import { fork } from "node:child_process";\nfork("./c.js", { cwd: "sub" });')).toEqual([path_('./c.js', 'sub')]);
        expect(handed('import { fork } from "node:child_process";\nfork("./c.js", [], { cwd: "/abs" });')).toEqual([path_('./c.js', '/abs')]);
        expect(handed('import cp from "node:child_process";\ncp.fork?.("./c.js");')).toEqual([path_('./c.js')]);
    });

    it('needs a working directory it can tell for a relative path, and none for an absolute one', () => {
        expectNone([
            'import { fork } from "node:child_process";\nfork("./c.js", opts);',
            'import { fork } from "node:child_process";\nfork("./c.js", [], opts);',
            'import { fork } from "node:child_process";\nfork("./c.js", [], { cwd: dir });',
            'import { fork } from "node:child_process";\nfork("./c.js", [], { cwd });',
            'import { fork } from "node:child_process";\nfork("./c.js", [], { ...base });',
            'import { fork } from "node:child_process";\nfork("./c.js", [], { [key]: "x" });',
        ]);
        expect(handed('import { fork } from "node:child_process";\nfork("/abs/c.js", opts);')).toEqual([path_('/abs/c.js')]);
        expect(handed('import { fork } from "node:child_process";\nfork(new URL("./c.js", import.meta.url), opts);')).toEqual([url('./c.js')]);
    });
});

describe('readHandOffs: the script of a command that runs bun or node', () => {
    it('reads Bun.spawn and Bun.spawnSync, with an array or an object whose cmd is one, and spawn from bun', () => {
        expect(handed('Bun.spawn(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('Bun.spawn(["bun", "run", "./src/x.ts"]);')).toEqual([path_('./src/x.ts')]);
        expect(handed('Bun.spawnSync({ cmd: [process.execPath, "src/c.ts"], stdout: "pipe" });')).toEqual([path_('src/c.ts')]);
        expect(handed('Bun.spawnSync({ "cmd": [process.execPath, "src/c.ts"] });')).toEqual([path_('src/c.ts')]);
        expect(handed('const child = Bun.spawn([process.execPath, new URL("./c.ts", import.meta.url).pathname]);')).toEqual([url('./c.ts')]);
        expect(handed('Bun.spawn([process.argv0, "--smol", "c.ts"]);')).toEqual([path_('c.ts')]);
        expect(handed('Bun.spawn([process.argv[0], "--no-install", "run", "../c.ts"]);')).toEqual([path_('../c.ts')]);
        expect(handed('import { spawn } from "bun";\nspawn(["bun", "c.ts"]);')).toEqual([path_('c.ts')]);
        expect(handed('import { spawnSync as run } from "bun";\nrun(["node", "c.js"]);')).toEqual([nodeScript(path_('c.js'))]);
        expect(handed('Bun.spawn?.(["bun", "c.ts"]);')).toEqual([path_('c.ts')]);
    });

    it('reads spawn, spawnSync, execFile and execFileSync of node:child_process, however they are bound', () => {
        expect(handed('import { spawn } from "node:child_process";\nspawn(process.execPath, ["./a.js"]);')).toEqual([path_('./a.js')]);
        expect(handed('import * as cp from "child_process";\ncp.execFile("node", ["x.js"]);\ncp.execFileSync("bun", ["--no-warnings", "y.js"]);\ncp.spawnSync(process.execPath, ["z.js"], { stdio: "inherit" });')).toEqual([
            nodeScript(path_('x.js')), path_('y.js'), path_('z.js'),
        ]);
        expect(handed('import { default as cp } from "node:child_process";\ncp.spawn("bun", ["./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('const { execFile, spawnSync: s } = require("node:child_process");\nexecFile("bun", ["a.js"], (error) => {});\ns("bun", ["b.js"]);')).toEqual([path_('a.js'), path_('b.js')]);
        expect(handed('const cp = require("child_process");\ncp.execFile("bun", ["./c.js"], function (error) {});')).toEqual([path_('./c.js')]);
        expect(handed('require("node:child_process").spawn("bun", ["./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('let s = require("child_process").spawnSync;\ns("bun", ["./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('import { spawn } from "node:child_process";\nspawn?.("bun", ["c.ts"]);')).toEqual([path_('c.ts')]);
    });

    it('takes a callback in place of the arguments or the options for no options: the project directory', () => {
        expect(handed('import { execFile } from "node:child_process";\nexecFile("bun", ["a.js"], async (error) => {});')).toEqual([path_('a.js')]);
        expect(handed('import { execFile } from "node:child_process";\nexecFile("./tool.js", (error) => {});')).toEqual([written(path_('./tool.js'))]);
        expect(readHandOffs(tokenize('import { execFile } from "node:child_process"; execFile("./tool.js", e => {}); execFile("bun", ["b.js"], e => {});'))).toEqual([written(path_('./tool.js')), path_('b.js')]);
        // A trailing comma ends no entry of its own.
        expect(readHandOffs(tokenize('Bun.spawn(["bun", "c.ts",],);'))).toEqual([path_('c.ts')]);
    });

    it('reads the command itself when it is a path: an executable script', () => {
        expect(handed('Bun.spawn(["./bin/tool.js", "--x"]);')).toEqual([written(path_('./bin/tool.js'))]);
        expect(handed('import { execFile } from "node:child_process";\nexecFile("bin/tool.js");')).toEqual([written(path_('bin/tool.js'))]);
        expect(handed('import { spawn } from "node:child_process";\nspawn(new URL("./tool.js", import.meta.url).pathname, ["a"]);')).toEqual([written(url('./tool.js'))]);
        expect(handed('Bun.spawn(["/abs/tool.js"], opts);')).toEqual([written(path_('/abs/tool.js'))]);
        // A name without a slash is looked up on PATH; a second argument of unknown shape may be options that run a shell.
        expectNone([
            'Bun.spawn(["tool.js"]);',
            'import { spawn } from "node:child_process";\nspawn("./tool.js", args);',
            'import { spawn } from "node:child_process";\nspawn("/abs/tool.js", args);',
        ]);
    });

    it('reads nothing from a command of node:child_process that may run through a shell, or whose options cannot be read', () => {
        expect(handed('import { spawn } from "node:child_process";\nspawn("bun", ["./a.js"], { shell: false });')).toEqual([path_('./a.js')]);
        expect(handed('import { spawn } from "node:child_process";\nspawn("bun", ["./a.js"], { stdio: "pipe" });')).toEqual([path_('./a.js')]);
        expectNone([
            'import { spawn } from "node:child_process";\nspawn("bun", ["./a.js"], { shell: true });',
            'import { spawn } from "node:child_process";\nspawn("bun", ["/abs/a.js"], { shell: "/bin/sh" });',
            'import { spawnSync } from "node:child_process";\nspawnSync("bun", ["/abs/a.js"], opts);',
            'import { execFile } from "node:child_process";\nexecFile("/abs/tool.js", opts);',
            'import { execFileSync } from "node:child_process";\nexecFileSync("/abs/tool.js", [], { ...base });',
            'import { execFileSync } from "node:child_process";\nexecFileSync("/abs/tool.js", [], { shell });',
            'import { execFileSync } from "node:child_process";\nexecFileSync("/abs/tool.js", [], { ["shell"]: true });',
            'import { execFileSync } from "node:child_process";\nexecFileSync("/abs/tool.js", [], { shell: false, shell: true });',
            'import { execFileSync } from "node:child_process";\nexecFileSync("/abs/tool.js", [], { get shell() { return true; } });',
        ]);
        // fork runs no shell: its options only matter for the working directory.
        expect(handed('import { fork } from "node:child_process";\nfork("/abs/c.js", { shell: true });')).toEqual([path_('/abs/c.js')]);
    });

    it('after bun run, takes a literal written as a path (./, ../ or absolute) as it is, and any other for a word that may name a package.json script', () => {
        expect(handed('Bun.spawn(["bun", "run", "./src/a.ts"]);')).toEqual([path_('./src/a.ts')]);
        expect(handed('Bun.spawn(["bun", "run", "/abs/a.ts"]);')).toEqual([path_('/abs/a.ts')]);
        expect(handed('Bun.spawn(["bun", "run", "--smol", "./a.ts"]);')).toEqual([path_('./a.ts')]);
        expect(handed('Bun.spawn(["bun", "run", new URL("./a.ts", import.meta.url).pathname]);')).toEqual([url('./a.ts')]);
        // Without run, bun takes a file name as it is.
        expect(handed('Bun.spawn(["bun", "src/a.ts"]);')).toEqual([path_('src/a.ts')]);
        for(const word of ['src/a.ts', 'a.ts', '.hidden.ts', 'build', 'test']) {
            expect(handed(`Bun.spawn(["bun", "run", "${word}"]);`)).toEqual([scriptWord(word)]);
        }
    });

    it('takes a bare word in bun\'s script slot that is not a subcommand of bun for one that may name a package.json script, inline or through a const (the reviewer\'s bare-bun)', () => {
        expect(handed('Bun.spawnSync([process.execPath, "cli"]);')).toEqual([scriptWord('cli')]);
        expect(handed('const ENTRY = "cli";\nBun.spawnSync([process.execPath, ENTRY]);')).toEqual([scriptWord('cli')]);
        expect(handed('Bun.spawn(["bun", "--smol", "verify"], { cwd: "sub" });')).toEqual([scriptWord('verify', 'sub')]);
        // A subcommand of bun runs no file: the launch is unreadable.
        expectUnreadable(true, ['Bun.spawn(["bun", "test"]);', 'Bun.spawn(["bun", "x", "tool"]);', 'Bun.spawn(["bun", "install"]);', 'const sub = "build";\nBun.spawn(["bun", sub]);']);
    });

    it('takes any word in node\'s script slot for the path of its main entry, but its debugger (the reviewer\'s node-bare)', () => {
        expect(handed('Bun.spawnSync(["node", "cli"]);')).toEqual([nodeScript(path_('cli'))]);
        expect(handed('const ENTRY = "cli";\nBun.spawnSync(["node", "--no-warnings", ENTRY]);')).toEqual([nodeScript(path_('cli'))]);
        expect(handed('Bun.spawn(["node", "run", "a.ts"]);')).toEqual([nodeScript(path_('run'))]);
        expectUnreadable(true, ['Bun.spawn(["node", "inspect", "cli.js"]);']);
    });

    it('reads nothing from an array or argument list with a hole before the script', () => {
        expectNone([
            'Bun.spawn([process.execPath, , "./a.js"]);',
            'Bun.spawn([, "./a.js"]);',
            'Bun.spawn(["bun", , "./a.js"]);',
            'Bun.spawnSync({ cmd: [process.execPath, , "./a.js"] });',
            'import { spawn } from "node:child_process";\nspawn("bun", [, "./a.js"]);',
        ]);
        expect(readHandOffs(tokenize('Bun.spawn(, ["bun", "./a.js"]);'))).toEqual([]);
        expect(readHandOffs(tokenize('new Worker(, "./w.js");'))).toEqual([]);
    });

    it('reads nothing for a cwd or a cmd that a second property, a getter, a method, a shorthand or a computed key could supply', () => {
        expect(handed('Bun.spawn(["bun", "./a.js"], { get: 1, async: 2, cwd: "sub" });')).toEqual([path_('./a.js', 'sub')]);
        expect(handed('Bun.spawn(["bun", "./a.js"], { stdio, "cwd": "sub" });')).toEqual([path_('./a.js', 'sub')]);
        expect(handed('Bun.spawn(["bun", "./a.js"], { 0: "x", get stdin() { return "pipe"; } });')).toEqual([path_('./a.js')]);
        expectNone([
            'Bun.spawn(["bun", "./a.js"], { cwd: "a", cwd: "b" });',
            'Bun.spawn(["bun", "./a.js"], { get cwd() { return "x"; } });',
            'Bun.spawn(["bun", "./a.js"], { set cwd(v) {} });',
            'Bun.spawn(["bun", "./a.js"], { cwd() { return "x"; } });',
            'Bun.spawn(["bun", "./a.js"], { async cwd() { return "x"; } });',
            'Bun.spawn(["bun", "./a.js"], { *cwd() {} });',
            'Bun.spawn(["bun", "./a.js"], { ["cwd"]: "x" });',
            'Bun.spawnSync({ cmd: ["bun", "/abs/a.js"], cmd: ["echo"] });',
            'Bun.spawnSync({ get cmd() { return ["bun", "/abs/a.js"]; } });',
            'Bun.spawnSync({ cmd });',
            'Bun.spawnSync({ ...base, cmd: ["bun", "/abs/a.js"] });',
        ]);
        // An absolute path needs no working directory, whatever the options say of it.
        expect(handed('Bun.spawn(["bun", "/abs/a.js"], { get cwd() { return "x"; } });')).toEqual([path_('/abs/a.js')]);
    });

    it('reads a path joined to the file\'s directory, with join or resolve, of path or bare', () => {
        expect(handed('import path from "node:path";\nBun.spawn(["bun", path.join(import.meta.dir, "c.ts")]);')).toEqual([{ specifier: 'c.ts', how: 'dir' }]);
        expect(handed('import path from "node:path";\nBun.spawn(["bun", path.resolve(__dirname, "sub", "./c.ts")]);')).toEqual([{ specifier: 'sub/c.ts', how: 'dir' }]);
        // A command that is itself a path: the file as written.
        expect(handed('import { join } from "node:path";\nBun.spawn([join(import.meta.dirname, "/c.ts")]);')).toEqual([written({ specifier: 'c.ts', how: 'dir' })]);
        expect(handed('import { resolve } from "node:path";\nBun.spawn([resolve(import.meta.dir, "/abs", "c.ts")]);')).toEqual([written({ specifier: '/abs/c.ts', how: 'dir' })]);
        // Not the file's directory, or not only literals: nothing.
        expectNone([
            'import path from "node:path";\nBun.spawn(["bun", path.join(root, "c.ts")]);',
            'import path from "node:path";\nBun.spawn(["bun", path.join(import.meta.dir, name, "c.ts")]);',
            'import path from "node:path";\nBun.spawn(["bun", path.join(import.meta.dir)]);',
            'import path from "node:path";\nBun.spawn(["bun", path.join(import.meta.dir, "c.ts").trim()]);',
        ]);
    });

    it('honours a literal cwd of the options, and needs one it can tell for a relative path', () => {
        expect(handed('Bun.spawnSync([process.execPath, "./child.js"], { cwd: "./other" });')).toEqual([path_('./child.js', './other')]);
        expect(handed('Bun.spawnSync({ cmd: ["bun", "child.js"], cwd: "other" });')).toEqual([path_('child.js', 'other')]);
        expect(handed('import { spawnSync } from "node:child_process";\nspawnSync("bun", ["c.js"], { cwd: "other", stdio: "pipe" });')).toEqual([path_('c.js', 'other')]);
        expect(handed('import { spawnSync } from "node:child_process";\nspawnSync("./tool.js", { cwd: "other" });')).toEqual([written(path_('./tool.js', 'other'))]);
        expectNone([
            'Bun.spawn(["bun", "c.ts"], opts);',
            'Bun.spawn(["bun", "c.ts"], { cwd: dir });',
            'Bun.spawn(["bun", "c.ts"], { ...base, stdout: "pipe" });',
            'Bun.spawnSync({ cmd: ["bun", "c.ts"], cwd });',
            'Bun.spawnSync({ cmd: ["bun", "c.ts"], ...rest });',
            'import { spawnSync } from "node:child_process";\nspawnSync("bun", ["c.js"], options);',
        ]);
        expect(handed('Bun.spawn(["bun", "/abs/c.ts"], opts);')).toEqual([path_('/abs/c.ts')]);
        expect(handed('Bun.spawn(["bun", new URL("./c.ts", import.meta.url).href], opts);')).toEqual([url('./c.ts')]);
    });

    it('reads nothing but the script slot: another command, its arguments and the options are not handed (the reviewer\'s cases)', () => {
        expectNone([
            'Bun.spawn(["echo", "src/a.ts"]);',
            'import { spawn } from "node:child_process";\nspawn("git", ["add", "src/a.ts"]);',
            'import { execFile } from "node:child_process";\nexecFile("cat", ["src/a.ts"]);',
            'Bun.spawn(["echo", "hi"], { env: { A: "src/a.ts" } });',
            'Bun.spawn([process.execPath, script], { env: { F: "src/a.ts" } });',
            'Bun.spawn(["bunx", "src/a.ts"]);',
        ]);
        // A command that is a path is read as the file to run (see the scan's test of /usr/bin/env), never its arguments.
        expect(handed('Bun.spawn(["/usr/bin/env", "bun", "src/a.ts"]);')).toEqual([written(path_('/usr/bin/env'))]);
    });

    it('reads no script after a flag it does not know, a computed argument, a subcommand or a second run', () => {
        expectNone([
            'Bun.spawn(["bun", "-e", "src/a.ts"]);',
            'Bun.spawn(["bun", "--eval", "src/a.ts"]);',
            'Bun.spawn(["node", "-p", "src/a.js"]);',
            'Bun.spawn(["bun", "--preload", "./p.ts", "src/a.ts"]);',
            'Bun.spawn(["bun", "--cwd", "sub", "a.ts"]);',
            'Bun.spawn(["bun", "--smol=1", "a.ts"]);',
            'Bun.spawn(["bun", "-", "a.ts"]);',
            'Bun.spawn(["bun", ...flags, "src/a.ts"]);',
            'Bun.spawn(["bun", flag, "src/a.ts"]);',
            'Bun.spawn(["bun", "test", "src/a.test.ts"]);',
            'Bun.spawn(["bun", "x", "src/a.ts"]);',
            'Bun.spawn(["bun", "build", "src/a.ts"]);',
            'Bun.spawn(["bun", "install"]);',
            'Bun.spawn(["bun", "run"]);',
            'Bun.spawn(["bun"]);',
            'Bun.spawn([]);',
            'Bun.spawn();',
            'Bun.spawn(command);',
            'Bun.spawn({ cmd: command });',
            'Bun.spawn({ stdout: "pipe" });',
            'import { spawn } from "node:child_process";\nspawn("bun", args);',
            'import { spawn } from "node:child_process";\nspawn(process.execPath);',
            'Bun.spawn([process.execPath, process.execPath]);',
        ]);
    });

    it('takes process.execPath, process.argv0 and process.argv[0] only as written, and only for the global process', () => {
        expectNone([
            'Bun.spawn([process.argv[1], "c.ts"]);',
            'Bun.spawn([process.execPath.trim(), "c.ts"]);',
            'Bun.spawn([process.argv, "c.ts"]);',
            'Bun.spawn([process.argv[0]?.x, "c.ts"]);',
            'Bun.spawn([proc.execPath, "c.ts"]);',
            'const process = { execPath: "echo" };\nBun.spawn([process.execPath, "c.ts"]);',
        ]);
    });

    it('takes a default or namespace import of node:process, or a whole require() of it, for the real process, and its execPath, argv0 and argv exports for the command (the reviewer\'s builtin-process)', () => {
        expect(handed('import process from "node:process";\nBun.spawnSync([process.execPath, "./cli.js"]);')).toEqual([path_('./cli.js')]);
        expect(handed('import * as proc from "process";\nBun.spawnSync([proc.argv0, "./cli.js"]);')).toEqual([path_('./cli.js')]);
        expect(handed('const process = require("node:process");\nBun.spawnSync([process.argv[0], "./cli.js"]);')).toEqual([path_('./cli.js')]);
        expect(handed('import { execPath } from "node:process";\nBun.spawnSync([execPath, "./cli.js"]);')).toEqual([path_('./cli.js')]);
        expect(handed('import { argv0 as bun, argv } from "node:process";\nBun.spawnSync([bun, "./a.js"]);\nBun.spawnSync([argv[0], "./b.js"]);')).toEqual([path_('./a.js'), path_('./b.js')]);
        // Any other declaration of the name is a shadow, and no other export is the runtime.
        expectNone([
            'import process from "./fake-process.js";\nBun.spawn([process.execPath, "c.ts"]);',
            'import process from "node:process";\nfunction f(process) { return process; }\nBun.spawn([process.execPath, "c.ts"]);',
            'import { execPath } from "node:process";\nfunction g(execPath) { return execPath; }\nBun.spawn([execPath, "c.ts"]);',
            'import { cwd } from "node:process";\nBun.spawn([cwd, "c.ts"]);',
            'import { execPath } from "node:process";\nBun.spawn([execPath.trim(), "c.ts"]);',
            'import { argv } from "node:process";\nBun.spawn([argv[1], "c.ts"]);',
        ]);
    });
});

describe('readHandOffs: what a name is bound to', () => {
    it('ignores a Worker the file declares itself: a class, a function, a variable, a parameter, an import from elsewhere', () => {
        expectNone([
            'class Worker { constructor(_p: string) {} }\nnew Worker("./w.js");',
            'function Worker(this: unknown, _p: string) {}\nnew (Worker as any)("./w.js");\nnew Worker("./w.js");',
            'const Worker = class {};\nnew Worker("./w.js");',
            'function make(Worker: any) { return new Worker("./w.js"); }',
            'const make = (Worker: any) => new Worker("./w.js");',
            'const make = (a: number, { Worker }: any) => new Worker("./w.js");',
            'const make = Worker => new Worker("./w.js");',
            'function* make(Worker: any) { yield new Worker("./w.js"); }',
            'const { Worker } = globals;\nnew Worker("./w.js");',
            'let [Worker] = list;\nnew Worker("./w.js");',
            'import { Worker } from "./my-worker.js";\nnew Worker("./w.js");',
            'import Worker from "./my-worker.js";\nnew Worker("./w.js");',
            'for (const Worker of list) { new Worker("./w.js"); }',
            'class A { run(Worker: any) { return new Worker("./w.js"); } }',
            'try { go(); } catch (Worker) { new (Worker as any)("./w.js"); }\nnew Worker("./w.js");',
            'const a = f(1, 2), Worker = 3;\nnew Worker("./w.js");',
            'const a = 1, b = () => { return 2; }, Worker = class {};\nnew Worker("./w.js");',
            'let Worker2 = 1;\nWorker = other;\nnew Worker("./w.js");',
            'const globalThis = scope;\nnew globalThis.Worker("./w.js");',
        ]);
        // Commas inside an initializer's brackets start no declarator.
        expect(handed('const a = [1, 2], b = { c: 1, d: 2 }, e = f(3, 4);\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('for (let i = 0, n = 2; i < n; i++) { new Worker("./w.js"); }')).toEqual([path_('./w.js')]);
    });

    it('ignores a launcher name declared anywhere else in the file, even in an unrelated scope (the reviewer\'s cases)', () => {
        expectNone([
            // A second declarator of a nested function's list.
            'import { spawn } from "node:child_process";\nfunction f() { const x = 1, spawn = console.log; spawn("bun", ["src/a.ts"]); }\nspawn("bun", ["src/b.ts"]);',
            // An object method's parameter.
            'import { spawn } from "node:child_process";\nconst o = { run(spawn: any) { spawn("bun", ["src/a.ts"]); } };\nspawn("bun", ["src/b.ts"]);',
            // An unrelated parameter silences a real call elsewhere: the accepted cost of not modelling scopes.
            'import { spawn } from "node:child_process";\nfunction noop(spawn: any) {}\nspawn("bun", ["src/a.ts"]);',
            'import { spawn } from "node:child_process";\ntry { go(); } catch (spawn) {}\nspawn("bun", ["src/a.ts"]);',
            'import { spawn } from "node:child_process";\nfunction spawn2() {}\nfunction g() { function spawn() {} }\nspawn("bun", ["src/a.ts"]);',
            'import { spawn } from "node:child_process";\nconst [spawn2, spawn3] = [1, 2];\nconst { a: { spawn: s } } = o;\nfunction h({ spawn }: any) {}\nspawn("bun", ["src/a.ts"]);',
            'let s = require("child_process").spawnSync;\ns = console.log;\ns("bun", ["./c.js"]);',
            'import { spawn } from "node:child_process";\nfunction g(spawn: (p: string) => void) { spawn("./c.js"); }',
            'const Bun = { spawn(_a: string[]) {} };\nBun.spawn(["bun", "./c.js"]);',
            'class Bun {}\nBun.spawn(["bun", "./c.js"]);',
        ]);
    });

    it('gives no require-based hand-off in a file where some require is not the plain one (the reviewer\'s case)', () => {
        expectNone([
            'function f(require: any) { require("node:child_process").spawn("bun", ["src/a.ts"]); }',
            'const { spawn } = require("node:child_process");\nconst r = require;\nspawn("bun", ["src/a.ts"]);',
            'const cp = require("node:child_process");\nfunction g(require: any) {}\ncp.spawn("bun", ["src/a.ts"]);',
            'const W = require("worker_threads").Worker;\nlet require2 = typeof require === "function" ? require : null;\nnew W("./w.js");',
            'const r = require;\nnew Worker(require.resolve("./w"));',
        ]);
        // The reader alone, told that the file's require is not the plain one; an import binding is unaffected.
        expect(readHandOffs(tokenize('const cp = require("node:child_process"); cp.spawn("bun", ["a.ts"]); require("child_process").fork("b.js");'), false)).toEqual([]);
        expect(readHandOffs(tokenize('import { fork } from "node:child_process"; fork("b.js");'), false)).toEqual([path_('b.js')]);
        // A require declared in the file is not the plain one either, even when the reader is told it is.
        expect(readHandOffs(tokenize('function f(require) {} require("child_process").fork("b.js");'))).toEqual([]);
    });

    it('ignores a launcher name that the file assigns again: plainly, compounded, by destructuring or by an update', () => {
        const spawn = 'import { spawn } from "node:child_process";\n';
        expectNone([
            `${spawn}spawn = other;\nspawn("bun", ["./a.js"]);`,
            `${spawn}spawn ||= other;\nspawn("bun", ["./a.js"]);`,
            `${spawn}spawn ??= other;\nspawn("bun", ["./a.js"]);`,
            `${spawn}spawn >>>= 1;\nspawn("bun", ["./a.js"]);`,
            `${spawn}({ spawn } = other);\nspawn("bun", ["./a.js"]);`,
            `${spawn}({ a: { b: spawn } } = other);\nspawn("bun", ["./a.js"]);`,
            `${spawn}[spawn] = list;\nspawn("bun", ["./a.js"]);`,
            `${spawn}[, spawn] = list;\nspawn("bun", ["./a.js"]);`,
            `${spawn}spawn++;\nspawn("bun", ["./a.js"]);`,
            `${spawn}--spawn;\nspawn("bun", ["./a.js"]);`,
            'let cp = require("child_process");\n({ cp } = other);\ncp.spawn("bun", ["./a.js"]);',
        ]);
        // A comparison, a member keyed by the name, and an object of it are no assignment of it.
        expect(handed(`${spawn}if (spawn === x || spawn <= 1 || spawn !== y) {}\nspawn("bun", ["./a.js"]);`)).toEqual([path_('./a.js')]);
        expect(handed(`${spawn}table[spawn] = 1;\nf()[spawn] = 2;\nspawn("bun", ["./a.js"]);`)).toEqual([path_('./a.js')]);
        expect(handed(`${spawn}const o = { spawn };\nspawn("bun", ["./a.js"]);`)).toEqual([path_('./a.js')]);
    });

    it('reads a launcher in a default value, which declares nothing, at any depth of a pattern (the reviewer\'s case)', () => {
        expect(handed('function launch(worker = new Worker("./src/w.js")) { return worker; }\nnew Worker("./src/v.js");')).toEqual([path_('./src/w.js'), path_('./src/v.js')]);
        expect(handed('const launch = (a, worker = new Worker("./src/w.js"), b = 1) => worker;')).toEqual([path_('./src/w.js')]);
        expect(handed('const launch = ({ worker = new Worker("./src/w.js") } = {}) => worker;')).toEqual([path_('./src/w.js')]);
        expect(handed('const launch = ([worker = new Worker("./src/w.js")]) => worker;')).toEqual([path_('./src/w.js')]);
        expect(handed('const { a: { b = new Worker("./src/w.js") } = {}, c } = options;')).toEqual([path_('./src/w.js')]);
        expect(handed('let a, b;\n({ a = Bun.spawn(["bun", "./src/c.js"]) } = options);')).toEqual([path_('./src/c.js')]);
        expect(handed('import { spawn } from "node:child_process";\nfunction run(child = spawn("bun", ["./src/c.js"])) { return child; }')).toEqual([path_('./src/c.js')]);
        expect(handed('function launch(w = f(1, 2), x = (y) => y) {}\nnew Worker("./src/w.js");')).toEqual([path_('./src/w.js')]);
        // The binding target itself, after its default, still declares.
        expectNone([
            'function launch(other = 1, Worker = class {}) { return new Worker("./w.js"); }',
            'const make = ({ a = 1, Worker }) => new Worker("./w.js");',
            'function f([a = 1, Worker] = []) {}\nnew Worker("./w.js");',
        ]);
    });

    it('ignores a launcher that the file replaces by writing a member: globalThis, global, self or window.Worker, Bun.spawn, a module\'s member', () => {
        expectNone([
            'globalThis.Worker = FakeWorker;\nnew Worker("./w.js");',
            'global.Worker = FakeWorker;\nnew Worker("./w.js");',
            'self.Worker = FakeWorker;\nnew globalThis.Worker("./w.js");',
            'window.Worker ??= FakeWorker;\nnew Worker("./w.js");',
            'Bun.spawn = fake;\nBun.spawn(["bun", "./c.js"]);',
            'Bun.spawnSync = fake;\nBun.spawnSync(["bun", "./c.js"]);',
            'Bun.spawn = fake;\nimport { spawn } from "bun";\nspawn(["bun", "./c.js"]);',
            'import cp from "node:child_process";\ncp.fork = fake;\ncp.fork("./c.js");',
            'const cp = require("child_process");\ncp.spawn = fake;\nrequire("node:child_process").spawn("bun", ["./c.js"]);',
            'require("child_process").fork = fake;\nimport { fork } from "node:child_process";\nfork("./c.js");',
        ]);
        // Only the launcher written is replaced; a comparison or a read writes nothing, and a declared object is not the global.
        expect(handed('Bun.spawn = fake;\nBun.spawnSync(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('globalThis.Worker2 = x;\nglobalThis.other = 1;\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('if (globalThis.Worker === undefined || Bun.spawn == null) {}\nnew Worker("./w.js");\nBun.spawn(["bun", "./c.js"]);')).toEqual([path_('./w.js'), path_('./c.js')]);
        expect(handed('const self = {};\nself.Worker = FakeWorker;\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import cp from "node:child_process";\ncp.fork = fake;\ncp.spawn("bun", ["./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('import { Worker } from "node:worker_threads";\nglobalThis.Worker = Worker;\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
    });

    it('takes a launcher written under one spelling for replaced under every other: the bare global, a global object\'s member, the chain through Bun', () => {
        // The review's shapes: a fake assigned to the bare global, read through globalThis; a stub written through globalThis.Bun.
        const review = [
            'test("fake worker", () => { const real = Worker; try { Worker = class FakeWorker { kind = "fake" }; new globalThis.Worker("./src/real-worker.js"); } finally { Worker = real; } });',
            'test("stub", () => { const saved = Bun.spawnSync; try { globalThis.Bun.spawnSync = () => ({ exitCode: 17 }); Bun.spawnSync([process.execPath, "./src/cli.js"]); } finally { globalThis.Bun.spawnSync = saved; } });',
        ].join('\n');
        expectNone([
            review,
            'Worker = FakeWorker;\nnew globalThis.Worker("./w.js");',
            'Worker ??= FakeWorker;\nnew globalThis.Worker("./w.js");',
            'globalThis.Bun.spawnSync = fake;\nBun.spawnSync(["bun", "./c.js"]);',
            'self.Bun.spawn ||= fake;\nimport { spawn } from "bun";\nspawn(["bun", "./c.js"]);',
            'global.Bun = fake;\nBun.spawn(["bun", "./c.js"]);',
            'window.Bun = fake;\nBun.spawnSync(["bun", "./c.js"]);',
            'Bun = fake;\nimport { spawnSync } from "bun";\nspawnSync(["bun", "./c.js"]);',
        ]);
        // A local that shadows a global writes nothing of it; only the launcher written is replaced; a declared object is not the global.
        expect(handed('const Worker = FakeWorker;\nnew globalThis.Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('globalThis.Bun.spawn = fake;\nBun.spawnSync(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('if (globalThis.Bun.spawn === x || globalThis.Bun == y) {}\nBun.spawn(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('const self = {};\nself.Bun = fake;\nBun.spawn(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
        expect(handed('globalThis.Bun.other = fake;\nglobalThis.Bun.spawn.x = 1;\nBun.spawn(["bun", "./c.js"]);')).toEqual([path_('./c.js')]);
    });

    it('reads no path relative to the working directory in a file that calls process.chdir, and every other form as before', () => {
        expectNone([
            'process.chdir("./pkg");\nBun.spawnSync([process.execPath, "./cli.js"]);',
            'Bun.spawnSync([process.execPath, "./cli.js"]);\nfunction later() { process.chdir(dir); }',
            'process?.chdir("./pkg");\nnew Worker("./w.js");',
            'require("node:process").chdir("./pkg");\nnew Worker("./w.js");',
            'require("process").chdir("./pkg");\nimport { fork } from "node:child_process";\nfork("./c.js");',
            'process.chdir("./pkg");\nBun.spawn(["./bin/tool.js"]);',
            'process.chdir("./pkg");\nBun.spawnSync([process.execPath, "./cli.js"], { cwd: "./other" });',
            // The chdir of node:process however it is bound (the reviewer's chdir).
            'import { chdir } from "node:process";\nchdir("./pkg");\nBun.spawnSync([process.execPath, "./cli.js"]);',
            'import { chdir as cd } from "process";\ncd("./pkg");\nnew Worker("./w.js");',
            'import * as p from "node:process";\np.chdir("./pkg");\nnew Worker("./w.js");',
            'import process from "node:process";\nprocess.chdir("./pkg");\nnew Worker("./w.js");',
            'const { chdir } = require("node:process");\nchdir("./pkg");\nnew Worker("./w.js");',
        ]);
        expect(handed([
            'process.chdir("./pkg");',
            'new Worker(new URL("./w.js", import.meta.url));',
            'new Worker("/abs/w.js");',
            'new Worker(import.meta.resolve("./r.js"));',
            'Bun.spawnSync([process.execPath, "./cli.js"], { cwd: "/abs" });',
        ].join('\n'))).toEqual([url('./w.js'), path_('/abs/w.js'), { specifier: './r.js', how: 'import' }, path_('./cli.js', '/abs')]);
        // Something else's chdir changes nothing.
        expect(handed('other.chdir("./pkg");\nprocess.chdirx("./pkg");\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
        expect(handed('import { cwd } from "node:process";\nimport { chdir } from "./fs-helpers.js";\ncwd();\nchdir("./pkg");\nnew Worker("./w.js");')).toEqual([path_('./w.js')]);
    });

    it('binds a require() only when it is the whole of the initialiser', () => {
        expect(handed('const cp = require("child_process"), other = 1;\ncp.spawn("bun", ["./a.js"]);')).toEqual([path_('./a.js')]);
        expect(handed('const s = require("child_process").spawn;\ns("bun", ["./a.js"]);')).toEqual([path_('./a.js')]);
        expect(handed('for (const cp = require("child_process"); ;) { cp.spawn("bun", ["./a.js"]); break; }')).toEqual([path_('./a.js')]);
        expectNone([
            'const cp = require("child_process") || other;\ncp.spawn("bun", ["./a.js"]);',
            'const cp = require("child_process") ? x : y;\ncp.spawn("bun", ["./a.js"]);',
            'const s = require("child_process").spawn || other;\ns("bun", ["./a.js"]);',
            'const s = require("child_process").spawn.bind(null);\ns("bun", ["./a.js"]);',
            'const { spawn } = require("child_process") || {};\nspawn("bun", ["./a.js"]);',
        ]);
    });

    it('takes join and resolve only when bound to node:path, and URL only when it is the global', () => {
        const joined: HandOff = { specifier: 'c.ts', how: 'dir' };
        const spawnJoined = (callee: string): string => `Bun.spawn(["bun", ${callee}(import.meta.dir, "c.ts")]);`;
        expect(handed(`import * as path from "node:path";\n${spawnJoined('path.join')}`)).toEqual([joined]);
        expect(handed(`const path = require("node:path");\n${spawnJoined('path.resolve')}`)).toEqual([joined]);
        expect(handed(`import { join as j } from "path";\n${spawnJoined('j')}`)).toEqual([joined]);
        expect(handed(`const { resolve } = require("path");\n${spawnJoined('resolve')}`)).toEqual([joined]);
        expectNone([
            spawnJoined('join'),
            spawnJoined('path.join'),
            `import path from "./my-path.js";\n${spawnJoined('path.join')}`,
            `import { join } from "./my-path.js";\n${spawnJoined('join')}`,
            `import { join } from "node:path";\njoin = other;\n${spawnJoined('join')}`,
            `import path from "node:path";\nfunction f(path: any) {}\n${spawnJoined('path.join')}`,
            `import path from "node:path";\n${spawnJoined('path.posix.join')}`,
            `import { sep } from "node:path";\n${spawnJoined('sep')}`,
            `import path from "node:path";\n${spawnJoined('path.relative')}`,
            'const URL = class {};\nnew Worker(new URL("./w.js", import.meta.url));',
            'function make(URL: any) { return new Worker(new URL("./w.js", import.meta.url)); }',
        ]);
    });

    it('ignores a spawn or a Worker on an unrelated object, a function of another module, and an unbound name', () => {
        expectNone([
            'pool.spawn("bun", ["./c.js"]);',
            'this.spawn("bun", ["./c.js"]);',
            'new obj.Worker("./w.js");',
            'spawn("bun", ["./c.js"]);',
            'fork("./c.js");',
            'import { spawn } from "./my-spawn.js";\nspawn("bun", ["./c.js"]);',
            'import * as cp from "./cp.js";\ncp.spawn("bun", ["./c.js"]);',
            'import { exec } from "node:child_process";\nexec("bun ./c.js");',
            'import cp from "node:child_process";\ncp.exec("bun ./c.js");',
            'import { Worker } from "node:worker_threads";\nWorker("./w.js");',
            'import { spawn } from "node:child_process";\nnew spawn("bun", ["./c.js"]);',
            'import * as wt from "node:worker_threads";\nwt.Worker("./w.js");',
            'import { spawn as Bun } from "./x.js";\nBun.spawn(["bun", "./c.js"]);',
            'Bun.spawnAsync(["bun", "./c.js"]);',
            'new Bun.spawn(["bun", "./c.js"]);',
            'new globalThis.Bun("./w.js");',
            'globalThis.Worker("./w.js");',
            'require("./my-cp.js").spawn("bun", ["./c.js"]);',
            'require(name).spawn("bun", ["./c.js"]);',
            'const { spawn } = require("./my-cp.js");\nspawn("bun", ["./c.js"]);',
            'const cp = require("child_process").spawn();\ncp("bun", ["./c.js"]);',
            'import { isMainThread } from "node:worker_threads";\nnew isMainThread("./w.js");',
            'import { spawn } from "node:worker_threads";\nspawn("bun", ["./c.js"]);',
            'import { fork } from "node:child_process";\nfork.call(null, "./c.js");',
            'new Worker;',
        ]);
    });
});

describe('readHandOffs: a mutated file, as Stryker\'s instrumentation writes it', () => {
    /** Stryker's mutant switch around `original`, as bun prints the instrumented code. */
    const sw = (id: number, mutated: string, original: string): string => `stryMutAct_9fa48("${id}") ? ${mutated} : (stryCov_9fa48("${id}"), ${original})`;
    /** The instrumentation header, as the instrumenter writes it (checked against the installed one in import-scan.header.test.ts). */
    const HEADER = `${instrumentationHeaderSource('9fa48')}\n`;
    /** A worker whose path is a mutant switch of the helpers of `suffix`: `./b.js` once the switch is looked through. */
    const lookThrough = (suffix: string): string => `new Worker(stryMutAct_${suffix}("1") ? "./a.js" : (stryCov_${suffix}("1"), "./b.js"));`;
    /** The hand-offs of `source` in a file whose header declares the helpers. */
    const mutated = (source: string): HandOff[] => handOffsOf(`${HEADER}${source}`).handed;

    it('reads a hand-off in a file instrumented by the installed Stryker instrumenter as in its source', async () => {
        const source = [
            'import { fork, spawn } from "node:child_process";',
            'import path from "node:path";',
            'export const a = () => fork(require.resolve("./main.js"));',
            'export const b = () => new Worker(new URL("./w.js", import.meta.url).href, { type: "module" });',
            'export const c = () => Bun.spawnSync([process.execPath, "run", "./src/x.ts"], { cwd: "sub", stdout: "pipe" });',
            'export const d = () => spawn("bun", ["--smol", path.join(import.meta.dir, "c.js")], { stdio: "inherit" });',
            'export const e = () => Bun.spawn({ cmd: ["bun", "./y.js"], cwd: "other" });',
            'export const f = (n: number) => n > 1 ? fork("./f.js", ["a"], { cwd: "z" }) : null;',
        ].join('\n');
        const file = path.join(tmpdir(), 'hand-offs-instrumented.ts');
        const instrumented = await instrument({ [file]: source });
        const content = instrumented.files[file];

        expect(instrumented.mutants.length).toBeGreaterThan(10);
        expect(content).toContain('stryMutAct_');
        const expected: HandOff[] = [
            { specifier: './main.js', how: 'require' },
            url('./w.js'),
            path_('./src/x.ts', 'sub'),
            { specifier: 'c.js', how: 'dir' },
            path_('./y.js', 'other'),
            path_('./f.js', 'z'),
        ];
        expect(handOffsOf(source).handed).toEqual(expected);
        expect(handOffsOf(content).handed).toEqual(expected);
    });

    it('reads the original expression inside the mutant switches, at any depth of the slot', () => {
        expect(mutated(`new Worker(new URL(${sw(1, '""', '\'./worker.js\'')}, import.meta.url).href);`)).toEqual([url('./worker.js')]);
        const typeModule = `{ type: ${sw(5, '""', '\'module\'')} }`;
        expect(mutated(`new Worker(${sw(3, '""', '\'./w.js\'')}, ${sw(4, '{}', typeModule)});`)).toEqual([path_('./w.js')]);
        const spawned = `[process.execPath, ${sw(8, '""', '\'src/cli.js\'')}]`;
        const other = `{ cwd: ${sw(10, '""', '\'other\'')} }`;
        expect(mutated(`Bun.spawnSync(${sw(7, '[]', spawned)}, ${sw(9, '{}', other)});`)).toEqual([path_('src/cli.js', 'other')]);
        const cmd = `[${sw(14, '""', '\'bun\'')}, ${sw(15, '""', '\'run\'')}, ${sw(16, '""', '\'./src/x.ts\'')}]`;
        const options = `{ cmd: ${sw(13, '[]', cmd)}, stdout: ${sw(17, '""', '\'pipe\'')} }`;
        expect(mutated(`Bun.spawnSync(${sw(12, '{}', options)});`)).toEqual([path_('./src/x.ts')]);
        const args = `[${sw(21, '""', '\'--smol\'')}, ${sw(22, '""', '\'a.js\'')}]`;
        const x = `{ cwd: ${sw(24, '""', '\'x\'')} }`;
        expect(mutated(`import { spawn } from 'node:child_process';\nspawn(${sw(19, '""', '\'bun\'')}, ${sw(20, '[]', args)}, ${sw(23, '{}', x)});`)).toEqual([path_('a.js', 'x')]);
        expect(mutated(`new Worker(import.meta.resolve(${sw(26, '""', '\'./r.js\'')}));`)).toEqual([{ specifier: './r.js', how: 'import' }]);
        expect(mutated(`import path from 'node:path';\nBun.spawn([process.argv[0], path.join(import.meta.dir, ${sw(29, '""', '\'c.js\'')})]);`)).toEqual([{ specifier: 'c.js', how: 'dir' }]);
        // A switch inside a switch, and a callback that is a switch.
        expect(mutated(`new Worker(${sw(30, '""', sw(31, '"x"', '\'./w.js\''))});`)).toEqual([path_('./w.js')]);
        expect(mutated(`import { execFile } from 'node:child_process';\nexecFile(${sw(32, '""', '\'./tool.js\'')}, ${sw(33, '() => undefined', '(error) => {}')});`)).toEqual([written(path_('./tool.js'))]);
    });

    it('reads nothing from what only resembles a switch', () => {
        expectNone([
            'new Worker(stryMutAct_9fa48("1") ? "" : (other("1"), "./w.js"));',
            'new Worker(stryMutAct_9fa48("1") ? "" : (stryCov_9fa48("1"), "./w.js") + "");',
            'new Worker(stryMutAct_9fa48("1") ? "" : (stryCov_9fa48("1") || "./w.js"));',
            'new Worker(stryMutAct_9fa48 ? "" : (stryCov_9fa48("1"), "./w.js"));',
            'new Worker(stryMutAct_9fa48("1") || (stryCov_9fa48("1"), "./w.js"));',
            'new Worker(other("1") ? "" : (stryCov_9fa48("1"), "./w.js"));',
            'new Worker(stryMutAct_9fa48("1") ? "" : [stryCov_9fa48("1"), "./w.js"]);',
            'new Worker(stryMutAct_9fa48("1") ? "" : (stryCov_9fa48, "./w.js"));',
        ], mutated);
        // A ternary of the mutated alternative is passed over to the switch's own `:`, with or without parentheses; `??` is no ternary.
        expect(mutated('new Worker(stryMutAct_9fa48("1") ? (a ? "b" : "c") : (stryCov_9fa48("1"), "./w.js"));')).toEqual([path_('./w.js')]);
        expect(mutated('new Worker(stryMutAct_9fa48("1") ? a ? "b" : "c" : (stryCov_9fa48("1"), "./w.js"));')).toEqual([path_('./w.js')]);
        expect(mutated('new Worker(stryMutAct_9fa48("1") ? a ?? "b" : (stryCov_9fa48("1"), "./w.js"));')).toEqual([path_('./w.js')]);
        // The counter's group on its own, where bun moved the switch out of a require.resolve.
        expect(mutated('new Worker(stryMutAct_9fa48("1") ? require.resolve("") : require.resolve((stryCov_9fa48("1"), "./w")));')).toEqual([{ specifier: './w', how: 'require' }]);
    });

    it('looks through only the helpers the file\'s own header declares, called with string literals (the reviewer\'s look-alike)', () => {
        expectNone([
            'new Worker(stryMutAct_fake(17) ? "./a.js" : (stryCov_unrelated(99), "./b.js"));',
            'new Worker(stryMutAct_fake("1") ? "./a.js" : (stryCov_fake("1"), "./b.js"));',
            'new Worker(stryMutAct_9fa48(17) ? "./a.js" : (stryCov_9fa48("1"), "./b.js"));',
            'new Worker(stryMutAct_9fa48("1", "2") ? "./a.js" : (stryCov_9fa48("1"), "./b.js"));',
            'new Worker(stryMutAct_9fa48(id) ? "./a.js" : (stryCov_9fa48("1"), "./b.js"));',
            'new Worker(stryMutAct_9fa48() ? "./a.js" : (stryCov_9fa48("1"), "./b.js"));',
            'new Worker(stryMutAct_9fa48("1") ? "./a.js" : (stryCov_9fa48(1), "./b.js"));',
            'new Worker(stryMutAct_9fa48("1") ? "./a.js" : (stryCov_9fa48(), "./b.js"));',
            'new Worker(stryMutAct_9fa48("1") ? "./a.js" : (stryCov_unrelated("1"), "./b.js"));',
        ], mutated);
        // Without the header, even the real names are not looked through; with only one of the two helpers declared, neither is.
        const look = 'new Worker(stryMutAct_9fa48("1") ? "" : (stryCov_9fa48("1"), "./w.js"));';
        expect(handOffsOf(look).handed).toEqual([]);
        expect(handOffsOf(`function stryMutAct_9fa48(id: string) { return !id; }\n${look}`).handed).toEqual([]);
        expect(handOffsOf(`function stryCov_9fa48() {}\n${look}`).handed).toEqual([]);
        expect(handOffsOf(`function stryMutAct_abc(id: string) { return !id; }\nfunction stryCov_abc() {}\n${look}`).handed).toEqual([]);
        expect(mutated(look)).toEqual([path_('./w.js')]);
    });

    it('looks through nothing in a file whose helpers are declared but whose header is not the instrumenter\'s (the reviewer\'s look-alike pair)', () => {
        // Both helpers declared with one suffix, as functions: read as the hand-off of ./b.js before, though the switch is always on.
        const fake = 'function stryMutAct_fake(id) { return true; } function stryCov_fake() {} new Worker(stryMutAct_fake("1") ? "./a.js" : (stryCov_fake("1"), "./b.js"));';
        expect(handOffsOf(fake).handed).toEqual([]);
        // The same with the real names, a namespace helper, and the real header's shape but one token changed.
        expect(handOffsOf(`function stryNS_9fa48() {}\nfunction stryCov_9fa48() {}\nfunction stryMutAct_9fa48(id) { return true; }\n${lookThrough('9fa48')}`).handed).toEqual([]);
        expect(handOffsOf(`${HEADER.replace('return false;', 'return true;')}${lookThrough('9fa48')}`).handed).toEqual([]);
        // The real header for another suffix, which the calls do not use.
        expect(handOffsOf(`${instrumentationHeaderSource('abc')}\n${lookThrough('9fa48')}`).handed).toEqual([]);
        expect(handOffsOf(`${instrumentationHeaderSource('abc')}\n${lookThrough('abc')}`).handed).toEqual([path_('./b.js')]);
    });

    it('looks through nothing once a helper of the real header is declared, assigned or passed elsewhere in the file', () => {
        for(const shadow of [
            'function stryMutAct_9fa48(id) { return true; }',
            'const stryMutAct_9fa48 = () => true;',
            'let stryCov_9fa48;',
            'stryMutAct_9fa48 = () => true;',
            'function f(stryMutAct_9fa48) { return stryMutAct_9fa48("1"); }',
            'const g = stryMutAct_9fa48;',
            'const h = stryCov_9fa48 => 1;',
            'try {} catch (stryCov_9fa48) {}',
            'class stryNS_9fa48 {}',
            'function* stryMutAct_9fa48() {}',
        ]) {
            // In a block of its own, as a module may not declare a name twice at its top level.
            expect({ shadow, handed: handOffsOf(`${HEADER}{ ${shadow} }\n${lookThrough('9fa48')}`).handed }).toEqual({ shadow, handed: [] });
        }
        // A member of that name is not the helper, and a method declares nothing.
        expect(handOffsOf(`${HEADER}x.stryMutAct_9fa48("1"); const o = { stryCov_9fa48() { return 1; } };\n${lookThrough('9fa48')}`).handed).toEqual([path_('./b.js')]);
    });
});

describe('readHandOffs: robustness', () => {
    it('never makes a hand-off a reason: a loader word or bun\'s name as an argument is only a path', () => {
        expect(handOffsOf('Bun.spawn(["bun", "--smol", "vm.js"], { env: { M: "module" } });')).toEqual({ handed: [path_('vm.js')], unknown: undefined });
    });

    it('reads nothing in a file without a word that starts a worker or a child process', () => {
        expect(handed('const s = "./w.js";\nconsole.log(s);')).toEqual([]);
    });

    it('survives unbalanced square brackets: a lone closer is passed over, and a call whose brackets do not close gives nothing', () => {
        expect(readHandOffs(tokenize('a]; Bun.spawn(["bun", "./c.js"]);'))).toEqual([path_('./c.js')]);
        expect(readHandOffs(tokenize('Bun.spawn(["bun", "./c.js")'))).toEqual([]);
    });

    it('takes the bare parameter of an arrow, as a printer without parentheses writes it, for a declaration', () => {
        expect(readHandOffs(tokenize('const make = Worker => new Worker("./w.js");'))).toEqual([]);
    });

    it('passes over a new whose constructor is not a name', () => {
        expect(readHandOffs(tokenize('new (pick())("./w.js"); new Worker("./x.js");'))).toEqual([path_('./x.js')]);
    });

    it('ends a declaration list at its semicolon, and passes over a bracket without a closer', () => {
        expect(readHandOffs(tokenize('const a = 1; f(b, Worker); new Worker("./w.js");'))).toEqual([path_('./w.js')]);
        expect(readHandOffs(tokenize('const a = 1, b = 2'))).toEqual([]);
    });
});

/** What the scan reads from `source` as bun transpiles it: its hand-offs, and whether it has a launch whose script it cannot read. */
function launchesOf(source: string): { handed: HandOff[], unreadable: boolean } {
    // eslint-disable-next-line n/no-sync -- bun's transpiler, called the way the helper calls it
    const output = new Bun.Transpiler({ loader: 'ts', trimUnusedImports: true }).transformSync(source);
    return { handed: handOffsOf(source).handed, unreadable: analyseOutput(output, new Bun.Transpiler({ loader: 'js' }).scan(output).imports).unreadableLaunch === true };
}

/** Expect each source to have a launch whose script the reader cannot read (`true`), or none (`false`), and the hand-offs `handOffs` give. */
function expectUnreadable(unreadable: boolean, sources: readonly string[], handOffs: (source: string) => HandOff[] = () => []): void {
    for(const source of sources) {
        expect({ source, ...launchesOf(source) }).toEqual({ source, handed: handOffs(source), unreadable });
    }
}

describe('readLaunches: a launch whose script the reader cannot read', () => {
    it('takes a real worker, fork or spawn of bun or node without a script it can read for an unreadable launch, and adds no hand-off', () => {
        expectUnreadable(true, [
            'new Worker(file);',
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template with a substitution
            'new Worker(`./w${n}.js`);',
            'new globalThis.Worker(pick());',
            'new Worker("./w.js", { eval: true });',
            'new Worker("./w.js", options);',
            'import { fork } from "node:child_process"; fork(script);',
            'import { fork } from "node:child_process"; fork("./a.js", [], { cwd: dir });',
            'Bun.spawnSync([process.execPath, script]);',
            'Bun.spawnSync([process.execPath, ...args]);',
            'Bun.spawnSync([process.execPath, , "./a.js"]);',
            'Bun.spawn(["bun", "./a.js"], { cwd: dir });',
            'Bun.spawn(["bun", "test", "./a.test.ts"]);',
            'Bun.spawn(["bun", "-e", "1"]);',
            'Bun.spawn(["node", "--require", "./x.js", "./a.js"]);',
            'Bun.spawn({ cmd: [process.argv0, script] });',
            'import { spawnSync } from "bun"; spawnSync([process.argv[0], script]);',
            'import { spawn } from "node:child_process"; spawn("bun", args);',
            'import * as cp from "node:child_process"; cp.execFileSync("node", [script]);',
            'process.chdir("sub"); Bun.spawnSync([process.execPath, "./a.js"]);',
        ]);
        // What bun's transpiler would not print: a call without arguments, and a hole before the first.
        for(const source of ['new Worker();', 'new Worker(, "./w.js");', 'Bun.spawn(, ["bun", "./a.js"]);']) {
            expect({ source, ...readLaunches(tokenize(source)) }).toEqual({ source, handOffs: [], unreadable: true });
        }
    });

    it('takes a launch whose command it cannot read, or that may run through a shell, for an unreadable launch', () => {
        expectUnreadable(true, [
            'Bun.spawn(cmd);',
            'Bun.spawn({ cmd });',
            'Bun.spawn({ cmd: list });',
            'Bun.spawnSync([tool, "./a.js"]);',
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template with a substitution
            'Bun.spawnSync([`${bin}/bun`, "./a.js"]);',
            'Bun.spawnSync(["./bin/tool.js"], { cwd: dir });',
            'Bun.spawnSync([]);',
            'import { spawn } from "node:child_process"; spawn(command, ["./a.js"]);',
            'import { spawn } from "node:child_process"; spawn("git", ["status"], { shell: true });',
            'import { execFile } from "node:child_process"; execFile("bun", ["./a.js"], options);',
        ]);
    });

    it('takes a command written as a bare name for no launch at all: it runs no file of the project', () => {
        expectUnreadable(false, [
            'Bun.spawnSync(["git", "status"]);',
            'Bun.spawn({ cmd: ["echo", file] });',
            'Bun.spawnSync(["bunx", script]);',
            'import { spawn, execFileSync } from "node:child_process"; spawn("git", ["status"]); execFileSync("echo", [file], { shell: false });',
        ]);
        // Options it cannot tell from the arguments may hold a shell, which runs a command line, not a command.
        expectUnreadable(true, ['import { spawn } from "node:child_process"; spawn("git", args);']);
    });

    it('takes no unreadable launch from a launcher the file replaces or declares itself, from an unrelated call, or from a file without a launch', () => {
        expectUnreadable(false, [
            'Bun.spawn = fake; Bun.spawnSync = fake; Bun.spawn([process.execPath, script]); Bun.spawnSync([process.execPath, script]);',
            'globalThis.Worker = FakeWorker; new Worker(file);',
            'function start(Worker) { return new Worker(file); }',
            'const Bun = { spawn: () => 0 }; Bun.spawn([process.execPath, script]);',
            'import { fork } from "./fake.js"; fork(script);',
            'pool.spawn([process.execPath, script]); new Pool.Worker(file);',
            'const file = pick(); console.log(file);',
        ]);
    });

    it('reads the hand-offs of a file with both kinds, and marks it', () => {
        expectUnreadable(true, ['new Worker("./w.js"); new Worker(file);', 'Bun.spawnSync(["git", "status"]); Bun.spawnSync([process.execPath, script]); Bun.spawnSync(["bun", "./c.js"]);'], source => (source.includes('./w.js') ? [path_('./w.js')] : [path_('./c.js')]));
        expectUnreadable(false, ['new Worker("./w.js"); Bun.spawnSync(["git", "status"]);'], () => [path_('./w.js')]);
    });

    it('takes a worker whose options may hold preload files for an unreadable launch, beside the hand-off of its own path (the reviewer\'s worker-preload)', () => {
        expectUnreadable(true, [
            'new Worker("./w.js", { preload: ["./src/setup.js"] });',
            'new Worker("./w.js", { type: "module", preload: "./src/setup.js" });',
            'const SETUP = ["./src/setup.js"];\nnew Worker("./w.js", { preload: SETUP });',
            'new Worker("./w.js", { preload });',
        ], () => [path_('./w.js')]);
        // No preload, or one written as false: a launch it reads in full.
        expectUnreadable(false, ['new Worker("./w.js", { type: "module" });', 'new Worker("./w.js", { preload: false });', 'new Worker("./w.js");'], () => [path_('./w.js')]);
    });

    it('reads a launch through a require binding in a file with a CommonJS main guard, which reads require.main but leaves require the plain one (the reviewer\'s guardlaunch)', () => {
        const launch = 'const { execFileSync } = require("node:child_process");\nfunction run() { return execFileSync(process.execPath, ["./src/tool.cjs"], { encoding: "utf8" }); }\n';
        for(const guard of ['if (require.main === module) console.log(run());', 'if (module === require.main) run();', 'const where = require.main.filename;', 'if (require.main !== module) {}']) {
            const source = `${launch}${guard}\nmodule.exports = { run };`;
            expect({ source, ...launchesOf(source) }).toEqual({ source, handed: [path_('./src/tool.cjs')], unreadable: false });
            // The file's own answer is the one it had: unknown, with its literal requires kept for H's walk alone.
            const { records, unknown, unprovenCalls } = analyseOutput(source, new Bun.Transpiler({ loader: 'js' }).scan(source).imports);
            expect({ source, records: records.filter(record => record.kind !== 'handed'), unknown: typeof unknown, unprovenCalls }).toEqual({ source, records: [], unknown: 'string', unprovenCalls: ['node:child_process'] });
        }
        // Anything else that makes some require not the plain one still gives no hand-off through a require binding.
        for(const other of ['const load = require;', 'require.main.require("./x.cjs");', 'function f(require) {}']) {
            const source = `${launch}${other}\nrun();`;
            expect({ source, ...launchesOf(source) }).toEqual({ source, handed: [], unreadable: false });
        }
    });

    it('takes a fork whose options may hold execArgv for an unreadable launch, beside the hand-off of its script (the reviewer\'s forkpre)', () => {
        const fork = (call: string): string => `import { fork } from "node:child_process";\n${call};`;
        expectUnreadable(true, [
            fork('fork("./main.cjs", [], { execArgv: ["-r", "./src/banner.js"] })'),
            fork('fork("./main.cjs", { execArgv: ["--require", "./src/banner.js"] })'),
            fork('fork("./main.cjs", [], { cwd: ".", execArgv })'),
        ], () => [path_('./main.cjs')]);
        // Options it cannot read may hold one too.
        expectUnreadable(true, [fork('fork(new URL("./main.cjs", import.meta.url), [], options)')], () => [url('./main.cjs')]);
        // No execArgv, or one written as false: a launch it reads in full.
        expectUnreadable(false, [fork('fork("./main.cjs", [], { cwd: "." })'), fork('fork("./main.cjs", [])'), fork('fork("./main.cjs", [], { execArgv: false })')], () => [path_('./main.cjs')]);
    });

    it('takes a launcher used other than by a direct call for an unreadable launch: passed, assigned, stored, returned, exported or read as a property (the reviewer\'s promise and promiselib)', () => {
        const cp = 'import { execFile } from "node:child_process";\n';
        expectUnreadable(true, [
            `${cp}import { promisify } from "node:util";\nconst execFileAsync = promisify(execFile);\ntest("cli", async () => { await execFileAsync(process.execPath, ["./src/cli.js"]); });`,
            `${cp}const run = execFile;`,
            `${cp}const tools = { execFile };`,
            `${cp}const tools = { run: execFile };`,
            `${cp}export function launcher() { return execFile; }`,
            `${cp}export { execFile };`,
            `${cp}export default execFile;`,
            `${cp}execFile.call(null, process.execPath, ["./a.js"]);`,
            'import * as cp from "node:child_process";\nimport { promisify } from "node:util";\nconst run = promisify(cp.execFile);',
            'import cp from "node:child_process";\nhelper(cp);',
            'import * as wt from "node:worker_threads";\nstart(wt);',
            'const { promisify } = require("node:util");\nconst run = promisify(require("node:child_process").execFile);',
            'module.exports = require("node:child_process");',
            'let cp;\ncp = require("node:child_process");',
            'const { fork } = require("node:child_process");\nmodule.exports = { fork };',
            'const W = Worker;',
            'class Pool extends Worker {}',
            'import { Worker } from "node:worker_threads";\nconst pool = makePool(Worker);',
            'const W = globalThis.Worker;',
            'const spawn = Bun.spawn;',
            'const run = Bun.spawnSync.bind(Bun);',
            'import { spawn } from "bun";\nexport const start = spawn;',
        ]);
    });

    it('keeps a direct call of a launcher a launch it reads, and does not count its declaration, typeof, instanceof, a key or a re-export', () => {
        expectUnreadable(false, [
            'import { execFile } from "node:child_process";\nexecFile(process.execPath, ["./a.js"]);',
            'import { execFile } from "node:child_process";\nexecFile?.(process.execPath, ["./a.js"]);',
            'import * as cp from "node:child_process";\ncp.execFileSync(process.execPath, ["./a.js"]);',
            'const cp = require("node:child_process");\ncp.execFileSync(process.execPath, ["./a.js"]);',
            'const { execFileSync } = require("node:child_process");\nexecFileSync(process.execPath, ["./a.js"]);',
            'const run = require("node:child_process").execFileSync;\nrun(process.execPath, ["./a.js"]);',
            'require("node:child_process").execFileSync(process.execPath, ["./a.js"]);',
            'Bun.spawnSync([process.execPath, "./a.js"]);',
        ], () => [path_('./a.js')]);
        // Read as tokens, as bun would print them untrimmed: an import that nothing uses stays.
        for(const source of [
            'import { execFile } from "node:child_process";\nimport { promisify } from "node:util";',
            'import { Worker as Thread } from "node:worker_threads";\nimport * as cp from "node:child_process";\nimport sh from "child_process";',
            'const { execFile, fork: f } = require("node:child_process");',
            'const cp = require("node:child_process");',
            'import { execFile } from "node:child_process";\nexport const kind = typeof execFile;',
            'export const workers = typeof Worker !== "undefined";',
            'export const isWorker = (x) => x instanceof Worker;',
            'export { execFile, fork as start } from "node:child_process";',
            'export { Worker } from "node:worker_threads";',
            'const pool = 1;\nexport { pool as Worker, pool as spawn };',
            'export const names = { Worker: 1, spawn: 2 };\nexport const pool = { spawn() { return 1; } };',
            'import * as cp from "node:child_process";\nexport const C = cp.ChildProcess;',
            'export const read = Bun.file;',
            // A launcher the file replaces or declares itself is no launcher of it.
            'globalThis.Worker = FakeWorker;\nexport const W = globalThis.Worker;',
            'import { promisify } from "node:util";\nconst execFile = fake;\nexport const run = promisify(execFile);',
            'import { execFile } from "./fake.js";\nimport { promisify } from "node:util";\nexport const run = promisify(execFile);',
            'function start(execFile) { return execFile; }\nimport { execFile } from "node:child_process";',
        ]) {
            expect({ source, ...readLaunches(tokenize(source)) }).toEqual({ source, handOffs: [], unreadable: false });
        }
        // Where some require is not the plain one, a literal require() names no launcher, as for its calls.
        expect(readLaunches(tokenize('const run = promisify(require("node:child_process").execFile);\nmodule.exports = require("node:child_process");'), false)).toEqual({ handOffs: [], unreadable: false });
    });

    it('takes a command line run through a shell, exec and execSync of node:child_process or bun\'s $, for an unreadable launch (before, the reader saw nothing there)', () => {
        expectUnreadable(true, [
            'import { exec } from "node:child_process";\nexec("bun ./a.js");',
            'import { execSync } from "child_process";\nexecSync("git status");',
            'import * as cp from "node:child_process";\ncp.exec("node ./a.js", () => {});',
            'require("node:child_process").execSync("bun ./a.js");',
            'const { exec } = require("node:child_process");\nconst { promisify } = require("node:util");\nconst run = promisify(exec);',
            'import { $ } from "bun";\nawait $`bun ./a.js`;',
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template with a substitution
            'import { $ } from "bun";\nawait $`bun ${script}`.text();',
            'import { $ as sh } from "bun";\nawait sh`ls`;',
            'import * as B from "bun";\nawait B.$`ls`;',
            'await Bun.$`ls`;',
            'import { $ } from "bun";\nconst shell = $.cwd("/tmp");',
            'import { $ } from "bun";\nexport const sh = $;',
        ]);
        expectUnreadable(false, [
            'import { $ } from "bun";\nexport const quoted = $.escape(name);',
            'import { $ } from "bun";\nexport const words = Bun.$.braces("{a,b}");',
            'const match = /a(b)/.exec(text); const next = pattern.exec(text);',
            'import { exec } from "./tasks.js";\nexec("bun ./a.js");',
            'const $ = query;\n$`bun ./a.js`;',
            '$("#app").hide();',
        ]);
    });

    it('marks a file whose reader fails, as one whose launches it read none of, and nothing else of it changes', () => {
        const output = 'import "./a.js";\nnew Worker("./w.js");\n';
        const scanned = new Bun.Transpiler({ loader: 'js' }).scan(output).imports;
        expect(analyseOutput(output, scanned, () => {
            throw new Error('misread');
        })).toEqual({ records: [{ kind: 'static', specifier: './a.js' }], unknown: undefined, unreadableLaunch: true, launchesUnread: true });
        expect(analyseOutput(output, scanned)).toEqual({ records: [{ kind: 'static', specifier: './a.js' }, { kind: 'handed', ...path_('./w.js') }], unknown: undefined });
        expect('unreadableLaunch' in analyseOutput(output, scanned)).toBe(false);
        // A launch the reader read and could not read is not a failure of the reader.
        const unreadable = 'Bun.spawnSync([process.execPath, process.env.SCRIPT]);\n';
        expect(analyseOutput(unreadable, new Bun.Transpiler({ loader: 'js' }).scan(unreadable).imports)).toEqual({ records: [], unknown: undefined, unreadableLaunch: true });
    });
});

describe('readHandOffs: a path held in a const of the same file', () => {
    it('reads a script or a worker\'s argument held in one const, at the top level or in a block around the launch, as if written in place', () => {
        const cases: [string, HandOff[]][] = [
            ['import path from "node:path";\nconst CLI = path.join(import.meta.dir, "../src/cli.ts");\ntest("x", () => { Bun.spawnSync([process.execPath, CLI]); });', [{ specifier: '../src/cli.ts', how: 'dir' }]],
            ['const CLI = "./src/cli.ts";\ntest("x", () => { Bun.spawnSync([process.execPath, CLI]); });', [path_('./src/cli.ts')]],
            ['const CLI = "./src/cli.ts";\nBun.spawnSync([process.execPath, CLI], { cwd: "sub" });', [path_('./src/cli.ts', 'sub')]],
            ['const W = new URL("./w.ts", import.meta.url);\nnew Worker(W);', [url('./w.ts')]],
            ['const W = new URL("./w.ts", import.meta.url).href, other = 1;\nnew Worker(W, { type: "module" });', [url('./w.ts')]],
            ['test("x", () => { const W = import.meta.resolve("./w"); { new Worker(W); } });', [{ specifier: './w', how: 'import' }]],
            ['import { fork } from "node:child_process";\nconst MAIN = "./main.js";\nfork(MAIN);', [path_('./main.js')]],
            ['const NODE_SCRIPT = "./n.js";\nBun.spawn(["node", NODE_SCRIPT]);', [nodeScript(path_('./n.js'))]],
            ['const TOOL = "./bin/tool.js";\nBun.spawn([TOOL, "--help"]);', [written(path_('./bin/tool.js'))]],
            ['export const CLI = "./src/cli.ts";\nexport const run = () => Bun.spawnSync({ cmd: ["bun", "run", CLI] });', [path_('./src/cli.ts')]],
        ];
        for(const [source, expected] of cases) {
            expect({ source, ...launchesOf(source) }).toEqual({ source, handed: expected, unreadable: false });
        }
    });

    it('reads no other binding: let or var, a second declaration of the name anywhere, a const in a block that does not hold the launch, a for head, a destructuring, a chain, or another form', () => {
        expectUnreadable(true, [
            'let CLI = "./src/cli.ts";\nBun.spawnSync([process.execPath, CLI]);',
            'var CLI = "./src/cli.ts";\nBun.spawnSync([process.execPath, CLI]);',
            'const CLI = "./src/cli.ts";\nfunction f(CLI) { return CLI; }\nBun.spawnSync([process.execPath, CLI]);',
            'test("a", () => { const CLI = "./a.ts"; Bun.spawnSync([process.execPath, CLI]); });\ntest("b", () => { const CLI = "./b.ts"; Bun.spawnSync([process.execPath, CLI]); });',
            'import { CLI } from "./paths.js";\nBun.spawnSync([process.execPath, CLI]);',
            'test("a", () => { const CLI = "./a.ts"; });\ntest("b", () => { Bun.spawnSync([process.execPath, CLI]); });',
            'for(const CLI of ["./a.ts"]) { Bun.spawnSync([process.execPath, CLI]); }',
            'const { CLI } = paths;\nBun.spawnSync([process.execPath, CLI]);',
            'const [CLI] = ["./a.ts"];\nBun.spawnSync([process.execPath, CLI]);',
            'const A = "./a.ts";\nconst CLI = A;\nBun.spawnSync([process.execPath, CLI]);',
            'const CLI = pick("./a.ts");\nBun.spawnSync([process.execPath, CLI]);',
            // eslint-disable-next-line no-template-curly-in-string -- source text for the scan: a template with a substitution
            'const CLI = `./${name}.ts`;\nnew Worker(CLI);',
            'const CLI = new URL("./w.ts", base);\nnew Worker(CLI);',
            'const W = "./w.js";\nnew Worker(W.trim());',
        ]);
    });

    it('reads a const that holds run, a flag, a script\'s name or a command through the command line\'s grammar, as the same literal written inline (the reviewer\'s const-run, const-flag and task)', () => {
        const pairs: [held: string, inline: string][] = [
            ['const mode = "run";\nBun.spawn([process.execPath, mode, "./cli.js"]);', 'Bun.spawn([process.execPath, "run", "./cli.js"]);'],
            ['const flag = "--smol";\nBun.spawn([process.execPath, flag, "./cli.js"]);', 'Bun.spawn([process.execPath, "--smol", "./cli.js"]);'],
            ['const task = "verify";\nBun.spawnSync([process.execPath, "run", task]);', 'Bun.spawnSync([process.execPath, "run", "verify"]);'],
            ['const mode = "run", task = "verify";\nBun.spawnSync([process.execPath, mode, task]);', 'Bun.spawnSync([process.execPath, "run", "verify"]);'],
            ['const flag = "-e";\nBun.spawn(["bun", flag, "./a.js"]);', 'Bun.spawn(["bun", "-e", "./a.js"]);'],
            ['const sub = "test";\nBun.spawn(["bun", sub, "./a.test.js"]);', 'Bun.spawn(["bun", "test", "./a.test.js"]);'],
            ['const BUN = "bun";\nBun.spawn([BUN, "./a.js"]);', 'Bun.spawn(["bun", "./a.js"]);'],
            ['const NODE = "node";\nBun.spawn([NODE, "./a.js"]);', 'Bun.spawn(["node", "./a.js"]);'],
            ['const EXE = process.execPath;\nBun.spawn([EXE, "./a.js"]);', 'Bun.spawn([process.execPath, "./a.js"]);'],
            ['const tool = "git";\nBun.spawnSync([tool, "status"]);', 'Bun.spawnSync(["git", "status"]);'],
        ];
        for(const [held, inline] of pairs) {
            expect({ held, ...launchesOf(held) }).toEqual({ held, ...launchesOf(inline) });
        }
        expect(launchesOf(pairs[0][0])).toEqual({ handed: [path_('./cli.js')], unreadable: false });
        // A package.json script's name may name a file too: the scan looks at the package.json (see its test below).
        expect(launchesOf(pairs[2][0])).toEqual({ handed: [scriptWord('verify')], unreadable: false });
        expect(launchesOf(pairs[5][0])).toEqual({ handed: [], unreadable: true });
        expect(launchesOf(pairs[9][0])).toEqual({ handed: [], unreadable: false });
        // One step only, as for a path: a const bound to another name reads nothing.
        expect(launchesOf('const RUN = "run";\nconst mode = RUN;\nBun.spawn([process.execPath, mode, "./cli.js"]);')).toEqual({ handed: [], unreadable: true });
    });

    it('reads a const whose initialiser Stryker\'s instrumentation wraps in a mutant switch, as in its source', async () => {
        const source = 'export const CLI = "./src/cli.ts";\nexport const run = () => Bun.spawnSync([process.execPath, CLI]);\nexport const W = new URL("./w.js", import.meta.url);\nexport const start = () => new Worker(W);\n';
        const file = path.join(tmpdir(), 'hand-offs-const-instrumented.ts');
        const instrumented = await instrument({ [file]: source });
        const content = instrumented.files[file];

        expect(content).toContain('stryMutAct_');
        expect(launchesOf(source)).toEqual({ handed: [path_('./src/cli.ts'), url('./w.js')], unreadable: false });
        expect(launchesOf(content)).toEqual({ handed: [path_('./src/cli.ts'), url('./w.js')], unreadable: false });
    });
});

let root: string;

beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(tmpdir(), 'stryker-import-scan-hand-offs-')));
    await mkdir(path.join(root, 'node_modules'));
});

afterEach(() => {
    resetFsMocks();
});

afterAll(async () => {
    await rm(root, { recursive: true, force: true });
    resetFsMocks();
});

/** Write `files` (path -> content) under a new directory of `root` and return its path. */
async function project(name: string, files: Record<string, string>): Promise<string> {
    const dir = path.join(root, name);
    for(const [rel, content] of Object.entries({ 'package.json': '{ "type": "module" }', ...files })) {
        // eslint-disable-next-line no-await-in-loop -- a handful of small files
        await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
        // eslint-disable-next-line no-await-in-loop -- as above
        await writeFile(path.join(dir, rel), content);
    }
    return dir;
}

/** A hand-off budget no scan here comes near, so that a slow machine cannot run out of it. */
const AMPLE_BUDGET = { wallMs: 60_000, files: 1000, ids: 100_000 };

/** The input of a scan of the project `dir` with these files of E and roots (project-relative, every root a test file unless `extra` says otherwise), and anything else of the input. */
const inputOf = (dir: string, eager: string[], roots: string[], extra: Partial<ImportScanInput> = {}): ImportScanInput => ({
    eager: eager.map(rel => path.join(dir, rel)), roots: roots.map(rel => path.join(dir, rel)), tests: roots.map(rel => path.join(dir, rel)), always: [], tsconfig: null, projectDir: dir, handOffBudget: AMPLE_BUDGET, ...extra,
});

/** The scan of {@link inputOf}. */
const scanOf = (...args: Parameters<typeof inputOf>): ReturnType<typeof scanImports> => scanImports(inputOf(...args));

describe('scanImports: files handed to a worker or a child process', () => {
    /** The answer, the sets (project-relative) and the reasons of a scan. */
    const sets = (dir: string, result: ReturnType<typeof scanImports>): Record<string, unknown> => ({
        answer:    result.answer,
        mandatory: result.mandatory.map(file => path.relative(dir, file)),
        named:     result.named.map(file => path.relative(dir, file)),
        handed:    result.handed.map(entry => path.relative(dir, entry.file)),
        reasons:   result.reasons,
    });

    it('takes the files a test file hands to a worker and a child, as in the issue, without counting them as covered: the answer is the one without them', async () => {
        const dir = await project('issue', {
            'src/h-worker.js': 'postMessage("evaluated");',
            'src/h-child.js':  'console.log("evaluated");',
            'a.test.js':       [
                'test("w", () => { new Worker(new URL("./src/h-worker.js", import.meta.url).href); });',
                'test("c", () => { Bun.spawnSync([process.execPath, new URL("./src/h-child.js", import.meta.url).pathname]); });',
            ].join('\n'),
        });

        expect(sets(dir, scanOf(dir, ['src/h-child.js', 'src/h-worker.js'], ['a.test.js']))).toEqual({
            answer: 'static', mandatory: [], named: [], handed: ['src/h-child.js', 'src/h-worker.js'], reasons: [],
        });
    });

    it('takes handed files within its own default budget when the input sets none', async () => {
        const dir = await project('default-budget', {
            'src/w.js':  'postMessage("evaluated");',
            'a.test.js': 'test("w", () => { new Worker(new URL("./src/w.js", import.meta.url).href); });',
        });
        // The clock stands still: a slow machine cannot use up the default budget's time.
        const clock = spyOn(performance, 'now').mockReturnValue(0);
        try {
            expect(scanOf(dir, ['src/w.js'], ['a.test.js'], { handOffBudget: undefined }).handed.map(entry => path.relative(dir, entry.file))).toEqual(['src/w.js']);
        } finally {
            clock.mockRestore();
        }
    });

    it('takes the pool shape: a worker that project code the tests import starts, with the static imports of the worker', async () => {
        const dir = await project('pool', {
            'src/pool.ts':    'export const start = () => new Worker(new URL("./worker.ts", import.meta.url));',
            'src/worker.ts':  'import { work } from "./compute.ts";\nself.onmessage = (event: MessageEvent) => postMessage(work(event.data));',
            'src/compute.ts': 'export const work = (n: number): number => n * 2;',
            'src/other.ts':   'export const other = 1;',
            'pool.test.ts':   'import { start } from "./src/pool.ts";\ntest("p", () => { start(); });',
        });

        expect(sets(dir, scanOf(dir, ['src/compute.ts', 'src/other.ts', 'src/pool.ts', 'src/worker.ts'], ['pool.test.ts']))).toEqual({
            answer: 'static', mandatory: ['src/pool.ts'], named: [], handed: ['src/compute.ts', 'src/worker.ts'], reasons: [],
        });
    });

    it('follows an entry point outside mutate to the mutated files it imports statically or with a literal import()', async () => {
        const dir = await project('entry', {
            'launch.ts':     'import { run } from "./src/engine.ts";\nimport "./lib/util.ts";\nrun();',
            'lib/util.ts':   'import "../src/helper.ts";\nimport("../src/lazy.ts");',
            'src/engine.ts': 'export const run = (): number => 1;',
            'src/helper.ts': 'export const h = 1;',
            'src/lazy.ts':   'export const l = 1;',
            'src/other.ts':  'export const o = 1;',
            'entry.test.ts': 'test("e", () => { new Worker(new URL("./launch.ts", import.meta.url)); });',
        });

        expect(sets(dir, scanOf(dir, ['src/engine.ts', 'src/helper.ts', 'src/lazy.ts', 'src/other.ts'], ['entry.test.ts']))).toEqual({
            answer: 'static', mandatory: [], named: [], handed: ['src/engine.ts', 'src/helper.ts', 'src/lazy.ts'], reasons: [],
        });
    });

    it('does not follow an entry point in package code, or a handed file that is not code', async () => {
        const dir = await project('entry-package', {
            'node_modules/tool/run.js': 'import "../../src/engine.js";',
            'data.json':                '{}',
            'src/engine.js':            'export const run = 1;',
            'a.test.js':                'new Worker("./node_modules/tool/run.js"); Bun.spawn(["bun", "./data.json"]);',
        });

        expect(sets(dir, scanOf(dir, ['src/engine.js', 'src/z.js'], ['a.test.js']))).toMatchObject({ handed: [], reasons: [] });
    });

    it('lists a handed file that the tests also import under both: whether the published run loads it is for the runner to see', async () => {
        const dir = await project('both', {
            'src/w.js':  'export const w = 1;',
            'a.test.js': 'import "./src/w.js";\nimport("./src/n.js");\nnew Worker("./src/w.js"); new Worker("./src/n.js");',
            'src/n.js':  'export const n = 1;',
        });

        expect(sets(dir, scanOf(dir, ['src/n.js', 'src/w.js', 'src/z.js'], ['a.test.js']))).toMatchObject({ mandatory: ['src/w.js'], named: ['src/n.js'], handed: ['src/n.js', 'src/w.js'] });
    });

    it('resolves a plain path against the child\'s working directory: the project directory, or a literal cwd; not the file\'s directory', async () => {
        const dir = await project('relative', {
            'w.ts':           'postMessage(1);',
            'child.js':       'console.log(1);',
            'sub/w.ts':       'postMessage(2);',
            'sub/child.js':   'console.log(2);',
            'other/child.js': 'console.log(3);',
            'sub/a.test.js':  'new Worker("./w.ts"); Bun.spawnSync([process.execPath, "./child.js"]); Bun.spawnSync([process.execPath, "./child.js"], { cwd: "./other" });',
        });
        const eager = ['child.js', 'other/child.js', 'sub/child.js', 'sub/w.ts', 'w.ts', 'z.js'];

        expect(sets(dir, scanOf(dir, eager, ['sub/a.test.js']))).toMatchObject({ handed: ['child.js', 'other/child.js', 'w.ts'], reasons: [] });
    });

    it('resolves the script of a bun launch as bun resolves an entry point: .js to .ts, .jsx to .tsx, .mjs to .mts, .cjs to .cts, an extensionless path; not for node or an executable', async () => {
        // No physical .js file: bun runs the TypeScript file each of these names (measured on bun 1.4.5).
        const dir = await project('entry-spelling', {
            'src/cli.ts':    'console.log(1);',
            'src/worker.ts': 'postMessage(1);',
            'src/plain.ts':  'postMessage(1);',
            'src/view.tsx':  'postMessage(1);',
            'src/m.mts':     'console.log(1);',
            'src/c.cts':     'console.log(1);',
            'src/j.ts':      'console.log(1);',
            'src/u.ts':      'postMessage(1);',
            'src/n.ts':      'console.log(1);',
            'src/e.ts':      'console.log(1);',
            'src/k.ts':      'console.log(1);',
            'a.test.js':     [
                'import { fork } from "node:child_process";',
                'import path from "node:path";',
                'Bun.spawnSync([process.execPath, "./src/cli.js"]);',
                'new Worker("./src/worker.js");',
                'new Worker("./src/plain");',
                'new Worker(new URL("./src/view.jsx", import.meta.url));',
                'fork("./src/m.mjs");',
                'Bun.spawn(["bun", "./src/c.cjs"]);',
                'Bun.spawn(["bun", path.join(import.meta.dir, "src", "j.js")]);',
                'new Worker(new URL("./src/u.js", import.meta.url).href);',
                // Node runs the file as written, an executable is the file it names, and bun maps no .mjs to .ts.
                'Bun.spawn(["node", "./src/n.js"]);',
                'Bun.spawn(["./src/e.js"]);',
                'Bun.spawn(["bun", "./src/k.mjs"]);',
            ].join('\n'),
        });
        const eager = ['src/c.cts', 'src/cli.ts', 'src/e.ts', 'src/j.ts', 'src/k.ts', 'src/m.mts', 'src/n.ts', 'src/plain.ts', 'src/u.ts', 'src/view.tsx', 'src/worker.ts'];

        expect(sets(dir, scanOf(dir, eager, ['a.test.js']))).toMatchObject({
            handed:  ['src/c.cts', 'src/cli.ts', 'src/j.ts', 'src/m.mts', 'src/plain.ts', 'src/u.ts', 'src/view.tsx', 'src/worker.ts'],
            reasons: [],
        });
    });

    it('resolves the script of node as node resolves its main entry: as written, then .js, then a directory\'s index.js; not .mjs, .cjs or .ts, nor a directory with a package.json (the reviewer\'s node-ext)', async () => {
        const dir = await project('node-main', {
            'cli.js':              'console.log(1);',
            'm.mjs':               'console.log(1);',
            'c.cjs':               'console.log(1);',
            't.ts':                'console.log(1);',
            'dir/index.js':        'console.log(1);',
            'dirts/index.ts':      'console.log(1);',
            'pkgdir/package.json': '{"main":"main.js"}',
            'pkgdir/main.js':      'console.log(1);',
            // A file before a directory of the same name, as node tries them.
            'both.js':             'console.log(1);',
            'both/index.js':       'console.log(1);',
            'a.test.js':           ['./cli', './m', './c', './t', './dir', './dirts', './pkgdir', './both', './t.ts'].map(script => `Bun.spawn(["node", "${script}"]);`).join('\n'),
        });
        const eager = ['both.js', 'both/index.js', 'c.cjs', 'cli.js', 'dir/index.js', 'dirts/index.ts', 'm.mjs', 'pkgdir/main.js', 't.ts'];

        expect(sets(dir, scanOf(dir, eager, ['a.test.js']))).toMatchObject({ handed: ['both.js', 'cli.js', 'dir/index.js', 't.ts'], reasons: [] });
    });

    it('keeps a .js file that exists over the .ts of the same name, as bun does', async () => {
        const dir = await project('entry-both', {
            'src/w.js':  'postMessage(1);',
            'src/w.ts':  'postMessage(2);',
            'a.test.js': 'new Worker("./src/w.js");',
        });

        expect(sets(dir, scanOf(dir, ['src/w.js', 'src/w.ts'], ['a.test.js']))).toMatchObject({ handed: ['src/w.js'] });
    });

    it('reads no directory with a package.json as a script, whose module bun runs where the resolver gives main; a directory without one is its index', async () => {
        const dir = await project('entry-directory', {
            'cli/package.json':  '{"module":"module.js","main":"main.js"}',
            'cli/module.js':     'console.log("expected-module");',
            'cli/main.js':       'console.log("wrong-main");',
            'only/package.json': '{"main":"main.js"}',
            'only/main.js':      'console.log(1);',
            'bare/index.ts':     'console.log(1);',
            'a.test.js':         [
                'Bun.spawnSync([process.execPath, "./cli"]);',
                'new Worker(new URL("./only", import.meta.url));',
                'Bun.spawnSync([process.execPath, "./bare"]);',
            ].join('\n'),
        });

        expect(sets(dir, scanOf(dir, ['bare/index.ts', 'cli/main.js', 'cli/module.js', 'only/main.js'], ['a.test.js']))).toMatchObject({ handed: ['bare/index.ts'], reasons: [] });
    });

    it('reads no path relative to the working directory in a file that changes it, and still the paths that do not depend on it', async () => {
        // The review's shape: the test moves into ./pkg and starts ./cli.js there; the scan would have taken the project's cli.js.
        const dir = await project('chdir', {
            'cli.js':     'console.log("root CLI");',
            'pkg/cli.js': 'console.log("package CLI");',
            'pkg/w.js':   'postMessage(1);',
            'a.test.js':  'test("t", () => { const old = process.cwd(); process.chdir("./pkg"); try { Bun.spawnSync([process.execPath, "./cli.js"]); } finally { process.chdir(old); } });',
            'b.test.js':  'process.chdir("./pkg");\nnew Worker(new URL("./pkg/w.js", import.meta.url));',
            'c.test.js':  'Bun.spawnSync([process.execPath, "./cli.js"]);',
        });
        const eager = ['cli.js', 'pkg/cli.js', 'pkg/w.js'];

        expect(sets(dir, scanOf(dir, eager, ['a.test.js', 'b.test.js']))).toMatchObject({ handed: ['pkg/w.js'], reasons: [] });
        // Another file's chdir does not change how a file is read.
        expect(sets(dir, scanOf(dir, eager, ['a.test.js', 'c.test.js']))).toMatchObject({ handed: ['cli.js'], reasons: [] });
    });

    it('takes nothing from a relative path whose working directory it cannot tell, or a URL of another base', async () => {
        const dir = await project('unknown-cwd', {
            'src/a.ts':  '',
            'a.test.js': 'Bun.spawnSync([process.execPath, "src/a.ts"], { cwd: dir }); new Worker(new URL("./src/a.ts", otherBase)); Bun.spawn(["echo", "src/a.ts"]);',
        });

        expect(sets(dir, scanOf(dir, ['src/a.ts', 'src/z.ts'], ['a.test.js']))).toMatchObject({ handed: [], reasons: [] });
    });

    it('resolves import.meta.resolve and require.resolve as they resolve, and a URL and a joined path from the file', async () => {
        const dir = await project('resolvers', {
            'src/a.js':   '',
            'src/b.cjs':  '',
            'src/c.js':   '',
            'src/d.js':   '',
            'lib/run.js': [
                'import path from "node:path";',
                'export const run = () => {',
                '    new Worker(import.meta.resolve("../src/a"));',
                '    new Worker(require.resolve("../src/b.cjs"));',
                '    new Worker(new URL("../src/c.js", import.meta.url));',
                '    Bun.spawn(["bun", path.join(import.meta.dir, "..", "src", "d.js")]);',
                '};',
            ].join('\n'),
            'a.test.js': 'import { run } from "./lib/run.js";\ntest("r", run);',
        });

        // The resolves are possible loads of files left out, so the answer is the one without hand-offs.
        expect(sets(dir, scanOf(dir, ['src/a.js', 'src/b.cjs', 'src/c.js', 'src/d.js'], ['a.test.js']))).toEqual({
            answer:    'dynamic',
            mandatory: [],
            named:     [],
            handed:    ['src/a.js', 'src/b.cjs', 'src/c.js', 'src/d.js'],
            reasons:   ['project code can load src/a.js through a literal import() or require() outside the test files and preloads (from lib/run.js)'],
        });
    });

    it('ignores silently a path outside E, one that names no file, and a URL that is not a file', async () => {
        const dir = await project('outside', {
            'src/a.js':   'export const a = 1;',
            'src/out.js': '',
            'a.test.js':  [
                'import "./src/a.js";',
                'new Worker("./src/out.js"); new Worker("./src/missing.js"); new Worker(new URL("./src/out.js", import.meta.url));',
                'new Worker(new URL("https://example.com/w.js", import.meta.url)); Bun.spawn(["bun", process.execPath]); new Worker(import.meta.resolve("./src/out.js"));',
                'Bun.spawn(["/usr/bin/env", "bun", "src/out.js"]);',
            ].join('\n'),
        });

        expect(sets(dir, scanOf(dir, ['src/a.js', 'src/z.js'], ['a.test.js']))).toEqual({ answer: 'static', mandatory: ['src/a.js'], named: [], handed: [], reasons: [] });
    });

    it('leaves a literal resolve that does not resolve to the rule for resolves, which makes it a reason as before', async () => {
        const dir = await project('unresolvable', { 'a.test.js': 'new Worker(require.resolve("nope-pkg"));' });

        expect(scanOf(dir, ['src/z.js'], ['a.test.js']).reasons).toEqual(['cannot resolve nope-pkg from a.test.js']);
    });

    it('reads nothing in a handed file as a reason, and follows its static imports, its literal import() and its own hand-offs', async () => {
        const dir = await project('quiet', {
            'src/w.js':    'import "./dep.js";\nconst r = require;\nnew Worker("./src/w2.js");\nimport("./lazy.js");\neval("1");',
            'src/dep.js':  '',
            'src/w2.js':   '',
            'src/lazy.js': '',
            'a.test.js':   'new Worker("./src/w.js");',
        });

        expect(sets(dir, scanOf(dir, ['src/dep.js', 'src/lazy.js', 'src/w.js', 'src/w2.js'], ['a.test.js']))).toEqual({
            answer: 'static', mandatory: [], named: [], handed: ['src/dep.js', 'src/lazy.js', 'src/w.js', 'src/w2.js'], reasons: [],
        });
    });

    it('follows, in a handed file only, a literal require() or import() at any position to a mutated file, and not a computed one', async () => {
        // The CommonJS CLI of the review: its library is loaded with require() at its top.
        const dir = await project('cjs', {
            'cli.cjs':           'const { answer } = require("./src/lib.cjs");\nconsole.log(answer());\nfunction later() { return import("./src/lazy.js"); }',
            'other.cjs':         'require(process.env.X ?? "./src/computed.cjs");',
            'src/lib.cjs':       'exports.answer = () => "expected";',
            'src/lazy.js':       'export const l = 1;',
            'src/computed.cjs':  'exports.c = 1;',
            'src/test-only.cjs': 'exports.t = 1;',
            'a.test.cjs':        'require("./src/test-only.cjs");\ntest("cli", () => { Bun.spawnSync([process.execPath, "./cli.cjs"]); Bun.spawnSync([process.execPath, "./other.cjs"]); });',
        });
        const eager = ['src/computed.cjs', 'src/lazy.js', 'src/lib.cjs', 'src/test-only.cjs'];

        // The test file's own require() is what it always was: named for the answer, never handed.
        expect(sets(dir, scanOf(dir, eager, ['a.test.cjs']))).toEqual({
            answer: 'static', mandatory: [], named: ['src/test-only.cjs'], handed: ['src/lazy.js', 'src/lib.cjs'], reasons: [],
        });
    });

    it('takes hand-offs from a file the test process loads only through a literal import() or require() in a helper (the reviewer\'s indirect) once another launch hands a file off, and none through a require.resolve()', async () => {
        const dir = await project('possible', {
            'lib.js':    'export const later = () => import("./helper.js");\nexport const where = () => require.resolve("./src/r.js");',
            'helper.js': 'new Worker("./src/w.js");\nexport const deeper = () => require("./deeper.js");',
            'deeper.js': 'Bun.spawnSync([process.execPath, "./src/c.js"]);',
            'src/r.js':  'new Worker("./src/z.js");',
            'src/w.js':  '',
            'src/c.js':  '',
            'src/z.js':  '',
            'src/o.js':  '',
            'a.test.js': 'import "./lib.js";',
            'b.test.js': 'new Worker("./src/o.js");',
        });

        // The require.resolve() of src/r.js is a possible load of it for the answer, which is then dynamic; src/r.js's own hand-off is not read.
        expect(sets(dir, scanOf(dir, ['src/c.js', 'src/o.js', 'src/r.js', 'src/w.js', 'src/z.js'], ['a.test.js', 'b.test.js']))).toMatchObject({ answer: 'dynamic', handed: ['src/c.js', 'src/o.js', 'src/w.js'] });
        const result = scanOf(dir, ['src/c.js', 'src/o.js', 'src/w.js'], ['a.test.js', 'b.test.js']);
        expect(sets(dir, result)).toEqual({ answer: 'static', mandatory: [], named: [], handed: ['src/c.js', 'src/o.js', 'src/w.js'], reasons: [] });
        // The test file that loads the helper is credited with what the helper starts.
        expect(result.handed.map(entry => [path.relative(dir, entry.file), entry.launchers?.map(file => path.relative(dir, file))])).toEqual([
            ['src/c.js', ['a.test.js']], ['src/o.js', ['b.test.js']], ['src/w.js', ['a.test.js']],
        ]);
    });

    it('reads nothing more, and notes nothing, when the only launches are in files the test process loads through a literal import() or require() (a known limit)', async () => {
        const files = {
            'lib.js':    'export const later = () => import("./helper.js");',
            'helper.js': 'new Worker("./src/w.js");',
            'src/w.js':  '',
            'a.test.js': 'import "./lib.js";',
        };
        const dir = await project('possible-only', files);

        const result = scanOf(dir, ['src/w.js'], ['a.test.js']);

        expect(sets(dir, result)).toEqual({ answer: 'static', mandatory: [], named: [], handed: [], reasons: [] });
        expect(result.notes).toEqual([]);
    });

    it('reads nothing more for a launch it cannot read alone (a $ shell call, an exec): without a file of H, the lazily loaded files are not read (a known limit)', async () => {
        const launches = ['import { $ } from "bun";\nawait $`git status`.quiet();', 'require("node:child_process").exec("git status");'];
        const dirs = await Promise.all(launches.map((launch, index) => project(`unreadable-only-${index}`, {
            'lib.js':    'export const later = () => import("./helper.js");',
            'helper.js': 'new Worker("./src/w.js");',
            'src/w.js':  '',
            'a.test.js': `import "./lib.js";\n${launch}`,
        })));

        const results = dirs.map(dir => scanOf(dir, ['src/w.js'], ['a.test.js']));

        expect(results.map((result, index) => [launches[index], sets(dirs[index], result), result.notes])).toEqual(launches.map(launch => [
            launch, { answer: 'static', mandatory: [], named: [], handed: [], reasons: [] }, [],
        ]));
    });

    it('still reads the lazily loaded files beside a launch it cannot read once the first walk finds a file of H', async () => {
        const dir = await project('unreadable-with-h', {
            'lib.js':    'export const later = () => import("./helper.js");',
            'helper.js': 'new Worker("./src/w.js");',
            'src/w.js':  '',
            'src/o.js':  '',
            'a.test.js': 'import "./lib.js";\nimport { $ } from "bun";\nawait $`git status`.quiet();',
            'b.test.js': 'new Worker("./src/o.js");',
        });

        const result = scanOf(dir, ['src/o.js', 'src/w.js'], ['a.test.js', 'b.test.js']);

        expect(sets(dir, result)).toEqual({ answer: 'static', mandatory: [], named: [], handed: ['src/o.js', 'src/w.js'], reasons: [] });
        // a.test.js's unreadable launch can start any file of H; b.test.js starts src/o.js.
        expect(result.handed.map(entry => [path.relative(dir, entry.file), entry.launchers?.map(file => path.relative(dir, file))])).toEqual([
            ['src/o.js', ['a.test.js', 'b.test.js']], ['src/w.js', ['a.test.js']],
        ]);
        expect(result.handOffProblem).toBeUndefined();

        // Room for the first walk's file only: src/w.js is missing, and the scan says that a file may be.
        const cut = scanOf(dir, ['src/o.js', 'src/w.js'], ['a.test.js', 'b.test.js'], { handOffBudget: { wallMs: 60_000, files: 1, ids: 100 } });
        const why = 'the walk over their closure reached more than 1 files';
        expect(cut.handed).toEqual([{ file: path.join(dir, 'src/o.js'), ids: [] }]);
        expect(cut.handOffProblem).toBe(why);
        expect(cut.notes.at(-1)).toBe(`hand-offs credited to every test: ${why}`);
    });

    it('takes hand-offs from a file a root names in a literal import(), and from a preload root', async () => {
        const dir = await project('named-root', {
            'helper.js': 'export const go = () => new Worker("./src/w.js");',
            'pre.js':    'Bun.spawn(["bun", "src/c.js"]);',
            'src/w.js':  '',
            'src/c.js':  '',
            'a.test.js': 'test("t", async () => { (await import("./helper.js")).go(); });',
        });

        expect(sets(dir, scanOf(dir, ['src/c.js', 'src/w.js'], ['a.test.js', 'pre.js']))).toEqual({ answer: 'static', mandatory: [], named: [], handed: ['src/c.js', 'src/w.js'], reasons: [] });
    });

    describe('gives the answer, the reasons and the sets of the same project without its hand-offs', () => {
        /** The scan of `files` as written, and with every hand-off's path held in a variable (which the reader does not read): all but H must agree. */
        async function both(name: string, files: Record<string, string>, eager: string[], roots: string[]): Promise<{ withHandOffs: Record<string, unknown>, without: Record<string, unknown> }> {
            const unread = Object.fromEntries(Object.entries(files).map(([rel, content]) => [rel, content.replaceAll(/(Worker|spawnSync|spawn|fork)\((\[?)(?:process\.execPath, )?"[^"]+"/g, '$1($2p')]));
            const withDir = await project(`${name}-with`, files);
            const withoutDir = await project(`${name}-without`, unread);
            const { handed: _with, ...withHandOffs } = sets(withDir, scanOf(withDir, eager, roots));
            const { handed: none, ...without } = sets(withoutDir, scanOf(withoutDir, eager, roots));
            expect(none).toEqual([]);
            expect(_with).not.toEqual([]);
            return { withHandOffs, without };
        }

        it('the issue\'s shape, the pool shape, the reviewer\'s side-effect shape and a computed load', async () => {
            const cases: [string, Record<string, string>, string[], string[]][] = [
                ['issue', { 'src/w.js': 'postMessage(1);', 'src/c.js': 'console.log(1);', 'a.test.js': 'new Worker("./src/w.js"); Bun.spawnSync([process.execPath, "./src/c.js"]);' }, ['src/c.js', 'src/w.js'], ['a.test.js']],
                ['pool', { 'src/pool.js': 'export const s = () => new Worker("./src/w.js");', 'src/w.js': 'postMessage(1);', 'a.test.js': 'import { s } from "./src/pool.js"; s();' }, ['src/pool.js', 'src/w.js'], ['a.test.js']],
                ['side-effect', {
                    'src/00-child.js': 'globalThis.handed = true;',
                    'src/10-app.js':   'export const mode = globalThis.handed ? "flagged" : "plain";',
                    'a.test.js':       'import { mode } from "./src/10-app.js";\nBun.spawnSync([process.execPath, "./src/00-child.js"]);',
                }, ['src/00-child.js', 'src/10-app.js'], ['a.test.js']],
                ['computed', { 'src/w.js': '', 'a.test.js': 'new Worker("./src/w.js");\nimport(name);' }, ['src/w.js', 'src/z.js'], ['a.test.js']],
            ];
            for(const [name, files, eager, roots] of cases) {
                // eslint-disable-next-line no-await-in-loop -- a few small projects
                const { withHandOffs, without } = await both(name, files, eager, roots);
                expect({ name, ...withHandOffs }).toEqual({ name, ...without });
            }
        });
    });

    it('ignores a hand-off whose path cannot be looked at (a name too long): the answer and the reasons are those without it', async () => {
        const long = `./${'a'.repeat(5000)}.js`;
        const withLong = await project('too-long', { 'src/a.js': 'export const a = 1;', 'a.test.js': `import "./src/a.js";\nnew Worker("${long}"); Bun.spawn(["bun", "${long}"]); fork;` });
        const plain = await project('too-long-control', { 'src/a.js': 'export const a = 1;', 'a.test.js': 'import "./src/a.js";' });

        const scanned = sets(withLong, scanOf(withLong, ['src/a.js', 'src/z.js'], ['a.test.js']));
        expect(scanned).toEqual(sets(plain, scanOf(plain, ['src/a.js', 'src/z.js'], ['a.test.js'])));
        expect(scanned).toEqual({ answer: 'static', mandatory: ['src/a.js'], named: [], handed: [], reasons: [] });
    });

    it('names in a reason the file that loads a candidate, never one that only hands it off', async () => {
        const dir = await project('importer', {
            'src/w.js':  '',
            'lib.js':    'export const later = () => import("./src/w.js");',
            'a.test.js': 'new Worker("./src/w.js");\nimport "./lib.js";',
        });

        expect(sets(dir, scanOf(dir, ['src/w.js'], ['a.test.js']))).toEqual({
            answer:    'dynamic',
            mandatory: [],
            named:     [],
            handed:    ['src/w.js'],
            reasons:   ['project code can load src/w.js through a literal import() or require() outside the test files and preloads (from lib.js)'],
        });
    });

    it('reads fork(require.resolve(…)) in a file as Stryker instruments it', async () => {
        const runSource = 'import { fork } from "node:child_process";\nexport const go = () => fork(require.resolve("./main.js"));\n';
        const dir = await project('instrumented-resolve', { 'src/main.js': 'console.log(1);', 'src/run.js': runSource, 'a.test.js': 'import { go } from "./src/run.js";\ngo();' });
        const instrumented = await instrument({ [path.join(dir, 'src/run.js')]: runSource });
        await writeFile(path.join(dir, 'src/run.js'), instrumented.files[path.join(dir, 'src/run.js')]);

        expect(sets(dir, scanOf(dir, ['src/main.js', 'src/run.js'], ['a.test.js']))).toMatchObject({ mandatory: ['src/run.js'], handed: ['src/main.js'] });
    });

    it('does not let a hand-off cause a plain run: the scan\'s reasons are those of the rest', async () => {
        const dir = await project('reasons-apart', {
            'src/w.js':  '',
            'a.test.js': 'new Worker(someFile);\nnew Worker("./src/w.js");\nimport(name);',
        });

        expect(sets(dir, scanOf(dir, ['src/w.js', 'src/z.js'], ['a.test.js']))).toEqual({
            answer: 'dynamic', mandatory: [], named: [], handed: ['src/w.js'], reasons: ['a computed import() in a.test.js'],
        });
    });
});

describe('scanImports: which test files start each handed file', () => {
    /** Each handed file (project-relative) with the test files that start it (project-relative), or 'every' for every test; and the hand-off work's notes past the first. */
    /** Each file of H with its launchers (project-relative), `'every'` for every test alone, and `['every', …launchers]` for both. */
    const starts = (dir: string, result: ReturnType<typeof scanImports>): { files: Record<string, string[] | 'every'>, notes: readonly string[] } => ({
        files: Object.fromEntries(result.handed.map((entry) => {
            const launchers = entry.launchers?.map(file => path.relative(dir, file));
            return [path.relative(dir, entry.file), launchers === undefined ? 'every' : [...entry.every === true ? ['every'] : [], ...launchers]];
        })),
        notes: result.notes.slice(1),
    });

    it('credits a file a test file starts itself to that test file alone', async () => {
        const dir = await project('direct', {
            'src/w.js':  'postMessage(1);',
            'a.test.js': 'test("w", () => { new Worker("./src/w.js"); });',
            'b.test.js': 'test("b", () => {});',
        });

        expect(starts(dir, scanOf(dir, ['src/w.js'], ['a.test.js', 'b.test.js']))).toEqual({ files: { 'src/w.js': ['a.test.js'] }, notes: [] });
    });

    it('credits a file a helper starts to the test files that import the helper: two of three', async () => {
        const dir = await project('helper', {
            'src/cli.js': 'console.log(1);',
            'lib/run.js': 'export const run = () => Bun.spawnSync([process.execPath, "./src/cli.js"]);',
            'lib/mid.js': 'export { run } from "./run.js";',
            'a.test.js':  'import { run } from "./lib/run.js";\ntest("a", run);',
            'b.test.js':  'import { run } from "./lib/mid.js";\ntest("b", run);',
            'c.test.js':  'test("c", () => {});',
        });

        expect(starts(dir, scanOf(dir, ['src/cli.js'], ['a.test.js', 'b.test.js', 'c.test.js']))).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js'] }, notes: [] });
    });

    it('credits to every test a file started by a preload, and to every test and the test files that import it a file started by a helper that a preload imports too', async () => {
        const dir = await project('preload', {
            'src/c.js':    'console.log(1);',
            'src/w.js':    'postMessage(1);',
            'src/d.js':    'console.log(2);',
            'pre.js':      'Bun.spawn(["bun", "./src/c.js"]);',
            'setup.js':    'import "./lib/pool.js";',
            'lib/pool.js': 'export const start = () => new Worker("./src/w.js");',
            'a.test.js':   'import { start } from "./lib/pool.js";\ntest("a", start);',
            'b.test.js':   'test("b", () => { Bun.spawn(["bun", "./src/d.js"]); });',
        });

        const result = scanOf(dir, ['src/c.js', 'src/d.js', 'src/w.js'], ['a.test.js', 'b.test.js', 'pre.js', 'setup.js'], { tests: ['a.test.js', 'b.test.js'].map(rel => path.join(dir, rel)) });

        expect(starts(dir, result)).toEqual({ files: { 'src/c.js': 'every', 'src/d.js': ['b.test.js'], 'src/w.js': ['every', 'a.test.js'] }, notes: [] });
    });

    it('takes a test file that is also a preload, under another spelling of its path, for a preload', async () => {
        // sub/ exists, so that the other spelling resolves to the test file's real path.
        const dir = await project('both-roles', { 'src/w.js': '', 'sub/x.js': '', 'a.test.js': 'new Worker("./src/w.js");' });
        expect(starts(dir, scanOf(dir, ['src/w.js'], ['a.test.js'])).files).toEqual({ 'src/w.js': ['a.test.js'] });

        const result = scanOf(dir, ['src/w.js'], ['a.test.js', 'sub/../a.test.js'], { tests: [path.join(dir, 'a.test.js')], roots: [path.join(dir, 'a.test.js'), `${dir}/sub/../a.test.js`] });

        expect(starts(dir, result).files).toEqual({ 'src/w.js': 'every' });
    });

    it('credits two test files that start different entry points each with its own closure, and both with what the closures share', async () => {
        const dir = await project('overlap', {
            'src/w1.js':       'import "./shared.js";\nimport "./only-one.js";\npostMessage(1);',
            'src/w2.js':       'import "./shared.js";\nimport("./lazy.js");\nnew Worker("./src/nested.js");',
            'src/shared.js':   'export const s = 1;',
            'src/only-one.js': 'export const o = 1;',
            'src/lazy.js':     'export const l = 1;',
            'src/nested.js':   'postMessage(2);',
            'a.test.js':       'new Worker("./src/w1.js");',
            'b.test.js':       'new Worker(new URL("./src/w2.js", import.meta.url));',
        });
        const eager = ['src/lazy.js', 'src/nested.js', 'src/only-one.js', 'src/shared.js', 'src/w1.js', 'src/w2.js'];

        expect(starts(dir, scanOf(dir, eager, ['a.test.js', 'b.test.js']))).toEqual({
            files: {
                'src/lazy.js':     ['b.test.js'],
                'src/nested.js':   ['b.test.js'],
                'src/only-one.js': ['a.test.js'],
                'src/shared.js':   ['a.test.js', 'b.test.js'],
                'src/w1.js':       ['a.test.js'],
                'src/w2.js':       ['b.test.js'],
            },
            notes: [],
        });
    });

    it('credits a test file that reaches a hand-off only through a literal import() in a helper, which H\'s own walk does not read hand-offs from', async () => {
        const dir = await project('possible-site', {
            'src/w.js':  'postMessage(1);',
            'helper.js': 'export const go = () => new Worker("./src/w.js");',
            'lib.js':    'export const later = () => import("./helper.js");',
            'a.test.js': 'import "./lib.js";',
            'b.test.js': 'import { go } from "./helper.js";\ntest("b", go);',
            'c.test.js': 'test("c", () => {});',
        });

        expect(starts(dir, scanOf(dir, ['src/w.js'], ['a.test.js', 'b.test.js', 'c.test.js'])).files).toEqual({ 'src/w.js': ['a.test.js', 'b.test.js'] });
    });

    it('credits a test file that can load any file (a computed import) with every hand-off, and every test beside the known launchers when a preload can', async () => {
        const dir = await project('wildcard', {
            'src/w.js':   'postMessage(1);',
            'lib/any.js': 'export const load = name => import(name);',
            'a.test.js':  'import { load } from "./lib/any.js";\ntest("a", () => load(process.env.X));',
            'b.test.js':  'new Worker("./src/w.js");',
            'c.test.js':  'test("c", () => {});',
            'pre.js':     'import "./lib/any.js";',
        });
        const tests = ['a.test.js', 'b.test.js', 'c.test.js'];

        expect(starts(dir, scanOf(dir, ['src/w.js'], tests)).files).toEqual({ 'src/w.js': ['a.test.js', 'b.test.js'] });
        expect(starts(dir, scanOf(dir, ['src/w.js'], [...tests, 'pre.js'], { tests: tests.map(rel => path.join(dir, rel)) })).files).toEqual({ 'src/w.js': ['every', 'a.test.js', 'b.test.js'] });
    });

    it('credits a test file whose launch it cannot read with every handed file, beside the test file whose launch it reads; a command that is a bare name changes nothing', async () => {
        const dir = await project('unreadable', {
            'src/cli.js': 'console.log(1);',
            'src/w.js':   'postMessage(1);',
            'lib/run.js': 'export const run = (script) => Bun.spawnSync([process.execPath, script]);',
            'a.test.js':  'test("a", () => { let script = "./src/cli.js"; Bun.spawnSync([process.execPath, script]); });',
            'b.test.js':  'test("b", () => { Bun.spawnSync([process.execPath, "./src/cli.js"]); });',
            'c.test.js':  'test("c", () => { Bun.spawnSync(["git", "status"]); });',
            'd.test.js':  'import { run } from "./lib/run.js";\ntest("d", () => run("./src/cli.js"));',
            'e.test.js':  'test("e", () => { new Worker("./src/w.js"); });',
        });
        const tests = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'e.test.js'];

        expect(starts(dir, scanOf(dir, ['src/cli.js', 'src/w.js'], tests))).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js', 'd.test.js'], 'src/w.js': ['a.test.js', 'd.test.js', 'e.test.js'] }, notes: [] });
    });

    it('credits every test with every handed file when a preload has a launch it cannot read, beside the test files whose launch names it (the reviewer\'s wild-pre), and adds no file to H for one', async () => {
        const dir = await project('unreadable-preload', {
            'src/cli.js': 'console.log(1);',
            'pre.js':     'globalThis.out = Bun.spawnSync([process.execPath, process.env.SCRIPT]);',
            'a.test.js':  'test("a", () => { Bun.spawnSync([process.execPath, "./src/cli.js"]); });',
            'b.test.js':  'test("b", () => {});',
        });
        const tests = ['a.test.js', 'b.test.js'];

        expect(starts(dir, scanOf(dir, ['src/cli.js'], [...tests, 'pre.js'], { tests: tests.map(rel => path.join(dir, rel)) }))).toEqual({ files: { 'src/cli.js': ['every', 'a.test.js'] }, notes: [] });
        expect(starts(dir, scanOf(dir, ['src/cli.js'], tests))).toEqual({ files: { 'src/cli.js': ['a.test.js'] }, notes: [] });
        // Unreadable launches alone hand nothing off.
        expect(scanOf(dir, ['src/cli.js'], ['b.test.js', 'pre.js'], { tests: [path.join(dir, 'b.test.js')] }).handed).toEqual([]);
    });

    it('takes a launch it cannot read in a file of bun.ignoreUnreadableLaunches for one that starts nothing, while a launch it reads there still counts, and a file not listed is as before (issue #12)', async () => {
        const dir = await project('ignored-launches', {
            'src/cli.js':  'console.log(1);',
            'src/w.js':    'postMessage(1);',
            // A preload helper that runs whatever argv its caller names, which no test calls.
            'pre.js':      'globalThis.start = argv => Bun.spawnSync(argv);',
            // A helper with a launch it cannot read and one it reads.
            'lib/run.js':  'export const run = argv => Bun.spawnSync(argv);\nexport const help = () => Bun.spawnSync([process.execPath, "./src/cli.js", "--help"]);',
            // A helper whose launch names no file that exists, which is as unreadable.
            'lib/gone.js': 'export const gone = () => Bun.spawnSync([process.execPath, "./src/missing.js"]);',
            'a.test.js':   'test("a", () => { Bun.spawnSync([process.execPath, "./src/cli.js"]); });',
            'b.test.js':   'import { help } from "./lib/run.js";\ntest("b", () => help());',
            'c.test.js':   'import { gone } from "./lib/gone.js";\ntest("c", () => gone());',
            'd.test.js':   'test("d", () => { new Worker("./src/w.js"); });',
        });
        const tests = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'];
        const scanListing = (listed: string[] | undefined): ReturnType<typeof starts> => starts(dir, scanOf(dir, ['src/cli.js', 'src/w.js'], [...tests, 'pre.js'], {
            tests: tests.map(rel => path.join(dir, rel)),
            ...listed === undefined ? {} : { ignoredFiles: listed.map(rel => path.join(dir, rel)) },
        }));

        // Not set: the preload's launch makes both files every test's, and the test files that reach lib/run.js or lib/gone.js start both.
        expect(scanListing(undefined)).toEqual({ files: { 'src/cli.js': ['every', 'a.test.js', 'b.test.js', 'c.test.js'], 'src/w.js': ['every', 'b.test.js', 'c.test.js', 'd.test.js'] }, notes: [] });
        expect(scanListing([])).toEqual(scanListing(undefined));
        // The preload listed: no file is every test's any more.
        expect(scanListing(['pre.js'])).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js', 'c.test.js'], 'src/w.js': ['b.test.js', 'c.test.js', 'd.test.js'] }, notes: [] });
        // All three listed: each file is credited only to the test files whose launches name it; lib/run.js's help() still counts.
        expect(scanListing(['pre.js', 'lib/run.js', 'lib/gone.js'])).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js'], 'src/w.js': ['d.test.js'] }, notes: [] });
        // A wrong entry: listing a helper whose launch does start a file of H drops the test files that call it.
        const wrong = await project('ignored-launches-wrong', {
            'src/cli.js': 'console.log(1);',
            'lib/run.js': 'export const run = script => Bun.spawnSync([process.execPath, script]);',
            'a.test.js':  'import { run } from "./lib/run.js";\ntest("a", () => run("./src/cli.js"));',
            'b.test.js':  'test("b", () => { Bun.spawnSync([process.execPath, "./src/cli.js"]); });',
        });
        expect(starts(wrong, scanOf(wrong, ['src/cli.js'], ['a.test.js', 'b.test.js']))).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js'] }, notes: [] });
        expect(starts(wrong, scanOf(wrong, ['src/cli.js'], ['a.test.js', 'b.test.js'], { ignoredFiles: [path.join(wrong, 'lib/run.js')] }))).toEqual({ files: { 'src/cli.js': ['b.test.js'] }, notes: [] });
    });

    it('takes a launch whose script names no file that exists for an unreadable one, whose test file starts every handed file (the reviewer\'s task and node-ext)', async () => {
        const dir = await project('missing-script', {
            'src/cli.js': 'console.log(1);',
            'a.test.js':  'test("a", () => { Bun.spawnSync([process.execPath, "./src/missing.js"]); });',
            'b.test.js':  'test("b", () => { Bun.spawnSync([process.execPath, "./src/cli.js"]); });',
            'c.test.js':  'test("c", () => { Bun.spawnSync(["node", "./src/cli"]); });',
            'd.test.js':  'test("d", () => { new Worker(new URL("./gone.js", import.meta.url)); });',
            'e.test.js':  'test("e", () => { Bun.spawnSync(["node", "./src/cli.ts"]); });',
            'f.test.js':  'test("f", () => { Bun.spawnSync([process.execPath, "./node_modules/pkg/cli.js"]); });',
            'g.test.js':  'test("g", () => {});',
        });
        await mkdir(path.join(dir, 'node_modules/pkg'), { recursive: true });
        await writeFile(path.join(dir, 'node_modules/pkg/cli.js'), 'console.log(1);');
        const tests = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'e.test.js', 'f.test.js', 'g.test.js'];

        // f.test.js starts package code that exists: no file of the project, no unreadable launch.
        expect(starts(dir, scanOf(dir, ['src/cli.js'], tests))).toEqual({ files: { 'src/cli.js': ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'e.test.js'] }, notes: [] });
    });

    it('credits the test files that start a handed entry point with a launch it cannot read with every handed file (the reviewer\'s nested)', async () => {
        const dir = await project('nested-unreadable', {
            'src/lib.js':   'export const v = 1;',
            'src/other.js': 'postMessage(1);',
            'cli.js':       'import "./src/lib.js";',
            'driver.js':    'const name = process.argv[2] ?? "./cli.js";\nBun.spawnSync([process.execPath, name]);',
            'a.test.js':    'test("a", () => { Bun.spawnSync([process.execPath, "./driver.js"]); });',
            'b.test.js':    'test("b", () => { Bun.spawnSync([process.execPath, "./cli.js"]); });',
            'c.test.js':    'test("c", () => { new Worker("./src/other.js"); });',
            'd.test.js':    'test("d", () => {});',
        });
        const tests = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js'];

        expect(starts(dir, scanOf(dir, ['src/lib.js', 'src/other.js'], tests))).toEqual({ files: { 'src/lib.js': ['a.test.js', 'b.test.js'], 'src/other.js': ['a.test.js', 'c.test.js'] }, notes: [] });
    });

    it('follows a literal require() or import() through an unmutated file of the handed closure, as a static import (the reviewer\'s cjs and lazybridge)', async () => {
        const dir = await project('bridge', {
            'src/lib.js':   'export const v = 1;',
            'src/other.js': 'export const o = 1;',
            'cli.js':       'import "./src/lib.js";',
            'more.js':      'import "./src/other.js";',
            'entry.cjs':    'require("./cli.js");',
            'entry.js':     'await import("./more.js");',
            'a.test.js':    'test("a", () => { Bun.spawnSync([process.execPath, "./entry.cjs"]); });',
            'b.test.js':    'test("b", () => { Bun.spawnSync([process.execPath, "./entry.js"]); });',
        });

        expect(starts(dir, scanOf(dir, ['src/lib.js', 'src/other.js'], ['a.test.js', 'b.test.js']))).toEqual({ files: { 'src/lib.js': ['a.test.js'], 'src/other.js': ['b.test.js'] }, notes: [] });
    });

    it('follows the requires of a handed CommonJS entry point with a main guard, so the test that runs it is credited beside a weaker one (the reviewer\'s guard-mixed-weak)', async () => {
        const dir = await project('main-guard', {
            'src/lib.cjs':    'exports.value = () => "good";',
            'entry.cjs':      'const { value } = require("./src/lib.cjs"); if (require.main === module) console.log(value());',
            'direct.cjs':     'console.log(require("./src/lib.cjs").value());',
            'strong.test.js': 'test("strong", () => { Bun.spawnSync(["node", "./entry.cjs"]); });',
            'weak.test.js':   'test("smoke", () => { Bun.spawnSync([process.execPath, "./direct.cjs"]); });',
        });

        expect(starts(dir, scanOf(dir, ['src/lib.cjs'], ['strong.test.js', 'weak.test.js']))).toEqual({ files: { 'src/lib.cjs': ['strong.test.js', 'weak.test.js'] }, notes: [] });
        // The strong test alone.
        expect(starts(dir, scanOf(dir, ['src/lib.cjs'], ['strong.test.js']))).toEqual({ files: { 'src/lib.cjs': ['strong.test.js'] }, notes: [] });
    });

    it('follows the literal requires of a handed file whose require is not the plain one, and credits whoever starts it with every file of H (the reviewer\'s mixed-require and mixed-weak)', async () => {
        const dir = await project('unproven-require', {
            'src/lib.cjs':    'exports.value = () => "good";',
            'src/other.js':   'postMessage(1);',
            'entry.cjs':      'const { value } = require("./src/lib.cjs"); require(process.argv[2]); console.log(value());',
            'direct.cjs':     'console.log(require("./src/lib.cjs").value());',
            'strong.test.js': 'test("strong", () => { Bun.spawnSync([process.execPath, "./entry.cjs", "./option.cjs"]); });',
            'weak.test.js':   'test("smoke", () => { Bun.spawnSync([process.execPath, "./direct.cjs"]); });',
            'other.test.js':  'test("o", () => { new Worker("./src/other.js"); });',
            'none.test.js':   'test("n", () => {});',
        });
        const tests = ['strong.test.js', 'weak.test.js', 'other.test.js', 'none.test.js'];

        expect(starts(dir, scanOf(dir, ['src/lib.cjs', 'src/other.js'], tests))).toEqual({
            files: { 'src/lib.cjs': ['strong.test.js', 'weak.test.js'], 'src/other.js': ['strong.test.js', 'other.test.js'] },
            notes: [],
        });
        // Alone, the entry point's literal require still puts the library in H.
        expect(starts(dir, scanOf(dir, ['src/lib.cjs'], ['strong.test.js']))).toEqual({ files: { 'src/lib.cjs': ['strong.test.js'] }, notes: [] });
    });

    it('credits whoever starts a handed file with something else unknown (a computed import) with every file of H', async () => {
        const dir = await project('unknown-in-closure', {
            'src/lib.js':   'export const v = 1;',
            'src/other.js': 'postMessage(1);',
            'cli.js':       'import "./src/lib.js";\nawait import(process.argv[2]);',
            'a.test.js':    'test("a", () => { Bun.spawnSync([process.execPath, "./cli.js"]); });',
            'b.test.js':    'test("b", () => { new Worker("./src/other.js"); });',
        });

        expect(starts(dir, scanOf(dir, ['src/lib.js', 'src/other.js'], ['a.test.js', 'b.test.js']))).toEqual({ files: { 'src/lib.js': ['a.test.js'], 'src/other.js': ['a.test.js', 'b.test.js'] }, notes: [] });
    });

    it('finds the launchers of a file H reaches only through the literal require of a test file whose require is not the plain one, and keeps every other file\'s (the reviewer\'s unproven)', async () => {
        const dir = await project('unproven-test', {
            'package.json': '{}',
            'one.test.cjs': 'const { test } = require("bun:test");\ntest("first", () => { Bun.spawnSync([process.execPath, "./src/one.cjs"]); });',
            'two.test.cjs': 'const { test, beforeEach } = require("bun:test");\nbeforeEach(() => { delete require.cache[require.resolve("./launcher.cjs")]; });\n'
              + 'test("second", () => { require("./launcher.cjs").run(); });',
            'launcher.cjs': 'exports.run = () => Bun.spawnSync([process.execPath, "./src/two.cjs"]);',
            'src/one.cjs':  'console.log("first");',
            'src/two.cjs':  'console.log("second");',
        });

        // two.test.cjs has something unknown (require.cache), so it may load any file, and start src/one.cjs too.
        expect(starts(dir, scanOf(dir, ['src/one.cjs', 'src/two.cjs'], ['one.test.cjs', 'two.test.cjs']))).toEqual({
            files: { 'src/one.cjs': ['one.test.cjs', 'two.test.cjs'], 'src/two.cjs': ['two.test.cjs'] },
            notes: [],
        });
    });

    it('prints a file of H with no credit, or a credit with no launcher, for every test, and one with launchers in ascending order', () => {
        expect(printedCredit('/p/w.js', ['1'], undefined)).toEqual({ file: '/p/w.js', ids: ['1'] });
        expect(printedCredit('/p/w.js', ['1'], { every: true, launchers: new Set() })).toEqual({ file: '/p/w.js', ids: ['1'] });
        expect(printedCredit('/p/w.js', ['1'], { every: false, launchers: new Set([3, 1]) })).toEqual({ file: '/p/w.js', ids: ['1'], launchers: [1, 3] });
        expect(printedCredit('/p/w.js', ['1'], { every: true, launchers: new Set([2]) })).toEqual({ file: '/p/w.js', ids: ['1'], launchers: [2], every: true });
    });

    it('credits a worker\'s preload files, which it does not read, to whoever starts the worker, beside the file\'s own launchers (the reviewer\'s worker-preload-two)', async () => {
        const dir = await project('worker-preload', {
            'worker.js':       'postMessage(globalThis.banner);',
            'src/setup.js':    'globalThis.banner = "ready";',
            'smoke.test.js':   'test("smoke", () => { Bun.spawnSync([process.execPath, "./src/setup.js"]); });',
            'preload.test.js': 'test("setup", () => { new Worker("./worker.js", { preload: ["./src/setup.js"] }); });',
            'other.test.js':   'test("other", () => {});',
        });

        expect(starts(dir, scanOf(dir, ['src/setup.js'], ['smoke.test.js', 'preload.test.js', 'other.test.js']))).toEqual({ files: { 'src/setup.js': ['smoke.test.js', 'preload.test.js'] }, notes: [] });
    });

    it('resolves a bare word in bun\'s script slot as a file when the nearest package.json has no script of that name, and takes it for unreadable when it has one; node\'s as its main entry (the reviewer\'s bare-bun and node-bare)', async () => {
        const dir = await project('bare-word', {
            'package.json':     '{ "scripts": { "verify": "bun test" } }',
            'cli.js':           'import "./src/lib.js";',
            'verify.js':        'import "./src/lib.js";',
            'sub/package.json': '{}',
            'sub/verify.js':    'import "../src/other.js";',
            'src/lib.js':       'export const v = 1;',
            'src/other.js':     'export const o = 1;',
            'a.test.js':        'const ENTRY = "cli";\ntest("a", () => { Bun.spawnSync([process.execPath, ENTRY]); });',
            'b.test.js':        'test("b", () => { Bun.spawnSync(["node", "cli"]); });',
            'c.test.js':        'test("c", () => { Bun.spawnSync([process.execPath, "run", "verify"], { cwd: "sub" }); });',
            'd.test.js':        'test("d", () => { Bun.spawnSync([process.execPath, "verify"]); });',
            'e.test.js':        'test("e", () => {});',
        });
        const tests = ['a.test.js', 'b.test.js', 'c.test.js', 'd.test.js', 'e.test.js'];

        // d.test.js runs the project's script named verify, which the scan does not read: it starts every file of H.
        expect(starts(dir, scanOf(dir, ['src/lib.js', 'src/other.js'], tests))).toEqual({
            files: { 'src/lib.js': ['a.test.js', 'b.test.js', 'd.test.js'], 'src/other.js': ['c.test.js', 'd.test.js'] },
            notes: [],
        });
    });

    it('reads a script held in a const of the test file, as the common spelling writes it, and credits that test file', async () => {
        const dir = await project('const-script', {
            'src/cli.ts': 'console.log(1);',
            'src/w.ts':   'postMessage(1);',
            'a.test.js':  'import path from "node:path";\nconst CLI = path.join(import.meta.dir, "src/cli.ts");\ntest("a", () => { Bun.spawnSync([process.execPath, CLI]); });',
            'b.test.js':  'const W = new URL("./src/w.ts", import.meta.url);\ntest("b", () => { new Worker(W); });',
            'c.test.js':  'test("c", () => {});',
        });

        expect(starts(dir, scanOf(dir, ['src/cli.ts', 'src/w.ts'], ['a.test.js', 'b.test.js', 'c.test.js']))).toEqual({ files: { 'src/cli.ts': ['a.test.js'], 'src/w.ts': ['b.test.js'] }, notes: [] });
    });

    it('credits every file to every test, with a note, when the tsconfig cannot be used: the scan cannot then trust what it resolves', async () => {
        const dir = await project('bad-tsconfig', { 'tsconfig.json': '{', 'src/w.js': '', 'a.test.js': 'new Worker("./src/w.js");' });

        const result = scanOf(dir, ['src/w.js'], ['a.test.js'], { tsconfig: path.join(dir, 'tsconfig.json') });

        expect(starts(dir, result)).toEqual({ files: { 'src/w.js': 'every' }, notes: [`hand-offs credited to every test: the tsconfig ${path.join(dir, 'tsconfig.json')} is not usable`] });
    });

    it('credits every file to every test, with a note, when the attribution runs out of time; H and the answer stay', async () => {
        // A test file names many modules in a literal import() of a helper: the answer (full, by bun.alwaysImport) never reads them, the attribution must.
        const modules = Object.fromEntries(Array.from({ length: 100 }, (_, index) => [`lib/m${index}.js`, `export const v = ${index};`]));
        const dir = await project('attribution-time', {
            ...modules,
            'lib/lazy.js': ['export const later = () => [', Object.keys(modules).map(file => `import("./${path.basename(file)}")`).join(', '), '];'].join(''),
            'src/w.js':    '',
            'a.test.js':   'import "./lib/lazy.js";\nnew Worker("./src/w.js");',
        });
        // Each look at the clock costs a millisecond, and the scan looks once a file: finding what the modules
        // hand off takes about 100 ms and is within the budget, the attribution's own walk over them is not.
        let now = 0;
        const clock = spyOn(performance, 'now').mockImplementation(() => {
            now += 1;
            return now;
        });
        try {
            const result = scanOf(dir, ['src/w.js'], ['a.test.js'], { always: [path.join(dir, 'src/w.js')], handOffBudget: { wallMs: 150, files: 1000, ids: 1000 } });

            expect(result.answer).toBe('full');
            expect(starts(dir, result)).toEqual({ files: { 'src/w.js': 'every' }, notes: ['hand-offs credited to every test: reading them took more than 150 ms'] });
        } finally {
            clock.mockRestore();
        }
    });

    it('reads no H, as before, when the hand-off work runs past its budget', async () => {
        const dir = await project('no-time', { 'src/w.js': '', 'a.test.js': 'new Worker("./src/w.js");' });

        const result = scanOf(dir, ['src/w.js'], ['a.test.js'], { handOffBudget: { wallMs: 0, files: 10, ids: 10 } });

        expect(result.handed).toEqual([]);
        expect(result.notes).toEqual(['hand-offs not read: reading them took more than 0 ms']);
    });
});

describe('scanImports: the mutant ids of the handed files, and the hand-off work\'s own budget', () => {
    /** Everything but H and the notes, which the hand-off work alone may change; and the elapsed time, which varies. */
    const primary = (result: ReturnType<typeof scanImports>): unknown => {
        const { handed: _handed, handOffProblem: _problem, notes: _notes, elapsedMs: _elapsed, ...rest } = result;
        return rest;
    };
    const ENTRY_FILES = Object.fromEntries(Array.from({ length: 5 }, (_, index) => [`lib/m${index}.js`, `export const v${index} = ${index};`]));
    /** A project whose tested file has a never-called hand-off (or none) to an entry point outside mutate whose static imports reach src/w.js, instrumented. */
    async function handingProject(name: string, withHandOff: boolean): Promise<{ dir: string, ids: string[] }> {
        const handOff = withHandOff ? 'export function neverCalled() { return new Worker("./lib/entry.js"); }\n' : '';
        const dir = await project(name, {
            ...ENTRY_FILES,
            'lib/entry.js': [...Object.keys(ENTRY_FILES).map(file => `import "./${path.basename(file)}";`), 'import "../src/w.js";'].join('\n'),
            'src/a.js':     `export const a = 1;\n${handOff}`,
            'src/z.js':     'export const z = 2;',
            'a.test.js':    'import { a } from "./src/a.js";\ntest("a", () => a);',
        });
        const worker = path.join(dir, 'src/w.js');
        const instrumented = await instrument({ [worker]: 'export const w = "w";\nexport const f = (n) => n > 1 ? "big" : "small";\n' });
        await writeFile(worker, instrumented.files[worker]);
        return { dir, ids: instrumented.mutants.map(mutant => mutant.id) };
    }
    const EAGER = ['src/a.js', 'src/w.js', 'src/z.js'];

    it('reports each handed file with the ids of the mutants the instrumenter placed in it, read from its code', async () => {
        const { dir, ids } = await handingProject('ids', true);

        const result = scanOf(dir, EAGER, ['a.test.js']);

        expect(ids.length).toBeGreaterThan(3);
        // In the order of their first call in the code (the switches of a conditional are nested last id first).
        const byNumber = (a: string, b: string): number => Number(a) - Number(b);
        expect(result.handed.map(entry => ({ ...entry, ids: entry.ids.toSorted(byNumber) }))).toEqual([{ file: path.join(dir, 'src/w.js'), ids: ids.toSorted(byNumber), launchers: [path.join(dir, 'a.test.js')] }]);
        expect(result.notes).toEqual([expect.stringMatching(/^hand-offs read in \d+ ms over 7 files$/) as unknown as string]);
    });

    it('reports a handed file whose code is not instrumented with no id', async () => {
        const { dir } = await handingProject('no-ids', true);
        await writeFile(path.join(dir, 'src/w.js'), '// stryMutAct_9fa48("1")\nexport const w = "stryCov_9fa48(\\"2\\")";');

        expect(scanOf(dir, EAGER, ['a.test.js']).handed).toEqual([{ file: path.join(dir, 'src/w.js'), ids: [], launchers: [path.join(dir, 'a.test.js')] }]);
    });

    it('gives the answer, sets, reasons and file count of the same project without the hand-off, whatever happens to the hand-off work', async () => {
        const { dir: plain } = await handingProject('budget-plain', false);
        const { dir } = await handingProject('budget', true);
        const without = primary(scanOf(plain, EAGER, ['a.test.js']));
        expect(without).toMatchObject({ answer: 'static', mandatory: [path.join(plain, 'src/a.js')], scannedFiles: 2 });
        const relative = (value: unknown, from: string): unknown => JSON.parse(JSON.stringify(value).replaceAll(from, '<dir>'));
        const budgets = {
            ample:         { wallMs: 60_000, files: 100, ids: 100 },
            'no time':     { wallMs: 0, files: 100, ids: 100 },
            'few files':   { wallMs: 60_000, files: 3, ids: 100 },
            'seven files': { wallMs: 60_000, files: 7, ids: 100 },
            'few ids':     { wallMs: 60_000, files: 100, ids: 2 },
        };
        const notes: Record<string, unknown> = {};
        for(const [name, handOffBudget] of Object.entries(budgets)) {
            const result = scanOf(dir, EAGER, ['a.test.js'], { handOffBudget });
            // The walk over the entry point's closure (seven files) is not in the answer's count.
            expect({ name, primary: relative(primary(result), dir) }).toEqual({ name, primary: relative(without, plain) });
            notes[name] = { handed: result.handed.length, notes: result.notes };
            // The runner is told why there is no H, and nothing when it was read.
            expect(result.handOffProblem).toBe(result.handed.length > 0 ? undefined : result.notes[0].replace('hand-offs not read: ', ''));
        }
        expect(notes).toEqual({
            ample:         { handed: 1, notes: [expect.stringMatching(/^hand-offs read in \d+ ms over 7 files$/)] },
            'no time':     { handed: 0, notes: ['hand-offs not read: reading them took more than 0 ms'] },
            'few files':   { handed: 0, notes: ['hand-offs not read: the walk over their closure reached more than 3 files'] },
            'seven files': { handed: 1, notes: [expect.stringMatching(/^hand-offs read in \d+ ms over 7 files$/)] },
            'few ids':     { handed: 0, notes: ['hand-offs not read: their files hold more than 2 mutant ids'] },
        });
    });

    // Root may read a file of any mode.
    it.skipIf(process.getuid?.() === 0)('discards H when the ids of a handed file cannot be read, and keeps the answer', async () => {
        const { dir } = await handingProject('unreadable', true);
        // It still resolves, as a file nobody may read.
        await chmod(path.join(dir, 'src/w.js'), 0o000);

        const result = scanOf(dir, EAGER, ['a.test.js']);
        await chmod(path.join(dir, 'src/w.js'), 0o600);

        expect(result.handed).toEqual([]);
        expect(result.notes).toEqual([expect.stringMatching(/^hand-offs not read: cannot read the mutant ids of src\/w\.js \(.+\)$/) as unknown as string]);
        expect(result.answer).toBe('static');
    });

    describe('hand-offs in the files the answer reads', () => {
        const rootsProject = (name: string): Promise<string> => project(name, {
            'src/w.js':  'export const w = 1;',
            'src/v.js':  'export const v = 1;',
            'a.test.js': 'import "./b.js";\nnew Worker("./src/w.js");',
            'b.js':      'new Worker("./src/v.js");',
        });
        /** The scan of `dir` on a clock that each look moves on by `whileAnswering` ms until the answer is settled, and by `after` ms from then on. */
        const scanOnClock = (dir: string, wallMs: number, whileAnswering: number, after: number): ReturnType<typeof scanInTwoParts> => {
            let now = 0;
            let step = whileAnswering;
            const clock = spyOn(performance, 'now').mockImplementation(() => {
                now += step;
                return now;
            });
            try {
                return scanInTwoParts(inputOf(dir, ['src/v.js', 'src/w.js'], ['a.test.js'], { handOffBudget: { ...AMPLE_BUDGET, wallMs } }), () => {
                    step = after;
                });
            } finally {
                clock.mockRestore();
            }
        };

        it('counts the time of reading them against the budget, though none passes after the answer', async () => {
            const dir = await rootsProject('budget-roots');

            expect(scanOnClock(dir, 1000, 10, 0).handed).toHaveLength(2);
            expect(scanOnClock(dir, 5, 10, 0)).toMatchObject({ handed: [], notes: ['hand-offs not read: reading them took more than 5 ms'] });
        });

        it('leaves the walk after the answer only what remains of the budget', async () => {
            const dir = await rootsProject('budget-rest');

            // Two files read and two paths resolved: 400 ms of the 1000 while answering. The walk's fourth look at the
            // clock comes 800 ms after its start: within the whole budget, past what remains of it.
            expect(scanOnClock(dir, 1000, 0, 200).handed).toHaveLength(2);
            expect(scanOnClock(dir, 1000, 100, 200)).toMatchObject({ handed: [], notes: ['hand-offs not read: reading them took more than 1000 ms'] });
        });

        it('reads no more of them once the budget has run out, and gives the same answer', async () => {
            const dir = await rootsProject('budget-stop');
            const input = inputOf(dir, ['src/v.js', 'src/w.js'], ['a.test.js']);
            // A hand-off that is read has its path resolved.
            const resolve = spyOn(path, 'resolve');
            const scripts = new Set(['./src/v.js', './src/w.js']);
            const resolved = (): string[] => resolve.mock.calls.flatMap(args => args.filter(arg => scripts.has(arg))).toSorted((a, b) => a.localeCompare(b));
            try {
                const ample = scanImports(input);
                expect(resolved()).toEqual(['./src/v.js', './src/w.js']);

                resolve.mockClear();
                const starved = scanImports({ ...input, handOffBudget: { ...AMPLE_BUDGET, wallMs: 0 } });
                expect(resolved()).toEqual([]);

                expect(ample.handed.map(entry => path.relative(dir, entry.file))).toEqual(['src/v.js', 'src/w.js']);
                expect(primary(starved)).toEqual(primary(ample));
            } finally {
                resolve.mockRestore();
            }
        });
    });
});
