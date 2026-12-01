import path from 'path';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { importModule, resolvePackageEntryPoint } from '../../src/esm';
import {
  isPackagePath,
  loadFromPackage,
  parsePackageProvider,
} from '../../src/providers/packageParser';

import type { ProviderOptions } from '../../src/types/providers';

vi.mock('../../src/esm', async (importOriginal) => {
  return {
    ...(await importOriginal()),
    importModule: vi.fn(async (_modulePath: string, functionName?: string) => {
      const mockModule = {
        default: vi.fn((data) => data.defaultField),
        parseResponse: vi.fn((data) => data.specificField),
      };
      if (functionName) {
        return mockModule[functionName as keyof typeof mockModule];
      }
      return mockModule;
    }),
    resolvePackageEntryPoint: vi.fn(),
  };
});

describe('isPackagePath', () => {
  it('should return true for package paths', () => {
    expect(isPackagePath('package:packageName:exportedClassOrFunction')).toBe(true);
  });

  it.each([
    'notAPackagePath',
    'output === "Expected output"',
    'output.length * 10',
    'output.length < 1',
  ])('should return false for non-package path %s', (value) => {
    expect(isPackagePath(value)).toBe(false);
  });
});

describe('loadFromPackage', () => {
  const mockBasePath = '/mock/base/path';
  const mockPackageName = 'testpackage';
  const mockFunctionName = 'getVariable';
  const mockProviderPath = `package:${mockPackageName}:${mockFunctionName}`;

  beforeEach(() => {
    vi.clearAllMocks();
  });

  describe('with a package fallback directory', () => {
    const fallbackDir = path.resolve('shared-extensions');

    beforeEach(() => {
      vi.stubEnv('PROMPTFOO_PACKAGE_FALLBACK_DIR', fallbackDir);
      return () => vi.unstubAllEnvs();
    });

    it('resolves a package subpath in the fallback directory after a local miss', async () => {
      const packageName = '@example/extensions/providers';
      const entry = path.join(fallbackDir, 'node_modules', '@example', 'extensions', 'provider.js');
      const exported = vi.fn();
      vi.mocked(resolvePackageEntryPoint).mockReturnValueOnce(null).mockReturnValueOnce(entry);
      vi.mocked(importModule).mockResolvedValue({ getVariable: exported });

      await expect(
        loadFromPackage(`package:${packageName}:${mockFunctionName}`, mockBasePath),
      ).resolves.toBe(exported);
      expect(resolvePackageEntryPoint).toHaveBeenNthCalledWith(
        1,
        packageName,
        path.resolve(mockBasePath),
      );
      expect(resolvePackageEntryPoint).toHaveBeenNthCalledWith(2, packageName, fallbackDir);
      expect(importModule).toHaveBeenCalledWith(entry);
    });

    it('keeps the suite package ahead of the fallback directory', async () => {
      const entry = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(entry);
      vi.mocked(importModule).mockResolvedValue({ getVariable: true });

      await expect(loadFromPackage(mockProviderPath, mockBasePath)).resolves.toBe(true);
      expect(resolvePackageEntryPoint).toHaveBeenCalledTimes(1);
    });

    it('identifies both searched directories if the package is missing', async () => {
      vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);

      await expect(loadFromPackage(mockProviderPath, mockBasePath)).rejects.toThrow(
        `Package not found: ${mockPackageName}. Make sure it's installed in ${mockBasePath} or ${fallbackDir}`,
      );
    });
  });

  it('should successfully parse a valid package', async () => {
    const mockFunction = vi.fn();

    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ getVariable: mockFunction });

    const result = await loadFromPackage(mockProviderPath, mockBasePath);

    expect(result).toBe(mockFunction);
    result('test');
    expect(mockFunction).toHaveBeenCalledWith('test');
    expect(importModule).toHaveBeenCalledWith(mockPackagePath);
  });

  it('should distinguish missing exports from falsy exported values', async () => {
    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ getVariable: false });

    await expect(loadFromPackage(mockProviderPath, mockBasePath)).resolves.toBe(false);
  });

  it('should throw an error for invalid provider format', async () => {
    await expect(loadFromPackage('invalid:format', mockBasePath)).rejects.toThrow(
      'Invalid package format: invalid:format. Expected format: package:packageName:exportedClassOrFunction',
    );
  });

  it('should throw an error if package is not found', async () => {
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);

    await expect(loadFromPackage(mockProviderPath, mockBasePath)).rejects.toThrow(
      `Package not found: ${mockPackageName}. Make sure it's installed in ${mockBasePath}`,
    );
  });

  it('should handle nested provider names', async () => {
    const mockModule = {
      nested: {
        getVariable: vi.fn(),
      },
    };

    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue(mockModule);

    const result = await loadFromPackage(
      `package:${mockPackageName}:nested.getVariable`,
      mockBasePath,
    );

    expect(result).toBe(mockModule.nested.getVariable);
    result('test input');
    expect(mockModule.nested.getVariable).toHaveBeenCalledWith('test input');
  });

  it('should throw an error if entity is not found in module', async () => {
    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ someOtherExport: vi.fn() });

    await expect(loadFromPackage(mockProviderPath, mockBasePath)).rejects.toThrow(
      `Could not find entity: ${mockFunctionName} in module: ${mockPackagePath}`,
    );
  });
});

