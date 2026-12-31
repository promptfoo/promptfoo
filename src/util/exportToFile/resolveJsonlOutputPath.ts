import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') {
    throw error;
  }
  return undefined;
}

// Leave existing parents to the OS. POSIX follows a symlink before '..',
// while Win32 normally normalizes '..' before following a junction.
export async function prepareJsonlOutputPath(
  file: string | Buffer,
  links = 0,
): Promise<string | Buffer> {
  // node:path requires strings. Latin-1 maps each raw symlink byte to a single
  // character so separators survive and non-UTF-8 names round-trip unchanged.
  const name = typeof file === 'string' ? file : file.toString('latin1');
  const native = (value: string) =>
    typeof file === 'string' ? value : Buffer.from(value, 'latin1');
  const parent = path.dirname(name);
  const directory = await fs.stat(native(parent)).catch(missing);
  if (!directory?.isDirectory()) {
    // mkdir cannot create the target of a dangling directory symlink.
    const target =
      directory || parent === name
        ? native(parent)
        : await prepareJsonlOutputPath(native(parent), links);
    await fs.mkdir(target, { recursive: true });
  }

  // rename replaces a final symlink. Follow just those links ourselves so
  // streaming and the sibling-file rewrite reach the same destination.
  // A trailing separator would make lstat follow a dangling directory link.
  const parts = path.parse(name);
  const link = native(path.format(parts));
  const entry = await fs.lstat(link).catch(missing);
  if (!entry?.isSymbolicLink()) {
    return file;
  }
  if (links >= 40) {
    throw Object.assign(new Error(`ELOOP: too many symbolic links, '${file}'`), { code: 'ELOOP' });
  }

  const encoding = path.sep === '/' ? 'latin1' : 'utf8';
  const target = await fs.readlink(link, { encoding });
  let dir = Buffer.from(native(parts.dir));
  // Concatenating relative links can exceed PATH_MAX. Prefer a shorter
  // existing prefix on POSIX, but keep relative access from a restricted cwd.
  if (path.sep === '/' && dir.length && !path.isAbsolute(target)) {
    const shorter = await fs.realpath(dir, { encoding: 'buffer' }).catch(() => undefined);
    if (shorter && shorter.length < dir.length && (await fs.stat(shorter).catch(() => false))) {
      dir = shorter;
    }
  }
  // Unlike join/resolve, format preserves all parent segments in both paths.
  const next = path.isAbsolute(target)
    ? target
    : path.format({ ...parts, dir: dir.toString(encoding), base: target });
  const suffix = name.endsWith('/') || name.endsWith(path.sep) ? path.sep : '';
  const bytes = Buffer.from(next + suffix, encoding);
  return prepareJsonlOutputPath(isUtf8(bytes) ? bytes.toString() : bytes, links + 1);
}
