import fs from 'node:fs';
import path from 'node:path';

import { load as loadYaml } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import {
  ALL_PLUGINS,
  COLLECTIONS,
  FOUNDATION_PLUGINS,
  REMOTE_ONLY_PLUGIN_IDS,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import {
  ALL_STRATEGIES,
  STRATEGIES_REQUIRING_REMOTE_SET,
  STRATEGY_COLLECTIONS,
} from '../../../src/redteam/constants/strategies';
import { RedteamConfigSchema } from '../../../src/validators/redteam';

const site = path.join(__dirname, '../../../site');
const table = path.join(site, 'docs/_shared/data/plugins.ts');
const { PLUGINS }: { PLUGINS: { pluginId: string; link: string; isRemote?: boolean }[] } =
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

  it('links to existing documentation pages', () => {
    for (const { link } of [...PLUGINS, ...strategies]) {
      const page = path.join(site, link.split('#')[0].replace(/\/$/, ''));
      expect(fs.existsSync(`${page}.md`) || fs.existsSync(`${page}.mdx`), link).toBe(true);
    }
  });
});

const {
  strategies,
}: { strategies: { strategy: string; isRemote?: boolean; recommended?: boolean; link: string }[] } =
  await import(path.join(site, 'docs/_shared/data/strategies.ts'));

it('lists active strategies and marks remote generation dependencies', () => {
  const remotePlugins = new Set<string>(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE);
  expect(PLUGINS.filter((p) => remotePlugins.has(p.pluginId) && !p.isRemote)).toEqual([]);
  const deprecated = ['jailbreak', 'multilingual', 'prompt-injection'];
  const optional = new Set(['default', ...deprecated, ...STRATEGY_COLLECTIONS]);
  const ids = new Set(strategies.map((s) => s.strategy));
  expect(ALL_STRATEGIES.filter((id) => !optional.has(id) && !ids.has(id))).toEqual([]);
  expect(strategies.filter((s) => s.recommended && deprecated.includes(s.strategy))).toEqual([]);
  expect(
    strategies.filter((s) => STRATEGIES_REQUIRING_REMOTE_SET.has(s.strategy) && !s.isRemote),
  ).toEqual([]);
});
const REDTEAM_CONFIG_KEYS = new Set(Object.keys(RedteamConfigSchema.in.shape));

function getRedteamConfig(parsed: unknown): Record<string, unknown> | undefined {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return undefined;
  }

  const config = parsed as Record<string, unknown>;
  if (config.redteam && typeof config.redteam === 'object' && !Array.isArray(config.redteam)) {
    return config.redteam as Record<string, unknown>;
  }

  return Object.keys(config).some((key) => REDTEAM_CONFIG_KEYS.has(key)) ? config : undefined;
}

function validateExample(yaml: string) {
  const config = getRedteamConfig(loadYaml(yaml));
  if (!config) {
    return;
  }
  expect(Object.keys(config).filter((key) => !REDTEAM_CONFIG_KEYS.has(key))).toEqual([]);
  RedteamConfigSchema.parse(config);
}

it('rejects unknown keys in direct redteam snippets', () => {
  expect(() => validateExample('strategies: [base64]\nnumTestz: 3')).toThrow('numTestz');
});

for (const dir of ['plugins', 'strategies']) {
  const docs = path.join(site, 'docs/red-team', dir);
  it.each(fs.readdirSync(docs).filter((name) => /\.mdx?$/.test(name)))(
    `validates ${dir}/%s`,
    (name) => {
      const contents = fs.readFileSync(path.join(docs, name), 'utf8');
      const frontmatter = contents.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
      expect(frontmatter).toBeTruthy();
      expect(
        (loadYaml(frontmatter![1]) as { description: string }).description.trim(),
      ).toBeTruthy();
      for (const [, alt, source] of contents.matchAll(/!\[([^\]]*)\]\((\/img\/[^\s)]+)[^)]*\)/g)) {
        expect(alt.trim(), source).toBeTruthy();
        expect(fs.existsSync(path.join(site, 'static', source)), source).toBe(true);
      }
      for (const [, , yaml] of contents.matchAll(
        /^(`{3,}|~{3,})ya?ml(?:[ \t].*)?\r?\n([\s\S]*?)^\1/gim,
      )) {
        validateExample(yaml);
      }
    },
  );
}
