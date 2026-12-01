/**
 * Smoke tests for config formats, providers, and data loading.
 *
 * These tests verify various configuration formats, provider types,
 * and data loading mechanisms work correctly.
 *
 * @see docs/plans/smoke-tests.md for the full checklist
 */

import { setTimeout as delay } from 'node:timers/promises';
import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { getOpenAiMissingApiKeyMessage } from '../providers/openai/shared';
import { CLI_PATH, runCli } from './runCli';

const FIXTURES_DIR = path.resolve(__dirname, 'fixtures');
const OUTPUT_DIR = path.resolve(__dirname, '.temp-output-configs');

describe('Config Format Smoke Tests', () => {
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

  it('scores a package provider and assertion installed outside the suite', () => {
    const directory = fs.mkdtempSync(path.join(OUTPUT_DIR, 'package-fallback-'));
    const suite = path.join(directory, 'suite');
    const prefix = path.join(directory, 'runtime');
    const extension = path.join(prefix, 'node_modules', 'smoke-extension');
    const output = path.join(directory, 'results.json');
    fs.mkdirSync(path.join(suite, 'evals'), { recursive: true });
    fs.mkdirSync(extension, { recursive: true });
    fs.writeFileSync(
      path.join(extension, 'package.json'),
      JSON.stringify({
        name: 'smoke-extension',
        type: 'module',
        exports: { './provider': './provider.js', './assertion': './assertion.js' },
      }),
    );
    fs.writeFileSync(
      path.join(extension, 'provider.js'),
      "export class Echo { id() { return 'package-smoke'; } async callApi(prompt) { return { output: prompt }; } }",
    );
    fs.writeFileSync(
      path.join(extension, 'assertion.js'),
      "export function check(output) { return { pass: output === 'hello', score: Number(output === 'hello'), reason: 'package assertion ran' }; }",
    );
    fs.writeFileSync(
      path.join(suite, 'evals', 'promptfooconfig.yaml'),
      [
        "prompts: ['{{message}}']",
        "providers: ['package:smoke-extension/provider:Echo']",
        'tests:',
        '  - vars: {message: hello}',
        '    assert:',
        '      - type: javascript',
        "        value: 'package:smoke-extension/assertion:check'",
      ].join('\n'),
    );

    const result = runCli(
      [
        'eval',
        '-c',
        'evals/promptfooconfig.yaml',
        '-o',
        output,
        '--no-cache',
        '--no-share',
        '--no-write',
      ],
      {
        cwd: suite,
        env: {
          PROMPTFOO_CONFIG_DIR: path.join(directory, 'state'),
          PROMPTFOO_DISABLE_TELEMETRY: '1',
          PROMPTFOO_DISABLE_UPDATE: '1',
          PROMPTFOO_PACKAGE_FALLBACK_DIR: prefix,
        },
      },
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const rows = JSON.parse(fs.readFileSync(output, 'utf8')).results.results;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      success: true,
      score: 1,
      response: { output: 'hello' },
      gradingResult: { componentResults: [{ pass: true, reason: 'package assertion ran' }] },
    });
    expect(fs.existsSync(path.join(suite, 'node_modules'))).toBe(false);
  });

  it.each(['js', 'mjs'])(
    'loads .%s configs with extensionless helper imports in a fresh CLI',
    (ext) => {
      const configPath = path.join(OUTPUT_DIR, `promptfooconfig.${ext}`);
      const outputPath = path.join(OUTPUT_DIR, `extensionless-${ext}.json`);
      fs.writeFileSync(
        path.join(OUTPUT_DIR, 'helper.js'),
        "export default 'extensionless helper';",
      );
      fs.writeFileSync(
        configPath,
        "import prompt from './helper'; export default { prompts: [prompt], providers: ['echo'], tests: [{ assert: [{ type: 'equals', value: prompt }] }] };",
      );

      const result = runCli(
        ['eval', '-c', configPath, '-o', outputPath, '--no-cache', '--no-share'],
        {
          env: { NODE_OPTIONS: '', PROMPTFOO_CONFIG_DIR: path.join(OUTPUT_DIR, `config-${ext}`) },
        },
      );

      expect(result.exitCode, result.stdout + result.stderr).toBe(0);
      const exported = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
      expect(exported.results.results).toHaveLength(1);
      expect(exported.results.results[0]).toMatchObject({
        success: true,
        score: 1,
        response: { output: 'extensionless helper' },
      });
      expect(exported.results.results[0].error).toBeFalsy();
    },
  );

  it.each(['native', 'polling'])('reloads a CJS config after a %s editor save', async (backend) => {
    const directory = fs.mkdtempSync(path.join(OUTPUT_DIR, 'watch-cjs-'));
    const configPath = path.join(directory, 'promptfooconfig.js');
    const outputPath = path.join(directory, 'output.json');
    fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
    const writeConfig = (value: string, target = configPath) =>
      fs.writeFileSync(
        target,
        `require('node:fs'); module.exports = ${JSON.stringify({
          prompts: [value],
          providers: ['echo'],
          tests: [{ assert: [{ type: 'equals', value }] }],
        })};`,
      );
    writeConfig('before watch edit');
    // Default discovery depends on CWD; the child has an isolated fixture and database.
    const child = spawn(
      process.execPath,
      [CLI_PATH, 'eval', '--watch', '--no-cache', '--no-share', '-o', outputPath],
      {
        cwd: directory,
        env: {
          ...process.env,
          NODE_OPTIONS: '',
          CHOKIDAR_USEPOLLING: backend === 'polling' ? '1' : '0',
          CHOKIDAR_INTERVAL: '10',
          PROMPTFOO_CONFIG_DIR: path.join(directory, 'state'),
          PROMPTFOO_DISABLE_UPDATE: 'true',
          PROMPTFOO_DISABLE_TELEMETRY: 'true',
          NO_COLOR: '1',
        },
      },
    );
    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    const closed = new Promise<void>((resolve) => child.once('close', () => resolve()));
    try {
      await vi.waitFor(() => expect(output).toContain('Watching for file changes'), {
        timeout: 10000,
      });
      const initial = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
      expect(initial.results.results[0].response.output).toBe('before watch edit');
      if (backend === 'polling') {
        const replacement = path.join(directory, 'replacement.tmp');
        writeConfig('after watch edit', replacement);
        fs.renameSync(configPath, path.join(directory, 'previous.js'));
        // Let the child poll the missing path during Chokidar's 100 ms atomic-save window.
        await delay(40);
        fs.renameSync(replacement, configPath);
      } else {
        writeConfig('after watch edit');
      }
      await vi.waitFor(
        () => {
          const exported = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
          expect(exported.results.results[0]).toMatchObject({
            success: true,
            score: 1,
            response: { output: 'after watch edit' },
          });
          expect(exported.results.results[0].error).toBeFalsy();
        },
        { timeout: 10000 },
      );
    } finally {
      child.kill('SIGTERM');
      const forcedExit = setTimeout(() => child.kill('SIGKILL'), 1000);
      await closed;
      clearTimeout(forcedExit);
    }
  });

  describe('2.2 JSON Configs', () => {
    it('2.2.1 - parses JSON config format', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/basic.json');
      const outputPath = path.join(OUTPUT_DIR, 'json-config-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      // Verify the eval ran correctly
      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      expect(parsed.results.results[0].success).toBe(true);
    });
  });
});

