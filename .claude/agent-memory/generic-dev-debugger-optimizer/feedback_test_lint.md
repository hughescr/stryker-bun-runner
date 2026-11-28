---
name: Test-specific lint rule overrides and patterns
description: Rules relaxed for tests in oxlint.config.ts, and the disable-comment patterns this project's tests use
type: feedback
---

The `tests/**/*.ts` override in `oxlint.config.ts` relaxes these rules for tests:

- `typescript/no-confusing-void-expression: off` and `typescript/await-thenable: off` — `await expect(...).rejects.toThrow()` returns void in bun-types but must be awaited; this is idiomatic in Bun/Jest
- `n-js/no-unsupported-features/es-builtins: ['error', { ignores: ['Object.hasOwn'] }]` — tests run in Bun, so Object.hasOwn is safe; only production source needs the `engines.node` check
- `no-console: ['warn', { allow: ['warn', 'error'] }]`
- `jest-js/expect-expect` knows the helpers that assert inside (`expectKept`, `expectUnchanged`, `expectNone`, `expectUnreadable`); a new helper of that kind goes in its `assertFunctionNames`

**Why:** These are false positives or legitimate test patterns that don't apply to production code.

**How to apply:** When lint fires on a test for one of these patterns, check the override first rather than adding per-line disable comments.

A disable comment for a rule Oxlint runs as a JS plugin must name its alias: `eslint-core/require-atomic-updates`, `n-js/no-unsupported-features/node-builtins`, `unicorn-js/no-for-loop`, `jest-js/...`.

For `no-await-in-loop` in timer-advance loops (fake timer tests), add `// eslint-disable-next-line no-await-in-loop -- deliberate sequential microtask flush for fake-timer test` before the `await` line.

For `eslint-core/require-atomic-updates` on mock object property assignments after await, add `// eslint-disable-next-line eslint-core/require-atomic-updates -- mockX is a test mock; no concurrent access`.

The ast-grep test rules (`bun run check:ast-grep`) ban real timers, `setImmediate`, `Bun.sleep` and `await import()` in tests. A mock that plays a delay uses `fakeTimeout()` from `tests/helpers/fake-clock.ts` (it throws unless fake timers are on); a macrotask yield uses `nextMacrotask()`. A genuine exception gets `// ast-grep-ignore: <rule> -- <why>` directly above the line (or at its end).
