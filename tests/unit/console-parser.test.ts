/**
 * Unit tests for console-parser
 * Tests the Bun test output parsing functionality
 */

import { describe, it, expect } from 'bun:test';
import { parseBunTestOutput } from '../../src/parsers/console-parser.js';

describe('parseBunTestOutput', () => {
    describe('passing tests', () => {
        it('should parse single passing test', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should add numbers [0.12ms]

 1 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(1);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(1);
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0]).toEqual({
                name:     'tests/example.test.ts > should add numbers',
                status:   'passed',
                duration: 0.12,
                file:     'tests/example.test.ts',
            });
        });

        it('should parse multiple passing tests', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should add numbers [0.12ms]
✓ should subtract numbers [0.05ms]
✓ should multiply numbers [0.08ms]

 3 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(3);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(3);
            expect(result.tests).toHaveLength(3);
            expect(result.tests[0].name).toBe('tests/example.test.ts > should add numbers');
            expect(result.tests[1].name).toBe('tests/example.test.ts > should subtract numbers');
            expect(result.tests[2].name).toBe('tests/example.test.ts > should multiply numbers');
        });
    });

    describe('failing tests', () => {
        it('should parse single failing test with error message', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Expected 6 but received 5
  at /path/to/test.ts:10:15
✗ should multiply numbers [0.08ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(0);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(1);
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0]).toMatchObject({
                name:     'tests/example.test.ts > should multiply numbers',
                status:   'failed',
                duration: 0.08,
                file:     'tests/example.test.ts',
            });
            expect(result.tests[0].failureMessage).toContain('Expected 6 but received 5');
        });

        it('should parse failing test without duration', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✗ should fail
  error: Test failed

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.tests[0]).toMatchObject({
                name:   'tests/example.test.ts > should fail',
                status: 'failed',
                file:   'tests/example.test.ts',
            });
            expect(result.tests[0].duration).toBeUndefined();
        });

        it('should parse multi-line error messages', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Expected object to match
  Expected: { foo: 'bar' }
  Received: { foo: 'baz' }
  at /path/to/test.ts:15:20
✗ should handle complex errors [0.15ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].failureMessage).toContain('Expected object to match');
            expect(result.tests[0].failureMessage).toContain('Expected: { foo: \'bar\' }');
            expect(result.tests[0].failureMessage).toContain('Received: { foo: \'baz\' }');
        });
    });

    describe('skipped tests', () => {
        it('should parse single skipped test', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
⏭ should divide numbers

 0 pass
 0 fail
 1 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(0);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(1);
            expect(result.totalTests).toBe(1);
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0]).toEqual({
                name:   'tests/example.test.ts > should divide numbers',
                status: 'skipped',
                file:   'tests/example.test.ts',
            });
        });

        it('should parse multiple skipped tests', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
⏭ should test feature A
⏭ should test feature B

 0 pass
 0 fail
 2 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.skipped).toBe(2);
            expect(result.totalTests).toBe(2);
            expect(result.tests).toHaveLength(2);
        });
    });

    describe('mixed test results', () => {
        it('should parse output with all test types', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should add numbers [0.12ms]
✓ should subtract numbers [0.05ms]
✗ should multiply numbers [0.08ms]
  error: Expected 6 but received 5
⏭ should divide numbers

 2 pass
 1 fail
 1 skip
 4 expect() calls
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(2);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(1);
            expect(result.totalTests).toBe(4);
            expect(result.tests).toHaveLength(4);

            expect(result.tests[0].status).toBe('passed');
            expect(result.tests[1].status).toBe('passed');
            expect(result.tests[2].status).toBe('failed');
            expect(result.tests[3].status).toBe('skipped');
        });

        it('should handle multiple failing tests in sequence', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: First error message
✗ first failure [0.05ms]
  error: Second error message
✗ second failure [0.08ms]

 0 pass
 2 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(2);
            expect(result.tests).toHaveLength(2);
            expect(result.tests[0].failureMessage).toBe('error: First error message');
            expect(result.tests[1].failureMessage).toBe('error: Second error message');
        });
    });

    describe('edge cases', () => {
        it('should handle empty output', () => {
            const result = parseBunTestOutput('', '');

            expect(result.passed).toBe(0);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(0);
            expect(result.tests).toHaveLength(0);
        });

        it('should handle output with no test results', () => {
            const output = `
bun test v1.1.0

 0 pass
 0 fail
 0 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.totalTests).toBe(0);
            expect(result.tests).toHaveLength(0);
        });

        it('should parse stderr as well as stdout', () => {
            const stdout = `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]

 1 pass
`;
            const stderr = 'Some warning message\n';
            const result = parseBunTestOutput(stdout, stderr);

            expect(result.passed).toBe(1);
            expect(result.tests).toHaveLength(1);
        });

        it('should handle test names with special characters', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should handle "quotes" and 'apostrophes' [0.12ms]
✓ should handle (parentheses) and [brackets] [0.05ms]
✓ should handle dots.and.underscores_here [0.08ms]

 3 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].name).toBe('tests/example.test.ts > should handle "quotes" and \'apostrophes\'');
            expect(result.tests[1].name).toBe('tests/example.test.ts > should handle (parentheses) and [brackets]');
            expect(result.tests[2].name).toBe('tests/example.test.ts > should handle dots.and.underscores_here');
        });

        it('should use summary numbers when individual tests are not parsed', () => {
            const output = `
bun test v1.1.0

 10 pass
 2 fail
 3 skip
`;
            const result = parseBunTestOutput(output, '');

            // Should fall back to summary numbers
            expect(result.passed).toBe(10);
            expect(result.failed).toBe(2);
            expect(result.skipped).toBe(3);
            expect(result.totalTests).toBe(15);
        });

        it('should handle whitespace variations', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓   should handle extra spaces   [0.12ms]

 1 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].name).toBe('tests/example.test.ts > should handle extra spaces');
        });

        it('should handle tests from multiple files', () => {
            const output = `
bun test v1.1.0

tests/file1.test.ts:
✓ test from file 1 [0.12ms]

tests/file2.test.ts:
✓ test from file 2 [0.05ms]

 2 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(2);
            expect(result.tests).toHaveLength(2);
            expect(result.tests[0].name).toBe('tests/file1.test.ts > test from file 1');
            expect(result.tests[1].name).toBe('tests/file2.test.ts > test from file 2');
        });
    });

    describe('duration parsing', () => {
        it('should parse millisecond durations correctly', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ fast test [0.12ms]
✓ slower test [15.67ms]
✓ very slow test [1234.56ms]

 3 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].duration).toBe(0.12);
            expect(result.tests[1].duration).toBe(15.67);
            expect(result.tests[2].duration).toBe(1234.56);
        });
    });

    describe('bail mode output parsing', () => {
        it('should parse (fail) format failures with duration', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Expected true but got false
  at /path/to/test.ts:10:15
(fail) should catch mutation [0.08ms]

Bailed out after 1 failure
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.totalTests).toBe(1);
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0]).toMatchObject({
                name:     'tests/example.test.ts > should catch mutation',
                status:   'failed',
                duration: 0.08,
                file:     'tests/example.test.ts',
            });
            expect(result.tests[0].failureMessage).toContain('Expected true but got false');
        });

        it('should parse (fail) format without duration', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Expected true but got false
(fail) should catch mutation

Bailed out after 1 failure
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.tests[0]).toMatchObject({
                name:   'tests/example.test.ts > should catch mutation',
                status: 'failed',
                file:   'tests/example.test.ts',
            });
            expect(result.tests[0].duration).toBeUndefined();
            expect(result.tests[0].failureMessage).toContain('Expected true but got false');
        });
    });

    describe('what a failure report keeps', () => {
        it('leaves out the summary bun prints after the last (fail) line', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
error: Test error message
✗ should fail [0.05ms]
 10 pass
 2 fail
 1 skip
 4 expect() calls
Ran 13 tests across 1 file. [5.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].failureMessage).toBe('error: Test error message');
        });

        it('keeps the blank lines inside a report, as bun separates its diff with them', () => {
            const output = `
tests/example.test.ts:
error: expect(received).toEqual(expected)

- Expected  - 1
+ Received  + 1

      at <anonymous> (/project/tests/example.test.ts:3:78)
✗ should fail [0.05ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].failureMessage).toBe('error: expect(received).toEqual(expected)\n\n- Expected  - 1\n+ Received  + 1\n\n      at <anonymous> (/project/tests/example.test.ts:3:78)');
        });

        it('keeps report lines that look like summary counts', () => {
            const output = `
tests/example.test.ts:
error: Expected password to pass validation
 2 fail
✗ should fail [0.05ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].failureMessage).toBe('error: Expected password to pass validation\n 2 fail');
        });
    });

    describe('error message finalization transitions', () => {
        it('should finalize error message when pass follows fail', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: First test failure
  at /path/to/test.ts:10:15
✗ should fail first [0.05ms]
✓ should pass after fail [0.12ms]

 1 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.passed).toBe(1);
            expect(result.totalTests).toBe(2);
            expect(result.tests).toHaveLength(2);

            // Verify first test's error message was finalized before second test
            expect(result.tests[0].status).toBe('failed');
            expect(result.tests[0].failureMessage).toContain('First test failure');
            expect(result.tests[0].failureMessage).not.toContain('should pass');

            expect(result.tests[1].status).toBe('passed');
            expect(result.tests[1].failureMessage).toBeUndefined();
        });

        it('should finalize error message when skip follows fail', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Test failure message
  at /path/to/test.ts:10:15
✗ should fail first [0.05ms]
⏭ should skip after fail

 0 pass
 1 fail
 1 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(1);
            expect(result.totalTests).toBe(2);
            expect(result.tests).toHaveLength(2);

            // Verify error message was finalized
            expect(result.tests[0].status).toBe('failed');
            expect(result.tests[0].failureMessage).toContain('Test failure message');
            expect(result.tests[0].failureMessage).not.toContain('should skip');

            expect(result.tests[1].status).toBe('skipped');
            expect(result.tests[1].failureMessage).toBeUndefined();
        });

        it('should finalize error message with multi-line errors before next test', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Expected object to match
  Expected: { foo: 'bar' }
  Received: { foo: 'baz' }
  at /path/to/test.ts:15:20
✗ should fail with complex error [0.15ms]
✓ should pass after complex error [0.08ms]

 1 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].status).toBe('failed');
            expect(result.tests[0].failureMessage).toContain('Expected object to match');
            expect(result.tests[0].failureMessage).toContain('Expected: { foo: \'bar\' }');
            expect(result.tests[0].failureMessage).toContain('Received: { foo: \'baz\' }');
            expect(result.tests[0].failureMessage).not.toContain('should pass');

            expect(result.tests[1].status).toBe('passed');
        });
    });

    describe('Ran N tests fallback parsing', () => {
        it('should use Ran N tests when no pass/fail counts available', () => {
            const output = `
bun test v1.1.0

Ran 5 tests across 2 files. [123.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(5);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(5);
        });

        it('degraded output with only "Ran N tests" must not populate summaryPassed/summaryFailed (gate-safety)', () => {
            // Backlog item 5 fix: on degraded output (detailed ' N pass'/' N fail' summary
            // lines absent), the inferred passed=120 from the 'Ran 120 tests' fallback must
            // NOT flow into summaryPassed/summaryFailed — those are consumed by the dry-run
            // completeness gate's Signal A, which would otherwise be able to false-fire on a
            // healthy run with a meaningful skip count whenever the console output is this
            // degraded. summaryPassed/summaryFailed must stay 0 while the existing `passed`
            // fallback behavior (120) is unchanged.
            const output = `
bun test v1.1.0

Ran 120 tests across 4 files. [500.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(120);
            expect(result.failed).toBe(0);
            expect(result.summaryPassed).toBe(0);
            expect(result.summaryFailed).toBe(0);
        });

        it('should not override existing counts from Ran N tests', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]
✗ should fail [0.05ms]
  error: Test failed

 1 pass
 1 fail
Ran 2 tests across 1 files. [123.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // Should preserve parsed counts, not override with Ran total
            expect(result.passed).toBe(1);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(2);
        });

        it('should handle singular "Ran 1 test" format', () => {
            const output = `
bun test v1.1.0

Ran 1 test across 1 files. [50.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(1);
            expect(result.totalTests).toBe(1);
        });

        it('should prefer summary counts over Ran N tests fallback', () => {
            const output = `
bun test v1.1.0

 3 pass
 2 fail
Ran 5 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // Summary counts should be used, Ran line is consistent
            expect(result.passed).toBe(3);
            expect(result.failed).toBe(2);
            expect(result.totalTests).toBe(5);
        });

        it('should not derive when passed is zero but failed is non-zero', () => {
            // Kills the mutation that changes && to ||
            // Tests that BOTH passed AND failed must be zero to trigger derivation
            const output = `
bun test v1.1.0

 0 pass
 2 fail
Ran 10 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // Should NOT derive because failed !== 0
            expect(result.passed).toBe(0);
            expect(result.failed).toBe(2);
            expect(result.totalTests).toBe(2);
        });

        it('should not derive when failed is zero but passed is non-zero', () => {
            // Kills the mutation that changes && to ||
            // Tests that BOTH passed AND failed must be zero to trigger derivation
            const output = `
bun test v1.1.0

 3 pass
 0 fail
Ran 10 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // Should NOT derive because passed !== 0
            expect(result.passed).toBe(3);
            expect(result.failed).toBe(0);
            expect(result.totalTests).toBe(3);
        });
    });

    describe('regex anchor mutation tests', () => {
        it('should not match file header with trailing content after colon', () => {
            // This test kills the mutation that removes $ from the file header regex
            // The $ anchor ensures the line must END with just a colon, nothing after
            // Without the $ anchor, "tests/example.test.ts: extra" would incorrectly match
            const output = `
bun test v1.1.0

tests/example.test.ts: extra content here
✓ should pass [0.12ms]

 1 pass
`;
            const result = parseBunTestOutput(output, '');

            // File header should not match because $ anchor requires line to end with just ':'
            // So test name should not include file prefix
            expect(result.tests[0].name).toBe('should pass');
            expect(result.tests[0].file).toBeUndefined();
        });

        it('should not match test result with trailing content after duration', () => {
            // This test kills the mutation that removes $ from the pass/fail regex
            // If $ is removed, "✓ test [1ms] extra" would match when it shouldn't
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms] extra content
✓ should also pass [0.05ms]

 2 pass
`;
            const result = parseBunTestOutput(output, '');

            // First line should not match as a test due to trailing content
            // Only the second test should be parsed
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].name).toBe('tests/example.test.ts > should also pass');
        });
    });

    describe('state initialization mutation tests', () => {
        it('should start every call afresh, with no test, count or report of the call before', () => {
            const failOutput = `
bun test v1.1.0

tests/example.test.ts:
  error: Test failed
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
            const passOutput = `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]

 1 pass
`;

            // First call with failure
            const result1 = parseBunTestOutput(failOutput, '');
            expect(result1.tests[0].failureMessage).toContain('Test failed');

            const result2 = parseBunTestOutput(passOutput, '');
            expect(result2.tests).toEqual([{ name: 'tests/example.test.ts > should pass', file: 'tests/example.test.ts', status: 'passed', duration: 0.12 }]);
            expect(result2.failedLines).toEqual([]);
            expect(result2).toMatchObject({ passed: 1, failed: 0, skipped: 0, totalTests: 1 });
        });
    });

    describe('stdout/stderr separator mutation tests', () => {
        it('should preserve newline separator between stdout and stderr', () => {
            // This test kills the mutation on line 49 where '\n' is replaced with ""
            // Without the newline, output lines could incorrectly merge
            const stdout = `bun test v1.1.0

tests/example.test.ts:
✓ first test [0.12ms]`;
            const stderr = '✓ second test [0.05ms]';

            const result = parseBunTestOutput(stdout, stderr);

            // Without newline separator, the lines would merge and second test
            // would be appended directly to first test line, causing parsing issues
            // With proper newline, both tests should parse correctly
            expect(result.tests).toHaveLength(2);
            expect(result.tests[0].name).toBe('tests/example.test.ts > first test');
            expect(result.tests[1].name).toBe('tests/example.test.ts > second test');
        });

        it('should handle stderr error messages with proper line breaks', () => {
            // Test that the end of stdout and the start of stderr stay separate lines
            const stdout = `bun test v1.1.0

tests/example.test.ts:
error: Assertion failed`;
            const stderr = `  at /path/to/test.ts:10:15
✗ should fail [0.05ms]`;

            const result = parseBunTestOutput(stdout, stderr);

            expect(result.tests[0].failureMessage).toBe('error: Assertion failed\n  at /path/to/test.ts:10:15');
        });
    });

    describe('error message trimming mutation tests', () => {
        it('should trim whitespace from error messages', () => {
            // This test kills mutations on line 71 and 94 where .trim() is removed
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Test failed
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Error message should be trimmed (no trailing spaces)
            expect(result.tests[0].failureMessage).toBe('error: Test failed');
            // Check no trailing whitespace by verifying trim() is idempotent
            expect(result.tests[0].failureMessage?.trimEnd()).toBe(result.tests[0].failureMessage);
        });

        it('should handle error messages with leading and trailing whitespace', () => {
            // Test that both leading and trailing whitespace is removed
            const output = `
bun test v1.1.0

tests/example.test.ts:

  error: Test failed

✗ should fail [0.05ms]
✓ should pass [0.12ms]

 1 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Error should be trimmed of surrounding blank lines
            expect(result.tests[0].failureMessage).toBe('error: Test failed');
            // Should not have leading or trailing newlines
            expect(result.tests[0].failureMessage).not.toMatch(/^\s/);
            expect(result.tests[0].failureMessage).not.toMatch(/\s$/);
        });

        it('should join error lines with newlines', () => {
            // This test kills the mutation on line 71 and 169 where '\n' is changed in join()
            // Without '\n' separator, error lines would be concatenated without breaks
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Line 1
  error: Line 2
  error: Line 3
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Error lines should be joined with newlines, not empty strings
            // Note: final .trim() removes leading/trailing whitespace from the entire message,
            // but newlines between lines are preserved
            expect(result.tests[0].failureMessage).toBe('error: Line 1\n  error: Line 2\n  error: Line 3');
            expect(result.tests[0].failureMessage).toContain('\n');
            // Verify we have multiple lines (mutation would make it single line)
            expect(result.tests[0].failureMessage?.split('\n')).toHaveLength(3);
        });
    });

    describe('regex edge cases for mutation killing', () => {
        it('should match pass pattern with zero duration [0.00ms]', () => {
            // Kills regex mutations on line 44 - ensures pattern matches "0.00" durations
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ instant test [0.00ms]

 1 pass
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].duration).toBe(0);
            expect(result.tests[0].status).toBe('passed');
        });

        it('should match fail pattern with zero duration [0.00ms]', () => {
            // Kills regex mutations on line 60 - ensures pattern matches "0.00" durations
            const output = `
bun test v1.1.0

tests/example.test.ts:
✗ instant fail [0.00ms]
  error: Failed instantly

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].duration).toBe(0);
            expect(result.tests[0].status).toBe('failed');
        });

        it('should match bail fail pattern with zero duration [0.00ms]', () => {
            // Kills regex mutations on line 77 - ensures pattern matches "0.00" durations
            const output = `
bun test v1.1.0

tests/example.test.ts:
(fail) instant bail fail [0.00ms]
  error: Bailed instantly

Bailed out after 1 failure
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].duration).toBe(0);
            expect(result.tests[0].status).toBe('failed');
        });
    });

    describe('updateCounters branch coverage tests', () => {
        it('should count a failed test and give it the report printed before its line', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: Test failed
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.tests[0].status).toBe('failed');
            expect(result.tests[0].failureMessage).toBe('error: Test failed');
        });

        it('should handle all three status types in sequence (line 140, 146 branches)', () => {
            // Tests all three branches of updateCounters in one output
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ first pass [0.12ms]
✗ then fail [0.05ms]
  error: Failed
⏭ then skip

 1 pass
 1 fail
 1 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(1);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(1);
            expect(result.tests[0].status).toBe('passed');
            expect(result.tests[1].status).toBe('failed');
            expect(result.tests[2].status).toBe('skipped');
        });
    });

    describe('parseSummaryLines regex boundary tests', () => {
        it('should handle whitespace variations in summary lines', () => {
            // Tests flexible whitespace handling in summary regexes
            const output = `
bun test v1.1.0

  10 pass
   5 fail
    2 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(10);
            expect(result.failed).toBe(5);
            expect(result.skipped).toBe(2);
        });
    });

    describe('Ran N tests arithmetic and conditional logic', () => {
        it('should not derive when there is a pass count and no fail line', () => {
            const output = `
bun test v1.1.0

 1 pass
Ran 10 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(1);
            expect(result.totalTests).toBe(1);
        });

        it('should derive the pass count from the Ran line even when skipped is non-zero', () => {
            const output = `
bun test v1.1.0

 0 pass
 3 skip
 0 fail
Ran 10 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(10);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(3);
            expect(result.totalTests).toBe(13);
        });
    });

    describe('trim mutation tests for test names', () => {
        it('should trim leading whitespace from failed test names (line 62)', () => {
            // Kills mutation on line 62 where .trim() is removed from failMatch[1]
            const output = `
bun test v1.1.0

tests/example.test.ts:
✗   test with leading spaces [0.05ms]
  error: Failed

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Test name should not have leading spaces
            expect(result.tests[0].name).toBe('tests/example.test.ts > test with leading spaces');
            expect(result.tests[0].name).not.toMatch(/>\s{2,}test/);
        });

        it('should trim trailing whitespace from failed test names (line 62)', () => {
            // Kills mutation on line 62 where .trim() is removed from failMatch[1]
            const output = `
bun test v1.1.0

tests/example.test.ts:
✗ test with trailing spaces   [0.05ms]
  error: Failed

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Test name should not have trailing spaces before the duration
            expect(result.tests[0].name).toBe('tests/example.test.ts > test with trailing spaces');
            expect(result.tests[0].name).not.toMatch(/spaces\s+$/);
        });

        it('should trim leading whitespace from bail fail test names (line 79)', () => {
            // Kills mutation on line 79 where .trim() is removed from bailFailMatch[1]
            const output = `
bun test v1.1.0

tests/example.test.ts:
(fail)   bail test with spaces [0.05ms]
  error: Bailed

Bailed out after 1 failure
`;
            const result = parseBunTestOutput(output, '');

            // Bail test name should not have leading spaces
            expect(result.tests[0].name).toBe('tests/example.test.ts > bail test with spaces');
            expect(result.tests[0].name).not.toMatch(/>\s{2,}bail/);
        });

        it('should trim trailing whitespace from bail fail test names (line 79)', () => {
            // Kills mutation on line 79 where .trim() is removed from bailFailMatch[1]
            const output = `
bun test v1.1.0

tests/example.test.ts:
(fail) bail test with spaces   [0.05ms]
  error: Bailed

Bailed out after 1 failure
`;
            const result = parseBunTestOutput(output, '');

            // Bail test name should not have trailing spaces
            expect(result.tests[0].name).toBe('tests/example.test.ts > bail test with spaces');
            expect(result.tests[0].name).not.toMatch(/spaces\s+$/);
        });
    });

    describe('return value mutation tests for error collection', () => {
        it('should give a skipped test no failure message for the output around its line', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  output before the skipped test
⏭ should skip
  output after it

 0 pass
 0 fail
 1 skip
`;
            const result = parseBunTestOutput(output, '');

            // Skipped test should have no failure message
            expect(result.tests[0].status).toBe('skipped');
            expect(result.tests[0].failureMessage).toBeUndefined();
        });

        it('should collect the error report before failed tests only', () => {
            // Tests that error collection works correctly for failed tests
            // while confirming passed/skipped tests don't collect errors
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]
  output the failing test printed before its error
error: This should be collected
✗ should fail [0.05ms]
⏭ should skip
  this should not be collected either

 1 pass
 1 fail
 1 skip
`;
            const result = parseBunTestOutput(output, '');

            // Only the failed test should have an error message
            expect(result.tests[0].status).toBe('passed');
            expect(result.tests[0].failureMessage).toBeUndefined();

            expect(result.tests[1].status).toBe('failed');
            expect(result.tests[1].failureMessage).toBe('error: This should be collected');

            expect(result.tests[2].status).toBe('skipped');
            expect(result.tests[2].failureMessage).toBeUndefined();
        });

        it('should start a new report after each test line', () => {
            // Tests that error collection state properly transitions between tests
            const output = `
bun test v1.1.0

tests/example.test.ts:
  error: First error
  at /path/to/test.ts:10:15
✗ first fail [0.05ms]
✓ then pass [0.12ms]
  error: Second error
✗ second fail [0.08ms]

 1 pass
 2 fail
`;
            const result = parseBunTestOutput(output, '');

            // First failure should only have its own error
            expect(result.tests[0].failureMessage).toContain('First error');
            expect(result.tests[0].failureMessage).not.toContain('then pass');
            expect(result.tests[0].failureMessage).not.toContain('Second error');

            // Passed test should have no error
            expect(result.tests[1].failureMessage).toBeUndefined();

            // Second failure should only have its own error
            expect(result.tests[2].failureMessage).toContain('Second error');
            expect(result.tests[2].failureMessage).not.toContain('First error');
        });
    });

    describe('targeted mutation killing tests', () => {
        describe('line 118: errorLines.length > 0 check', () => {
            it('should not set failureMessage when errorLines is empty', () => {
                // Kills mutations on line 118: >= 0 mutation and block removal
                // If >= 0 survives, empty errorLines would still set failureMessage to ""
                const output = `
bun test v1.1.0

tests/example.test.ts:
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
                const result = parseBunTestOutput(output, '');

                // With empty errorLines, failureMessage should be undefined, not ""
                expect(result.tests[0].failureMessage).toBeUndefined();
            });
        });

        describe('line 194-195: bailSummary Math.max mutations', () => {
            it('should use Math.max for bail summary (not Math.min)', () => {
                // Kills mutation on line 195: Math.max to Math.min
                // Test where bail count > parsed fail count
                const output = `
bun test v1.1.0

tests/example.test.ts:
(fail) test1 [0.08ms]
  error: Failed 1

Bailed out after 5 failures
`;
                const result = parseBunTestOutput(output, '');

                // Should take max (5), not min (1)
                expect(result.failed).toBe(5);
                expect(result.failed).toBeGreaterThan(1);
            });

            it('should execute bailSummary block when present', () => {
                // Kills mutation removing if(bailSummary) block on line 194
                const output = `
bun test v1.1.0

tests/example.test.ts:
(fail) should fail [0.08ms]
  error: Failed

Bailed out after 3 failures
`;
                const result = parseBunTestOutput(output, '');

                // Should update failed count from bail summary
                expect(result.failed).toBe(3);
            });
        });

        describe('lines 258, 278: currentTest && collectingError mutations', () => {
            it('should drop console output the test printed before its error heading', () => {
                const output = `
bun test v1.1.0

tests/example.test.ts:
  console output before the error (should not be collected)
error: This should be collected
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
                const result = parseBunTestOutput(output, '');

                expect(result.tests[0].failureMessage).toBe('error: This should be collected');
            });

            it('should collect the lines between the previous test line and the failing one, and none after', () => {
                const output = `
bun test v1.1.0

tests/example.test.ts:
✓ pass before fail [0.12ms]
  error: Should collect this
  and this line too
✗ should fail [0.05ms]
  should not collect this

 1 pass
 1 fail
`;
                const result = parseBunTestOutput(output, '');

                // Passed test should have no error
                expect(result.tests[0].failureMessage).toBeUndefined();
                expect(result.tests[1].failureMessage).toBe('error: Should collect this\n  and this line too');
            });
        });
    });

    describe('specific mutation killing tests', () => {
        it('should give a passing test no failure message for the output around its line', () => {
            const output = `
bun test v1.1.0

tests/example.test.ts:
  random text before first test
  more random text
✓ first test [0.12ms]
  text after passing test

 1 pass
`;
            const result = parseBunTestOutput(output, '');

            // Passing test should have no error message
            expect(result.tests[0].status).toBe('passed');
            expect(result.tests[0].failureMessage).toBeUndefined();
        });
    });

    describe('MUTATION KILLERS: Control flow mutations (lines 242, 258, 278)', () => {
        it('CRITICAL: kills && to || on line 258 - comprehensive test', () => {
            // More comprehensive test showing || would break error collection boundaries
            const output = `
bun test v1.1.0

tests/example.test.ts:
✓ first pass [0.12ms]
  error: Should collect this
  and this too
✗ then fail [0.05ms]
✓ second pass [0.08ms]
  should not collect again

 2 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // EXACT assertions
            expect(result.tests[0].status).toBe('passed');
            expect(result.tests[0].failureMessage).toBeUndefined();

            expect(result.tests[1].status).toBe('failed');
            expect(result.tests[1].failureMessage).toBe('error: Should collect this\n  and this too');

            expect(result.tests[2].status).toBe('passed');
            expect(result.tests[2].failureMessage).toBeUndefined();
        });
    });

    describe('MUTATION KILLERS: Line 205 compound condition', () => {
        it('CRITICAL: kills && to || on line 205', () => {
            // Line 205: if(totalParsed !== totalFromRan && counts.passed === 0 && counts.failed === 0)
            // With &&: ALL three conditions must be true
            // With ||: ANY one condition would trigger derivation (wrong)
            const output = `
bun test v1.1.0

 5 pass
 3 fail
Ran 10 tests across 1 files. [100.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // totalParsed (5+3=8) !== totalFromRan (10) is TRUE
            // BUT passed !== 0 and failed !== 0, so NO derivation
            expect(result.passed).toBe(5);
            expect(result.failed).toBe(3);
            expect(result.skipped).toBe(0);
            expect(result.totalTests).toBe(8);
            // With || mutation, might derive wrong value
            expect(result.totalTests).not.toBe(10);
        });
    });

    describe('regex anchor edge cases', () => {
        it('should not match pass result with prefix', () => {
            // The ^ anchor ensures ✓ must be at start of line
            const output = `bun test v1.1.0

tests/example.test.ts:
prefix ✓ test name [1ms]

 1 pass`;
            const result = parseBunTestOutput(output, '');
            // Should not match the checkmark that has prefix
            expect(result.tests).toHaveLength(0);
        });

        it('should not match pass result with suffix', () => {
            // The $ anchor ensures line must end with ms]
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ test name [1ms] suffix

 1 pass`;
            const result = parseBunTestOutput(output, '');
            // Should not match because of suffix after duration
            expect(result.tests).toHaveLength(0);
        });

        it('should not match fail result with prefix', () => {
            // The ^ anchor ensures ✗ must be at start of line
            const output = `bun test v1.1.0

tests/example.test.ts:
prefix ✗ test name [1ms]

 0 pass
 1 fail`;
            const result = parseBunTestOutput(output, '');
            // Should not match the X mark that has prefix
            expect(result.tests).toHaveLength(0);
        });

        it('should not match skip result with prefix', () => {
            // The ^ anchor ensures ⏭ must be at start of line
            const output = `bun test v1.1.0

tests/example.test.ts:
prefix ⏭ test name

 0 pass
 1 skip`;
            const result = parseBunTestOutput(output, '');
            // Should not match the skip symbol that has prefix
            expect(result.tests).toHaveLength(0);
        });

        it('should not match bail fail result with prefix', () => {
            // The ^ anchor ensures (fail) must be at start of line
            const output = `bun test v1.1.0

tests/example.test.ts:
prefix (fail) test name [1ms]

Bailed out after 1 failure`;
            const result = parseBunTestOutput(output, '');
            // Should not match the (fail) that has prefix
            expect(result.tests).toHaveLength(0);
        });

        it('should NOT match file header when the line contains an earlier colon (no-colon-in-path anchor)', () => {
            // The path may not contain ':' — this prevents matching error output
            // lines like "111 |         // Match file header: tests/example.test.ts:"
            // (Note: spaces alone are now LEGAL path characters — "dir with
            // space/foo.spec.tsx:" is a genuine bun header shape — so the guard
            // against quoted/echoed header text is the colon anchor, not spaces.)
            const output = `bun test v1.1.0

// Match file header: tests/example.test.ts:
✓ test [1ms]

 1 pass`;
            const result = parseBunTestOutput(output, '');
            // Should NOT match because of the earlier ':' in the line
            expect(result.tests[0].file).toBeUndefined();
            expect(result.tests[0].name).toBe('test');
        });

        it('should not match file header with suffix text after colon', () => {
            // The $ anchor ensures line must end with : (no suffix after colon)
            const output = `bun test v1.1.0

tests/example.test.ts: some suffix
✓ test [1ms]

 1 pass`;
            const result = parseBunTestOutput(output, '');
            // Should NOT match because line doesn't end with just ':'
            expect(result.tests[0].file).toBeUndefined();
            expect(result.tests[0].name).toBe('test');
        });
    });

    describe('MUTATION KILLERS: NO SUMMARY FALLBACK (lines 146, 149, 153)', () => {
        // CRITICAL: These tests have NO summary lines (no "N pass", "N fail", "N skip")
        // This prevents Math.max() fallback on lines 286-288 from rescuing mutated counters
        // Without summary, counters.passed-- would give negative values that won't be rescued

        it('KILLS line 146: counters.passed++ to counters.passed--', () => {
            // NO SUMMARY LINES - Math.max fallback cannot rescue mutation
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ test1 [0.12ms]
✓ test2 [0.05ms]
✓ test3 [0.08ms]
✓ test4 [0.11ms]
✓ test5 [0.09ms]
✓ test6 [0.10ms]
✓ test7 [0.07ms]`;
            const result = parseBunTestOutput(output, '');

            // Correct: 0→1→2→3→4→5→6→7 = 7
            // Mutated: 0→-1→-2→-3→-4→-5→-6→-7 = -7
            expect(result.passed).toBe(7);
            expect(result.totalTests).toBe(7);
            // Ensure not negative
            expect(result.passed).toBeGreaterThan(0);
        });

        it('KILLS line 149: counters.failed++ to counters.failed--', () => {
            // NO SUMMARY LINES
            const output = `bun test v1.1.0

tests/example.test.ts:
✗ fail1 [0.12ms]
  error: Error 1
✗ fail2 [0.05ms]
  error: Error 2
✗ fail3 [0.08ms]
  error: Error 3
✗ fail4 [0.11ms]
  error: Error 4
✗ fail5 [0.09ms]
  error: Error 5`;
            const result = parseBunTestOutput(output, '');

            // Correct: 0→1→2→3→4→5 = 5
            // Mutated: 0→-1→-2→-3→-4→-5 = -5
            expect(result.failed).toBe(5);
            expect(result.totalTests).toBe(5);
            expect(result.failed).toBeGreaterThan(0);
        });

        it('KILLS line 153: counters.skipped++ to counters.skipped--', () => {
            // NO SUMMARY LINES
            const output = `bun test v1.1.0

tests/example.test.ts:
⏭ skip1
⏭ skip2
⏭ skip3
⏭ skip4
⏭ skip5
⏭ skip6
⏭ skip7
⏭ skip8`;
            const result = parseBunTestOutput(output, '');

            // Correct: 0→1→2→3→4→5→6→7→8 = 8
            // Mutated: 0→-1→-2→-3→-4→-5→-6→-7→-8 = -8
            expect(result.skipped).toBe(8);
            expect(result.totalTests).toBe(8);
            expect(result.skipped).toBeGreaterThan(0);
        });

        it('KILLS line 145: if(test.status === "passed") block removal', () => {
            // Block removal would skip passed++ entirely
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ test1 [0.12ms]
✓ test2 [0.05ms]
✓ test3 [0.08ms]`;
            const result = parseBunTestOutput(output, '');

            // If block removed, passed would be 0, not 3
            expect(result.passed).toBe(3);
            expect(result.passed).not.toBe(0);
        });

        it('KILLS line 145: if(test.status === "passed") false replacement', () => {
            // Replacing condition with false means block never executes
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ only-passed-test [0.12ms]`;
            const result = parseBunTestOutput(output, '');

            // If condition is false, passed would be 0
            expect(result.passed).toBe(1);
        });

        it('KILLS line 152: if(test.status === "skipped") block removal', () => {
            // Block removal would skip skipped++ entirely
            const output = `bun test v1.1.0

tests/example.test.ts:
⏭ skip1
⏭ skip2
⏭ skip3`;
            const result = parseBunTestOutput(output, '');

            // If block removed, skipped would be 0, not 3
            expect(result.skipped).toBe(3);
            expect(result.skipped).not.toBe(0);
        });

        it('KILLS line 152: test.status !== "skipped" mutation', () => {
            // Line 152: else if(test.status === 'skipped')
            // Mutating === to !== would make ALL non-skipped tests increment skipped counter
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ pass [0.12ms]
✗ fail [0.05ms]
  error: Failed
⏭ skip`;
            const result = parseBunTestOutput(output, '');

            // With !== mutation: passed and failed would increment skipped (wrong!)
            // Correct behavior: only skip increments skipped
            expect(result.skipped).toBe(1);
            expect(result.passed).toBe(1);
            expect(result.failed).toBe(1);
            // If mutated, skipped would be 2 (pass counted as skipped) or 3 (all counted)
            expect(result.skipped).not.toBe(2);
            expect(result.skipped).not.toBe(3);
        });

        it('KILLS lines 152 true/false replacement mutations', () => {
            // Replacing condition with true means block always executes
            // Replacing with false means block never executes
            const output = `bun test v1.1.0

tests/example.test.ts:
⏭ exactly-one-skip`;
            const result = parseBunTestOutput(output, '');

            // Correct: skipped = 1
            // If true: all tests would be skipped (but there's only 1, so still 1)
            // If false: skipped = 0
            expect(result.skipped).toBe(1);
            expect(result.skipped).not.toBe(0);
        });
    });

    describe('MUTATION KILLERS: trim() with precise checks (lines 100, 127)', () => {
        it('KILLS line 100: skipMatch[1].trim() removal', () => {
            // Without trim, leading/trailing spaces would remain in test name
            const output = `bun test v1.1.0

tests/example.test.ts:
⏭    test with spaces   `;
            const result = parseBunTestOutput(output, '');

            // EXACT match - no leading/trailing spaces
            expect(result.tests[0].name).toBe('tests/example.test.ts > test with spaces');
            // Mutant would have spaces
            expect(result.tests[0].name).not.toMatch(/\s{2,}/); // No double spaces
            expect(result.tests[0].name).not.toMatch(/^\s/); // No leading space in test portion
            expect(result.tests[0].name).not.toMatch(/\s$/); // No trailing space
        });
    });

    describe('failure reports and passing tests', () => {
        it('gives the report to the failing test, not the passing test before it', () => {
            const output1 = `bun test v1.1.0

tests/example.test.ts:
✓ passing test [0.05ms]
  error: This error should be on second test only
✗ second test [0.05ms]`;
            const result1 = parseBunTestOutput(output1, '');

            // Passing test should not have error message
            expect(result1.tests[0].failureMessage).toBeUndefined();
            // Second test should have the error
            expect(result1.tests[1].failureMessage).toContain('This error should be on second test only');
        });

        it('keeps the stack lines of a report that ends the output', () => {
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ pass [0.05ms]
  error: Error message
  at file.ts:10
✗ fail [0.05ms]`;
            const result = parseBunTestOutput(output, '');

            // Only failed test should have error
            expect(result.tests[0].failureMessage).toBeUndefined();
            expect(result.tests[1].failureMessage).toContain('Error message');
            expect(result.tests[1].failureMessage).toContain('at file.ts:10');
        });
    });

    describe('failure reports and file headers', () => {
        it('starts the first report after the file header', () => {
            const output = `bun test v1.1.0

Preamble line that should be ignored
tests/example.test.ts:
  error: Actual error
✗ fail [0.05ms]`;
            const result = parseBunTestOutput(output, '');

            // Error should only contain "error: Actual error"
            expect(result.tests[0].failureMessage).toContain('Actual error');
            // Should NOT contain preamble
            expect(result.tests[0].failureMessage ?? '').not.toContain('Preamble');
        });
    });

    describe('FINAL MUTATION KILLERS: Remaining survivors', () => {
        it('KILLS line 152: (test.status === "skipped") to true', () => {
            // Mutation 110: test.status === 'skipped' -> true
            // If replaced with true, would treat ALL tests as skipped
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]
  error: Test error
✗ should fail [0.05ms]

 1 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // With mutation, skipped branch would execute for passed/failed tests
            // This would increment skipped counter and return false (not collecting errors)
            expect(result.passed).toBe(1);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(0); // NOT 2!
            expect(result.totalTests).toBe(2);

            // Also, failed test should still collect error (since it returns false, collectingError becomes false)
            expect(result.tests[1].failureMessage).toContain('Test error');
        });

        it('should not derive a pass count when the skipped tests already make up the Ran total', () => {
            const output = `bun test v1.1.0

 0 pass
 3 skip
 0 fail
Ran 3 tests across 1 file.`;
            const result = parseBunTestOutput(output, '');

            expect(result.passed).toBe(0);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(3);
            expect(result.totalTests).toBe(3);
        });

        it('leaves what came before the file header out of the first report', () => {
            const output = `bun test v1.1.0

Random preamble text
More preamble
tests/example.test.ts:
  error: Actual error
  at file.ts:10
✗ should fail [0.05ms]

 0 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Should only have the actual error, not preamble
            expect(result.tests[0].failureMessage).toContain('Actual error');
            expect(result.tests[0].failureMessage ?? '').not.toContain('Random preamble');
            expect(result.tests[0].failureMessage ?? '').not.toContain('More preamble');
        });

        it('gives passing tests before a failure no failure message', () => {
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ first pass [0.12ms]
✓ second pass [0.08ms]
  error: Error message
✗ should fail [0.05ms]

 2 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            // Passed tests should have no error message
            expect(result.tests[0].failureMessage).toBeUndefined();
            expect(result.tests[1].failureMessage).toBeUndefined();
            // Only failed test should have error
            expect(result.tests[2].failureMessage).toContain('Error message');
        });

        it('starts a report without a code frame at its error heading', () => {
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ should pass [0.12ms]
  random text the failing test printed
error: Real error
✗ should fail [0.05ms]

 1 pass
 1 fail
`;
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].failureMessage).toBeUndefined();
            expect(result.tests[1].failureMessage).toBe('error: Real error');
        });
    });

    // Feeds the dry-run completeness gate's Signal A: summary-only counts must count
    // TESTS, never per-ATTEMPT retry output. Fixtures below are byte-shapes captured from
    // real `bun test { retry: 2 }` runs (bun 1.3.14): a retried test that eventually passes
    // prints one error block per FAILED attempt (no ✗/✓/(fail) line at all for that test —
    // only the summary line reflects its final outcome), and a retried test that exhausts
    // all attempts prints one final "(fail) name (attempt N) [ms]" line, not one per attempt.
    describe('summaryPassed/summaryFailed/summarySkipped (retry-safe summary-only counts)', () => {
        it('counts a test that eventually passes after failed retry attempts as ONE pass, not one per attempt', () => {
            // Real bun 1.3.14 output shape for `test('flaky', () => {...}, { retry: 2 })`
            // that fails twice then passes, alongside one ordinary passing test.
            const output = `bun test v1.3.14 (0d9b296a)

retry.test.ts:
2 |
3 | let attempts = 0;
4 | test('flaky test retried', () => {
5 |   attempts++;
6 |   if (attempts < 3) {
7 |     throw new Error(\`fail attempt \${attempts}\`);
                                                  ^
error: fail attempt 1
      at <anonymous> (retry.test.ts:7:47)
2 |
3 | let attempts = 0;
4 | test('flaky test retried', () => {
5 |   attempts++;
6 |   if (attempts < 3) {
7 |     throw new Error(\`fail attempt \${attempts}\`);
                                                  ^
error: fail attempt 2
      at <anonymous> (retry.test.ts:7:47)

 2 pass
 0 fail
 2 expect() calls
Ran 2 tests across 1 file. [6.00ms]
`;
            const result = parseBunTestOutput(output, '');

            // Two per-attempt error blocks are present in the output, but summary-only
            // counts must reflect TWO TESTS (the retried one + the plain one), not attempts.
            expect(result.summaryPassed).toBe(2);
            expect(result.summaryFailed).toBe(0);
            expect(result.summarySkipped).toBe(0);
            // Existing max(perLine, summary) fields are untouched by this addition.
            expect(result.passed).toBe(2);
            expect(result.failed).toBe(0);
        });

        it('counts a test that exhausts all retry attempts as ONE fail, not one per attempt', () => {
            // Real bun 1.3.14 output shape for a retry:2 test that always fails, alongside
            // one ordinary passing test — bun prints THREE error blocks (one per attempt)
            // but only the FINAL attempt gets a "(fail) ... (attempt 3)" line.
            const output = `bun test v1.3.14 (0d9b296a)

always-fail-retry.test.ts:
1 | import { test, expect } from 'bun:test';
2 | let n = 0;
3 | test('always fails retried', () => {
4 |   n++;
5 |   expect(1).toBe(2);
                ^
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (always-fail-retry.test.ts:5:13)
1 | import { test, expect } from 'bun:test';
2 | let n = 0;
3 | test('always fails retried', () => {
4 |   n++;
5 |   expect(1).toBe(2);
                ^
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (always-fail-retry.test.ts:5:13)
1 | import { test, expect } from 'bun:test';
2 | let n = 0;
3 | test('always fails retried', () => {
4 |   n++;
5 |   expect(1).toBe(2);
                ^
error: expect(received).toBe(expected)

Expected: 2
Received: 1

      at <anonymous> (always-fail-retry.test.ts:5:13)
(fail) always fails retried (attempt 3) [0.02ms]

 1 pass
 1 fail
 2 expect() calls
Ran 2 tests across 1 file. [6.00ms]
`;
            const result = parseBunTestOutput(output, '');

            expect(result.summaryPassed).toBe(1);
            expect(result.summaryFailed).toBe(1);
            expect(result.summarySkipped).toBe(0);
        });

        it('summary fields come from the summary line even when it disagrees with per-line counts', () => {
            // Directly pins that summaryPassed/summaryFailed/summarySkipped are sourced from
            // the ' N pass'/' N fail'/' N skip' lines ONLY — never from per-line ✓/✗/⏭ counts,
            // unlike passed/failed/skipped which take Math.max(perLine, summary).
            const output = `bun test v1.1.0

tests/example.test.ts:
✓ only one per-line pass [0.05ms]

 5 pass
 3 fail
 2 skip
`;
            const result = parseBunTestOutput(output, '');

            expect(result.summaryPassed).toBe(5);
            expect(result.summaryFailed).toBe(3);
            expect(result.summarySkipped).toBe(2);
            // The existing max()-based fields take the LARGER summary-line values here.
            expect(result.passed).toBe(5);
            expect(result.failed).toBe(3);
            expect(result.skipped).toBe(2);
        });

        it('summary fields default to 0 when no summary line is present', () => {
            const result = parseBunTestOutput('no recognizable output at all', '');
            expect(result.summaryPassed).toBe(0);
            expect(result.summaryFailed).toBe(0);
            expect(result.summarySkipped).toBe(0);
            expect(result.summaryTodo).toBe(0);
            expect(result.summaryErrors).toBe(0);
        });

        it('reads bun\'s " N todo" summary line, which counts todo tests apart from skipped ones', () => {
            // Real bun 1.4.2 summary for 17 passing, 5 skipped and 2 pending tests.
            const result = parseBunTestOutput('', ' 17 pass\n 5 skip\n 2 todo\n 0 fail\nRan 24 tests across 3 files. [49.00ms]\n');

            expect(result.summaryPassed).toBe(17);
            expect(result.summarySkipped).toBe(5);
            expect(result.summaryTodo).toBe(2);
            expect(result.summaryFailed).toBe(0);
        });

        it('takes the last " N todo" line', () => {
            const result = parseBunTestOutput(' 9 todo\n', ' 1 pass\n 3 todo\n 0 fail\n');

            expect(result.summaryTodo).toBe(3);
        });

        it('reads the summary under FORCE_COLOR, where bun puts the colour code between the space and the count of the skip and todo lines', () => {
            // Byte-exact bun 1.4.2 (and 1.3.7) summary with FORCE_COLOR=1.
            const stderr = '\u001B[0m\u001B[32m 17 pass\u001B[0m\n \u001B[0m\u001B[33m5 skip\u001B[0m\n \u001B[0m\u001B[35m2 todo\u001B[0m\n'
              + '\u001B[0m\u001B[2m 0 fail\u001B[0m\nRan 24 tests across 3 files. \u001B[0m\u001B[2m[\u001B[1m9.00ms\u001B[0m\u001B[2m]\u001B[0m\n';
            const result = parseBunTestOutput('', stderr);

            expect(result.summaryPassed).toBe(17);
            expect(result.summarySkipped).toBe(5);
            expect(result.summaryTodo).toBe(2);
            expect(result.summaryFailed).toBe(0);
        });

        it('reads the --dots summary under FORCE_COLOR, which has no leading space at all', () => {
            // Byte-exact bun 1.4.2 `--dots` summary with FORCE_COLOR=1.
            const stderr = '\u001B[0m\u001B[32m17 pass\u001B[0m\n\u001B[0m\u001B[33m5 skip\u001B[0m\n\u001B[0m\u001B[35m2 todo\u001B[0m\n'
              + '\u001B[0m\u001B[2m0 fail\u001B[0m\nRan 24 tests across 3 files. \u001B[0m\u001B[2m[\u001B[1m9.00ms\u001B[0m\u001B[2m]\u001B[0m\n';
            const result = parseBunTestOutput('..............\n', stderr);

            expect(result.summaryPassed).toBe(17);
            expect(result.summarySkipped).toBe(5);
            expect(result.summaryTodo).toBe(2);
            expect(result.summaryFailed).toBe(0);
            expect(result.passed).toBe(17);
        });
    });

    // Fixtures captured from real `bun test` runs (bun 1.4.2, stdout/stderr piped, CLAUDECODE
    // unset) — only the absolute fixture path is replaced with /project. A file that fails to
    // load prints an "Unhandled error between tests" block and NO (fail) line; the only
    // machine-readable trace of it is the ' N error' summary line (plus ' N fail' when the
    // failure happened at import time).
    describe('summaryErrors (bun\'s " N error" summary line)', () => {
        it('counts the error line for a source module that throws at import', () => {
            const stderr = [
                '',
                'tests/mod.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '1 | const cfg: any = undefined;',
                '                     ^',
                'TypeError: undefined is not an object (evaluating \'(void 0).thing\')',
                '      at /project/src/mod.ts:1:18',
                '-------------------------------',
                '',
                '',
                'tests/other.test.ts:',
                '(pass) other ok [0.04ms]',
                '',
                ' 1 pass',
                ' 1 fail',
                ' 1 error',
                ' 1 expect() calls',
                'Ran 2 tests across 2 files. [6.00ms]',
                '',
            ].join('\n');
            const result = parseBunTestOutput('bun test v1.4.2 (744846f84)\n', stderr);

            expect(result.summaryErrors).toBe(1);
            expect(result.summaryFailed).toBe(1);
            expect(result.tests.filter(t => t.status === 'failed')).toEqual([]);
        });

        it('counts the error line when a describe body throws (0 fail, 1 error — no failure count at all)', () => {
            const stderr = [
                '',
                'tests/describe-throws.test.ts:',
                '',
                '# Unhandled error between tests',
                '-------------------------------',
                '5 |     throw new ReferenceError(\'describe body threw for real\');',
                '                                                               ^',
                'ReferenceError: describe body threw for real',
                '      at <anonymous> (/project/tests/describe-throws.test.ts:5:60)',
                '-------------------------------',
                '',
                '',
                ' 3 pass',
                ' 0 fail',
                ' 1 error',
                ' 3 expect() calls',
                'Ran 3 tests across 3 files. [11.00ms]',
                '',
            ].join('\n');
            const result = parseBunTestOutput('bun test v1.4.2 (744846f84)\n', stderr);

            expect(result.summaryErrors).toBe(1);
            expect(result.failed).toBe(0);
        });

        it('reads the error count through bun\'s ANSI colouring (FORCE_COLOR), where the colour code sits between the space and the digit', () => {
            // Byte-exact tail of a FORCE_COLOR=1 run: ' \x1B[0m\x1B[31m1 error\x1B[0m'.
            const stderr = '\u001B[0m\u001B[32m 3 pass\u001B[0m\n\u001B[0m\u001B[2m 0 fail\u001B[0m\n \u001B[0m\u001B[31m1 error\u001B[0m\n 3 expect() calls\n';
            const result = parseBunTestOutput('', stderr);

            expect(result.summaryErrors).toBe(1);
        });

        it('accepts the plural form and multi-digit counts', () => {
            const result = parseBunTestOutput('', ' 0 pass\n 12 errors\n');
            expect(result.summaryErrors).toBe(12);
        });

        it('takes the LAST matching line: bun prints its summary last, so a test\'s own "0 errors" line before it cannot mask the real count', () => {
            // A test that logs a whole line "0 errors" (e.g. a linter-style report) reaches
            // the output before bun's summary; the first match would report 0 here.
            const stdout = 'bun test v1.4.2 (744846f84)\n0 errors\n';
            const stderr = [
                'tests/mod.test.ts:',
                '(pass) a [0.1ms]',
                '  0 errors',
                '',
                '# Unhandled error between tests',
                '',
                ' 1 pass',
                ' 1 fail',
                ' 1 error',
                ' 2 expect() calls',
                'Ran 2 tests across 1 file. [5.00ms]',
            ].join('\n');

            expect(parseBunTestOutput(stdout, stderr).summaryErrors).toBe(1);
        });

        it('takes the last match when several whole lines look like the summary', () => {
            expect(parseBunTestOutput('', ' 0 pass\n3 errors\n 7 errors\n 2 errors\n').summaryErrors).toBe(2);
        });

        it('takes the last match across stdout and stderr, which are joined stdout first', () => {
            expect(parseBunTestOutput(' 0 pass\n9 errors\n', ' 4 errors\n').summaryErrors).toBe(4);
        });

        it('does not mistake an error message that merely mentions errors for the summary line', () => {
            // Only a whole summary-shaped line counts; prose must not, even between the count lines.
            const stderr = '(fail) validates [1ms]\n\n 0 pass\n 1 fail\nerror: expected 2 errors but got 3 errors\n';
            const result = parseBunTestOutput('', stderr);

            expect(result.summaryErrors).toBe(0);
        });

        it('rejects a summary-shaped line that carries trailing prose or punctuation', () => {
            expect(parseBunTestOutput('', ' 0 pass\n 2 errors in module\n').summaryErrors).toBe(0);
            expect(parseBunTestOutput('', ' 0 pass\n 1 error:\n').summaryErrors).toBe(0);
        });

        it('tolerates trailing whitespace after the summary word', () => {
            expect(parseBunTestOutput('', ' 0 pass\n 1 error \t \n').summaryErrors).toBe(1);
        });

        it('accepts no indentation and indentation of several spaces and tabs', () => {
            expect(parseBunTestOutput('', ' 0 pass\n5 errors\n').summaryErrors).toBe(5);
            expect(parseBunTestOutput('', ' 0 pass\n   \t6 errors\n').summaryErrors).toBe(6);
        });

        it('accepts more than one space or tab between the count and the word', () => {
            expect(parseBunTestOutput('', ' 0 pass\n 7  errors\n').summaryErrors).toBe(7);
            expect(parseBunTestOutput('', ' 0 pass\n 8\t error\n').summaryErrors).toBe(8);
        });
    });

    describe('summary counts take the LAST matching line (test-printed lookalikes cannot mask the real summary)', () => {
        // bun prints its summary after everything a test can log, so when a test's own
        // console output contains a whole line shaped like a summary line, the LAST
        // match is the real one. The per-test lines are deliberately absent so the
        // summary counts are the only source of the totals.
        it('ignores test-printed " N pass" / " N fail" / " N skip" lines that precede the real summary', () => {
            const stdout = 'bun test v1.4.2 (744846f84)\n 3 pass\n 9 fail\n 5 skip\n';
            const stderr = ' 2 pass\n 1 fail\n 4 skip\nRan 7 tests across 1 file. [5.00ms]\n';
            const result = parseBunTestOutput(stdout, stderr);

            expect(result.passed).toBe(2);
            expect(result.failed).toBe(1);
            expect(result.skipped).toBe(4);
            expect(result.summaryPassed).toBe(2);
            expect(result.summaryFailed).toBe(1);
            expect(result.summarySkipped).toBe(4);
        });

        it('keeps the real summary when an earlier lookalike is LARGER than it (max() must not resurrect it)', () => {
            const result = parseBunTestOutput('', ' 100 pass\n 50 fail\n 25 skip\n 1 pass\n 0 fail\n 0 skip\n');

            expect(result.passed).toBe(1);
            expect(result.failed).toBe(0);
            expect(result.skipped).toBe(0);
            expect(result.summaryPassed).toBe(1);
            expect(result.summaryFailed).toBe(0);
            expect(result.summarySkipped).toBe(0);
        });

        it('takes the last "Bailed out after N failures" line', () => {
            const result = parseBunTestOutput('', 'Bailed out after 9 failures\n 0 pass\n 1 fail\nBailed out after 2 failures\n');

            expect(result.failed).toBe(2);
        });

        it('takes the last "Ran N tests" line for the fallback total', () => {
            const result = parseBunTestOutput('', 'Ran 99 tests across 1 file.\nRan 4 tests across 1 file. [5.00ms]\n');

            expect(result.passed).toBe(4);
            expect(result.summaryPassed).toBe(0);
        });

        it('takes the last line across stdout and stderr, which are joined stdout first', () => {
            const result = parseBunTestOutput(' 8 pass\n', ' 3 pass\n');

            expect(result.summaryPassed).toBe(3);
        });

        it('still reads a lone summary line (no regression for the ordinary single-match case)', () => {
            const result = parseBunTestOutput('', ' 6 pass\n 2 fail\n 1 skip\n');

            expect(result.summaryPassed).toBe(6);
            expect(result.summaryFailed).toBe(2);
            expect(result.summarySkipped).toBe(1);
        });
    });

    describe('GitHub Actions workflow-command decorated output', () => {
        // Fixture provenance: bun-main (1.4.0-canary lineage) prints each test-file
        // header as `::group::tests/foo.test.ts:` when GITHUB_ACTIONS is set AND
        // CLAUDECODE is unset (bun's is_ai_agent() suppresses the prefix inside
        // Claude Code sessions). These fixtures reproduce that CI-only console
        // shape — stock bun and any local run inside Claude Code will NOT print
        // it, so do not "fix" these fixtures against locally-observed output.

        it('parses a ::group::-prefixed file header and prefixes the immediately following (fail) line (header must win over workflow-command skip)', () => {
            const output = [
                '::group::tests/foo.test.ts:',
                '(fail) Suite > kills the mutant [0.42ms]',
                '  error: expect(received).toBe(expected)',
                '',
                ' 0 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            expect(result.failed).toBe(1);
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0]).toMatchObject({
                name:   'tests/foo.test.ts > Suite > kills the mutant',
                status: 'failed',
                file:   'tests/foo.test.ts',
            });
        });

        it.each(['tests/foo_test.ts', 'tests/foo_spec.cts', 'tests/foo.test.cjs', 'tests/foo.Test.TS'])('recognises the file header %s (any name form bun runs)', (file) => {
            const output = [
                `${file}:`,
                '(fail) Suite > kills the mutant [0.42ms]',
                '',
                ' 0 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0]).toMatchObject({
                name: `${file} > Suite > kills the mutant`,
                file,
            });
        });

        it('parses ✓/✗ lines under a ::group:: header with the full prefixed name', () => {
            const output = [
                '::group::tests/bar.test.ts:',
                '✓ passes [0.10ms]',
                '✗ fails [0.20ms]',
                '  error: boom',
                '::endgroup::',
                '',
                ' 1 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            expect(result.tests[0].name).toBe('tests/bar.test.ts > passes');
            expect(result.tests[1].name).toBe('tests/bar.test.ts > fails');
        });

        it('skips workflow-command lines while collecting a failure message', () => {
            const output = [
                '::group::tests/foo.test.ts:',
                '  error: expect(received).toBe(expected)',
                '::error file=tests/foo.test.ts,line=12::expect(received).toBe(expected)',
                '::warning file=tests/foo.test.ts::flaky test detected',
                '::notice::some notice',
                '::debug::internal detail',
                '::add-mask::secretvalue',
                '::add-matcher::path/to/matcher.json',
                '::remove-matcher owner=eslint::',
                '(fail) Suite > kills the mutant [0.42ms]',
                '::endgroup::',
                '',
                ' 0 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].failureMessage).toBe('error: expect(received).toBe(expected)');
            expect(result.tests[0].failureMessage).not.toContain('::');
        });

        it('skips non-header ::group::Section lines entirely', () => {
            const output = [
                '::group::Install dependencies',
                'tests/foo.test.ts:',
                '  error: boom',
                '::group::Some Section',
                '✗ fails [0.20ms]',
                '',
                ' 0 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            // The non-header group line must not set currentFile or leak into the error
            expect(result.tests).toHaveLength(1);
            expect(result.tests[0].name).toBe('tests/foo.test.ts > fails');
            expect(result.tests[0].failureMessage).toBe('error: boom');
            expect(result.tests[0].failureMessage).not.toContain('Some Section');
        });

        it('recognises headers with @scope, spaces, and cts/cjs extensions', () => {
            const output = [
                'packages/@scope/pkg/foo.test.ts:',
                '✓ scoped [0.10ms]',
                'dir with space/foo.spec.tsx:',
                '✓ spaced [0.10ms]',
                'src/foo.test.cts:',
                '✓ commonjs ts [0.10ms]',
                'src/foo.test.cjs:',
                '✓ commonjs js [0.10ms]',
                '',
                ' 4 pass',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            expect(result.tests).toHaveLength(4);
            expect(result.tests[0].name).toBe('packages/@scope/pkg/foo.test.ts > scoped');
            expect(result.tests[1].name).toBe('dir with space/foo.spec.tsx > spaced');
            expect(result.tests[2].name).toBe('src/foo.test.cts > commonjs ts');
            expect(result.tests[3].name).toBe('src/foo.test.cjs > commonjs js');
        });

        it('does not treat stack-trace or line-number lines as file headers (no-colon-in-path anchor)', () => {
            const output = [
                'tests/a.test.ts:',
                '  at tests/foo.test.ts:12:5',
                'tests/foo.test.ts:12:',
                '✗ first fails [0.10ms]',
                '✓ second [0.10ms]',
                '',
                ' 1 pass',
                ' 1 fail',
            ].join('\n');
            const result = parseBunTestOutput(output, '');

            // Neither the stack-trace line nor the line-number-suffixed line may
            // change currentFile — both tests stay under tests/a.test.ts.
            expect(result.tests[0].name).toBe('tests/a.test.ts > first fails');
            expect(result.tests[1].name).toBe('tests/a.test.ts > second');
            // The stack-trace line is still collected as part of the error message
            expect(result.tests[0].failureMessage).toContain('at tests/foo.test.ts:12:5');
            expect(result.tests[0].failureMessage).toContain('tests/foo.test.ts:12:');
        });
    });
});

