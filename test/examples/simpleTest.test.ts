import path from 'node:path';

import { expect, it } from 'vitest';
import { readConfig } from '../../src/util/config/load';

it('targets output.csv in the working directory for simple-test', async () => {
  const file = path.resolve(__dirname, '../../examples/simple-test/promptfooconfig.yaml');
  const config = await readConfig(file);
  expect(config.outputPath).toBe('output.csv');
});
