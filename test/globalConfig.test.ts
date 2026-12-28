import * as fs from 'fs';

import * as yaml from 'js-yaml';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  readGlobalConfig,
  writeGlobalConfig,
  writeGlobalConfigPartial,
} from '../src/globalConfig/globalConfig';

// Helper function to validate UUID format
function isValidUUID(uuid: string): boolean {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  return uuidRegex.test(uuid);
}

vi.mock('fs', () => ({
  readFileSync: vi.fn(),
  writeFileSync: vi.fn(),
  openSync: vi.fn(() => 123),
  closeSync: vi.fn(),
  constants: { O_RDONLY: 0, O_NONBLOCK: 2048 },
  fstatSync: vi.fn(() => ({ mode: 0o600, isFile: () => true })),
  fchmodSync: vi.fn(),
  renameSync: vi.fn(),
  rmSync: vi.fn(),
  lstatSync: vi.fn(),
  statSync: vi.fn(),
  readdirSync: vi.fn(),
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
}));

vi.mock('proxy-agent', () => ({
  ProxyAgent: vi.fn().mockImplementation(() => ({})),
}));

vi.mock('glob/raw', () => ({
  globSync: vi.fn(),
}));

vi.mock('../src/database');

describe('Global Config', () => {
  let globalConfig: {
    readGlobalConfig: typeof readGlobalConfig;
    writeGlobalConfig: typeof writeGlobalConfig;
    writeGlobalConfigPartial: typeof writeGlobalConfigPartial;
  };

  beforeEach(async () => {
    vi.clearAllMocks();
    vi.resetModules();
    globalConfig = await import('../src/globalConfig/globalConfig');
  });

  const mockConfig = { id: 'test-id', account: { email: 'test@example.com' } };

  function expectConfigWrite(contents: unknown) {
    if (process.platform === 'win32') {
      expect(fs.writeFileSync).toHaveBeenLastCalledWith(
        expect.stringContaining('promptfoo.yaml'),
        contents,
        { mode: 0o600 },
      );
    } else {
      expect(fs.writeFileSync).toHaveBeenLastCalledWith(123, contents);
      expect(fs.renameSync).toHaveBeenLastCalledWith(
        expect.stringMatching(/\.promptfoo-.*\.tmp$/),
        expect.stringContaining('promptfoo.yaml'),
      );
    }
  }

  describe('readGlobalConfig', () => {
    describe('when config file exists', () => {
      beforeEach(() => {
        vi.mocked(fs.existsSync).mockImplementation(
          (path) =>
            path.toString().includes('promptfoo.yaml') || path.toString().includes('.promptfoo'),
        );
        vi.mocked(fs.readFileSync).mockReturnValue(yaml.dump(mockConfig));
      });

      it('should read and parse the existing config file', () => {
        const result = globalConfig.readGlobalConfig();
        expect(fs.readFileSync).toHaveBeenCalledWith(123, 'utf-8');
        expect(result).toEqual(mockConfig);
      });

      it('should handle empty config file by returning config with generated ID', () => {
        vi.mocked(fs.readFileSync).mockReturnValue('');

        const result = globalConfig.readGlobalConfig();

        expect(result).toEqual({ id: expect.any(String) });
        expect(result.id).toBeDefined();
        expect(typeof result.id).toBe('string');
        expect(isValidUUID(result.id!)).toBe(true);
      });

      it('should generate and save ID when existing config lacks an ID', () => {
        const configWithoutId = { account: { email: 'test@example.com' } };
        vi.mocked(fs.readFileSync).mockReturnValue(yaml.dump(configWithoutId));
        vi.mocked(fs.writeFileSync).mockImplementation(() => {});

        const result = globalConfig.readGlobalConfig();

        expect(result.id).toBeDefined();
        expect(typeof result.id).toBe('string');
        expect(isValidUUID(result.id!)).toBe(true);
        expect(result.account).toEqual(configWithoutId.account);
        // Should have written the config with the new ID
        expectConfigWrite(expect.stringContaining(`id: ${result.id}`));
      });
    });

    describe('when config file does not exist', () => {
      beforeEach(() => {
        vi.mocked(fs.existsSync).mockReturnValue(false);
        vi.mocked(fs.writeFileSync).mockImplementation(() => {});
        vi.mocked(fs.mkdirSync).mockImplementation(() => undefined);
      });

      it('should create new config directory and file with generated UUID', () => {
        const result = globalConfig.readGlobalConfig();

        expect(fs.existsSync).toHaveBeenCalledTimes(1);
        expect(fs.writeFileSync).toHaveBeenCalledTimes(1);
        expectConfigWrite(expect.any(String));
        expect(result).toEqual({ id: expect.any(String) });
        expect(result.id).toBeDefined();
        expect(typeof result.id).toBe('string');
        expect(isValidUUID(result.id!)).toBe(true);
      });
    });

    describe('error handling', () => {
      it('can read a credential mounted read-only', () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        const config = { ...mockConfig, cloud: { apiKey: 'fixture-key' } };
        vi.mocked(fs.readFileSync).mockReturnValue(yaml.dump(config));
        vi.mocked(fs.fstatSync).mockReturnValueOnce({
          mode: 0o444,
          isFile: () => true,
        } as fs.Stats);
        vi.mocked(fs.fchmodSync).mockImplementationOnce(() => {
          throw Object.assign(new Error('Read-only mount'), { code: 'EROFS' });
        });
        expect(globalConfig.readGlobalConfig()).toEqual(config);
        if (process.platform === 'win32') {
          expect(fs.fchmodSync).not.toHaveBeenCalled();
        } else {
          expect(fs.fchmodSync).toHaveBeenCalledWith(123, 0o400);
        }
      });

      it('should throw error if config file is invalid YAML', () => {
        vi.mocked(fs.existsSync).mockReturnValue(true);
        vi.mocked(fs.readFileSync).mockReturnValue('invalid: yaml: content:');

        expect(() => globalConfig.readGlobalConfig()).toThrow(/bad indentation of a mapping entry/);
      });
    });
  });

  describe('writeGlobalConfig', () => {
    it('should write config to file in YAML format', () => {
      globalConfig.writeGlobalConfig({
        ...mockConfig,
      });

      expectConfigWrite(expect.stringContaining('account:'));
    });
  });

  describe('writeGlobalConfigPartial', () => {
    beforeEach(() => {
      // Setup initial config
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue(
        yaml.dump({
          account: { email: 'old@example.com' },
          cloud: { apiKey: 'old-key', apiHost: 'old-host' },
        }),
      );
    });

    it('should merge new config with existing config', () => {
      const partialConfig = {
        account: { email: 'new@example.com' },
      };

      globalConfig.writeGlobalConfigPartial(partialConfig);

      expect(vi.mocked(fs.writeFileSync).mock.lastCall?.[1]).toMatch(
        /email: new@example\.com.*apiKey: old-key/s,
      );
    });

    it('should remove keys when value is falsy', () => {
      const partialConfig = {
        cloud: undefined,
      };

      globalConfig.writeGlobalConfigPartial(partialConfig);

      expectConfigWrite(expect.not.stringContaining('apiKey: old-key'));
    });

    it('should update specific keys while preserving others', () => {
      const partialConfig = {
        cloud: { apiKey: 'new-key' },
      };

      globalConfig.writeGlobalConfigPartial(partialConfig);

      const writeCall = vi.mocked(fs.writeFileSync).mock.calls[1][1] as string;
      const writtenConfig = yaml.load(writeCall) as any;

      expect(writtenConfig.cloud.apiKey).toBe('new-key');
      expect(writtenConfig.account.email).toBe('old@example.com');
    });
  });
});
