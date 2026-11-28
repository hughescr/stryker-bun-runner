---
name: Lint config quirks for this project
description: How the Oxlint + ast-grep + package.json ESLint setup behaves, and the traps in it
type: feedback
---

`bun run lint` is Oxlint (`oxlint.config.ts`, extending `@hughescr/oxlint-config-default` and its `bunTest`), then ESLint on `package.json` only (`eslint.package-json.config.mjs`), then `bun run check:ast-grep` (`sgconfig.yml`: the shared package's `ast-grep/` rules plus this repo's `.ast-grep/`). It fails on warnings too (`--deny-warnings`, and ast-grep's `--error=unused-suppression`).

- Run Oxlint with `node node_modules/oxlint/bin/oxlint`, never with Bun: Bun truncates its large piped output. One file: `node node_modules/oxlint/bin/oxlint --format unix <files>`.
- Oxlint does not inherit `settings` (or root `env`/`ignorePatterns`) through `extends`; `oxlint.config.ts` spreads `root` and merges `root.settings` with `bunTest.settings` itself.
- Rules of ESLint plugins Oxlint runs as JS plugins have aliases (`n-js/`, `jest-js/`, `unicorn-js/`, `import-x-js/`, `eslint-core/`); a disable comment must name the alias, or it is reported unused and does not suppress.
- No `/* eslint-enable */` and no block disable after code: ast-grep's directive rules reject both. Use `eslint-disable-next-line` (with a `-- reason`), or a whole-file disable before all code.
- An `ast-grep-ignore` comment works only directly above its line or at the end of it; it cannot share the line above with an `eslint-disable-next-line`. Where a `// Stryker disable next-line` sits above a line, put the ast-grep-ignore after it.
- Do not run `oxlint --fix` blindly: it has added `await` without `async`, and would rewrite the deliberate indexed loops in `tests/leak-guard.ts`.

**Why:** Each of these has cost a lint run that looked clean but was not, or a fix that broke code.

**How to apply:** Check this list when a disable comment seems to do nothing or a lint result looks wrong.
