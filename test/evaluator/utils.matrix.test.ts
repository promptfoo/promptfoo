import fs from 'fs';
import os from 'os';
import path from 'path';

import {
  afterEach,
  describe,
  expect,
  it,
  beforeAll as migrate,
  afterEach as release,
  beforeEach as setupCase,
  vi,
} from 'vitest';
import { generateVarCombinations } from '../../src/evaluator';
import { runDbMigrations as migrateDatabase } from '../../src/migrate';
import { ConfigResolutionError } from '../../src/util/config/load';

const tempDirs: string[] = [];
function createTempValuesFile(
  fileName: string,
  contents: string,
): {
  basePath: string;
  filePath: string;
} {
  const basePath = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-var-values-'));
  tempDirs.push(basePath);
  const filePath = path.join(basePath, fileName);
  fs.writeFileSync(filePath, contents);
  return {
    basePath,
    filePath,
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const tempDir of tempDirs.splice(0)) {
    fs.rmSync(tempDir, {
      recursive: true,
      force: true,
    });
  }
});
describe('generateVarCombinations', () => {
  it('should load matrix values from a relative YAML file', () => {
    const { basePath } = createTempValuesFile('languages.yaml', '- English\n- French\n- Spanish\n');
    expect(
      generateVarCombinations(
        {
          language: {
            $values: 'file://languages.yaml',
          },
        },
        basePath,
      ),
    ).toEqual([
      {
        language: 'English',
      },
      {
        language: 'French',
      },
      {
        language: 'Spanish',
      },
    ]);
  });
  it('should load matrix values from an absolute file URL', () => {
    const { filePath } = createTempValuesFile('languages.yaml', '- English\n- French\n');
    const fileUrl =
      process.platform === 'win32'
        ? `file:///${filePath.replace(/\\/g, '/')}`
        : `file://${filePath}`;
    expect(
      generateVarCombinations({
        language: {
          $values: fileUrl,
        },
      }),
    ).toEqual([
      {
        language: 'English',
      },
      {
        language: 'French',
      },
    ]);
  });
  it('should flatten multiple value files alongside direct matrix values', () => {
    const { basePath } = createTempValuesFile('primary.yaml', '- English\n- French\n');
    fs.writeFileSync(path.join(basePath, 'secondary.json'), JSON.stringify(['Spanish', 'German']));
    expect(
      generateVarCombinations(
        {
          language: [
            {
              $values: 'file://primary.yaml',
            },
            'Klingon',
            {
              $values: 'file://secondary.json',
            },
          ],
        },
        basePath,
      ),
    ).toEqual([
      {
        language: 'English',
      },
      {
        language: 'French',
      },
      {
        language: 'Klingon',
      },
      {
        language: 'Spanish',
      },
      {
        language: 'German',
      },
    ]);
  });
  it('should cache each values file for an eval snapshot', () => {
    const { basePath } = createTempValuesFile('languages.yaml', '- English\n- French\n');
    const readFileSpy = vi.spyOn(fs, 'readFileSync');
    const cache = new Map();
    generateVarCombinations(
      {
        language: {
          $values: 'file://languages.yaml',
        },
      },
      basePath,
      cache,
    );
    generateVarCombinations(
      {
        language: {
          $values: 'file://languages.yaml',
        },
      },
      basePath,
      cache,
    );
    expect(readFileSpy).toHaveBeenCalledTimes(1);
  });
  it('should preserve object values loaded from a matrix values file', () => {
    const { basePath } = createTempValuesFile(
      'users.yaml',
      '- name: Alice\n  role: admin\n- name: Bob\n  role: viewer\n',
    );
    expect(
      generateVarCombinations(
        {
          user: {
            $values: 'file://users.yaml',
          },
        },
        basePath,
      ),
    ).toEqual([
      {
        user: {
          name: 'Alice',
          role: 'admin',
        },
      },
      {
        user: {
          name: 'Bob',
          role: 'viewer',
        },
      },
    ]);
  });
  it('should reject value files without a top-level array', () => {
    const { basePath, filePath } = createTempValuesFile('languages.yaml', 'language: English\n');
    expect(() =>
      generateVarCombinations(
        {
          language: {
            $values: 'file://languages.yaml',
          },
        },
        basePath,
      ),
    ).toThrow(`must contain a top-level array: ${filePath}`);
  });
  it('should report errors when a values file cannot be loaded', () => {
    const { basePath } = createTempValuesFile('existing.yaml', '- English\n');
    const loadMissingFile = () =>
      generateVarCombinations(
        {
          language: {
            $values: 'file://missing.yaml',
          },
        },
        basePath,
      );
    expect(loadMissingFile).toThrow(ConfigResolutionError);
    expect(loadMissingFile).toThrow('Failed to load $values for variable "language"');
  });
  it('should reject invalid entries in a values file', () => {
    const { basePath, filePath } = createTempValuesFile('languages.yaml', '- English\n- null\n');
    expect(() =>
      generateVarCombinations(
        {
          language: {
            $values: 'file://languages.yaml',
          },
        },
        basePath,
      ),
    ).toThrow(`contains an invalid value at index 1: ${filePath}`);
  });
  it('should reject malformed $values references', () => {
    const loadMalformedReference = () =>
      generateVarCombinations({
        language: [
          {
            $values: 'languages.yaml',
          },
        ],
      });
    expect(loadMalformedReference).toThrow(ConfigResolutionError);
    expect(loadMalformedReference).toThrow('Expected { $values: "file://path/to/values.yaml" }');
  });
});

migrate(() => migrateDatabase());
setupCase(() => {
  vi.clearAllMocks();
});
release(() => {
  vi.restoreAllMocks();
});
