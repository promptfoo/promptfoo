import { writeFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { processPythonFile } from '../../../src/prompts/processors/python';
import { getConfiguredPythonPath, validatePythonPath } from '../../../src/python/pythonUtils';
import { createMockProvider } from '../../factories/provider';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';

const source = `
import json, sys

def render(context):
    provider = context['provider']
    return f"{provider['id']}/{provider['label']} {context['vars']['place']} {context['config']} café ☕"

if __name__ == '__main__':
    print(render(json.loads(sys.argv[1])))
`;

it.each([
  ['named function', 'render', undefined, 'café ☕'],
  ['legacy stdout', undefined, undefined, 'café ☕'],
  ['explicit stdout encoding', undefined, 'ascii:replace', 'caf? ?'],
] as const)('renders the prompt context via %s', async (_name, fn, encoding, text) => {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = path.join(dir, 'render.py');
  writeFileSync(file, source);
  const configured = getConfiguredPythonPath();
  const python = await validatePythonPath(configured ?? 'python', Boolean(configured));
  onTestFinished(
    mockProcessEnv({
      PROMPTFOO_PYTHON: python,
      LC_ALL: 'C',
      PYTHONUTF8: '0',
      PYTHONIOENCODING: encoding,
    }),
  );
  const [prompt] = processPythonFile(file, {}, fn);
  const provider = createMockProvider({ id: 'model', label: 'Display' });
  expect(await prompt.function!({ provider, vars: { place: 'Paris' } })).toBe(
    'model/Display Paris {} ' + text,
  );
});
