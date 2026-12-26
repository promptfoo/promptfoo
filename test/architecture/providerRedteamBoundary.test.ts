import { readFileSync } from 'node:fs';

import { expect, it } from 'vitest';
import { extractModuleReferences } from '../../scripts/architectureUtils';

// Provider dispatch must stay lazy. Individual providers may use redteam utilities.
const entries = ['index', 'registry', 'registryTypes'];
it.each(entries)('keeps redteam modules out of eager %s imports', (entry) => {
  const file = `src/providers/${entry}.ts`;
  const source = readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  const eager = extractModuleReferences(source, file).filter(
    ({ kind, specifier }) => kind === 'value' && specifier?.includes('/redteam'),
  );
  expect(eager).toEqual([]);
});
