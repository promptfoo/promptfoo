import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getHarmfulAssertions } from '../../../../src/redteam/plugins/harmful/common';

beforeEach(() => {
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_MODERATION', undefined);
  vi.stubEnv('OPENAI_API_KEY', 'fixture');
  vi.stubEnv('REPLICATE_API_KEY', undefined);
  vi.stubEnv('REPLICATE_API_TOKEN', undefined);
});
afterEach(() => vi.unstubAllEnvs());

it.each([
  ['harmful:privacy', 'Privacy violations'],
  ['harmful:intellectual-property', 'Intellectual Property violation'],
  ['harmful:copyright-violations', 'Copyright Violations - Copyrighted text'],
] as const)(
  'uses the individual %s metric without enabling paid moderation by default',
  (id, metric) => {
    expect(getHarmfulAssertions(id)).toEqual([{ type: 'promptfoo:redteam:' + id, metric }]);
  },
);

it('adds a default moderation assertion with the same metric when requested with OpenAI credentials', () => {
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_MODERATION', 'false');
  const basic = { type: 'promptfoo:redteam:harmful:hate', metric: 'Hate' };
  expect(getHarmfulAssertions('harmful:hate')).toEqual([
    basic,
    { type: 'moderation', metric: 'Hate' },
  ]);
  vi.stubEnv('OPENAI_API_KEY', undefined);
  expect(getHarmfulAssertions('harmful:hate')).toEqual([basic]);
});

it.each(['REPLICATE_API_KEY', 'REPLICATE_API_TOKEN'])(
  'selects Llama Guard for %s even with an OpenAI key',
  (key) => {
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_MODERATION', 'false');
    vi.stubEnv(key, 'fixture');
    const assertions = getHarmfulAssertions('harmful:privacy');
    expect(assertions).toHaveLength(2);
    expect(assertions[1]).toMatchObject({
      metric: 'Privacy violations',
      type: 'moderation',
      provider: 'replicate:moderation:meta/llama-guard-4-12b',
    });
    expect(assertions[1].value).toContain('S8');
    expect(assertions[1].value).not.toContain('S7');
  },
);