describe('Provider Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  it('resolves a JavaScript provider entry to its TypeScript implementation', () => {
    const providerPath = path.join(OUTPUT_DIR, 'alias-provider.ts');
    const configPath = path.join(OUTPUT_DIR, 'alias-config.json');
    const outputPath = path.join(OUTPUT_DIR, 'alias-output.json');
    fs.writeFileSync(
      providerPath,
      "export default class Provider { id() { return 'alias-provider'; } async callApi(prompt: string) { return { output: prompt }; } }",
    );
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        prompts: ['entry alias'],
        providers: ['file://' + providerPath.replace(/\.ts$/, '.js')],
        tests: [{ assert: [{ type: 'equals', value: 'entry alias' }] }],
      }),
    );

    const result = runCli(
      ['eval', '-c', configPath, '-o', outputPath, '--no-cache', '--no-share'],
      {
        env: { NODE_OPTIONS: '', PROMPTFOO_CONFIG_DIR: path.join(OUTPUT_DIR, 'alias-config') },
      },
    );

    expect(result.exitCode, result.stdout + result.stderr).toBe(0);
    const exported = JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
    expect(exported.results.results).toHaveLength(1);
    expect(exported.results.results[0]).toMatchObject({
      success: true,
      score: 1,
      response: { output: 'entry alias' },
    });
    expect(exported.results.results[0].error).toBeFalsy();
  });

  describe('3.1 Built-in Providers', () => {
    it('3.1.2 - exec provider executes shell commands', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/exec-provider.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'exec-provider-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      // Exec provider should have executed the echo command
      expect(result.response.output).toContain('Echo from exec');
    });

    // Regression for #8686: exec provider must close the child's stdin so that
    // scripts reading from stdin (e.g. opencode) do not hang forever.
    it('3.1.3 - exec provider closes stdin on child process', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/exec-provider-stdin.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'exec-provider-stdin-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      expect(result.success).toBe(true);
      expect(result.response.output).toContain('stdin closed');
    });
  });

  describe('3.3 OpenAI Providers', () => {
    it('3.3.1 - passes tools and tool_choice to providers', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/normalized-tools.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'normalized-tools-output.json');

      // Run from configs directory so relative script paths work
      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: path.join(FIXTURES_DIR, 'configs'),
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have results for all 3 providers
      expect(parsed.results.results.length).toBe(3);

      // All results should be successful
      parsed.results.results.forEach((result: { success: boolean }) => {
        expect(result.success).toBe(true);
      });

      // Verify tool_choice modes are passed correctly to each provider
      const results = parsed.results.results;

      const autoResult = results.find(
        (r: { provider: { label: string } }) => r.provider.label === 'Auto tool choice',
      );
      const autoOutput = JSON.parse(autoResult.response.output);
      expect(autoOutput.tool_choice).toBe('auto');

      const requiredResult = results.find(
        (r: { provider: { label: string } }) => r.provider.label === 'Required tool choice',
      );
      const requiredOutput = JSON.parse(requiredResult.response.output);
      expect(requiredOutput.tool_choice).toBe('required');

      const specificResult = results.find(
        (r: { provider: { label: string } }) => r.provider.label === 'Specific tool choice',
      );
      const specificOutput = JSON.parse(specificResult.response.output);
      expect(specificOutput.tool_choice.type).toBe('function');
      expect(specificOutput.tool_choice.function.name).toBe('get_weather');
    });

    it('3.3.2 - surfaces custom apiKeyEnvar in missing API key errors', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/openai-custom-api-key-envar.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'openai-custom-api-key-envar-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        env: {
          OPENAI_API_KEY: '',
          CUSTOM_ASSISTANT_KEY: '',
        },
      });

      expect(exitCode).toBe(100);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      expect(result.success).toBe(false);
      expect(result.error).toContain(getOpenAiMissingApiKeyMessage('CUSTOM_ASSISTANT_KEY'));
      expect(result.error).not.toContain(getOpenAiMissingApiKeyMessage());
    });
  });

  describe('3.4 Python Providers', () => {
    it('3.4.1 - Python provider with default call_api function', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/python-provider.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'python-provider-output.json');

      // Run from the configs directory so relative paths work
      const { exitCode, stdout, stderr } = runCli(
        ['eval', '-c', configPath, '-o', outputPath, '--no-cache'],
        { cwd: path.join(FIXTURES_DIR, 'configs') },
      );

      // Python provider requires Python to be installed
      // If Python is not available, this test will fail gracefully
      if (exitCode !== 0) {
        const output = stdout + stderr;
        if (output.includes('python') || output.includes('Python')) {
          return;
        }
      }

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      expect(result.response.output).toContain('Python Echo:');
    });
  });
});

