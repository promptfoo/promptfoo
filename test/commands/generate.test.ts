import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { parse } from 'csv-parse/sync';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { registerGenerateCommands } from '../../src/commands/generate';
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
  registerGenerateCommands(program, {}, undefined);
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

it('keeps an external test file when writing the dataset to both destinations', async () => {
  const source = 'file://tests.yaml';
  writeFileSync(path.join(directory, 'tests.yaml'), dump([existingTest]));
  writeFileSync(configPath, dump({ ...config, tests: source }));
  await run('dataset', '-c', configPath, '-o', outputPath, '--write');
  expect(readYaml(outputPath)).toEqual({ tests });
  expect(readYaml(configPath)).toEqual({ ...config, tests: [source, ...tests] });
});

it('keeps JSON configs valid with --write', async () => {
  const file = path.join(directory, 'config.json');
  writeFileSync(file, JSON.stringify(config));
  await run('dataset', '-c', file, '--write');
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
    ...config,
    tests: [existingTest, ...tests],
  });
});

it('preserves an external defaultTest when appending assertions', async () => {
  const external = { ...config, defaultTest: 'file://defaults.yaml' };
  writeFileSync(configPath, dump(external));
  await expect(run('assertions', '-c', configPath, '--write')).rejects.toThrow(
    'external defaultTest',
  );
  expect(readYaml(configPath)).toEqual(external);
  expect(model.callApi).not.toHaveBeenCalled();
});

it('rejects CSV output for assertions before writing the config', async () => {
  const file = path.join(directory, 'assertions.csv');
  await expect(run('assertions', '-c', configPath, '-o', file, '--write')).rejects.toThrow(
    `Unsupported output file type: ${file}`,
  );
  expect(readYaml(configPath)).toEqual(config);
});

describe.each(['assertions', 'dataset'] as const)('generate %s', (command) => {
  it('refuses to overwrite the input with generated output', async () => {
    await expect(run(command, '-c', configPath, '-o', configPath)).rejects.toThrow(
      'separate --output',
    );
    expect(readYaml(configPath)).toEqual(config);
    expect(model.callApi).not.toHaveBeenCalled();
  });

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
