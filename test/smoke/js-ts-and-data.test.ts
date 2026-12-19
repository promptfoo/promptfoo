/**
 * Smoke tests for JS/TS configs, providers, data loading, and script assertions.
 *
 * Tests JavaScript/TypeScript configuration files, custom providers,
 * various data loading formats, and script-based assertions.
 *
 * @see docs/plans/smoke-tests.md for the full checklist
 */
import * as fs from 'fs';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_PATH, runCli } from './runCli';

const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');
const CONFIGS_DIR = path.resolve(FIXTURES_DIR, 'configs');
const FRONTEND_TS_PROJECT_DIR = path.resolve(FIXTURES_DIR, 'frontend-ts-provider');
const OUTPUT_DIR = path.resolve(__dirname, '.temp-output-jsts');

describe('JavaScript/TypeScript Config Smoke Tests', () => {
  beforeAll(() => {
    if (!fs.existsSync(CLI_PATH)) {
      throw new Error(`Built CLI not found at ${CLI_PATH}. Run 'npm run build' first.`);
    }
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('2.3 JavaScript Configs', () => {
    it('2.3.1 - CJS config with module.exports object', () => {
      const configPath = path.join(CONFIGS_DIR, 'config-cjs.cjs');
      const outputPath = path.join(OUTPUT_DIR, 'cjs-config-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('CJS');
    });

    it('2.3.5 - ESM config with export default', () => {
      const configPath = path.join(CONFIGS_DIR, 'config-esm.mjs');
      const outputPath = path.join(OUTPUT_DIR, 'esm-config-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('ESM');
    });
  });

  describe('2.4 TypeScript Configs', () => {
    it('2.4.1 - TypeScript config with export default', () => {
      const configPath = path.join(CONFIGS_DIR, 'config-ts.ts');
      const outputPath = path.join(OUTPUT_DIR, 'ts-config-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('TypeScript');
    });
  });
});

describe('JavaScript/TypeScript Provider Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('3.2 JavaScript Providers', () => {
    it('3.2.1 - CJS provider class with module.exports', () => {
      const configPath = path.join(CONFIGS_DIR, 'provider-cjs.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'cjs-provider-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('CJS Echo:');
    });

    it('3.2.4 - ESM provider class with export default', () => {
      const configPath = path.join(CONFIGS_DIR, 'provider-esm.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'esm-provider-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('ESM Echo:');
    });

    it('does not replay a CLI provider when its library evaluation exhausts retries', () => {
      const configPath = path.join(CONFIGS_DIR, 'provider-recursive-eval.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'recursive-eval-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
        env: {
          PROMPTFOO_CONFIG_DIR: path.join(OUTPUT_DIR, 'recursive-eval-config'),
          PROMPTFOO_DISABLE_ADAPTIVE_SCHEDULER: 'false',
        },
      });

      expect(exitCode).toBe(100);
      const { results } = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
      expect(results.results).toEqual([
        expect.objectContaining({
          success: false,
          score: 0,
          error: expect.stringMatching(/rate limit exceeded.*after 2 attempts/i),
          response: expect.objectContaining({
            output: 'Too many requests',
            metadata: expect.objectContaining({ outerCalls: 1, childCalls: 2 }),
          }),
        }),
      ]);
    });

    it('3.2.5 - skill-used assertion passes with local ESM provider metadata', () => {
      const configPath = path.join(CONFIGS_DIR, 'skill-used-provider-esm.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'skill-used-provider-esm-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      expect(result.success).toBe(true);
      expect(result.response.output).toContain('Skill smoke:');
      expect(result.response.metadata.skillCalls).toEqual([
        {
          name: 'smoke-skill',
          source: 'tool',
        },
        {
          name: 'errored-smoke-skill',
          source: 'tool',
          is_error: true,
        },
      ]);
      expect(result.gradingResult.componentResults).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            pass: true,
            assertion: expect.objectContaining({ type: 'skill-used' }),
          }),
          expect.objectContaining({
            pass: true,
            assertion: expect.objectContaining({ type: 'not-skill-used' }),
          }),
        ]),
      );
    });

    it.each([
      { number: '3.2.6', kind: 'errored', field: 'skillCalls', other: 'attemptedSkillCalls' },
      { number: '3.2.7', kind: 'attempted', field: 'attemptedSkillCalls', other: 'skillCalls' },
    ])(
      '$number - not-skill-used rejects $kind local ESM skill metadata',
      ({ kind, field, other }) => {
        const configPath = path.join(CONFIGS_DIR, `not-skill-used-${kind}-provider-esm.yaml`);
        const outputPath = path.join(OUTPUT_DIR, `not-skill-used-${kind}-provider-esm-output.json`);
        const skillName = `${kind}-smoke-skill`;

        const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
          cwd: CONFIGS_DIR,
        });
        expect(exitCode).toBe(100);

        const parsed = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
        const result = parsed.results.results[0];
        const expectedCall = expect.objectContaining({ name: skillName });
        expect(result.response.metadata[field]).toContainEqual(expectedCall);
        expect(result.response.metadata[other]).not.toContainEqual(expectedCall);
        expect(result.success).toBe(false);
        expect(result.gradingResult.componentResults).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              pass: false,
              reason: expect.stringContaining(
                `Forbidden skill(s) were used or attempted: ${skillName}`,
              ),
              assertion: expect.objectContaining({ type: 'not-skill-used' }),
            }),
          ]),
        );
      },
    );
  });

  describe('3.3 TypeScript Providers', () => {
    it('3.3.1 - TypeScript provider class with export default', () => {
      const configPath = path.join(CONFIGS_DIR, 'provider-ts.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'ts-provider-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('TypeScript Echo:');
    });

    it('3.3.2 - TypeScript provider class with transitive TypeScript imports', () => {
      const configPath = path.join(CONFIGS_DIR, 'provider-ts-transitive.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'ts-provider-transitive-output.json');

      const { exitCode, stderr } = runCli(
        ['eval', '-c', configPath, '-o', outputPath, '--no-cache'],
        {
          cwd: CONFIGS_DIR,
        },
      );

      expect(exitCode, stderr).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('TypeScript Transitive Echo:');
    });

    it('3.3.3 - TypeScript provider with enum and tsconfig path alias', () => {
      const configPath = path.join(FRONTEND_TS_PROJECT_DIR, 'promptfooconfig.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'ts-provider-frontend-output.json');

      const { exitCode, stderr } = runCli(
        ['eval', '-c', configPath, '-o', outputPath, '--no-cache'],
        {
          cwd: FRONTEND_TS_PROJECT_DIR,
          env: {
            PROMPTFOO_CONFIG_DIR: path.join(OUTPUT_DIR, 'frontend-ts-config'),
            PROMPTFOO_LOG_DIR: path.join(OUTPUT_DIR, 'frontend-ts-logs'),
          },
        },
      );

      expect(exitCode, stderr).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
      expect(parsed.results.results[0].response.output).toContain('frontend enum: hello frontend');
    });
  });
});

describe('Data Loading Format Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('4.2 Tests Loading', () => {
    it('4.2.4 - loads tests from JSONL file', () => {
      const configPath = path.join(CONFIGS_DIR, 'jsonl-tests.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'jsonl-tests-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have 3 test results (Eve, Frank, Grace from JSONL)
      expect(parsed.results.results.length).toBe(3);

      const outputs = parsed.results.results.map(
        (r: { response: { output: string } }) => r.response.output,
      );
      expect(outputs.some((o: string) => o.includes('Eve'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Frank'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Grace'))).toBe(true);
    });

    it('4.2.5 - loads tests from external YAML file', () => {
      const configPath = path.join(CONFIGS_DIR, 'yaml-tests.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'yaml-tests-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have 2 test results (Henry, Ivy from YAML)
      expect(parsed.results.results.length).toBe(2);

      const outputs = parsed.results.results.map(
        (r: { response: { output: string } }) => r.response.output,
      );
      expect(outputs.some((o: string) => o.includes('Henry'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Ivy'))).toBe(true);
    });
  });
});

describe('Script Assertion Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('5.2 Script Assertions', () => {
    it('5.2.2 - JavaScript file assertion', () => {
      const configPath = path.join(CONFIGS_DIR, 'js-assertion.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'js-assertion-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: CONFIGS_DIR,
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
    });

    it('5.2.5 - Python file assertion', () => {
      const configPath = path.join(CONFIGS_DIR, 'python-assertion.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'python-assertion-output.json');

      const { exitCode, stdout, stderr } = runCli(
        ['eval', '-c', configPath, '-o', outputPath, '--no-cache'],
        { cwd: CONFIGS_DIR },
      );

      // Python may not be available in all environments
      if (exitCode !== 0) {
        const output = stdout + stderr;
        if (output.toLowerCase().includes('python') && output.toLowerCase().includes('not found')) {
          return;
        }
      }

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
    });
  });
});
