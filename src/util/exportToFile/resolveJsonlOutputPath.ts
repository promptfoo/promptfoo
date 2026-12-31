import * as fs from 'node:fs/promises';
import * as path from 'node:path';

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') {
    throw error;
  }
  return undefined;
}

// Leave existing parents to the OS. In particular, POSIX follows a symlink
// before '..', while Win32 normally normalizes '..' before following a junction.
export async function prepareJsonlOutputPath(file: string, links = 0): Promise<string> {
  const parent = path.dirname(file);
  const directory = await fs.stat(parent).catch(missing);
  if (!directory?.isDirectory()) {
    // mkdir cannot create the target of a dangling directory symlink.
    const target =
      directory || parent === file ? parent : await prepareJsonlOutputPath(parent, links);
    await fs.mkdir(target, { recursive: true });
  }

  // rename replaces a final symlink. Follow just those links ourselves so
  // streaming and the sibling-file rewrite reach the same destination.
  // A trailing separator would make lstat follow a dangling directory link.
  const parts = path.parse(file);
  const link = path.format(parts);
  const entry = await fs.lstat(link).catch(missing);
  if (!entry?.isSymbolicLink()) {
    return file;
  }
  if (links >= 40) {
    throw Object.assign(new Error(`ELOOP: too many symbolic links, '${file}'`), { code: 'ELOOP' });
  }

  const bytes = await fs.readlink(link, { encoding: 'buffer' });
  const target = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  // Unlike join/resolve, format preserves all parent segments in both paths.
  const next = path.isAbsolute(target) ? target : path.format({ ...parts, base: target });
  const suffix = file.endsWith('/') || file.endsWith(path.sep) ? path.sep : '';
  return prepareJsonlOutputPath(next + suffix, links + 1);
}
