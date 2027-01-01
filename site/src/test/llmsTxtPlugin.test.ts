import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { loadSiteConfig } from '@docusaurus/core/lib/server/config';
import { expect, it, onTestFinished } from 'vitest';
import type { LoadContext } from '@docusaurus/types';

it('excludes root and nested agent guidance from llms-full.txt while retaining Markdown docs', async () => {
  const siteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'llms-txt-'));
  onTestFinished(() => fs.rm(siteDir, { recursive: true, force: true }));
  const docs = path.join(siteDir, 'docs');
  await fs.mkdir(path.join(docs, 'nested'), { recursive: true });
  for (const dir of ['', 'nested']) {
    for (const name of ['guide.md', 'intro.mdx', 'AGENTS.md', 'CLAUDE.md', 'data.json']) {
      await fs.writeFile(path.join(docs, dir, name), path.posix.join(dir, name));
    }
  }

  if (process.platform !== 'win32') {
    await fs.symlink('AGENTS.md', path.join(docs, 'alias.md'));
  }

  const { siteConfig } = await loadSiteConfig({ siteDir: path.resolve(__dirname, '../..') });
  const pluginFactory = siteConfig.plugins.find(
    (plugin) => typeof plugin === 'function' && plugin.name === 'llmsTxtPlugin',
  );
  if (typeof pluginFactory !== 'function') {
    throw new Error('llmsTxtPlugin must be registered in the site config');
  }
  const plugin = await pluginFactory({ siteDir, siteConfig } as LoadContext, {});
  await plugin.postBuild!({
    routesPaths: ['/docs/get-started/', '/blog/'],
    outDir: siteDir,
  } as Parameters<NonNullable<typeof plugin.postBuild>>[0]);

  const output = await fs.readFile(path.join(siteDir, 'llms-full.txt'), 'utf8');
  expect(output.split('\n\n---\n\n')).toEqual([
    'guide.md',
    'intro.mdx',
    'nested/guide.md',
    'nested/intro.mdx',
  ]);
  expect(await fs.readFile(path.join(siteDir, 'llms.txt'), 'utf8')).toBe(
    `# ${siteConfig.title}\n\n## Docs\n\n- [Get Started](/docs/get-started/)`,
  );
});
