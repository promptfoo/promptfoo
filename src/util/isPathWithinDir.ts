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
): Promise<string | undefined> {
  let root: string;
  try {
    root = await realPath(dir);
  } catch {
    throw new Error(`Directory does not exist or is inaccessible: ${dir}`);
  }

  // Let the filesystem resolve parent segments after symlinks.
  const target = path.isAbsolute(filePath) ? filePath : `${root}${path.sep}${filePath}`;
  let ancestor = target;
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
    const resolved = path.join(await realPath(ancestor), path.relative(ancestor, target));
    const relative = path.relative(root, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined;
    }
    return resolved;
  } catch (error) {
    logger.warn('Path validation failed', { filePath, error });
    return undefined;
  }
}

/** Check containment without exposing the resolved path. */
export async function isPathWithinDir(filePath: string, dir: string): Promise<boolean> {
  return (await resolvePathWithinDir(filePath, dir)) !== undefined;
}
