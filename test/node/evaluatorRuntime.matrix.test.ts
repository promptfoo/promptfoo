import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { getVarValuesFingerprint, loadVarValuesFromFile } from '../../src/node/evaluatorRuntime';
import { mockProcessEnv } from '../util/utils';

describe('nodeEvaluatorRuntime', () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    vi.clearAllMocks();
    for (const tempDir of tempDirs.splice(0)) {
      // On Windows, file handles can linger briefly after a stream is closed, so an
      // immediate recursive delete may throw ENOTEMPTY/EBUSY/EPERM. Retry with a short
      // backoff (a no-op on POSIX, where these errors don't occur).
      fs.rmSync(tempDir, {
        recursive: true,
        force: true,
        maxRetries: 3,
        retryDelay: 100,
      });
    }
  });
  it('fingerprints file-backed matrix values and detects ordering changes', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-fingerprint-'));
    tempDirs.push(tempDir);
    const valuesPath = path.join(tempDir, 'languages.yaml');
    fs.writeFileSync(valuesPath, '- English\n- French\n');
    const tests = [
      {
        vars: {
          language: {
            $values: 'file://languages.yaml',
          },
        },
      },
    ];
    const originalFingerprint = getVarValuesFingerprint(tests, tempDir);
    const selected = ['first', 'last'].map((name) => ({
      vars: { ...tests[0].vars, name },
    }));
    const before = getVarValuesFingerprint(selected, tempDir);
    expect(getVarValuesFingerprint(selected.reverse(), tempDir)).not.toBe(before);
    fs.writeFileSync(valuesPath, '- French\n- English\n');
    expect(getVarValuesFingerprint(tests, tempDir)).not.toBe(originalFingerprint);
  });
  it('includes mixed matrix references and their declaration order in the fingerprint', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-fingerprint-'));
    tempDirs.push(tempDir);
    for (const fileName of ['mixed.yaml', 'default.yaml', 'scenario.yaml']) {
      fs.writeFileSync(path.join(tempDir, fileName), '- one\n- two\n');
    }
    const tests = [
      {
        vars: {
          mixed: [
            'literal',
            {
              $values: 'file://mixed.yaml',
            },
          ],
          fallback: {
            $values: 'file://default.yaml',
          },
          scenario: {
            $values: 'file://scenario.yaml',
          },
        },
      },
    ];
    const originalFingerprint = getVarValuesFingerprint(tests, tempDir);
    expect(
      getVarValuesFingerprint(
        [
          {
            vars: {
              mixed: [
                'literal',
                {
                  $values: 'file://scenario.yaml',
                },
              ],
              fallback: {
                $values: 'file://default.yaml',
              },
              scenario: {
                $values: 'file://mixed.yaml',
              },
            },
          },
        ],
        tempDir,
      ),
    ).not.toBe(originalFingerprint);
    fs.writeFileSync(path.join(tempDir, 'scenario.yaml'), '- changed\n');
    expect(getVarValuesFingerprint(tests, tempDir)).not.toBe(originalFingerprint);
  });
  it('returns undefined without matrix references and wraps file read failures', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-fingerprint-'));
    tempDirs.push(tempDir);
    expect(
      getVarValuesFingerprint(
        [
          {
            vars: {
              language: 'English',
            },
          },
        ],
        tempDir,
      ),
    ).toBe(undefined);
    expect(() =>
      getVarValuesFingerprint(
        [
          {
            vars: {
              language: {
                $values: 'file://missing.yaml',
              },
            },
          },
        ],
        tempDir,
      ),
    ).toThrow('Failed to load $values');
  });
  it('shares the fingerprinted matrix snapshot with later expansion', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-fingerprint-'));
    tempDirs.push(tempDir);
    const valuesPath = path.join(tempDir, 'languages.yaml');
    fs.writeFileSync(valuesPath, '- English\n- French\n');
    const directive = {
      $values: 'file://languages.yaml',
    };
    const cache = new Map();
    getVarValuesFingerprint(
      [
        {
          vars: {
            language: directive,
          },
        },
      ],
      tempDir,
      cache,
    );
    fs.writeFileSync(valuesPath, '- German\n');
    expect(loadVarValuesFromFile(directive, 'language', tempDir, cache)).toEqual([
      'English',
      'French',
    ]);
  });
  it('avoids reading disabled matrix files and records the environment mode', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-matrix-fingerprint-'));
    tempDirs.push(tempDir);
    expect(
      getVarValuesFingerprint(
        [
          {
            vars: {
              language: {
                $values: 'file://missing.yaml',
              },
            },
            options: {
              disableVarExpansion: true,
            },
          },
        ],
        tempDir,
      ),
    ).toBeUndefined();
    expect(
      getVarValuesFingerprint(
        [
          {
            vars: {
              language: {
                $values: 'file://missing.yaml',
              },
            },
          },
        ],
        tempDir,
        new Map(),
        true,
      ),
    ).toBeUndefined();
    const restoreEnvironment = mockProcessEnv({
      PROMPTFOO_DISABLE_VAR_EXPANSION: 'true',
    });
    try {
      expect(
        getVarValuesFingerprint(
          [
            {
              vars: {
                language: [
                  'English',
                  {
                    $values: 'file://missing.yaml',
                  },
                ],
              },
            },
          ],
          tempDir,
        ),
      ).toMatch(/^disabled:/);
      expect(
        getVarValuesFingerprint(
          [
            {
              vars: {
                language: 'English',
              },
            },
          ],
          tempDir,
        ),
      ).toBeUndefined();
    } finally {
      restoreEnvironment();
    }
  });
});
