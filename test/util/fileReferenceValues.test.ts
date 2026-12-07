import { execFileSync } from 'node:child_process';

import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { processConfigFileReferences } from '../../src/util/fileReference';
import { loadYaml } from '../../src/util/yamlLoad';

vi.mock('../../src/python/pythonUtils', () => ({ runPython: vi.fn() }));

describe('typed values in provider file-reference configuration', () => {
  let directory: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-config-values-'));
    fs.writeFileSync(path.join(directory, 'settings.json'), '{"enabled":true}');
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
    vi.resetAllMocks();
  });

  it('retains YAML timestamps alongside resolved file references', async () => {
    const config = loadYaml('since: 2026-01-01\nsettings: file://settings.json');

    const result = await processConfigFileReferences(config, directory);

    expect(JSON.parse(JSON.stringify(result))).toEqual({
      since: '2026-01-01T00:00:00.000Z',
      settings: { enabled: true },
    });
    expect(result.since).toBeInstanceOf(Date);
  });

  it('preserves binary values nested in arrays', async () => {
    const bytes = Buffer.from([0, 127, 255]);
    const result = await processConfigFileReferences({ inputs: [bytes] }, directory);

    expect(JSON.parse(JSON.stringify(result))).toEqual({
      inputs: [{ type: 'Buffer', data: [0, 127, 255] }],
    });
    expect(result.inputs[0]).toBe(bytes);
  });

  it('preserves SDK values with their own JSON representation', async () => {
    class ConfigValue {
      constructor(readonly value: string) {}
      toJSON() {
        return `serialized:${this.value}`;
      }
    }
    const value = new ConfigValue('tenant');

    const result = await processConfigFileReferences({ nested: { value } }, directory);

    expect(JSON.parse(JSON.stringify(result))).toEqual({ nested: { value: 'serialized:tenant' } });
    expect(result.nested.value).toBe(value);
  });

  it('still resolves references inside null-prototype mappings without mutation', async () => {
    const config = Object.assign(Object.create(null), { settings: 'file://settings.json' });

    const result = await processConfigFileReferences(config, directory);

    expect(result).toEqual({ settings: { enabled: true } });
    expect(config.settings).toBe('file://settings.json');
  });

  it('resolves CommonJS VM mappings when templating preserves their realm', () => {
    fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}');
    const configPath = path.join(directory, 'config.js');
    fs.writeFileSync(
      configPath,
      `
      class Credential {
        toJSON() { return 'tenant'; }
      }
      module.exports = {
        nested: { settings: 'file://settings.json' },
        created: new Date('2026-01-01T00:00:00Z'),
        credential: new Credential(),
      };
    `,
    );
    // Native loading exercises the VM fallback instead of Vitest's CJS transform.
    const runnerPath = path.join(directory, 'check.mjs');
    fs.writeFileSync(
      runnerPath,
      `
          const { importModule } = await import(${JSON.stringify(new URL('../../src/esm.ts', import.meta.url).href)});
          const { processConfigFileReferences } = await import(${JSON.stringify(new URL('../../src/util/fileReference.ts', import.meta.url).href)});
          const { renderVarsInObject } = await import(${JSON.stringify(new URL('../../src/util/render.ts', import.meta.url).href)});
          const config = await importModule(${JSON.stringify(configPath)});
          const result = await processConfigFileReferences(renderVarsInObject(config, {}), ${JSON.stringify(directory)});
          console.log(JSON.stringify({
            differentRealm: Object.getPrototypeOf(config.nested) !== Object.prototype,
            settings: result.nested.settings,
            datePreserved: result.created === config.created,
            credentialPreserved: result.credential === config.credential,
            originalSettings: config.nested.settings,
          }));
        `,
    );
    const output = execFileSync(
      process.execPath,
      ['--import', import.meta.resolve('tsx'), runnerPath],
      { encoding: 'utf8', env: { ...process.env, PROMPTFOO_DISABLE_TEMPLATING: 'true' } },
    );
    expect(JSON.parse(output)).toEqual({
      differentRealm: true,
      settings: { enabled: true },
      datePreserved: true,
      credentialPreserved: true,
      originalSettings: 'file://settings.json',
    });
  });
});
