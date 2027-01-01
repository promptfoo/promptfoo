import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { parse } from 'csv-parse/sync';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as cache from '../../src/cache';
import cliState from '../../src/cliState';
import { generateAssertionsCommand } from '../../src/commands/generate/assertions';
import { generateDatasetCommand } from '../../src/commands/generate/dataset';
import * as testCaseReader from '../../src/util/testCaseReader';
import { createMockProvider } from '../factories/provider';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/telemetry');
vi.mock('../../src/providers/defaults', () => ({
  getDefaultProviders: async () => ({ synthesizeProvider: model }),
}));
const model = createMockProvider();

const existingAssertion = { type: 'contains', value: 'Paris' };
const existingTest = { vars: { city: 'Paris' } };
const config = {
  prompts: ['Visit {{city}}'],
  defaultTest: { description: 'Travel', assert: [existingAssertion] },
  tests: [existingTest],
};
const newAssertion = { type: 'llm-rubric', metric: 'Landmark', value: 'Describes a landmark' };
const tests = [{ vars: { city: 'Lyon, France' } }, { vars: { city: 'Bordeaux' } }];

let directory: string;
let configPath: string;
let outputPath: string;

beforeEach(() => {
  directory = createTempDir();
  configPath = path.join(directory, 'config.yaml');
  outputPath = path.join(directory, 'generated.yaml');
  writeFileSync(configPath, dump(config));
});

afterEach(() => {
  removeTempDir(directory);
  model.callApi.mockReset();
});

const outputs = {
  assertions: [{ questions: [{ label: 'Landmark', question: 'Describes a landmark' }] }, 'None'],
  dataset: [{ personas: ['Traveler'] }, { vars: [{ city: 'Lyon, France' }, { city: 'Bordeaux' }] }],
};
const flags = {
  assertions: ['--type', 'llm-rubric', '--numAssertions', '1'],
  dataset: ['--numPersonas', '1', '--numTestCasesPerPersona', '2'],
};
function run(command: 'assertions' | 'dataset', ...args: string[]) {
  for (const output of outputs[command]) {
    model.callApi.mockResolvedValueOnce({ output });
  }
  return parseCommand(command, ...args);
}

function parseCommand(command: 'assertions' | 'dataset', ...args: string[]) {
  const program = new Command();
  generateDatasetCommand(program, {}, undefined);
  generateAssertionsCommand(program, {}, undefined);
  return cliState.withConfig(undefined, () =>
    cliState.withBasePath(undefined, () =>
      program.parseAsync([command, ...flags[command], ...args], { from: 'user' }),
    ),
  );
}

function readYaml(file: string) {
  return load(readFileSync(file, 'utf8'));
}

it('writes assertions to a separate YAML file', async () => {
  await run('assertions', '-c', configPath, '-o', outputPath);
  expect(readYaml(outputPath)).toEqual({ assert: [newAssertion] });
  expect(readYaml(configPath)).toEqual(config);
});

it('reuses an assertion preview until the defaults change without sending them to the model', async () => {
  const generated = new Map<string, string>();
  const generateQuestion = async (prompt: string) => {
    expect(prompt).not.toContain('Paris');
    expect(prompt).not.toContain('Check 1');
    const key = cache.getScopedCacheKey(prompt);
    const question = generated.get(key) ?? `Check ${generated.size + 1}`;
    generated.set(key, question);
    return { output: { questions: [{ label: question, question }] } };
  };
  for (const args of [['-o', outputPath], ['--write'], ['--write']]) {
    model.callApi
      .mockImplementationOnce(generateQuestion)
      .mockResolvedValueOnce({ output: 'None' });
    await parseCommand('assertions', '-c', configPath, ...args);
  }
  expect(readYaml(outputPath)).toMatchObject({ assert: [{ value: 'Check 1' }] });
  expect(readYaml(configPath)).toMatchObject({
    defaultTest: { assert: [existingAssertion, { value: 'Check 1' }, { value: 'Check 2' }] },
  });
});

it('appends generated assertions to defaultTest with --write', async () => {
  await run('assertions', '-c', configPath, '--write');
  expect(readYaml(configPath)).toEqual({
    ...config,
    defaultTest: { description: 'Travel', assert: [existingAssertion, newAssertion] },
  });
});

it('wraps generated variables as tests in a separate YAML file', async () => {
  await run('dataset', '-c', configPath, '-o', outputPath);
  expect(readYaml(outputPath)).toEqual({ tests });
  expect(readYaml(configPath)).toEqual(config);
});

it('writes CSV columns from generated variables', async () => {
  const file = path.join(directory, 'generated.csv');
  await run('dataset', '-c', configPath, '-o', file);
  expect(parse(readFileSync(file, 'utf8'), { columns: true })).toEqual([
    { city: 'Lyon, France' },
    { city: 'Bordeaux' },
  ]);
});

it('appends generated tests to the config with --write', async () => {
  await run('dataset', '-c', configPath, '--write');
  expect(readYaml(configPath)).toEqual({ ...config, tests: [existingTest, ...tests] });
});

describe.each(['assertions', 'dataset'] as const)('generate %s', (command) => {
  it.each(['flag', 'config', 'environment', 'default'])(
    'applies the %s cache policy to test sources and providers across module copies',
    async (source) => {
      onTestFinished(
        mockProcessEnv({ PROMPTFOO_CACHE_ENABLED: source === 'environment' ? 'false' : undefined }),
      );
      onTestFinished(cache.isCacheEnabled() ? cache.enableCache : cache.disableCache);
      // A file-based extension can import a separate copy of the public cache.
      vi.resetModules();
      const extension = await import('../../src/cache');
      const expected = source === 'default';
      for (const instance of [cache, extension]) {
        if (expected) {
          instance.disableCache();
        } else {
          instance.enableCache();
        }
      }
      if (source === 'config') {
        writeFileSync(configPath, dump({ ...config, env: { PROMPTFOO_CACHE_ENABLED: false } }));
      }

      const states: boolean[][] = [];
      const observe = () => states.push([cache.isCacheEnabled(), extension.isCacheEnabled()]);
      const read = testCaseReader.readTestConfigs;
      using _reader = vi.spyOn(testCaseReader, 'readTestConfigs').mockImplementation((...args) => {
        observe();
        return read(...args);
      });
      for (const output of outputs[command]) {
        model.callApi.mockImplementationOnce(async () => {
          observe();
          return { output };
        });
      }
      await cache.withCacheEnabled(!expected, () =>
        parseCommand(
          command,
          '-c',
          configPath,
          '-o',
          outputPath,
          ...(source === 'flag' ? ['--no-cache'] : []),
        ),
      );
      expect(cache.isCacheEnabled()).toBe(!expected);
      expect(states).toEqual(Array(3).fill([expected, expected]));
      expect(extension.isCacheEnabled()).toBe(!expected);
    },
  );

  it('reports a missing config', async () => {
    await expect(run(command)).rejects.toThrow('Could not find a config file');
  });

  it.each(['output.txt', 'output'])('rejects unsupported output %s', async (name) => {
    const file = path.join(directory, name);
    await expect(run(command, '-c', configPath, '-o', file)).rejects.toThrow(
      `Unsupported output file type: ${file}`,
    );
  });

  it('leaves the config intact if synthesis fails', async () => {
    model.callApi.mockRejectedValueOnce(new Error('Synthesis failed'));
    await expect(run(command, '-c', configPath, '--write')).rejects.toThrow('Synthesis failed');
    expect(readYaml(configPath)).toEqual(config);
  });
});
