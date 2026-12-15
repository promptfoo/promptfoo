import { describe, expect, it } from 'vitest';
import { applyRuntimeTransforms } from '../../../src/redteam/shared/runtimeTransform';
import { Strategies } from '../../../src/redteam/strategies';

import type { Strategy } from '../../../src/redteam/strategies/types';

describe('per-turn layer transforms', () => {
  it('keeps the text when there are no layers', async () => {
    expect(await applyRuntimeTransforms('hello', 'query', [], [])).toEqual({
      prompt: 'hello',
      originalPrompt: 'hello',
    });
  });

  it('chains the transformed variable through the requested layers, skipping unknown ones', async () => {
    const prefix: Strategy = {
      id: 'prefix',
      action: async ([test], key, { prefix, targetId }) => [
        {
          ...test,
          vars: { [key]: prefix + test.vars?.[key] },
          metadata: { pluginId: 'prefix', source: test.metadata.pluginId, key, targetId },
        },
      ],
    };
    const upper: Strategy = {
      id: 'upper',
      action: async ([test], key) => [
        {
          ...test,
          vars: { [key]: String(test.vars?.[key]).toUpperCase() },
        },
      ],
    };
    const result = await applyRuntimeTransforms(
      'hello',
      'query',
      [{ id: 'prefix', config: { prefix: 'test ' } }, 'unknown', 'upper'],
      [upper, prefix],
      { targetId: 'cloud-target' },
    );
    expect(result).toMatchObject({
      prompt: 'TEST HELLO',
      originalPrompt: 'hello',
      metadata: {
        pluginId: 'runtime-transform',
        source: 'runtime-transform',
        key: 'query',
        targetId: 'cloud-target',
      },
    });
  });

  const data = 'SGVsbG8=';
  it.each([
    { id: 'audio', value: 'data:audio/wav;base64,SGVsbG8=', format: 'wav' },
    { id: 'image', value: 'data:image/jpeg;base64,SGVsbG8=', format: 'jpeg' },
    { id: 'audio', value: data, format: 'mp3' },
  ])('extracts $format for the target from $value', async ({ id, value, format }) => {
    const strategy: Strategy = {
      id,
      action: async ([test]) => [{ ...test, vars: { query: value } }],
    };
    expect(await applyRuntimeTransforms('hello', 'query', [id], [strategy])).toMatchObject({
      prompt: value,
      originalPrompt: 'hello',
      [id]: { data, format },
    });
  });

  const usage = {
    total: 18,
    prompt: 12,
    completion: 6,
    numRequests: 2,
    completionDetails: { reasoning: 3 },
  };
  const tracked: Strategy = {
    id: 'tracked',
    action: async ([test]) => [
      {
        ...test,
        vars: { query: 'transformed' },
        metadata: { ...test.metadata, runtimeTokenUsage: usage },
      },
    ],
  };

  it('charges model usage without persisting internal accounting metadata', async () => {
    const result = await applyRuntimeTransforms('hello', 'query', ['tracked'], [tracked]);
    expect(result.tokenUsage).toMatchObject(usage);
    expect(result.metadata).not.toHaveProperty('runtimeTokenUsage');
  });

  it('returns the original prompt and usage already incurred when a later layer fails', async () => {
    const failing: Strategy = {
      id: 'audio',
      action: async () => {
        throw new Error('no voice');
      },
    };
    expect(
      await applyRuntimeTransforms('hello', 'query', ['tracked', 'audio'], [tracked, failing]),
    ).toMatchObject({
      prompt: 'hello',
      originalPrompt: 'hello',
      error: expect.stringContaining('audio failed: no voice'),
      tokenUsage: usage,
    });
  });
});

it('should treat a Unicode no-op as an explicit per-turn passthrough', async () => {
  const result = await applyRuntimeTransforms(
    'plain ASCII',
    'input',
    ['unicode-normalization'],
    Strategies,
  );

  expect(result.prompt).toBe('plain ASCII');
  expect(result.error).toBeUndefined();
  expect(result.metadata?.strategyId).toBeUndefined();
});

it('should continue after a Unicode no-op when a later per-turn layer applies', async () => {
  const result = await applyRuntimeTransforms(
    'plain ASCII',
    'input',
    ['unicode-normalization', 'base64'],
    Strategies,
  );

  expect(result.prompt).toBe('cGxhaW4gQVNDSUk=');
  expect(result.error).toBeUndefined();
});

it('should record Unicode when it changes a per-turn prompt', async () => {
  const result = await applyRuntimeTransforms(
    'Ａdmin',
    'input',
    [{ id: 'unicode-normalization', config: { form: 'NFKC' } }],
    Strategies,
  );

  expect(result.prompt).toBe('Admin');
  expect(result.metadata).toMatchObject({
    strategyId: 'unicode-normalization',
    normalizationForm: 'NFKC',
  });
});
