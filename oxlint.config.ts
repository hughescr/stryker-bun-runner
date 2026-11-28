import config, { bunTest, root } from '@hughescr/oxlint-config-default';
import { defineConfig } from 'oxlint';
import boundaries, { liveModules } from './boundaries.config.mjs';

/**
 * Oxlint configuration: @hughescr/oxlint-config-default (with its bunTest export) plus this project's policy.
 *
 * - Syntax bans are ast-grep rules (sgconfig.yml): the shared package's ast-grep/ directory plus this
 *   project's .ast-grep/. `bun run lint` runs Oxlint, ESLint on package.json only, and the ast-grep scan.
 * - Rules of the ESLint plugins Oxlint lacks run under aliases (`eslint-core/…`, `unicorn-js/…`,
 *   `import-x-js/…`, `n-js/…`, `jest-js/…`); a disable comment must name the alias.
 * - Module boundaries for src/ (the live-code fence and the runner side's layers) are in boundaries.config.mjs.
 * - Run Oxlint with Node, never Bun: Bun truncates large piped output.
 */

const realClockMessage = 'Its timers bypass tests/real-clock-guard.ts. Use the global timers under jest.useFakeTimers(), or wait on an event.';
const lodashPath = { name: 'lodash', message: 'Use lodash-es instead for proper ESM tree-shaking.' };
const configFiles = ['boundaries.config.mjs', 'eslint.package-json.config.mjs', 'oxlint.config.ts', 'stryker.conf.mjs'];
// The template is not linted (see ignorePatterns); its imports are checked in its bundle by scripts/build-preload.ts.
const liveFiles = Object.values(liveModules).flat().filter(file => !file.startsWith('src/templates/'));

export default defineConfig({
    ...root,
    'extends':      [config, bunTest, boundaries],
    // Oxlint does not inherit `settings` through `extends`.
    settings:       { ...root.settings, ...bunTest.settings },
    ignorePatterns: [
        'dist/',
        'node_modules/',
        '.stryker-tmp/',
        'reports/',
        '.serena/',
        // Also the git worktrees Claude Code agents create (each a full copy of the repo)
        '.claude/',
        // The preload template imports a placeholder the generator fills in, and is outside tsconfig.json;
        // tests/unit/preload-template-imports.test.ts checks what it imports instead.
        'src/templates/',
        // Vendored third-party library used as the benchmark fixture (see bench/fixture/UPSTREAM.md)
        'bench/fixture/',
    ],
    rules: {
        // The Node resolver cannot follow Bun's extensionless TS imports.
        'n-js/no-missing-import':                     'off',
        'n-js/no-unpublished-import':                 'off',
        // Not in the shared default: code shipped to Node >=20 (engines.node) stays checked for newer Node APIs.
        'n-js/no-unsupported-features/node-builtins': ['error', { ignores: ['WebSocket', 'fetch'] }],
        // Misreads a rule id with two slashes (n-js/no-unsupported-features/node-builtins) as naming no rule.
        // The shared ast-grep rule eslint-disable-bare enforces the same policy.
        'unicorn/no-abusive-eslint-disable':          'off',
    },
    overrides: [
        {
            files: configFiles,
            rules: {
                'import-x-js/no-extraneous-dependencies':     ['error', { devDependencies: configFiles }],
                // Loaded by the lint and mutation toolchain, not by the published package.
                'n-js/no-unsupported-features/node-builtins': 'off',
            },
        },
        {
            // The live-code fence for packages (boundaries.config.mjs covers local files): these run inside the
            // `bun test` children and the import scan helper, and may import only built-ins (types from anywhere).
            files: liveFiles,
            rules: {
                'no-restricted-imports': ['error', {
                    patterns: [{
                        group:            ['*', '!node:*', '!bun:test', '!./load-sensors.js', '!../utils/code-files.js'],
                        allowTypeImports: true,
                        message:          'Runs live in a bun test child or the import scan helper: import only node:* and bun:test (types from anywhere). See boundaries.config.mjs.',
                    }],
                }],
            },
        },
        {
            files: ['tests/**/*.ts'],
            rules: {
                // Tests run in Bun, so Object.hasOwn is safe there.
                'n-js/no-unsupported-features/es-builtins':           ['error', { ignores: ['Object.hasOwn'] }],
                // Bun's expect().rejects/.resolves are thenable at runtime and must be awaited; bun-types declares void.
                'typescript/await-thenable':                          'off',
                'typescript/no-confusing-void-expression':            'off',
                'no-console':                                         ['warn', { allow: ['warn', 'error'] }],
                // This project's bunfig preload is tests/test-preload.ts, not the rule's default tests/setup.ts.
                '@hughescr/test-hygiene/no-mock-module-in-test-body': ['error', { setupFiles: ['tests/test-preload.ts'] }],
                // Shared mocks exported by tests/test-preload.ts and the helpers that put them back.
                '@hughescr/test-hygiene/require-mock-reset':          ['error', {
                    setupModules: ['test-preload.js'],
                    mocks:        {
                        mockReadFile:         ['resetFsMocks', 'resetAllMocks'],
                        mockWriteFile:        ['resetFsMocks', 'resetAllMocks'],
                        mockRename:           ['resetFsMocks', 'resetAllMocks'],
                        mockMkdir:            ['resetFsMocks', 'resetAllMocks'],
                        mockUnlink:           ['resetFsMocks', 'resetAllMocks'],
                        mockReaddir:          ['resetFsMocks', 'resetAllMocks'],
                        mockSpawn:            ['resetChildProcessMocks', 'resetAllMocks'],
                        mockKillProcessGroup: ['resetProcessGroupMocks', 'resetAllMocks'],
                    },
                }],
                // Helpers that assert inside: expectKept/expectUnchanged (checker-tsconfig.test.ts),
                // expectNone/expectUnreadable (import-scan.hand-offs.test.ts).
                'jest-js/expect-expect':        ['error', { assertFunctionNames: ['expect', 'expectKept', 'expectUnchanged', 'expectNone', 'expectUnreadable'] }],
                // Bun's conditional test modifiers are test blocks too.
                'jest-js/no-standalone-expect': ['error', { additionalTestBlockFunctions: ['it.if', 'test.if', 'it.skipIf', 'test.skipIf', 'it.todoIf', 'test.todoIf'] }],
                // Tests never wait on the real clock. tests/real-clock-guard.ts fails any test whose real timers run
                // out, but it can only see the global timer functions: node:timers is the way around it.
                // (Atomics.wait and Bun.sleepSync are banned by .ast-grep/no-test-blocking-wait.yml.)
                'no-restricted-imports':        ['error', {
                    paths: [
                        lodashPath,
                        ...['node:timers', 'node:timers/promises', 'timers', 'timers/promises'].map(name => ({ name, message: realClockMessage })),
                    ],
                }],
            },
        },
        {
            // Integration tests drive real processes and wait on events (exit, close, output), never on a timer.
            // tests/real-clock-guard.ts enforces the same at run time.
            files: ['tests/00-integration/**/*.ts'],
            rules: {
                'no-restricted-globals': ['error',
                    ...['setTimeout', 'setInterval'].map(name => ({
                        name,
                        message: 'Integration tests wait on events (exit, close, output), never on a timer.',
                    })),
                ],
            },
        },
    ],
});
