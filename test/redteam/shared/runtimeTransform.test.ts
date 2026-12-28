import { describe, expect, it } from 'vitest';
import { applyRuntimeTransforms } from '../../../src/redteam/shared/runtimeTransform';

import type { Strategy } from '../../../src/redteam/strategies/types';
import type { Inputs, TestCaseWithPlugin } from '../../../src/types/index';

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

it('keeps new and changed display vars from a transform', async () => {
  const strategy: Strategy = {
    id: 'display',
    action: async (tests) =>
      tests.map((test) => ({
        ...test,
        vars: { ...test.vars, label: 'changed', transcript: 'new transcript' },
      })),
  };
  const result = await applyRuntimeTransforms('hello', 'input', ['display'], [strategy]);
  expect(result.displayVars).toEqual({ label: 'changed', transcript: 'new transcript' });
});

it('should pass multi-input definitions to runtime layer strategies', async () => {
  let capturedTestCase: TestCaseWithPlugin | undefined;
  const inputs = {
    user_message: 'Untrusted user message',
    retrieved_context: {
      description: 'Trusted support context',
      config: { benign: true },
    },
  } satisfies Inputs;
  const inspectingStrategy: Strategy = {
    id: 'inspect',
    action: async (testCases) => {
      capturedTestCase = testCases[0];
      return testCases;
    },
  };

  await applyRuntimeTransforms(
    JSON.stringify({ user_message: 'attack', retrieved_context: 'trusted' }),
    '__prompt',
    ['inspect'],
    [inspectingStrategy],
    { inputs, sourcePrompt: 'secret' },
  );

  expect(Object.keys(capturedTestCase!.vars!)).toEqual(['__prompt']);
  expect(JSON.stringify(capturedTestCase)).not.toContain('secret');
  expect(capturedTestCase?.metadata?.pluginConfig?.inputs).toEqual(inputs);
});
