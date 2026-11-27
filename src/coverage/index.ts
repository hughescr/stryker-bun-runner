/**
 * Coverage module
 * Exports coverage collection and management functionality
 */

export type { PerTestCoverageData, LateHitEntry, CoverageFileData } from './types.js';
export { type PreloadOptions, type TestFileSplit, resolveEagerModulesFromGlobs, withoutSelectedTestFiles, generatePreloadScript, cleanupPreloadScript, dryRunPlanFileFor, writeDryRunPlan, writeWatchList } from './preload-generator.js';
export { collectCoverage, collectLateHits, cleanupCoverageFile } from './collector.js';
export { type CoverageMapResult, mapCoverageToInspectorIds, buildInspectorIdToProjectFile, reachedOnly } from './coverage-mapper.js';
