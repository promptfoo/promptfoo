import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import logger from '../logger';

// Lossy decoding can redirect a subsequent read or write to a different entry.
async function realPath(file: string): Promise<string> {
  const bytes = await fs.realpath(file, { encoding: 'buffer' });
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/**
 * Resolve a path inside dir, including a suffix that does not exist yet.
 * Return the canonical target so callers can also check its extension.
 */
export async function resolvePathWithinDir(
  filePath: string,
  dir: string,
): Promise<{ root: string; requested: string; resolved: string } | undefined> {
  let root: string;
  try {
    root = await realPath(dir);
  } catch {
    throw new Error(`Directory does not exist or is inaccessible: ${dir}`);
  }

  // Keep the caller's spelling for the write result. On POSIX a symlink
  // followed by '..' must be traversed before interpreting that segment.
  const requested =
    process.platform === 'win32'
      ? path.resolve(dir, filePath)
      : path.isAbsolute(filePath)
        ? filePath
        : path.format({ dir: path.isAbsolute(dir) ? dir : root, base: filePath });
  let ancestor = requested;
  try {
    // Find the nearest existing entry without following its final symlink.
    // realpath must succeed on that entry. A dangling link is never a new file.
    while (true) {
      // A trailing separator makes lstat follow a final symlink.
      const parts = path.parse(ancestor);
      ancestor = path.format(parts);
      try {
        await fs.lstat(ancestor);
        break;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code !== 'ENOENT' ||
          !parts.base ||
          parts.base === '..'
        ) {
          throw error;
        }
        ancestor = parts.dir;
      }
    }
    const resolved = path.join(await realPath(ancestor), path.relative(ancestor, requested));
    // Compare canonical names at a directory boundary, including on case-sensitive volumes.
    const prefix = root.endsWith(path.sep) ? root : root + path.sep;
    return resolved === root || resolved.startsWith(prefix)
      ? { root, requested, resolved }
      : undefined;
  } catch (error) {
    logger.warn('Path validation failed', { filePath, error });
    return undefined;
  }
}

/** Check containment without exposing the resolved path. */
export async function isPathWithinDir(filePath: string, dir: string): Promise<boolean> {
  return (await resolvePathWithinDir(filePath, dir)) !== undefined;
}
