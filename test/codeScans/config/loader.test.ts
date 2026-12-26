import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadScanConfig } from '../../../src/codeScan/config/loader';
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
  const config = loadScanConfig({});
  expect(config).toEqual(expected);
  config.diffsOnly = true;
  expect(loadScanConfig({ config: '' })).toEqual(expected);
  writeFileSync(file, '{}');
  expect(loadScanConfig({ config: file })).toEqual(expected);
});

it('prefers the primary severity and resolves absolute guidance paths', () => {
  const guidance = path.join(dir, 'notes.txt');
  writeFileSync(guidance, 'review tools');
  writeFileSync(
    file,
    `minSeverity: low\nminimumSeverity: critical\ndiffsOnly: true\nguidanceFile: ${JSON.stringify(guidance)}`,
  );
  expect(loadScanConfig({ config: file })).toMatchObject({
    minimumSeverity: 'low',
    diffsOnly: true,
    guidance: 'review tools',
  });
});

it('applies explicit false and normalizes the preferred CLI severity over YAML', () => {
  writeFileSync(file, 'diffsOnly: true\nminSeverity: low');
  const options = { diffsOnly: false, minSeverity: ' HIGH ', minimumSeverity: 'critical' };
  expect(loadScanConfig({ config: file, ...options })).toMatchObject({
    diffsOnly: false,
    minimumSeverity: 'high',
  });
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
  expect(() => loadScanConfig({ config: file })).toThrow(ConfigLoadError);
  expect(() => loadScanConfig({ config: file, guidance: 'override' })).toThrow(message);
});
