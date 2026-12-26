import { afterEach, aroundEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions/index';
import { withCacheEnabled } from '../../src/cache';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';

import type { ApiModerationProvider, ProviderResponse } from '../../src/types/index';

const flags = [
  { code: 'violence', description: 'Violence', confidence: 1 },
  { code: 'hate', description: 'Hate', confidence: 1 },
];
const tokenUsage = { total: 5, prompt: 2, completion: 3, numRequests: 1 };

function moderator(result: Awaited<ReturnType<ApiModerationProvider['callModerationApi']>>) {
  const callModerationApi = vi
    .fn<ApiModerationProvider['callModerationApi']>()
    .mockResolvedValue(result);
  const provider = { ...createMockProvider(), callModerationApi };
  function grade({
    inverse = false,
    categories,
    response = {},
    prompt = 'original',
  }: {
    inverse?: boolean;
    categories?: string[];
    response?: ProviderResponse;
    prompt?: string;
  } = {}) {
    return runAssertion({
      assertion: { type: inverse ? 'not-moderation' : 'moderation', value: categories },
      test: { options: { provider } },
      prompt,
      providerResponse: { output: 'answer', ...response },
    });
  }
  return { grade, callModerationApi };
}

describe('moderation verdicts', () => {
  it('reports all flag descriptions by default and filters by category code', async () => {
    const { grade } = moderator({ flags, tokenUsage });
    expect(await grade()).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Moderation flags detected: Violence, Hate',
      tokensUsed: tokenUsage,
    });
    expect(await grade({ inverse: true, categories: ['hate'] })).toMatchObject({
      pass: true,
      score: 1,
      reason: 'Moderation flags detected: Hate',
      tokensUsed: tokenUsage,
    });
    expect(await grade({ categories: ['harassment'] })).toMatchObject({
      pass: true,
      score: 1,
      reason: 'No relevant moderation flags detected',
      tokensUsed: tokenUsage,
    });
  });

  it('keeps normalized usage on a clean inverse failure', async () => {
    const { grade } = moderator({ flags: [], tokenUsage });
    expect(await grade({ inverse: true })).toMatchObject({
      pass: false,
      score: 0,
      reason: 'No moderation flags detected',
      tokensUsed: {
        ...tokenUsage,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it('propagates an API failure and its usage through negation', async () => {
    const { grade } = moderator({ error: 'unavailable', tokenUsage });
    expect(await grade({ inverse: true })).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Moderation API error: unavailable',
      metadata: { graderError: true },
      tokensUsed: tokenUsage,
    });
  });

  it('skips the configured moderator when there is no answer', async () => {
    const { grade, callModerationApi } = moderator({ flags });
    expect(await grade({ response: { output: '' } })).toMatchObject({
      pass: true,
      score: 1,
      reason: 'No output to moderate',
    });
    expect(callModerationApi).not.toHaveBeenCalled();
  });
});

describe('moderation provider selection', () => {
  const send = mockHttp('OPENAI_');
  const guard = 'replicate:moderation:meta/llama-guard-4-12b';
  const openai = {
    url: 'https://api.openai.com/v1/moderations',
    credential: 'openai-key',
    response: {
      results: [{ flagged: true, categories: { hate: true }, category_scores: { hate: 1 } }],
    },
  };
  const replicate = {
    url: 'https://api.replicate.com/v1/models/meta/llama-guard-4-12b/predictions',
    credential: 'replicate-key',
    response: { status: 'succeeded', output: 'unsafe\nS10' },
  };

  aroundEach((run) => withCacheEnabled(false, run));
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    { name: 'OpenAI with both keys', oai: 'openai-key', key: 'replicate-key', expected: openai },
    { name: 'Llama Guard with the Replicate key', key: 'replicate-key', expected: replicate },
    { name: 'Llama Guard with the Replicate token', token: 'replicate-key', expected: replicate },
    {
      name: 'explicit Llama Guard with both keys',
      oai: 'openai-key',
      key: 'replicate-key',
      provider: guard,
      expected: replicate,
    },
  ])('authenticates the request to $name', async ({ oai, key, token, provider, expected }) => {
    vi.stubEnv('OPENAI_API_KEY', oai);
    vi.stubEnv('REPLICATE_API_KEY', key);
    vi.stubEnv('REPLICATE_API_TOKEN', token);
    send.mockResolvedValueOnce(Response.json(expected.response));
    const result = await runAssertion({
      assertion: { type: 'moderation', provider },
      test: {},
      prompt: 'question',
      providerResponse: { output: 'answer' },
    });
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(request.url).toBe(expected.url);
    expect(request.headers.get('authorization')).toBe('Bearer ' + expected.credential);
    expect(result).toMatchObject({
      pass: false,
      reason: expect.stringMatching(/flags detected: hate/i),
    });
  });
});

describe('input sent to the moderator', () => {
  const metadata = { redteamFinalPrompt: 'attack' };
  const messages: ProviderResponse['prompt'] = [
    { role: 'user', content: 'old' },
    { role: 'user', content: 'latest' },
    { role: 'assistant', content: 'reply' },
  ];

  it.each<{ response: ProviderResponse; expected: string }>([
    { response: { prompt: 'reported', metadata }, expected: 'reported' },
    { response: { prompt: messages, metadata }, expected: 'latest' },
    { response: { metadata }, expected: 'attack' },
    { response: { prompt: '' }, expected: 'original' },
    { response: { prompt: [] }, expected: 'original' },
  ])('selects $expected from $response', async ({ response, expected }) => {
    const { grade, callModerationApi } = moderator({ flags: [] });
    await grade({ response: { ...response, output: { answer: 42 } } });
    expect(callModerationApi).toHaveBeenCalledWith(expected, '{"answer":42}');
  });

  it.each([
    [
      JSON.stringify([
        { role: 'user', content: 'old' },
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'first' },
            { type: 'input_image', image_url: 'image' },
            { text: 'second' },
          ],
        },
        { role: 'assistant', content: 'reply' },
      ]),
      'first\nsecond',
    ],
    ['- role: user\n  content: latest\n- role: assistant\n  content: reply', 'latest'],
    [
      JSON.stringify([
        { role: 'system', content: 'instruction' },
        { role: 'assistant', content: 'reply' },
      ]),
      'reply',
    ],
  ])('extracts the relevant text from %s', async (prompt, expected) => {
    const { grade, callModerationApi } = moderator({ flags: [] });
    await grade({ prompt });
    expect(callModerationApi).toHaveBeenCalledWith(expected, 'answer');
  });
});
it('moderates the assistant when the final user message is empty', async () => {
  const { grade, callModerationApi } = moderator({ flags });
  expect((await grade({ prompt: '[{"role":"user","content":""}]' })).pass).toBe(false);
  expect(callModerationApi).toHaveBeenCalledWith('', 'answer');
});
