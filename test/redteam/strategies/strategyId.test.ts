import fs from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';
import {
  ADDITIONAL_STRATEGIES,
  AGENTIC_STRATEGIES,
  DEFAULT_STRATEGIES,
} from '../../../src/redteam/constants';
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
