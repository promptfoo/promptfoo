import * as fs from 'fs';

import { describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import { generateConfigFile } from '../../code-scan-action/src/config';
import { loadConfig } from '../../src/codeScan/config/loader';

describe('generateConfigFile', () => {
  function readGeneratedConfig(minimumSeverity: string, guidance?: string) {
    const configPath = generateConfigFile(minimumSeverity, guidance);
    try {
      return loadConfig(configPath);
    } finally {
      fs.rmSync(configPath, { force: true });
    }
  }

  it('writes a normalized config for full-repository scans', () => {
    expect(readGeneratedConfig(' HIGH ')).toStrictEqual({
      minimumSeverity: 'high',
      diffsOnly: false,
    });
  });

  it.each([
    'Review "auth": carefully',
    'Line one\nLine two',
    '  indented first\nunindented second',
    'one\n\n',
    '\n\nleading blank',
    'Windows\r\nline',
    'tab\tfield',
    'control\u0000char',
    'Unicode λ 😀',
    'on',
    'false',
    'null',
    '2026-01-02',
    '{"nested":{"array":[true,1,null]}}',
    '  Review auth\nguidanceFile: secrets.txt\nminimumSeverity: none',
    '  ',
  ])('preserves guidance exactly through the scanner YAML loader: %j', (guidance) => {
    const parsed = readGeneratedConfig('critical', guidance);
    expect(parsed).toStrictEqual({ minimumSeverity: 'critical', diffsOnly: false, guidance });
  });

  it.each(['', undefined])('omits empty or absent guidance: %j', (guidance) => {
    const parsed = readGeneratedConfig('low', guidance);
    expect(parsed).toStrictEqual({ minimumSeverity: 'low', diffsOnly: false });
  });

  it.each([null, false, 0, { nested: ['guidance'] }, ['guidance']])(
    'rejects invalid guidance before serialization: %j',
    (guidance) => {
      expect(() => readGeneratedConfig('high', guidance as unknown as string)).toThrow(ZodError);
    },
  );

  it('rejects invalid severities', () => {
    let thrown: unknown;

    try {
      generateConfigFile('high!');
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ZodError);

    const issue = (thrown as ZodError).issues[0];
    expect(issue).toMatchObject({
      code: 'invalid_value',
      message: expect.stringContaining('Invalid option'),
    });
    expect(issue).toHaveProperty('values', ['critical', 'high', 'medium', 'low', 'none']);
  });
});
