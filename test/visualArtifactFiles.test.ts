import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const { createArtifactFiles, extractInlineDocument } = createRequire(import.meta.url)(
  '../local-deploy/visual-eval/artifact-files.cjs',
);
let temporary: string;
let root: string;
let archive: string;
beforeEach(async () => {
  temporary = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfoo-artifact-files-test-'));
  root = path.join(temporary, 'workspace');
  archive = path.join(temporary, 'archive');
  await fs.mkdir(root);
});
afterEach(async () => {
  const resolved = path.resolve(temporary);
  if (
    path.dirname(resolved) !== path.resolve(os.tmpdir()) ||
    !path.basename(resolved).startsWith('promptfoo-artifact-files-test-')
  ) {
    throw new Error('Unexpected test cleanup path');
  }
  await fs.rm(resolved, { recursive: true, force: true });
});

describe('visual submission archive selection', () => {
  it('accepts complete HTML source in a reply, including an unfinished code fence', () => {
    const html = '<!doctype html>\n<html><body><svg></svg></body></html>';
    expect(extractInlineDocument(`Here is the page:\n\n\`\`\`html\n${html}\n\`\`\``)).toEqual({
      entry: 'reply.html',
      content: html,
    });
    expect(extractInlineDocument(`\`\`\`html\n${html}`)).toEqual({
      entry: 'reply.html',
      content: html,
    });
  });

  it('does not mistake a claimed file link or a permission refusal for HTML source', () => {
    expect(
      extractInlineDocument('已创建：[pelican-bike.html](C:\\Temp\\pelican-bike.html)'),
    ).toBeNull();
    expect(extractInlineDocument('目前工作区只读，无法创建 HTML 文件。')).toBeNull();
    expect(extractInlineDocument('```html\n<html><body>incomplete')).toBeNull();
  });

  it('recognizes pelican-bike.html without requiring a preferred entry filename', async () => {
    const html = '<!doctype html><html><body><svg></svg></body></html>';
    await fs.writeFile(path.join(root, 'pelican-bike.html'), html);
    const files = await createArtifactFiles(root, archive);
    expect(files.entry).toBe('pelican-bike.html');
    expect(files.sources.get('pelican-bike.html').toString('utf8')).toBe(html);
    expect(await fs.readFile(path.join(archive, 'pelican-bike.html'), 'utf8')).toBe(html);
  });

  it('ignores hundreds of preview cache files and archives the HTML and requested assets', async () => {
    const cache = path.join(root, '.preview', 'profile', 'Cache');
    await fs.mkdir(cache, { recursive: true });
    await Promise.all(
      Array.from({ length: 350 }, (_, index) =>
        fs.writeFile(path.join(cache, String(index)), 'cache'),
      ),
    );
    await fs.writeFile(path.join(cache, 'large.bin'), Buffer.alloc(3 * 1024 * 1024));
    await fs.writeFile(
      path.join(root, 'index.html'),
      '<link rel="stylesheet" href="style.css"><svg></svg>',
    );
    await fs.writeFile(path.join(root, 'style.css'), 'svg { width: 100px; }');
    await fs.writeFile(path.join(root, 'unused.png'), 'not requested');
    const files = await createArtifactFiles(root, archive);
    expect(files.entry).toBe('index.html');
    expect([...files.sources.keys()]).toEqual(['index.html']);
    await files.load('style.css');
    expect([...files.sources.keys()]).toEqual(['index.html', 'style.css']);
    expect(await fs.readdir(archive)).toEqual(['index.html', 'style.css']);
  });

  it('shares the file limit across concurrent requests and preserves the entry on failure', async () => {
    for (const name of ['index.html', 'a.css', 'b.js']) {
      await fs.writeFile(path.join(root, name), name);
    }
    const files = await createArtifactFiles(root, archive, { maxFiles: 2 });
    const results = await Promise.allSettled([
      files.load('a.css'),
      files.load('a.css'),
      files.load('b.js'),
    ]);
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    expect(String((results[2] as PromiseRejectedResult).reason)).toContain(
      'referenced artifact files',
    );
    expect(await fs.readFile(path.join(archive, 'index.html'), 'utf8')).toBe('index.html');
  });

  it('rejects traversal and outward directory junctions', async () => {
    await fs.writeFile(path.join(root, 'index.html'), '<svg></svg>');
    const outside = path.join(temporary, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'secret.txt'), 'must not be read');
    await fs.symlink(
      outside,
      path.join(root, 'linked'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    const files = await createArtifactFiles(root, archive);
    for (const invalid of [
      '../outside/secret.txt',
      'C:/outside/secret.txt',
      'a\\..\\outside.txt',
    ]) {
      await expect(files.load(invalid)).rejects.toThrow('inside the submission');
    }
    await expect(files.load('linked/secret.txt')).rejects.toThrow('escapes the submission');
    expect(await fs.readdir(archive)).toEqual(['index.html']);
  });

  it('enforces file and total byte limits on selected assets', async () => {
    await fs.writeFile(path.join(root, 'index.html'), '<svg></svg>');
    await fs.writeFile(path.join(root, 'asset.css'), 'x'.repeat(12));
    const perFile = await createArtifactFiles(root, archive, { maxFileBytes: 11 });
    await expect(perFile.load('asset.css')).rejects.toThrow('file size limit');
    const total = await createArtifactFiles(root, path.join(temporary, 'archive-total'), {
      maxTotalBytes: 20,
    });
    await expect(total.load('asset.css')).rejects.toThrow('total archive size');
  });

  it('skips preview directories during entry discovery and supports an explicit nested entry', async () => {
    await fs.mkdir(path.join(root, '.preview'));
    await fs.mkdir(path.join(root, 'public'));
    await fs.writeFile(path.join(root, '.preview', 'index.html'), 'test report');
    await fs.writeFile(path.join(root, 'public', 'animation.html'), '<svg></svg>');
    expect((await createArtifactFiles(root, archive)).entry).toBe('public/animation.html');
    expect(
      (
        await createArtifactFiles(root, path.join(temporary, 'explicit'), {
          entry: 'public/animation.html',
        })
      ).entry,
    ).toBe('public/animation.html');
  });
});
