/**
 * CLI-side filesystem operations for recon.
 *
 * All operations are sandboxed to a root directory — path traversal
 * outside the root is rejected. Uses realpath to resolve symlinks,
 * preventing symlink-based directory traversal attacks.
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

import { isPathWithinDir, resolvePathWithinDir } from '../isPathWithinDir';

export { isPathWithinDir };

const MAX_FILE_SIZE = 100_000; // Max decoded text length returned to callers
const MAX_FILE_SCAN_BYTES = MAX_FILE_SIZE * 4;
const MAX_GREP_MATCHES = 100;
const ALLOWED_WRITE_EXTENSIONS = ['.js', '.mjs'];

async function resolveAndValidate(requested: string, rootDir: string) {
  const target = await resolvePathWithinDir(requested, rootDir);
  if (!target) {
    throw new Error(`Path traversal rejected: ${requested}`);
  }
  return target;
}

/**
 * Write a file relative to rootDir.
 * Only allows writing files with extensions in ALLOWED_WRITE_EXTENSIONS.
 * Creates parent directories if needed.
 * Returns the absolute path of the written file.
 *
 * **Security:** Callers must gate writes behind user approval when content
 * is agent-generated (freeform LLM output). Deterministic/compiled content
 * (e.g., DSL-to-JS compilation) does not require additional gating.
 */
export async function writeFile(
  filePath: string,
  content: string,
  rootDir: string,
): Promise<string> {
  if (typeof content !== 'string' || filePath.endsWith('/') || filePath.endsWith(path.sep)) {
    throw new Error('Write rejected: expected a filename and text content');
  }
  const { requested, resolved } = await resolveAndValidate(filePath, rootDir);
  if (
    ![requested, resolved].every((file) =>
      ALLOWED_WRITE_EXTENSIONS.includes(path.extname(file).toLowerCase()),
    )
  ) {
    throw new Error(
      `Write rejected: only ${ALLOWED_WRITE_EXTENSIONS.join(', ')} files are allowed`,
    );
  }
  const parent = path.dirname(resolved);
  await fs.mkdir(parent, { recursive: true });
  if ((await fs.realpath(parent)) !== parent) {
    throw new Error('Write rejected: parent directory changed');
  }
  // A hard link can name the same file outside the root. Check the opened
  // file before truncating it, and refuse replacement symlinks where supported.
  const { O_CREAT, O_WRONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const file = await fs.open(resolved, O_CREAT | O_WRONLY | (O_NOFOLLOW ?? 0) | (O_NONBLOCK ?? 0));
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || (await fs.realpath(resolved)) !== resolved) {
      throw new Error('Write rejected: expected a regular file with a single link');
    }
    await file.truncate();
    await file.writeFile(content, 'utf8');
  } finally {
    await file.close();
  }
  return requested;
}

/**
 * Read a file relative to rootDir. Truncates returned text at MAX_FILE_SIZE
 * without loading arbitrarily large files into memory.
 */
export async function readFile(filePath: string, rootDir: string): Promise<string> {
  const { resolved } = await resolveAndValidate(filePath, rootDir);
  const stat = await fs.stat(resolved);

  if (!stat.isFile()) {
    throw new Error(`Not a file: ${filePath}`);
  }

  if (stat.size <= MAX_FILE_SIZE) {
    return fs.readFile(resolved, 'utf-8');
  }

  if (stat.size <= MAX_FILE_SCAN_BYTES) {
    const content = await fs.readFile(resolved, 'utf-8');
    if (content.length <= MAX_FILE_SIZE) {
      return content;
    }
    return content.slice(0, MAX_FILE_SIZE) + `\n\n[truncated — file is ${stat.size} bytes]`;
  }

  const content = await readFilePrefix(resolved, MAX_FILE_SCAN_BYTES);
  return content.slice(0, MAX_FILE_SIZE) + `\n\n[truncated — file is ${stat.size} bytes]`;
}

/**
 * List directory entries relative to rootDir.
 */
export async function listDirectory(
  dirPath: string,
  rootDir: string,
): Promise<Array<{ name: string; type: 'file' | 'directory'; size?: number }>> {
  const { resolved } = await resolveAndValidate(dirPath, rootDir);
  const entries = await fs.readdir(resolved, { withFileTypes: true });

  const results: Array<{ name: string; type: 'file' | 'directory'; size?: number }> = [];
  for (const entry of entries) {
    if (entry.isFile()) {
      const stat = await fs.stat(path.join(resolved, entry.name));
      results.push({ name: entry.name, type: 'file', size: stat.size });
    } else if (entry.isDirectory()) {
      results.push({ name: entry.name, type: 'directory' });
    }
  }
  return results;
}

/**
 * Grep for a pattern across files in rootDir.
 * Returns up to MAX_GREP_MATCHES results.
 */
export async function grepFiles(
  pattern: string,
  rootDir: string,
  options?: { path?: string; include?: string },
): Promise<{
  matches: Array<{ file: string; line: number; content: string }>;
  truncated: boolean;
}> {
  const { root, resolved } = await resolveAndValidate(options?.path ?? '.', rootDir);

  // Build grep command
  const args = ['-rnH', '--binary-files=without-match'];
  if (options?.include) {
    args.push(`--include=${options.include}`);
  }
  // Cap output per-file
  args.push('-m', String(MAX_GREP_MATCHES));
  args.push('--', pattern, resolved);

  try {
    const output = execFileSync('grep', args, {
      encoding: 'utf-8',
      maxBuffer: 1024 * 1024, // 1MB
      timeout: 30_000,
    });

    const lines = output.trim().split('\n').filter(Boolean);

    const allMatches = lines.map((line) => {
      // grep -n format: file:line:content
      const firstColon = line.indexOf(':', root.length);
      const secondColon = line.indexOf(':', firstColon + 1);
      const file = path.relative(root, line.slice(0, firstColon));
      const lineNum = parseInt(line.slice(firstColon + 1, secondColon), 10);
      const content = line.slice(secondColon + 1).slice(0, 200); // cap line length
      return { file, line: lineNum, content };
    });

    // Enforce global cap — grep -m only limits per-file
    const truncated = allMatches.length >= MAX_GREP_MATCHES;
    const matches = allMatches.slice(0, MAX_GREP_MATCHES);

    return { matches, truncated };
  } catch (error) {
    // grep exits 1 when no matches found — that's not an error
    if (error && typeof error === 'object' && 'status' in error && error.status === 1) {
      return { matches: [], truncated: false };
    }
    throw error;
  }
}

async function readFilePrefix(filePath: string, maxBytes: number): Promise<string> {
  const handle = await fs.open(filePath, 'r');

  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    // Decode only the bounded prefix and drop any incomplete trailing code point.
    const decoder = new StringDecoder('utf8');
    return decoder.write(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}
