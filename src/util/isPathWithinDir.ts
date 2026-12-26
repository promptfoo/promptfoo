import * as fs from 'node:fs/promises';
import * as path from 'node:path';

import logger from '../logger';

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
    root = await fs.realpath(dir);
  } catch {
    throw new Error(`Directory does not exist or is inaccessible: ${dir}`);
  }

  const target = path.isAbsolute(filePath) ? filePath : path.resolve(dir, filePath);
  let ancestor = target;
  try {
    // Find the nearest existing entry without following its final symlink.
    // realpath must succeed on that entry. A dangling link is never a new file.
    while (true) {
      try {
        await fs.lstat(ancestor);
        break;
      } catch (error) {
        const parent = path.dirname(ancestor);
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) {
          throw error;
        }
        ancestor = parent;
      }
    }
    const resolved = path.join(await fs.realpath(ancestor), path.relative(ancestor, target));
    const relative = path.relative(root, resolved);
    if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
      return undefined;
    }
    return resolved;
  } catch (error) {
    logger.warn(`Path validation failed for ${filePath}: ${error}`);
    return undefined;
  }
}

/** Check containment without exposing the resolved path. */
export async function isPathWithinDir(filePath: string, dir: string): Promise<boolean> {
  return (await resolvePathWithinDir(filePath, dir)) !== undefined;
}
