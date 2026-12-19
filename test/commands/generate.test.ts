import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { parse } from 'csv-parse/sync';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { generateAssertionsCommand } from '../../src/commands/generate/assertions';
import { generateDatasetCommand } from '../../src/commands/generate/dataset';
import * as configLoader from '../../src/util/config/load';
import { createMockProvider } from '../factories/provider';
import { createTempDir, removeTempDir } from '../util/utils';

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
  vi.restoreAllMocks();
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

async function expectInvalidOptions(
  command: 'assertions' | 'dataset',
  options: string[],
  expected: string,
) {
  const resolve = vi.spyOn(configLoader, 'resolveConfigs');
  await expect(run(command, '-c', configPath, ...options)).rejects.toThrow(expected);
  expect(resolve).not.toHaveBeenCalled();
  expect(model.callApi).not.toHaveBeenCalled();
  expect(readdirSync(directory)).toEqual(['config.yaml']);
  expect(readYaml(configPath)).toEqual(config);
}

describe.each([
  ['assertions', '--numAssertions'],
  ['dataset', '--numPersonas'],
  ['dataset', '--numTestCasesPerPersona'],
] as const)('generate %s %s', (command, option) => {
  it.each([
    '0',
    '-1',
    '1.5',
    '2invalid',
    'NaN',
    '',
    '1001',
    '9007199254740991',
    '9007199254740992',
  ])('rejects %j before reading the config or calling a model', async (value) => {
    await expectInvalidOptions(
      command,
      [option + '=' + value, '-o', outputPath],
      `Option ${option} must be a positive integer`,
    );
  });
});

it('limits the product of persona and test case counts before generating', async () => {
  await expectInvalidOptions(
    'dataset',
    ['--numPersonas', '10', '--numTestCasesPerPersona', '101'],
    'at most 1000 test cases',
  );
});

it.each([
  ['dataset', ['--numPersonas', '10', '--numTestCasesPerPersona', '100']],
  ['assertions', ['--numAssertions', '1000']],
] as const)('accepts exactly 1000 for %s', async (command, options) => {
  model.callApi.mockRejectedValueOnce(new Error('Reached synthesis'));
  await expect(run(command, '-c', configPath, ...options)).rejects.toThrow('Reached synthesis');
  expect(model.callApi).toHaveBeenCalledOnce();
});

it.each([
  ['assertions', 'assertions.csv'],
  ['dataset', 'dataset.json'],
] as const)('rejects an unsupported %s extension before synthesis', async (command, name) => {
  await expectInvalidOptions(
    command,
    ['-o', path.join(directory, name)],
    'Unsupported output file type',
  );
});

describe.each(['assertions', 'dataset'] as const)('generate %s', (command) => {
  it('reports a missing config', async () => {
    await expect(run(command)).rejects.toThrow('Could not find a config file');
  });

  it.each(['output.txt', 'output'])('rejects unsupported output %s', async (name) => {
    const file = path.join(directory, name);
    await expectInvalidOptions(command, ['-o', file], `Unsupported output file type: ${file}`);
  });

  it.each([['--output='], ['--output']])('rejects an empty filename for %s', async (flag) => {
    await expectInvalidOptions(command, [flag], 'Unsupported output file type');
  });

  it('leaves the config intact if synthesis fails', async () => {
    model.callApi.mockRejectedValueOnce(new Error('Synthesis failed'));
    await expect(run(command, '-c', configPath, '--write')).rejects.toThrow('Synthesis failed');
    expect(readYaml(configPath)).toEqual(config);
  });
});
