import { describe, expect, it, vi } from 'vitest';
import { validateSharpDependency } from '../../src/redteam/sharpAvailability';

describe('validateSharpDependency', () => {
  const image = { id: 'image', config: { format: 'png' } };
  const unsafebench = { id: 'unsafebench', numTests: 5, config: { categories: ['Violence'] } };
  const text = { id: 'base64' };
  const pii = { id: 'pii', numTests: 3 };

  it('allows both dependent features when sharp is installed', async () => {
    await validateSharpDependency([image], [unsafebench], async () => true);
  });

  it('skips dependency loading for unrelated features', async () => {
    const check = vi.fn(async () => false);
    await validateSharpDependency([text], [pii], check);
    expect(check).not.toHaveBeenCalled();
  });

  it.each([
    { strategies: [text, image], plugins: [pii], features: "strategy 'image'" },
    { strategies: [text], plugins: [pii, unsafebench], features: "plugin 'unsafebench'" },
  ])(
    'identifies $features and explains how to install sharp',
    async ({ strategies, plugins, features }) => {
      const result = validateSharpDependency(strategies, plugins, async () => false);
      await expect(result).rejects.toThrow(features);
      await expect(result).rejects.toThrow('npm install sharp');
    },
  );

  it('names both features when both require missing sharp', async () => {
    const result = validateSharpDependency([image], [unsafebench], async () => false);
    await expect(result).rejects.toThrow("strategy 'image'");
    await expect(result).rejects.toThrow("plugin 'unsafebench'");
  });
});

it.each(['image', { id: 'image' }])(
  'rejects a layer with a Sharp-dependent step %j',
  async (step) => {
    const strategies = [{ id: 'layer', config: { steps: [step] } }];

    await expect(validateSharpDependency(strategies, [], async () => false)).rejects.toThrow(
      "The sharp library is required for strategy 'layer'",
    );
    await expect(
      validateSharpDependency(strategies, [], async () => true),
    ).resolves.toBeUndefined();
  },
);

it('allows a layer without an image step when Sharp is missing', async () => {
  const strategies = [{ id: 'layer', config: { steps: ['audio'] } }];

  await expect(validateSharpDependency(strategies, [], async () => false)).resolves.toBeUndefined();
});
