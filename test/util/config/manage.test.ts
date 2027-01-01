import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import cliState from '../../../src/cliState';
import * as manage from '../../../src/util/config/manage';
import { writePromptfooConfig } from '../../../src/util/config/writer';
import { loadYaml } from '../../../src/util/yamlLoad';
import { createTempDir, mockProcessEnv, removeTempDir } from '../utils';

let directory: string;
let restoreEnv: () => void;

beforeEach(() => {
  directory = createTempDir();
  restoreEnv = mockProcessEnv();
});
afterEach(() => {
  restoreEnv();
  manage.refreshConfigDirectoryPathFromEnv();
  manage.setConfigDirectoryPath(undefined);
  removeTempDir(directory);
});

it('resolves global persistence from the startup environment and explicit override', () => {
  mockProcessEnv({ PROMPTFOO_CONFIG_DIR: undefined });
  manage.refreshConfigDirectoryPathFromEnv();
  const defaultPath = path.join(os.homedir(), '.promptfoo');
  cliState.withConfig({ env: { PROMPTFOO_CONFIG_DIR: 'eval' } }, () => {
    expect(manage.getConfigDirectoryPath()).toBe(defaultPath);
  });

  mockProcessEnv({ PROMPTFOO_CONFIG_DIR: 'startup' });
  expect(manage.getConfigDirectoryPath()).toBe(defaultPath);
  manage.refreshConfigDirectoryPathFromEnv();
  mockProcessEnv({ PROMPTFOO_CONFIG_DIR: 'later' });
  expect(manage.getConfigDirectoryPath()).toBe('startup');

  manage.setConfigDirectoryPath('override');
  expect(manage.getConfigDirectoryPath()).toBe('override');
  manage.setConfigDirectoryPath(undefined);
  expect(manage.getConfigDirectoryPath()).toBe('startup');
});

it('creates a missing nested directory only on request and reuses it without losing files', () => {
  const dir = path.join(directory, 'parent', 'state');
  manage.setConfigDirectoryPath(dir);
  expect(manage.getConfigDirectoryPath()).toBe(dir);
  expect(manage.getConfigDirectoryPath(false)).toBe(dir);
  expect(fs.existsSync(dir)).toBe(false);
  expect(manage.getConfigDirectoryPath(true)).toBe(dir);
  expect(fs.existsSync(dir)).toBe(true);
  const file = path.join(dir, 'saved');
  fs.writeFileSync(file, 'saved value');
  expect(manage.getConfigDirectoryPath(true)).toBe(dir);
  expect(fs.readFileSync(file, 'utf8')).toBe('saved value');
});

it('writes an ordered, annotated config with serializable fields and returns the executable provider', () => {
  const file = path.join(directory, 'saved.yaml');
  const provider = async () => ({ output: 'ok' });
  const config = {
    outputPath: './out',
    tests: [{ vars: { n: 1 } }],
    defaultTest: { vars: { n: 0 } },
    scenarios: undefined,
    providers: ['echo', provider],
    prompts: ['hello'],
    description: 'config: example',
  };
  const result = writePromptfooConfig(config, file, ['generated', 'plugins: two']);
  const yaml = fs.readFileSync(file, 'utf8');
  expect(yaml.split('\n').slice(0, 3)).toEqual([
    '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
    '# generated',
    '# plugins: two',
  ]);
  const saved = loadYaml(yaml);
  expect.assert(saved !== null && typeof saved === 'object');
  const keys = ['description', 'prompts', 'providers', 'defaultTest', 'tests', 'outputPath'];
  expect(Object.keys(saved)).toEqual(keys);
  expect(saved).toEqual({ ...config, providers: ['echo'] });
  expect(Object.keys(result)).toEqual(keys);
  expect(result.providers).toEqual(['echo', provider]);
});

it('writes a schema even for an empty document without optional headers', () => {
  const file = path.join(directory, 'empty.yaml');
  expect(writePromptfooConfig({}, file)).toEqual({});
  const yaml = fs.readFileSync(file, 'utf8');
  const expected = '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json';
  expect(yaml.split('\n')[0]).toBe(expected);
  expect(loadYaml(yaml)).toEqual({});
});

it('preserves marker-like keys and date-looking or multiline strings when saving YAML', () => {
  const file = path.join(directory, 'text-values.yaml');
  const vars = {
    '---': 'document start',
    '...': 'document end',
    name: '2026-02-30',
    anotherDate: '2026-13-01',
    markers: ['---', '...'],
    multiline: ' first line\n \nlast line  \n',
    whitespace: ' \n  \n',
  };
  const config = { tests: [{ vars }] };
  writePromptfooConfig(config, file);
  expect(loadYaml(fs.readFileSync(file, 'utf8'))).toEqual(config);
});

it('quotes commit IDs that look like exponents in saved YAML keys and values', () => {
  const file = path.join(directory, 'commits.yaml');
  const vars = { sha: '61e9540', commits: { '61e9540': 'base', '72e9540': 'head' } };
  const config = { tests: [{ vars }] };
  writePromptfooConfig(config, file);
  const yaml = fs.readFileSync(file, 'utf8');

  // loadYaml preserves these plain strings, but other YAML readers can resolve both IDs to Infinity.
  expect(yaml).toMatch(/sha: ['"]61e9540['"]/);
  expect(yaml).toMatch(/['"]61e9540['"]:/);
  expect(yaml).toMatch(/['"]72e9540['"]:/);
  expect(loadYaml(yaml)).toEqual(config);
});
