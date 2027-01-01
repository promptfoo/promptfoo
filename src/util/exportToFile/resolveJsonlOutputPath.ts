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

// Choose one parent for both names before writing any rows. A relative
// alias can work even if the absolute name is too long or inaccessible.
async function resolvedParent(parts: path.ParsedPath, sibling: string) {
  const dir = await fs.realpath(native(parts.dir || '.'), { encoding }).catch(() => undefined);
  if (!dir || dir === parts.dir) {
    return parts;
  }
  const base = sibling.length > parts.base.length ? sibling : parts.base;
  const probe = native(path.format({ ...parts, dir, base }));
  const usable = await fs.lstat(probe).then(
    () => true,
    (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
  );
  return usable ? { ...parts, dir } : parts;
}

function trailingSeparator(name: string) {
  return name.endsWith('/') || name.endsWith(path.sep) ? path.sep : '';
}

export async function prepareJsonlRewrite(file: string, tempName: string) {
  const name = pathText(await prepareJsonlOutputPath(file));
  const parts = await resolvedParent(path.parse(name), tempName);
  return {
    jsonlOutputPath: native(path.format(parts) + trailingSeparator(name)),
    tempOutputPath: native(path.format({ ...parts, base: tempName })),
  };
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

  const base = await fs.readlink(link, { encoding });
  let next = base;
  if (!path.isAbsolute(base)) {
    // Keep short aliases until the final temporary filename is known.
    const parent = path.sep === '/' ? await resolvedParent(parts, base) : parts;
    const prefix = parent.dir.length < parts.dir.length ? parent : parts;
    // Unlike join/resolve, format preserves parent segments around symlinks.
    next = path.format({ ...prefix, base });
  }
  return prepareJsonlOutputPath(native(next + trailingSeparator(name)), links + 1);
}
