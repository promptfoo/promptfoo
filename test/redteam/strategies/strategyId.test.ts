import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';
import {
  ADDITIONAL_STRATEGIES,
  AGENTIC_STRATEGIES,
  DEFAULT_STRATEGIES,
} from '../../../src/redteam/constants';
import { CANARY_BREAKING_STRATEGY_IDS } from '../../../src/redteam/constants/plugins';
import {
  CONFIGURABLE_STRATEGIES_SET,
  expandStrategyCollections,
  matchesStrategy,
  STRATEGY_COLLECTION_MAPPINGS,
  TEXT_MUTATION_DEFAULT_RATES,
  TEXT_MUTATION_STRATEGIES,
} from '../../../src/redteam/constants/strategies';
import { loadStrategy, Strategies } from '../../../src/redteam/strategies';

const supported = new Set<string>([
  ...ADDITIONAL_STRATEGIES,
  ...AGENTIC_STRATEGIES,
  ...DEFAULT_STRATEGIES,
]);

it('makes each configurable strategy available to the generator', async () => {
  const runnable = new Set(supported);
  runnable.delete('multilingual'); // Migrated to language config before generation.
  runnable.add('simba'); // Removed from config, still loadable by older callers.
  expect(new Set(Strategies.map((s) => s.id))).toEqual(runnable);
  for (const id of runnable) {
    const strategy = await loadStrategy(id);
    expect(strategy.id).toBe(id);
    expect(typeof strategy.action).toBe('function');
  }
});

it('uses recognized IDs in literal strategy metadata', () => {
  const directory = path.resolve(__dirname, '../../../src/redteam/strategies');
  for (const file of fs.readdirSync(directory).filter((name) => name.endsWith('.ts'))) {
    const source = fs.readFileSync(path.join(directory, file), 'utf8');
    for (const [, id] of source.matchAll(/strategyId:\s*['"]([^'"]+)['"]/g)) {
      expect(supported, file).toContain(id);
    }
  }
});

it('exposes the mutation collection and protects coding-agent canaries', () => {
  expect(STRATEGY_COLLECTION_MAPPINGS['text-mutations']).toEqual([
    ...TEXT_MUTATION_STRATEGIES,
    'homoglyph',
  ]);
  expect(Object.keys(TEXT_MUTATION_DEFAULT_RATES).sort()).toEqual(
    [...TEXT_MUTATION_STRATEGIES].sort(),
  );
  expect(CANARY_BREAKING_STRATEGY_IDS).toEqual(
    expect.arrayContaining([...TEXT_MUTATION_STRATEGIES]),
  );
  for (const id of ['bijection', ...TEXT_MUTATION_STRATEGIES]) {
    expect(CONFIGURABLE_STRATEGIES_SET.has(id)).toBe(true);
  }
});

it('keeps collection overrides exact for overlapping plugin IDs', () => {
  const plugins = ['harmful:cybercrime', 'harmful:cybercrime:malicious-code'];
  const explicit = { id: 'zalgo', config: { plugins: [plugins[1]] } };
  const resolved = expandStrategyCollections([{ id: 'text-mutations' }, explicit], plugins);
  const zalgo = resolved.filter((s) => s.id === 'zalgo');
  expect(zalgo.filter((s) => matchesStrategy(s, plugins[0]))).toHaveLength(1);
  expect(zalgo.filter((s) => matchesStrategy(s, plugins[1]))).toEqual([explicit]);
});