describe('Data Loading Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('4.2 Tests Loading', () => {
    it('4.2.2 - loads tests from CSV file', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/csv-tests.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'csv-tests-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: path.join(FIXTURES_DIR, 'configs'),
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have 2 test results (Alice and Bob from CSV)
      expect(parsed.results.results.length).toBe(2);

      // Verify the vars were loaded correctly
      const outputs = parsed.results.results.map(
        (r: { response: { output: string } }) => r.response.output,
      );
      expect(outputs.some((o: string) => o.includes('Alice'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Bob'))).toBe(true);
    });

    it('4.2.3 - loads tests from JSON file', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/json-tests.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'json-tests-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: path.join(FIXTURES_DIR, 'configs'),
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have 2 test results (Charlie and Diana from JSON)
      expect(parsed.results.results.length).toBe(2);

      const outputs = parsed.results.results.map(
        (r: { response: { output: string } }) => r.response.output,
      );
      expect(outputs.some((o: string) => o.includes('Charlie'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Diana'))).toBe(true);
    });
  });

  describe('4.3 Prompts Loading', () => {
    it('4.3.2 - loads prompts from file:// reference', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/file-prompt.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'file-prompt-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache'], {
        cwd: path.join(FIXTURES_DIR, 'configs'),
      });

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);
      const result = parsed.results.results[0];

      // The prompt should have been loaded from the file and rendered
      expect(result.response.output).toContain('bananas');
    });
  });
});

describe('Assertion Smoke Tests', () => {
  beforeAll(() => {
    fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  describe('5.1 Built-in Assertions', () => {
    it('5.1.3, 5.1.5, 5.1.6, 5.2.1 - various assertion types work correctly', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/assertions.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'assertions-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // All 6 tests should pass
      expect(parsed.results.results.length).toBe(6);

      for (const result of parsed.results.results) {
        expect(result.success).toBe(true);
      }
    });

    it('5.1.3 - equals assertion matches exactly', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/assertions.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'equals-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // First test uses equals assertion
      const equalsResult = parsed.results.results[0];
      expect(equalsResult.success).toBe(true);
      expect(equalsResult.response.output).toBe('exact match test');
    });

    it('5.1.5 - regex assertion matches patterns', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/assertions.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'regex-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Second test uses regex assertion
      const regexResult = parsed.results.results[1];
      expect(regexResult.success).toBe(true);
    });

    it('5.1.6 - is-json assertion validates JSON', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/assertions.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'isjson-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Fourth test uses is-json assertion
      const jsonResult = parsed.results.results[3];
      expect(jsonResult.success).toBe(true);
    });

    it('5.2.1 - inline JavaScript assertion executes correctly', () => {
      const configPath = path.join(FIXTURES_DIR, 'configs/assertions.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'js-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Sixth test uses JavaScript assertion
      const jsResult = parsed.results.results[5];
      expect(jsResult.success).toBe(true);
    });
  });
});
