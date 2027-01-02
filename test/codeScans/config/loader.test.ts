import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfigOrDefault } from '../../../src/codeScan/config/loader';
import { ConfigLoadError } from '../../../src/types/codeScan';

let dir: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'scan-config-'));
  file = path.join(dir, 'scan.yaml');
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('applies independent defaults to absent paths and empty YAML objects', () => {
  const expected = { minimumSeverity: 'medium', diffsOnly: false };
  const config = loadConfigOrDefault();
  expect(config).toEqual(expected);
  config.diffsOnly = true;
  expect(loadConfigOrDefault('')).toEqual(expected);
  writeFileSync(file, '{}');
  expect(loadConfigOrDefault(file)).toEqual(expected);
});

it('prefers the primary severity and resolves absolute guidance paths', () => {
  const guidance = path.join(dir, 'notes.txt');
  writeFileSync(guidance, 'review tools');
  writeFileSync(
    file,
    `minSeverity: low\nminimumSeverity: critical\ndiffsOnly: true\nguidanceFile: ${JSON.stringify(guidance)}`,
  );
  const expected = { minimumSeverity: 'low', diffsOnly: true, guidance: 'review tools' };
  expect(loadConfigOrDefault(file)).toMatchObject(expected);
});

it.each([
  [undefined, 'Configuration file not found'],
  ['invalid: [', 'Failed to parse YAML'],
  ['minimumSeverity: invalid-level', 'Invalid configuration: minimumSeverity'],
  ['diffsOnly: unknown', 'Invalid configuration: diffsOnly'],
  ['guidanceFile: missing.txt', 'Failed to read guidance file'],
  ['guidance: inline\nguidanceFile: missing.txt', 'Cannot specify both guidance and guidanceFile'],
] as const)('reports %s as a configuration error', (content, message) => {
  if (content) {
    writeFileSync(file, content);
  }
  expect(() => loadConfigOrDefault(file)).toThrow(ConfigLoadError);
  expect(() => loadConfigOrDefault(file)).toThrow(message);
});
