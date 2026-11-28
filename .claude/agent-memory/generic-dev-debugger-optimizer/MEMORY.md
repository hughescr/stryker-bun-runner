# Debugger-Optimizer Memory

- [Catch Block Lint Patterns](feedback_catch_patterns.md) — bare `catch {}` breaks multiple lint rules; always log with `catch (error) { logger.debug(...) }`

- [Lint Config Quirks](feedback_lint_config.md) — Oxlint under Node, settings not inherited, JS-plugin rule aliases in disable comments, ast-grep-ignore placement
- [Test Lint Patterns](feedback_test_lint.md) — Test-specific lint relaxations (void-expression, await-thenable, Object.hasOwn), alias names in disables, fakeTimeout/nextMacrotask for the timer bans
- [Unicorn/Numeric Rule](feedback_numeric_separators.md) — minimumDigits: 5 means <5 digits must NOT have separators
- [no-unnecessary-condition Fix Pattern](feedback_lint_no_unnecessary_condition.md) — Widen TypeScript types instead of removing defensive null checks when lint flags them
- [dryRun Registry File Leak](feedback_test_file_leak.md) — dryRun() writes real files; unit tests must mock fsPromises.writeFile/rename
- [Async microtask yields on hot path](feedback_async_hot_path.md) — Don't await async fns in dryRun fake-timer path; use sync cache helper + conditional await
