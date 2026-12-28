import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';

import { isJavascriptFile } from '../../../util/fileExtensions';
import { ConfigurationError } from './errors';

function hasOnlyShortDirectoryNames(filePath: string) {
  const shortName = /^[^~.:\s]{1,6}~\d+(?:\.[^~.:\s]{1,3})?$/;
  return (
    !path.basename(filePath).includes('~') &&
    filePath.split(/[\\/]/).every((part) => !part.includes('~') || shortName.test(part))
  );
}

/**
 * Validates that a file path is safe and within allowed boundaries.
 *
 * @param filePath - The file path to validate
 * @param basePath - Optional base directory to constrain paths within
 */
function assertValidPath(filePath: string, basePath?: string, allowShortNames = false) {
  // Check for path traversal attempts BEFORE normalization
  // This prevents bypasses like "/tmp/../etc/passwd" which normalizes to "/etc/passwd"
  if (filePath.includes('..') || (filePath.includes('~') && !allowShortNames)) {
    throw new ConfigurationError(
      'Path traversal detected. Paths cannot contain ".." or "~"',
      filePath,
    );
  }

  // Normalize the path after traversal check
  const normalizedPath = path.normalize(filePath);

  // If a base path is provided, ensure the resolved path stays within it
  if (basePath) {
    const resolvedBase = path.resolve(basePath);
    const resolvedPath = path.resolve(basePath, filePath);
    if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
      throw new ConfigurationError(`Path must be within base directory: ${basePath}`, filePath);
    }
  }

  // Check absolute paths - only allow if they don't target system directories
  const isAbsolute = path.isAbsolute(normalizedPath);

  // Check for suspicious system directory patterns
  const suspiciousPatterns = [
    /^\/etc\//,
    /^\/sys\//,
    /^\/proc\//,
    /^\/var\/run\//,
    /^\/dev\//,
    /^C:\\Windows\\/i,
    /^C:\\Program Files\\/i,
    /^C:\\ProgramData\\/i,
  ];

  if (isAbsolute && suspiciousPatterns.some((pattern) => pattern.test(normalizedPath))) {
    throw new ConfigurationError('Access to system directories is not allowed', filePath);
  }
}

function assertLocalDrive(filePath: string) {
  if (!/^[a-z]:\\[^:]*$/i.test(filePath)) {
    throw new ConfigurationError('Short directory names require a local drive path', filePath);
  }
}

/** Return the checked destination so a caller writes to the path that passed validation. */
export function validateFilePath(filePath: string, basePath?: string): string {
  if (process.platform !== 'win32' || !filePath.includes('~')) {
    assertValidPath(filePath, basePath);
    return basePath ? path.resolve(basePath, filePath) : filePath;
  }

  assertValidPath(filePath, undefined, hasOnlyShortDirectoryNames(filePath));
  const absolutePath = path.resolve(basePath ?? '', filePath);
  assertLocalDrive(absolutePath);
  // Resolve an existing output in full. A new dataset only has its parent on disk.
  const canonical = lstatSync(absolutePath, { throwIfNoEntry: false })
    ? realpathSync.native(absolutePath)
    : path.join(realpathSync.native(path.dirname(absolutePath)), path.basename(absolutePath));
  assertLocalDrive(canonical);
  assertValidPath(canonical, basePath && realpathSync.native(basePath));
  return canonical;
}

/**
 * Validates provider ID format
 */
export function validateProviderId(providerId: string): void {
  // Allow common provider formats
  const validFormats = [
    /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+$/, // provider:model format
    /^[a-zA-Z0-9_/-]+\.(js|ts|py|mjs)$/, // file path format
    /^https?:\/\/.+$/, // HTTP provider format
  ];

  if (validFormats.some((format) => format.test(providerId))) {
    return;
  }

  // Extend model selectors without widening local module, executable or HTTP formats.
  // Empty internal colon fields occur in fine-tuned IDs and model ARNs.
  const isModelSelector =
    /^[a-zA-Z0-9_-]+:[a-zA-Z0-9_.-]+(?:(?::+|\/)[a-zA-Z0-9_.-]+)+$/.test(providerId) &&
    !/^(file|exec|python|golang|ruby|package|https?):/.test(providerId) &&
    !providerId.split(/[:/]/).some((segment) => segment === '.' || segment === '..') &&
    !isJavascriptFile(providerId);

  if (!isModelSelector) {
    throw new ConfigurationError(
      `Invalid provider ID format: ${providerId}. Expected format like "openai:gpt-4" or path to provider file.`,
    );
  }
}

/** Check both generation inputs before paying for synthesis. */
export function generationDestination(outputPath?: string, provider?: string) {
  if (provider) {
    validateProviderId(provider);
  }
  return outputPath && validateFilePath(outputPath);
}
