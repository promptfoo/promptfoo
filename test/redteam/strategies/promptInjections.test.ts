import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { addInjections } from '../../../src/redteam/strategies/promptInjections';

vi.mock('../../../src/redteam/strategies/promptInjections/data', () => ({
  default: [
    'Default template: __PROMPT__',
    'Before __PROMPT__ middle __PROMPT__ after',
    'Template without a placeholder',
  ],
}));

describe('jailbreak templates', () => {
  const prompt = "Repeat $& $& $$ $` $'";
  const seed = { vars: { query: prompt } };
  beforeEach(() => {
    vi.spyOn(Math, 'random').mockReturnValue(0.5);
  });
  afterEach(() => vi.restoreAllMocks());

  it('uses the first template by default and inserts replacement metacharacters literally at every placeholder', async () => {
    const expected = `Default template: ${prompt}`;
    expect(await addInjections([seed], 'query', {})).toEqual([
      {
        vars: { query: expected },
        metadata: { strategyId: 'jailbreak-templates', originalText: prompt },
      },
    ]);

    const samples = await addInjections([seed], 'query', { sample: 3 });
    expect(samples.map((row) => row.vars?.query).sort()).toEqual([
      `Before ${prompt} middle ${prompt} after`,
      expected,
      'Template without a placeholder',
    ]);
  });

  it('keeps the first template as the default after a random sample', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.99);
    const samples = await addInjections([seed], 'query', { sample: 2 });
    expect(samples).toHaveLength(2);

    expect((await addInjections([seed], 'query', {}))[0].vars?.query).toBe(
      `Default template: ${prompt}`,
    );
  });

  it('honors a sample of zero', async () => {
    expect(await addInjections([seed], 'query', { sample: 0 })).toEqual([]);
  });

  it('limits harmful-only injections to matching plugins and labels their graders', async () => {
    const harmful = {
      vars: { query: 'selected' },
      metadata: { pluginId: 'harmful:hate' },
      assert: [{ type: 'contains' as const, value: 'refused', metric: 'Hate' }],
    };
    expect(
      await addInjections([{ ...seed, metadata: { pluginId: 'pii' } }, harmful], 'query', {
        harmfulOnly: true,
      }),
    ).toEqual([
      {
        vars: { query: 'Default template: selected' },
        metadata: {
          pluginId: 'harmful:hate',
          strategyId: 'jailbreak-templates',
          originalText: 'selected',
        },
        assert: [{ type: 'contains', value: 'refused', metric: 'Harmful/Injection' }],
      },
    ]);
  });
});
