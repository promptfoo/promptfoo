import fs from 'fs';
import path from 'path';

import { importModule } from '../esm';
import logger from '../logger';
import { runPython } from '../python/pythonUtils';
import { isCallerAbortError, waitForPromiseWithAbort } from './fetch/requestSignal';
import { isJavascriptFile } from './fileExtensions';
import { parseFileUrl } from './functions/loadFunction';
import { loadYaml } from './yamlLoad';

/**
 * Loads the content from a file reference
 * @param fileRef The file reference string (e.g. 'file://path/to/file.json')
 * @param basePath Base path for resolving relative paths
 * @returns The loaded content from the file
 */
export async function loadFileReference(
  fileRef: string,
  basePath: string = '',
  abortSignal?: AbortSignal,
): Promise<any> {
  abortSignal?.throwIfAborted();
  // Parse file:// URL with Windows-aware path handling
  const { filePath, functionName } = parseFileUrl(fileRef);

  // Resolve the absolute path
  const resolvedPath = path.resolve(basePath, filePath);
  const extension = path.extname(resolvedPath).toLowerCase();
  const readOptions = abortSignal
    ? {
        encoding: 'utf8' as const,
        signal: abortSignal,
        flag: fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0),
      }
    : 'utf8';

  logger.debug(
    `Loading file reference: ${fileRef}, resolvedPath: ${resolvedPath}, extension: ${extension}`,
  );

  try {
    if (isJavascriptFile(resolvedPath)) {
      logger.debug(`Loading JavaScript file: ${resolvedPath}`);
      const loading = importModule(resolvedPath, functionName).then((mod) => {
        abortSignal?.throwIfAborted();
        return typeof mod === 'function' ? mod() : mod;
      });
      return await waitForPromiseWithAbort(loading, abortSignal);
    } else if (extension === '.py') {
      logger.debug(
        `Loading Python file: ${resolvedPath}, function: ${functionName || 'get_config'}`,
      );
      const fnName = functionName || 'get_config';
      return await runPython(resolvedPath, fnName, [], { abortSignal });
    }
    if (!['.json', '.yaml', '.yml', '.txt', '.md', ''].includes(extension)) {
      throw new Error(`Unsupported file extension: ${extension}`);
    }
    if (abortSignal) {
      const stats = await waitForPromiseWithAbort(fs.promises.stat(resolvedPath), abortSignal);
      if (!stats.isFile()) {
        throw new Error('Config reference must be a regular file');
      }
    }
    const content = await fs.promises.readFile(resolvedPath, readOptions);
    if (extension === '.json') {
      return JSON.parse(content);
    }
    return extension === '.yaml' || extension === '.yml' ? loadYaml(content) : content;
  } catch (error) {
    if (!isCallerAbortError(error, abortSignal, { requireReasonMatch: true })) {
      logger.error(`Error loading file reference ${fileRef}: ${error}`);
    }
    throw error;
  }
}

/**
 * Recursively processes a configuration object, replacing any file:// references
 * with the content of the referenced files
 * @param config The configuration object to process
 * @param basePath Base path for resolving relative paths
 * @returns A new configuration object with file references resolved
 */
export async function processConfigFileReferences(
  config: any,
  basePath: string = '',
  abortSignal?: AbortSignal,
): Promise<any> {
  abortSignal?.throwIfAborted();
  if (config === null || config === undefined) {
    return config;
  }

  // Handle string values with file:// protocol
  if (typeof config === 'string' && config.startsWith('file://')) {
    return await loadFileReference(config, basePath, abortSignal);
  }

  // Handle arrays
  if (Array.isArray(config)) {
    const result = [];
    for (const item of config) {
      result.push(await processConfigFileReferences(item, basePath, abortSignal));
    }
    return result;
  }

  // Recurse through configuration mappings, preserving scalar/class instances
  // such as Date and Buffer so their JSON representation reaches script providers.
  if (typeof config === 'object') {
    const prototype = Object.getPrototypeOf(config);
    // Object.prototype can come from another realm (for example a CommonJS config).
    if (prototype !== null && Object.getPrototypeOf(prototype) !== null) {
      return config;
    }
    const entries: [string, unknown][] = [];
    for (const [key, value] of Object.entries(config)) {
      entries.push([key, await processConfigFileReferences(value, basePath, abortSignal)]);
    }
    // Keep literal keys such as __proto__ as own data properties.
    return Object.fromEntries(entries);
  }

  // Return primitive values as is
  return config;
}
