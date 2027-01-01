import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { validateSharpDependency } from '../../src/redteam/sharpAvailability';
import { addImageToBase64 } from '../../src/redteam/strategies/simpleImage';
import { readTest } from '../../src/util/testCaseReader';

beforeEach(() => {
  vi.stubGlobal(
    '__non_webpack_require__',
    Object.assign(vi.fn(), {
      resolve() {
        throw new Error("Cannot find module 'sharp'");
      },
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

it('allows unrelated features without Sharp', async () => {
  await validateSharpDependency(
    [{ id: 'base64' }, { id: 'layer', config: { steps: ['audio'] } }],
    [{ id: 'pii', numTests: 3 }],
  );
});

it('names the features and explains how to install Sharp', async () => {
  const result = validateSharpDependency([{ id: 'image' }], [{ id: 'unsafebench', numTests: 1 }]);
  await expect(result).rejects.toThrow("strategy 'image', plugin 'unsafebench'");
  await expect(result).rejects.toThrow('npm install promptfoo sharp@^0.35.5');
});

it.each(['image', { id: 'image' }])('checks for image steps inside layers (%j)', async (step) => {
  await expect(
    validateSharpDependency([{ id: 'layer', config: { steps: [step] } }], []),
  ).rejects.toThrow("strategy 'layer'");
});

it('rejects replayed image steps before the rendering fallback can return text', async () => {
  await expect(addImageToBase64([{ vars: { prompt: 'test' } }], 'prompt')).rejects.toThrow(
    'npm install promptfoo sharp@^0.35.5',
  );
});

it.each(['iterative:meta', 'goat'])(
  'rejects saved %s image layers before any turns',
  async (id) => {
    await expect(
      readTest({
        vars: { prompt: 'test' },
        provider: {
          id: `promptfoo:redteam:${id}`,
          config: { injectVar: 'prompt', _perTurnLayers: [{ id: 'image' }] },
        },
      }),
    ).rejects.toThrow('npm install promptfoo sharp@^0.35.5');
  },
);
