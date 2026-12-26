import { getResolvedRelativePath, localFilePath, matchesScriptFileExtension } from '../util/file';
import { parsePathOrGlob } from '../util/index';
import { relativeFilePath } from '../util/pathUtils';

import type { LoadApiProviderContext } from '../types/index';
import type { ApiProvider, ProviderOptions } from '../types/providers';

/** Keeps provider IDs relative to their config where the path is representable. */
export function parseProviderScript(basePath: string, reference: string) {
  const { filePath, functionName } = parsePathOrGlob(basePath, reference);
  return { scriptPath: relativeFilePath(basePath, filePath), functionName };
}

/**
 * Creates a factory for script-based providers (exec, golang, python)
 * @param prefix The provider prefix to match (e.g. 'exec:')
 * @param fileExtension Optional file extension to match when using file:// format
 * @param providerConstructor The provider class constructor
 * @returns A ProviderFactory for the specified script-based provider
 */
export function createScriptBasedProviderFactory(
  prefix: string,
  fileExtension: string | null,
  providerConstructor: new (scriptPath: string, options: ProviderOptions) => ApiProvider,
) {
  return {
    test: (providerPath: string, providerOptions?: ProviderOptions) => {
      // Test if path matches the prefix or file extension pattern
      if (providerPath.startsWith(`${prefix}:`)) {
        return true;
      }

      // Check file extension only if fileExtension is provided
      if (fileExtension && providerPath.startsWith('file://')) {
        // Cloud configs resolve scripts from the working directory, not the config basePath.
        const isCloudConfig = providerOptions?.config?.isCloudConfig === true;
        return matchesScriptFileExtension(localFilePath(providerPath), fileExtension, {
          basePath: isCloudConfig ? process.cwd() : providerOptions?.config?.basePath,
        });
      }

      return false;
    },
    create: async (
      providerPath: string,
      providerOptions: ProviderOptions,
      _context: LoadApiProviderContext,
    ) => {
      const scriptPath = providerPath.startsWith('file://')
        ? localFilePath(providerPath)
        : providerPath.slice(prefix.length + 1);

      // If using a cloud config, always use process.cwd() instead of context.basePath
      const isCloudConfig = providerOptions.config?.isCloudConfig === true;
      const resolvedPath = getResolvedRelativePath(scriptPath, isCloudConfig);

      return new providerConstructor(resolvedPath, providerOptions);
    },
  };
}
