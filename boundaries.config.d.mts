import type { defineBoundaries } from '@hughescr/oxlint-config-default';

/** The modules that run live in a process the runner starts, by module name: their files, relative to the repo root. */
export declare const liveModules: Readonly<Record<'preload' | 'importScan' | 'codeFiles', readonly string[]>>;

/** The module boundary policy, as an Oxlint config fragment. */
declare const boundaries: ReturnType<typeof defineBoundaries>;
export default boundaries;
