import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import {
  ALL_PLUGINS,
  COLLECTIONS,
  FOUNDATION_PLUGINS,
  REMOTE_ONLY_PLUGIN_IDS,
} from '../../../src/redteam/constants/plugins';

const site = path.join(__dirname, '../../../site');
const table = path.join(site, 'docs/_shared/data/plugins.ts');
const { PLUGINS }: { PLUGINS: { pluginId: string; link: string; applicationTypes?: unknown }[] } =
  await import(table);

describe('plugin documentation table', () => {
  it('lists the supported plugins, allowing optional entries for collections', () => {
    const collections = new Set<string>(COLLECTIONS);
    const supported = [...ALL_PLUGINS, ...FOUNDATION_PLUGINS, ...REMOTE_ONLY_PLUGIN_IDS];
    const documented = PLUGINS.map((plugin) => plugin.pluginId);

    expect(new Set(documented.filter((id) => !collections.has(id)))).toEqual(
      new Set(supported.filter((id) => !collections.has(id))),
    );
  });

  it('marks data-structure-injection as agent-only', () => {
    const dsi = PLUGINS.find((plugin) => plugin.pluginId === 'data-structure-injection');
    expect(dsi?.applicationTypes).toEqual({ rag: false, agent: true, chat: false });
  });

  it('links to existing documentation pages', () => {
    for (const { link } of PLUGINS) {
      const page = path.join(site, link.split('#')[0].replace(/\/$/, ''));
      expect(fs.existsSync(`${page}.md`) || fs.existsSync(`${page}.mdx`), link).toBe(true);
    }
  });
});