describe('parsePackageProvider', () => {
  const mockBasePath = '/mock/base/path';
  const mockPackageName = 'testpackage';
  const mockProviderName = 'Provider';
  const mockProviderPath = `package:${mockPackageName}:${mockProviderName}`;
  const mockOptions: ProviderOptions = { config: {} };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should successfully parse a valid package provider', async () => {
    const mockProvider = class {
      options: any;
      constructor(options: any) {
        this.options = options;
      }
    };

    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ Provider: mockProvider });

    const result = await parsePackageProvider(mockProviderPath, mockBasePath, mockOptions);

    expect(result).toBeInstanceOf(mockProvider);
    expect(importModule).toHaveBeenCalledWith(mockPackagePath);
  });

  it('should throw an error for invalid provider format', async () => {
    await expect(parsePackageProvider('invalid:format', mockBasePath, mockOptions)).rejects.toThrow(
      'Invalid package format: invalid:format. Expected format: package:packageName:exportedClassOrFunction',
    );
  });

  it('should throw an error if package is not found', async () => {
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(null);

    await expect(parsePackageProvider(mockProviderPath, mockBasePath, mockOptions)).rejects.toThrow(
      `Package not found: ${mockPackageName}. Make sure it's installed in ${mockBasePath}`,
    );
  });

  it('should throw a clear error if provider export is not constructable', async () => {
    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ Provider: false });

    await expect(parsePackageProvider(mockProviderPath, mockBasePath, mockOptions)).rejects.toThrow(
      `Provider malformed: ${mockProviderPath} must export a provider constructor. Received: boolean`,
    );
  });

  it('should handle nested provider names', async () => {
    const mockModule = {
      nested: {
        Provider: class {
          options: ProviderOptions;
          constructor(options: any) {
            this.options = options;
          }
        },
      },
    };

    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue(mockModule);

    const result = await parsePackageProvider(
      `package:${mockPackageName}:nested.Provider`,
      mockBasePath,
      mockOptions,
    );

    expect(result).toBeInstanceOf(mockModule.nested.Provider);
  });

  it('should pass options to the provider constructor', async () => {
    const MockProvider = vi.fn();

    const mockPackagePath = path.join(mockBasePath, 'node_modules', mockPackageName, 'index.js');
    vi.mocked(resolvePackageEntryPoint).mockReturnValue(mockPackagePath);
    vi.mocked(importModule).mockResolvedValue({ Provider: MockProvider });

    await parsePackageProvider(mockProviderPath, mockBasePath, mockOptions);

    expect(MockProvider).toHaveBeenCalledWith(mockOptions);
  });
});
