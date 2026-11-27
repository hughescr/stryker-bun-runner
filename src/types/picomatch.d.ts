/**
 * The part of picomatch's API the runner uses. picomatch ships no type declarations of its own.
 */
declare module 'picomatch' {
    /** Options of {@link picomatch}; only those the runner passes are declared. */
    interface PicomatchOptions {
        /** Let `*` and `**` match path segments that start with a dot. */
        dot?: boolean
    }

    /** Whether `test`, a `/`-separated path, matches the pattern the matcher was compiled from. */
    type Matcher = (test: string) => boolean;

    /** Compile `glob` into a {@link Matcher}. */
    function picomatch(glob: string, options?: PicomatchOptions): Matcher;

    export default picomatch;
}
