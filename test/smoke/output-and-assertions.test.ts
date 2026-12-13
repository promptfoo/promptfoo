/**
 * Smoke tests for output formats and assertion variants.
 *
 * These tests verify:
 * - Additional assertion types (contains-all, contains-any, levenshtein, cost, latency, json-schema)
 * - Provider labels in output
 * - Inline JavaScript assertions
 * - YAML anchors/aliases
 * - JSON chat format prompts
 * - Repeat flag with count verification
 * - Verbose flag behavior
 * - YAML output format
 * - Description in JSON output
 * - Max concurrency flag
 *
 * @see docs/plans/smoke-tests.md for the full checklist
 */
import * as fs from 'fs';
import * as path from 'path';

import { beforeAll, describe, expect, it } from 'vitest';
import { CONFIGS_DIR, checkBuiltCli, runCli, runEvalFixture, setupOutputDir } from './runCli';

const OUTPUT_DIR = path.resolve(__dirname, '.temp-output-assertions');

describe('Output and Assertion Variants Smoke Tests', () => {
  beforeAll(checkBuiltCli);
  setupOutputDir(OUTPUT_DIR);

  describe('5.1.8 contains-all Assertion', () => {
    it('5.1.8 - contains-all requires all values present', () => {
      const outputPath = path.join(OUTPUT_DIR, 'contains-all-output.json');
      const parsed = runEvalFixture('contains-all-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.9 contains-any Assertion', () => {
    it('5.1.9 - contains-any requires at least one value present', () => {
      const outputPath = path.join(OUTPUT_DIR, 'contains-any-output.json');
      const parsed = runEvalFixture('contains-any-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.9b Quoted Comma Parsing in Contains Assertions', () => {
    it('5.1.9b - quoted commas are preserved in contains-any, contains-all, icontains-any, icontains-all', () => {
      const outputPath = path.join(OUTPUT_DIR, 'contains-quoted-commas-output.json');
      const parsed = runEvalFixture('contains-quoted-commas.yaml', outputPath);
      const results = parsed.results.results;

      // All 4 tests should pass (quoted comma values match the echo output)
      expect(results).toHaveLength(4);
      for (const result of results) {
        expect(result.success).toBe(true);
      }
    });
  });

  describe('5.1.10 levenshtein Assertion', () => {
    it('5.1.10 - levenshtein checks edit distance', () => {
      const outputPath = path.join(OUTPUT_DIR, 'levenshtein-output.json');
      const parsed = runEvalFixture('levenshtein-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.11 cost Assertion', () => {
    it('5.1.11 - cost assertion checks cost threshold', () => {
      const outputPath = path.join(OUTPUT_DIR, 'cost-output.json');
      const parsed = runEvalFixture('cost-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.12 latency Assertion', () => {
    it('5.1.12 - latency assertion checks response time', () => {
      const outputPath = path.join(OUTPUT_DIR, 'latency-output.json');
      const parsed = runEvalFixture('latency-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.7b contains-json with JSON Schema', () => {
    it('5.1.7b - contains-json validates against JSON Schema', () => {
      const outputPath = path.join(OUTPUT_DIR, 'json-schema-output.json');
      const parsed = runEvalFixture('json-schema-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
      // Should have 2 assertions (is-json and contains-json with schema)
      expect(parsed.results.results[0].gradingResult.componentResults.length).toBe(2);
    });
  });

  describe('5.2.1b Inline JavaScript Assertion', () => {
    it('5.2.1b - inline JavaScript expression evaluates correctly', () => {
      const outputPath = path.join(OUTPUT_DIR, 'inline-js-output.json');
      const parsed = runEvalFixture('inline-js-assertion.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('7.1.2 Provider Label', () => {
    it('7.1.2 - provider label appears in output', () => {
      const outputPath = path.join(OUTPUT_DIR, 'provider-label-output.json');
      const parsed = runEvalFixture('provider-label.yaml', outputPath);

      // Check that the custom label appears in the output
      expect(parsed.results.prompts[0].provider).toContain('My Custom Echo Provider');
    });
  });

  describe('2.1.2 YAML Anchors', () => {
    it('2.1.2 - YAML anchors and aliases work correctly', () => {
      const outputPath = path.join(OUTPUT_DIR, 'yaml-anchors-output.json');
      const parsed = runEvalFixture('yaml-anchors.yaml', outputPath);

      // Should have 2 test results (Alice and Bob)
      expect(parsed.results.results.length).toBe(2);
      // Both should pass
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[1].success).toBe(true);
    });
  });

  describe('4.3.5 JSON Chat Format Prompt', () => {
    it('4.3.5 - JSON chat format prompt loads correctly', () => {
      const outputPath = path.join(OUTPUT_DIR, 'json-prompt-output.json');
      const parsed = runEvalFixture('json-prompt.yaml', outputPath);

      expect(parsed.results.results[0].success).toBe(true);
      // Verify the chat format was parsed (output should contain ChatTest)
      expect(parsed.results.results[0].response.output).toContain('ChatTest');
    });
  });

  describe('1.4.6b Repeat Flag Count', () => {
    it('1.4.6b - --repeat flag produces correct number of results', () => {
      const outputPath = path.join(OUTPUT_DIR, 'repeat-count-output.json');
      const parsed = runEvalFixture('simple-repeat.yaml', outputPath, { flags: ['--repeat', '3'] });

      // With 1 test and repeat=3, should have 3 results
      expect(parsed.results.results.length).toBe(3);
    });
  });

  describe('1.4.7b Verbose Flag', () => {
    it('1.4.7b - --verbose produces additional output', () => {
      const configPath = path.join(CONFIGS_DIR, 'basic.yaml');

      const { stdout, exitCode } = runCli(['eval', '-c', configPath, '--verbose', '--no-cache']);

      expect(exitCode).toBe(0);
      // Verbose mode should include configuration info or debug messages
      expect(stdout.length).toBeGreaterThan(100);
    });
  });

  describe('1.4.3b YAML Output', () => {
    it('1.4.3b - YAML output contains expected structure', () => {
      const configPath = path.join(CONFIGS_DIR, 'basic.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'yaml-output.yaml');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);
      expect(fs.existsSync(outputPath)).toBe(true);

      const content = fs.readFileSync(outputPath, 'utf-8');
      // YAML output should contain results structure
      expect(content).toContain('results:');
      expect(content).toContain('success:');
    });
  });

  describe('1.11.1b Description in Output', () => {
    it('1.11.1b - description appears in JSON output', () => {
      const outputPath = path.join(OUTPUT_DIR, 'description-output.json');
      const parsed = runEvalFixture('basic.yaml', outputPath, {
        flags: ['--description', 'Test run description'],
      });

      // Description should appear in config
      expect(parsed.config.description).toContain('Test run description');
    });
  });

  describe('1.4.5b Max Concurrency', () => {
    it('1.4.5b - --max-concurrency 1 runs tests sequentially', () => {
      const outputPath = path.join(OUTPUT_DIR, 'max-concurrency-output.json');
      const parsed = runEvalFixture('multi-test.yaml', outputPath, {
        flags: ['--max-concurrency', '1'],
      });

      // All 5 tests should complete
      expect(parsed.results.results.length).toBe(5);
      // All should pass
      expect(parsed.results.stats.successes).toBe(5);
    });
  });
});
