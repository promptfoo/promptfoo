import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';
import { extractModuleSpecifiers, resolveInternalModule } from '../../scripts/architectureUtils';

it('keeps the evaluator independent from concrete models and Node composition', () => {
  const root = new URL('../../', import.meta.url);
  const importer = 'src/evaluator/engine.ts';
  const source = readFileSync(new URL(importer, root), 'utf8');
  const imports = extractModuleSpecifiers(source, importer).map(
    (specifier) => resolveInternalModule(fileURLToPath(root), importer, specifier) ?? specifier,
  );
  const actual = imports.filter((specifier) =>
    /(?:^|\/)(?:models|node|cli-progress|util\/readline(?:\.ts)?)(?:\/|$)/.test(specifier),
  );
  expect(actual).toEqual([]);
});
