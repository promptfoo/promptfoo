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

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_PATH, runCli } from './runCli';

const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');
const OUTPUT_DIR = path.resolve(__dirname, '.temp-output-assertions');

function evalJson(config: string, output = config, args: string[] = []) {
  const configPath = path.join(FIXTURES_DIR, 'configs', `${config}.yaml`);
  const outputPath = path.join(OUTPUT_DIR, `${output}-output.json`);
  const { exitCode } = runCli(['eval', '-c', configPath, ...args, '-o', outputPath, '--no-cache']);
  expect(exitCode).toBe(0);
  return JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
}

describe('Output and Assertion Variants Smoke Tests', () => {
  beforeAll(() => {
    // Verify the built binary exists
    if (!fs.existsSync(CLI_PATH)) {
      throw new Error(`Built CLI not found at ${CLI_PATH}. Run 'npm run build' first.`);
    }

    // Create output directory for test artifacts
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    // Clean up output directory
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('5.1.8 contains-all Assertion', () => {
    it('5.1.8 - contains-all requires all values present', () => {
      const parsed = evalJson('contains-all-assertion', 'contains-all');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.9 contains-any Assertion', () => {
    it('5.1.9 - contains-any requires at least one value present', () => {
      const parsed = evalJson('contains-any-assertion', 'contains-any');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.9b Quoted Comma Parsing in Contains Assertions', () => {
    it('5.1.9b - quoted commas are preserved in contains-any, contains-all, icontains-any, icontains-all', () => {
      const parsed = evalJson('contains-quoted-commas');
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
      const parsed = evalJson('levenshtein-assertion', 'levenshtein');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.11 cost Assertion', () => {
    it('5.1.11 - cost assertion checks cost threshold', () => {
      const parsed = evalJson('cost-assertion', 'cost');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.12 latency Assertion', () => {
    it('5.1.12 - latency assertion checks response time', () => {
      const parsed = evalJson('latency-assertion', 'latency');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('5.1.7b contains-json with JSON Schema', () => {
    it('5.1.7b - contains-json validates against JSON Schema', () => {
      const parsed = evalJson('json-schema-assertion', 'json-schema');

      expect(parsed.results.results[0].success).toBe(true);
      // Should have 2 assertions (is-json and contains-json with schema)
      expect(parsed.results.results[0].gradingResult.componentResults.length).toBe(2);
    });
  });

  describe('5.2.1b Inline JavaScript Assertion', () => {
    it('5.2.1b - inline JavaScript expression evaluates correctly', () => {
      const parsed = evalJson('inline-js-assertion', 'inline-js');

      expect(parsed.results.results[0].success).toBe(true);
    });
  });

  describe('7.1.2 Provider Label', () => {
    it('7.1.2 - provider label appears in output', () => {
      const parsed = evalJson('provider-label');

      // Check that the custom label appears in the output
      expect(parsed.results.prompts[0].provider).toContain('My Custom Echo Provider');
    });
  });

  describe('2.1.2 YAML Anchors', () => {
    it('2.1.2 - YAML anchors and aliases work correctly', () => {
      const parsed = evalJson('yaml-anchors');

      // Should have 2 test results (Alice and Bob)
      expect(parsed.results.results.length).toBe(2);
      // Both should pass
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[1].success).toBe(true);
    });
  });

  describe('4.3.5 JSON Chat Format Prompt', () => {
    it('4.3.5 - JSON chat format prompt loads correctly', () => {
      const parsed = evalJson('json-prompt');

      expect(parsed.results.results[0].success).toBe(true);
      // Verify the chat format was parsed (output should contain ChatTest)
      expect(parsed.results.results[0].response.output).toContain('ChatTest');
    });
  });

  describe('1.4.6b Repeat Flag Count', () => {
    it('1.4.6b - --repeat flag produces correct number of results', () => {
      const parsed = evalJson('simple-repeat', 'repeat-count', ['--repeat', '3']);

      // With 1 test and repeat=3, should have 3 results
      expect(parsed.results.results.length).toBe(3);
    });
  });

  describe('1.4.7b Verbose Flag', () => {
    it('1.4.7b - --verbose produces additional output', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/basic.yaml');

      const { stdout, exitCode } = runCli(['eval', '-c', configPath, '--verbose', '--no-cache']);

      expect(exitCode).toBe(0);
      // Verbose mode should include configuration info or debug messages
      expect(stdout.length).toBeGreaterThan(100);
    });
  });

  describe('1.4.3b YAML Output', () => {
    it('1.4.3b - YAML output contains expected structure', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/basic.yaml');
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
      const parsed = evalJson('basic', 'description', ['--description', 'Test run description']);

      // Description should appear in config
      expect(parsed.config.description).toContain('Test run description');
    });
  });

  describe('1.4.5b Max Concurrency', () => {
    it('1.4.5b - --max-concurrency 1 runs tests sequentially', () => {
      const parsed = evalJson('multi-test', 'max-concurrency', ['--max-concurrency', '1']);

      // All 5 tests should complete
      expect(parsed.results.results.length).toBe(5);
      // All should pass
      expect(parsed.results.stats.successes).toBe(5);
    });
  });
});
