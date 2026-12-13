const fs = require('node:fs/promises');
const path = require('node:path');

const DISCOVERY_EXCLUDES = new Set([
  '.git',
  'node_modules',
  '.checks',
  '.preview',
  '.cache',
  '.pytest_cache',
  '__pycache__',
  '.venv',
  'venv',
  'browser-cache',
  'chrome-profile',
  'chromium-profile',
]);

function positiveInteger(value, fallback, name) {
  if (value === undefined) {
    return fallback;
  }
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function relativeAssetName(name) {
  if (
    typeof name !== 'string' ||
    !name ||
    /[\\\x00-\x1f]/.test(name) ||
    path.posix.isAbsolute(name) ||
    /^[a-z]:/i.test(name) ||
    name.split('/').includes('..')
  ) {
    throw new Error('Artifact path must stay inside the submission directory');
  }
  return path.posix.normalize(name);
}

async function createArtifactFiles(root, archiveDirectory, options = {}) {
  const rootPath = await fs.realpath(root);
  const limits = {
    maxFiles: positiveInteger(options.maxFiles, 300, 'maxFiles'),
    maxFileBytes: positiveInteger(options.maxFileBytes, 2 * 1024 * 1024, 'maxFileBytes'),
    maxTotalBytes: positiveInteger(options.maxTotalBytes, 64 * 1024 * 1024, 'maxTotalBytes'),
  };
  const sources = new Map();
  const candidates = [];
  let totalBytes = 0;
  let scanned = 0;

  async function resolveFile(name) {
    const file = path.join(rootPath, relativeAssetName(name));
    let resolved;
    try {
      resolved = await fs.realpath(file);
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
        return null;
      }
      throw error;
    }
    if (!resolved.startsWith(rootPath + path.sep)) {
      throw new Error('Artifact symlink escapes the submission directory');
    }
    const stat = await fs.lstat(file);
    if (stat.isSymbolicLink()) {
      throw new Error('Artifact files must not be symbolic links');
    }
    return stat.isFile() ? { file, stat } : null;
  }

  // Root entry points are checked first. Browser profiles do not need to be
  // traversed or counted merely to find an existing index.html.
  async function discover(relative = '') {
    const entries = await fs.readdir(path.join(rootPath, relative), { withFileTypes: true });
    const files = entries.filter((item) => item.isFile() && /\.html?$|\.svg$/i.test(item.name));
    for (const file of files) {
      candidates.push(path.posix.join(relative, file.name));
    }
    if (files.length) {
      return;
    }
    for (const item of entries) {
      if (++scanned > 10000) {
        throw new Error('Entry discovery exceeded 10000 entries; set artifact_entry explicitly');
      }
      if (
        item.isDirectory() &&
        !item.isSymbolicLink() &&
        !DISCOVERY_EXCLUDES.has(item.name.toLowerCase())
      ) {
        await discover(path.posix.join(relative, item.name));
        if (candidates.length) {
          return;
        }
      }
    }
  }

  let entry;
  if (options.entry) {
    entry = relativeAssetName(options.entry);
    if (!(await resolveFile(entry))) {
      throw new Error(`Configured artifact entry does not exist: ${entry}`);
    }
  } else {
    for (const preferred of ['index.html', 'artifact.html', 'artifact.svg']) {
      if (await resolveFile(preferred)) {
        entry = preferred;
        break;
      }
    }
    if (!entry) {
      await discover();
      candidates.sort(
        (a, b) =>
          Number(/\.svg$/i.test(a)) - Number(/\.svg$/i.test(b)) ||
          a.length - b.length ||
          a.localeCompare(b),
      );
      entry = candidates[0];
    }
  }
  if (!entry) {
    throw new Error('No HTML or SVG document was produced.');
  }

  async function loadOne(rawName) {
    const name = relativeAssetName(rawName);
    if (sources.has(name)) {
      return sources.get(name);
    }
    const found = await resolveFile(name);
    if (!found) {
      return null;
    }
    if (sources.size >= limits.maxFiles) {
      throw new Error(
        `More than ${limits.maxFiles} referenced artifact files; browser caches are not counted`,
      );
    }
    if (found.stat.size > limits.maxFileBytes) {
      throw new Error(
        `${name} exceeds the artifact file size limit (${limits.maxFileBytes} bytes)`,
      );
    }
    if (totalBytes + found.stat.size > limits.maxTotalBytes) {
      throw new Error('Referenced artifact files exceed the total archive size limit');
    }
    const bytes = await fs.readFile(found.file);
    if (bytes.length > limits.maxFileBytes || totalBytes + bytes.length > limits.maxTotalBytes) {
      throw new Error('Artifact changed while being archived and exceeded the size limit');
    }
    const destination = path.join(archiveDirectory, name);
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, bytes);
    sources.set(name, bytes);
    totalBytes += bytes.length;
    return bytes;
  }

  // Concurrent browser requests share one budget and one immutable snapshot.
  let queue = Promise.resolve();
  function load(name) {
    const operation = queue.then(() => loadOne(name));
    queue = operation.catch(() => {});
    return operation;
  }
  await load(entry); // Preserve the actual submission before rendering can fail.
  return {
    entry,
    candidates: candidates.length ? candidates : [entry],
    sources,
    load,
    limits,
    policy: 'entry-and-requested-local-assets-v1',
  };
}

// Accept actual document source, never a Markdown filename/link or a completion claim.
function extractInlineDocument(reply) {
  if (typeof reply !== 'string') {
    return null;
  }
  const candidates = [];
  const fences = /```(?:html?|svg)\s*\r?\n([\s\S]*?)(?:\r?\n```|$)/gi;
  for (const match of reply.matchAll(fences)) {
    candidates.push(match[1]);
  }
  candidates.push(reply);
  for (const candidate of candidates) {
    const html = candidate.match(/(?:<!doctype\s+html[^>]*>\s*)?<html\b[^>]*>[\s\S]*?<\/html\s*>/i);
    if (html) {
      return { entry: 'reply.html', content: html[0] };
    }
  }
  for (const candidate of candidates) {
    const svg = candidate.match(/<svg\b[^>]*>[\s\S]*?<\/svg\s*>/i);
    if (svg) {
      return { entry: 'reply.svg', content: svg[0] };
    }
  }
  return null;
}

module.exports = { createArtifactFiles, extractInlineDocument };
