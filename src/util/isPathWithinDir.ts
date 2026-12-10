/**
 * Symlink-safe directory containment check.
 *
 * Resolves symlinks via realpath to prevent symlink-based directory
 * traversal attacks. For non-existent paths (e.g., when creating new
 * files), recursively validates the parent directory. Existing entries
 * that realpath cannot resolve (dangling symlinks) are rejected.
 */

import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import logger from '../logger';

/**
 * Check if a file path is within a given directory.
 *
 * @param filePath - The file path to check (can be relative or absolute)
 * @param dir - The containing directory (absolute path)
 * @returns Promise that resolves to true if the path is within dir
 */
export async function isPathWithinDir(filePath: string, dir: string): Promise<boolean> {
  // Validate dir exists first — fail fast on configuration errors
  let realDirRaw: string;
  try {
    realDirRaw = await fs.realpath(dir);
  } catch {
    throw new Error(`Directory does not exist or is inaccessible: ${dir}`);
  }

  const absoluteTarget = path.isAbsolute(filePath) ? filePath : path.resolve(dir, filePath);

  try {
    const realTargetRaw = await fs.realpath(absoluteTarget);

    // Windows: compare case-insensitive
    const realDir = process.platform === 'win32' ? realDirRaw.toLowerCase() : realDirRaw;
    const realTarget = process.platform === 'win32' ? realTargetRaw.toLowerCase() : realTargetRaw;

    // Equal means the dir itself
    if (realTarget === realDir) {
      return true;
    }

    // Containment check via relative() — avoids prefix gotchas like /foo/bar vs /foo/barista.
    // Only `..` itself or a `..` path segment escapes the directory; an entry whose name
    // merely starts with two dots (e.g. `..cache/file.txt`) is still inside.
    const rel = path.relative(realDir, realTarget);
    return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  } catch (error: any) {
    // If the target does not exist yet (ENOENT), validate its parent directory so that
    // writes can create new files. An existing entry that realpath cannot resolve is a
    // dangling symlink; writing through it would create the link's target, which may be
    // outside the directory, so fail closed instead of treating it as non-existent.
    if (error.code === 'ENOENT') {
      try {
        await fs.lstat(absoluteTarget);
      } catch (lstatError: any) {
        if (lstatError.code === 'ENOENT' || lstatError.code === 'ENOTDIR') {
          const parentDir = path.dirname(absoluteTarget);

          // Stop recursion if we've reached root
          if (parentDir === absoluteTarget) {
            logger.warn('Path validation failed — reached filesystem root');
            return false;
          }

          return isPathWithinDir(parentDir, dir);
        }

        logger.warn(`Path validation failed for ${filePath}: ${lstatError.message ?? lstatError}`);
        return false;
      }

      logger.warn(`Path validation failed for ${filePath}: dangling symlink`);
      return false;
    }

    // Fail safely on any other error (permission errors, symlink loops, etc.)
    logger.warn(`Path validation failed for ${filePath}: ${error.message ?? error}`);
    return false;
  }
}
