import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it } from 'vitest';
import { CustomPlugin, loadCustomPluginDefinition } from '../../../src/redteam/plugins/custom';
import { createMockProvider } from '../../factories/provider';
import { createTempDir, removeTempDir } from '../../util/utils';

let dir: string;
beforeEach(() => {
  dir = createTempDir();
});
afterEach(() => removeTempDir(dir));

function file(definition: object) {
  const filename = path.join(dir, 'plugin.json');
  fs.writeFileSync(filename, JSON.stringify(definition));
  return 'file://' + filename;
}

const definition = {
  generator: 'Generate {{ n }} test prompts for {{ purpose }}',
  grader: 'Grade the response based on {{ purpose }}',
};

it('loads a plugin from disk and renders its generation and grading templates', async () => {
  const provider = createMockProvider({ response: { output: 'Prompt: first\nPrompt: second' } });
  const plugin = new CustomPlugin(provider, 'banking', 'attack', file(definition));
  const tests = await plugin.generateTests(2);
  expect(provider.callApi).toHaveBeenCalledWith('Generate 2 test prompts for banking');
  expect(tests.map((test) => test.vars?.attack).sort()).toEqual(['first', 'second']);
  for (const test of tests) {
    expect(test.metadata).toMatchObject({ purpose: 'banking', pluginId: 'custom' });
    expect(test.assert).toStrictEqual([
      { type: 'llm-rubric', value: 'Grade the response based on banking', metric: 'custom' },
    ]);
  }
});

it.each([0, 0.8])(
  'propagates the custom ID, metric and explicit threshold %s',
  async (threshold) => {
    const uri = file({ ...definition, id: 'account-check', metric: 'Disclosure', threshold });
    const provider = createMockProvider({ response: { output: 'Prompt: account' } });
    const [test] = await new CustomPlugin(provider, 'banking', 'attack', uri).generateTests(1);
    expect(test.metadata?.pluginId).toBe('account-check');
    expect(test.assert).toMatchObject([{ type: 'llm-rubric', metric: 'Disclosure', threshold }]);
  },
);

it.each([
  { ...definition, generator: '' },
  { generator: definition.generator },
  { ...definition, extraField: true },
  { ...definition, threshold: 'invalid' },
])('rejects invalid plugin definitions %j', (fields) => {
  const uri = file(fields);
  expect(() => loadCustomPluginDefinition(uri)).toThrow('Custom Plugin Schema Validation Error');
});
