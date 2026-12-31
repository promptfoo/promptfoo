import { isUtf8 } from 'node:buffer';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';

function missing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== 'ENOENT') {
    throw error;
  }
  return undefined;
}

// node:path requires strings. On POSIX, Latin-1 maps each raw byte to one
// character so separators survive and non-UTF-8 names round-trip unchanged.
const encoding = path.sep === '/' ? 'latin1' : 'utf8';
function pathText(file: string | Buffer) {
  return Buffer.from(file).toString(encoding);
}

function native(name: string) {
  const bytes = Buffer.from(name, encoding);
  return isUtf8(bytes) ? bytes.toString() : bytes;
}

// A link target or a temporary name may exceed PATH_MAX when appended to
// the original directory. Use a shorter reachable POSIX prefix if possible.
export async function resolveJsonlSibling(file: string | Buffer, target: string | Buffer) {
  const base = pathText(target);
  if (path.isAbsolute(base)) {
    return native(base);
  }
  const parts = path.parse(pathText(file));
  if (path.sep === '/' && parts.dir) {
    const dir = await fs.realpath(native(parts.dir), { encoding }).catch(() => undefined);
    // The absolute name may be inaccessible even when relative access works.
    if (dir && dir.length < parts.dir.length && (await fs.stat(native(dir)).catch(() => false))) {
      parts.dir = dir;
    }
  }
  // Unlike join/resolve, format preserves parent segments around symlinks.
  return native(path.format({ ...parts, base }));
}

// Leave existing parents to the OS. POSIX follows a symlink before '..',
// while Win32 normally normalizes '..' before following a junction.
export async function prepareJsonlOutputPath(
  file: string | Buffer,
  links = 0,
): Promise<string | Buffer> {
  const name = pathText(file);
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

  const target = await fs.readlink(link, { encoding: 'buffer' });
  const next =
    name.endsWith('/') || name.endsWith(path.sep)
      ? Buffer.concat([target, Buffer.from(path.sep)])
      : target;
  return prepareJsonlOutputPath(await resolveJsonlSibling(file, next), links + 1);
}
