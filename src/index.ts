/**
 * Stryker Bun Test Runner Plugin
 * Entry point for plugin registration and schema export
 */

import { PluginKind, declareClassPlugin } from '@stryker-mutator/api/plugin';
import { BunTestRunner } from './bun-test-runner.js';
import { removeRunTempDirsOnExit } from './utils/private-temp-dir.js';

// Stryker's plugin loader imports this module in the main process, which owns the run's
// private temp directory and outlives every worker that uses it: remove the directory
// when that process exits (see removeRunTempDirsOnExit, and docs/internals.md "Temporary files").
// Stryker disable next-line all: only a real process exit runs the listener; tests/00-integration/run-temp-cleanup-integration.test.ts covers it in subprocesses, which mutant activation does not reach
removeRunTempDirsOnExit();

/**
 * Stryker plugin declarations
 */
// Stryker disable all: plugin exports array and identifier string required by Stryker
export const strykerPlugins = [
    declareClassPlugin(PluginKind.TestRunner, 'bun', BunTestRunner)
];
// Stryker restore all

/**
 * JSON Schema validation for plugin options
 */
// Stryker disable all: Schema definition - validated by Stryker's internal machinery
export const strykerValidationSchema = {
    $schema:    'http://json-schema.org/draft-07/schema#',
    properties: {
        bun: {
            title:       'BunTestRunnerOptions',
            description: 'Configuration options for the Bun test runner',
            type:        'object',
            properties:  {
                bunPath: {
                    type:        'string',
                    description: 'Path to the bun executable (default: "bun")',
                    'default':   'bun',
                },
                timeout: {
                    type:        'number',
                    minimum:     0,
                    description: 'Dry-run child-process timeout in milliseconds (default: 10000). Controls how long the dry run\'s bun test subprocess may run (plus a 30 s drain allowance) before being killed. Mutant runs follow Stryker\'s per-mutant timeout and use this only when Stryker supplies none. Independent from the per-test timeout in bunfig.toml [test].timeout, which Bun uses to declare individual tests timed out.',
                    'default':   10_000,
                },
                inspectorTimeout: {
                    type:        'number',
                    minimum:     0,
                    description: 'Timeout for inspector connection in milliseconds (default: 5000)',
                    'default':   5000,
                },
                env: {
                    type:                 'object',
                    description:          'Additional environment variables to pass to bun test',
                    additionalProperties: {
                        type: 'string',
                    },
                },
                bunArgs: {
                    type:        'array',
                    description: 'Additional bun test flags',
                    items:       {
                        type: 'string',
                    },
                },
                testFiles: {
                    type:        'array',
                    description: 'Explicit list of test file paths (relative paths preferred in Stryker context — absolute paths bypass the sandbox copy and will NOT be mutated). When provided, skips auto-discovery and uses this list verbatim. Relative paths resolve against the bun subprocess\'s cwd. An empty array is invalid (use undefined/omit to enable auto-discovery).',
                    minItems:    1,
                    items:       {
                        type: 'string',
                    },
                },
                smol: {
                    type:        'boolean',
                    description: 'Pass Bun\'s --smol flag to every child (smaller JavaScriptCore heap, some speed cost). Recommended on memory-constrained machines (default: false).',
                    'default':   false,
                },
                maxChildRss: {
                    type:        'number',
                    minimum:     0,
                    description: 'Soft memory ceiling in bytes for each bun test child\'s RSS. A child exceeding this is killed and the run reported as a clean timeout for that mutant. Polled userspace check, not a kernel-enforced limit. Omit to disable.',
                },
                rssCheckIntervalMs: {
                    type:        'number',
                    minimum:     0,
                    description: 'Poll interval in milliseconds for the maxChildRss check (default: 1000).',
                    'default':   1000,
                },
                maxSpawnDepth: {
                    type:        'integer',
                    minimum:     1,
                    description: 'Maximum `bun test` spawn nesting depth before the runner refuses to spawn (default: 1). Guards against runaway recursion when a run spawned by this runner ends up spawning another one. Raise to 2 only if your own tests drive this runner.',
                    'default':   1,
                },
                dryRunOutputFile: {
                    type:        'string',
                    minLength:   1,
                    description: 'A file to write the dry run\'s complete `bun test` output (stdout and stderr) to when the dry run\'s data-completeness check fails; without it nothing is written. A relative path resolves against the directory Stryker was started in, not the sandbox. The file is replaced by each failure and created with mode 0600. Colour codes, inspector addresses and this run\'s tokens are removed from it; anything else the tests print is saved as printed, so check it before sharing it.',
                },
            },
            additionalProperties: false,
        },
    },
};
// Stryker restore all

/**
 * Re-export public API
 */
export { BunTestRunner } from './bun-test-runner.js';
export { withTestFilesExcludedFromTypeCheck } from './checker-tsconfig.js';
export type { TestFilesExcludedFromTypeCheckOptions } from './checker-tsconfig.js';
export type { BunTestRunnerOptions, StrykerBunOptions } from './options.js';
