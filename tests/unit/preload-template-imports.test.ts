/**
 * The coverage-preload template (src/templates/coverage-preload.ts) imports only
 * the preload logic, through the `__PRELOAD_LOGIC_PATH__` placeholder the
 * generator fills in, and built-ins. The template runs live inside every `bun
 * test` child; a value import of any other local file (a runner file such as
 * src/utils/test-name.ts, say) would run that file live there too, and a
 * mutated one would record its own mutants as covered by whatever test is
 * running. Oxlint does not lint the template (it is outside tsconfig.json), and
 * scripts/build-preload.ts only sees what bundling leaves, so this test is the
 * check.
 *
 * The specifiers come from the TypeScript AST, so a comment or a string that
 * merely mentions a module does not count.
 */

import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import ts from 'typescript';

const TEMPLATE = path.join(import.meta.dir, '..', '..', 'src', 'templates', 'coverage-preload.ts');

/** One import, export-from, require or dynamic import in a source file. */
interface ModuleReference {
    /** The module specifier, or the source text of the argument when it is not a string literal. */
    specifier: string
    /** Whether `specifier` is a string literal (otherwise the module is computed at run time). */
    literal:   boolean
    /** Whether only types come from it (`import type`, `export type ... from`), so nothing loads at run time. */
    typeOnly:  boolean
    /** 1-based line of the reference, for the failure message. */
    line:      number
}

/** Every module reference in `source`, in source order. */
function moduleReferences(source: ts.SourceFile): ModuleReference[] {
    const found: ModuleReference[] = [];
    const record = (node: ts.Node, specifier: ts.Expression | undefined, typeOnly: boolean): void => {
        if(specifier === undefined) {
            return;
        }
        const literal = ts.isStringLiteralLike(specifier);
        found.push({
            specifier: literal ? specifier.text : specifier.getText(source),
            literal,
            typeOnly,
            line:      source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1,
        });
    };
    const visit = (node: ts.Node): void => {
        if(ts.isImportDeclaration(node)) {
            record(node, node.moduleSpecifier, node.importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword);
        } else if(ts.isExportDeclaration(node)) {
            record(node, node.moduleSpecifier, node.isTypeOnly);
        } else if(ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
            record(node, node.moduleReference.expression, node.isTypeOnly);
        } else if(ts.isCallExpression(node) && isModuleLoad(node.expression)) {
            record(node, node.arguments[0], false);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return found;
}

/** Whether a call of `callee` loads a module: `import(...)`, `require(...)`, or `import.meta.require(...)` / `module.require(...)`. */
function isModuleLoad(callee: ts.Expression): boolean {
    return callee.kind === ts.SyntaxKind.ImportKeyword
      || (ts.isIdentifier(callee) && callee.text === 'require')
      || (ts.isPropertyAccessExpression(callee) && callee.name.text === 'require');
}

/** Whether `reference` loads nothing that could be a mutated file: the placeholder, a `node:`/`bun:` built-in, or types only. */
function isAllowed(reference: ModuleReference): boolean {
    return reference.typeOnly
      || (reference.literal && (reference.specifier === '__PRELOAD_LOGIC_PATH__' || /^(?:node|bun):/.test(reference.specifier)));
}

/** `reference` as it appears in a failure message. */
function describeReference(reference: ModuleReference): string {
    return `line ${reference.line}: ${reference.literal ? `'${reference.specifier}'` : `import(${reference.specifier})`}`;
}

describe('src/templates/coverage-preload.ts', () => {
    it('imports only the preload logic placeholder, built-ins and types', async () => {
        const text = await Bun.file(TEMPLATE).text();
        const source = ts.createSourceFile(TEMPLATE, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
        const references = moduleReferences(source);
        // The one computed import: the dry run's eager imports of the plan's files, which the
        // runner chooses on purpose (a mutated file imported for its coverage, not by accident).
        const eagerImport = (reference: ModuleReference): boolean => !reference.literal && reference.specifier === 'modPath';

        expect(references.filter(reference => reference.literal && reference.specifier === '__PRELOAD_LOGIC_PATH__')).toHaveLength(1);
        expect(references.filter(reference => eagerImport(reference))).toHaveLength(1);
        expect(references.filter(reference => !isAllowed(reference) && !eagerImport(reference)).map(reference => describeReference(reference))).toEqual([]);
    });
});
