import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { Command } from 'commander';
import { parse } from 'csv-parse/sync';
import { dump, load } from 'js-yaml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { generateAssertionsCommand } from '../../src/commands/generate/assertions';
import { generateDatasetCommand } from '../../src/commands/generate/dataset';
import { readTests } from '../../src/util/testCaseReader';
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

it.each([
  { command: 'assertions', defaultTest: 'file://defaults.yaml' },
  { command: 'assertions', defaultTest: { $ref: '#/templates/defaults' } },
  { command: 'dataset', tests: { $ref: '#/templates/rows' } },
] as const)('protects $command references %#', async ({ command, ...reference }) => {
  const file = path.join(directory, 'config.json');
  const original = JSON.stringify({
    ...config,
    ...reference,
    templates: { defaults: config.defaultTest, rows: config.tests },
  });
  writeFileSync(file, original);
  writeFileSync(path.join(directory, 'defaults.yaml'), dump(config.defaultTest));
  const previousExitCode = process.exitCode;
  try {
    process.exitCode = undefined;
    await run(command, '-c', file, '--write');
    expect(process.exitCode).toBe(1);
  } finally {
    process.exitCode = previousExitCode;
  }
  expect(readFileSync(file, 'utf8')).toBe(original);
  expect(readYaml(path.join(directory, 'defaults.yaml'))).toEqual(config.defaultTest);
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

it('writes .yml datasets with the same tests key as .yaml', async () => {
  const file = path.join(directory, 'generated.yml');
  await run('dataset', '-c', configPath, '-o', file);
  expect(readYaml(file)).toEqual({ tests });
  expect(readYaml(configPath)).toEqual(config);
});

it('appends generated tests to the config with --write', async () => {
  await run('dataset', '-c', configPath, '--write');
  expect(readYaml(configPath)).toEqual({ ...config, tests: [existingTest, ...tests] });
});

it.each(['file://existing.yaml', ''])('appends to JSON with tests set to %j', async (reference) => {
  const file = path.join(directory, 'config.json');
  writeFileSync(path.join(directory, 'existing.yaml'), dump([existingTest]));
  writeFileSync(file, JSON.stringify({ ...config, tests: reference }));

  await run('dataset', '-c', file, '--write');

  const saved = JSON.parse(readFileSync(file, 'utf8'));
  expect(saved.tests).toEqual(reference ? [reference, ...tests] : tests);
  await expect(readTests(saved.tests, directory)).resolves.toEqual(
    reference ? [existingTest, ...tests] : tests,
  );
});

describe.each(['assertions', 'dataset'] as const)('generate %s', (command) => {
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

  it('preserves JSON and existing entries with --write', async () => {
    const file = path.join(directory, 'config.json');
    writeFileSync(file, JSON.stringify(config));
    await run(command, '-c', file, '--write');
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(
      command === 'assertions'
        ? {
            ...config,
            defaultTest: { description: 'Travel', assert: [existingAssertion, newAssertion] },
          }
        : { ...config, tests: [existingTest, ...tests] },
    );
  });
});
