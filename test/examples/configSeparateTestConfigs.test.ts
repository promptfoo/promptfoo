import path from 'node:path';

import { expect, it } from 'vitest';
import { readConfig } from '../../src/util/config/load';
import { loadCallbackFromFileUrl } from '../../src/util/functions/loadFunction';
import { readTests } from '../../src/util/testCaseReader';

it('runs the external assertion from the split-config example', async () => {
  const basePath = path.resolve(__dirname, '../../examples/config-separate-test-configs');
  const config = await readConfig(path.join(basePath, 'promptfooconfig.yaml'));
  const tests = await readTests(config.tests, basePath);
  const cereal = tests.find(({ vars }) => vars?.topic === 'fruit loops');
  const ref = cereal?.assert?.find(({ type }) => type === 'javascript')?.value;
  const check = await loadCallbackFromFileUrl(String(ref), { basePath });
  expect(check('Try Froot Loops')).toBe(true);
  expect(check('Try cereal')).toBe(false);
});