describe('failedLines', () => {
    const lines = (stderr: string): string[] => parseBunTestOutput('', stderr).failedLines;

    it('holds each failing test\'s line as printed, after its file', () => {
        expect(lines('a.test.ts:\n(fail)  x\t [0.03ms]\n✗ y\rz\n(fail)  [1ms]\n(fail) \n 0 pass\n 4 fail\nRan 4 tests across 1 file. [1ms]\n'))
            .toEqual(['a.test.ts >  x\t [0.03ms]', 'a.test.ts > y\rz', 'a.test.ts >  [1ms]', 'a.test.ts > ']);
    });

    it('is only the last line that looks like one when bun stopped at its first failure', () => {
        expect(lines('error: oops\n(fail) o\n(fail) p [0.09ms]\n(fail) q [0.05ms]\nRan 2 tests across 1 file. [1ms]\nBailed out after 1 failure\n')).toEqual(['q [0.05ms]']);
    });

    it('is empty when more lines look like one than bun counted failures', () => {
        expect(lines('error: oops\n(fail) p [0.09ms]\n(fail) q [0.05ms]\n 1 pass\n 1 fail\nRan 2 tests across 1 file. [1ms]\n')).toEqual([]);
        expect(lines('(fail) p\n(fail) q\n(fail) r\nRan 3 tests across 1 file. [1ms]\nBailed out after 2 failures\n')).toEqual([]);
    });

    const RULE = '-------------------------------';

    it('holds no line of an error raised outside the tests, nor takes a file header from one', () => {
        const output = `a.test.ts:\n\n# Unhandled error between tests\n${RULE}\nerror: oops\n(fail) p [0.09ms]\nb.test.ts:\n${RULE}\n\n(fail) q\n 0 pass\n 2 fail\n 1 error\nRan 2 tests across 1 file. [1ms]\n`;
        expect(lines(output)).toEqual(['a.test.ts > q']);
        expect(parseBunTestOutput('', output).tests.map(({ name }) => name)).toEqual(['a.test.ts > q']);
    });

    it.each([
        ['a block bun was cut off in', `# Unhandled error between tests\n${RULE}\n(fail) q\n`],
        ['a marker with no rule below it', `# Unhandled error between tests\n(fail) q\n${RULE}\n`],
        ['a marker that ends the output', '(fail) q\n# Unhandled error between tests'],
        ['a rule with no marker', `x\n${RULE}\n(fail) q\n${RULE}\n`],
    ])('keeps the lines around %s', (_what, output) => {
        expect(lines(output)).toEqual(['q']);
    });

    it('is every line when bun printed no summary to count them by', () => {
        expect(lines('(fail) p\n(fail) q\n')).toEqual(['p', 'q']);
    });
});
