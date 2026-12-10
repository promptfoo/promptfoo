import { aroundEach, beforeEach, describe, expect, it } from 'vitest';
import { loadApiProvider } from '../../../src/providers';
import { GroqProvider } from '../../../src/providers/groq/chat';
import { groqSupportsTemperature, isGroqReasoningModel } from '../../../src/providers/groq/util';
import { createResponseMessage } from '../../factories/literalFixtures';
import { mockProcessEnv } from '../../util/utils';
import { mockHttp } from '../mockHttp';
import { withoutCache } from '../openai/shared';

const send = mockHttp('GROQ_');
const qwen = 'qwen/qwen3.8-27b';
const muse = 'meta-models/muse-spark-open';
const regular = 'allam-2-7b';
const usage = {
  prompt_tokens: 55,
  completion_tokens: 62,
  total_tokens: 117,
  completion_tokens_details: { reasoning_tokens: 56 },
};
const reply = {
  choices: [
    {
      message: { role: 'assistant', content: '391', reasoning: 'Multiply.' },
      finish_reason: 'stop',
    },
  ],
  usage,
};
const request = () => send.mock.lastCall![0];

aroundEach(withoutCache);
beforeEach(() => {
  send.mockImplementation(async () => Response.json(reply));
  return mockProcessEnv({
    GROQ_API_KEY: 'fixture',
    OPENAI_MAX_TOKENS: undefined,
    OPENAI_MAX_COMPLETION_TOKENS: undefined,
    OPENAI_TEMPERATURE: undefined,
  });
});

describe.each([
  [qwen, 'low'],
  [muse, 'xhigh'],
] as const)('Groq %s', (model, effort) => {
  it('uses a completion limit and forwards effort, sampling and usage on Chat', async () => {
    expect(isGroqReasoningModel(model)).toBe(true);
    expect(groqSupportsTemperature(model)).toBe(true);
    const provider = new GroqProvider(model, {
      config: { reasoning_effort: effort, max_tokens: 2000, temperature: 0.4 },
    });
    const result = await provider.callApi('17 * 23');
    expect(result.error).toBeUndefined();
    expect(result.output).toBe('Thinking: Multiply.\n\n391');
    expect(result.tokenUsage).toMatchObject({
      prompt: 55,
      completion: 62,
      total: 117,
      completionDetails: { reasoning: 56 },
    });
    expect(result.cost).toBeUndefined();
    expect(request().url).toBe('https://api.groq.com/openai/v1/chat/completions');
    const body = await request().json();
    expect(body).toMatchObject({
      model,
      reasoning_effort: effort,
      max_completion_tokens: 2000,
      temperature: 0.4,
    });
    expect(body).not.toHaveProperty('max_tokens');
  });

  it('uses the effective Responses model and its output cap', async () => {
    send.mockResolvedValueOnce(
      Response.json({
        id: 'reply',
        output: [createResponseMessage('391')],
        usage: { input_tokens: 55, output_tokens: 62, total_tokens: 117 },
      }),
    );
    const provider = await loadApiProvider('groq:responses:' + regular, {
      options: {
        config: { reasoning_effort: effort, max_output_tokens: 1500, passthrough: { model } },
      },
    });
    expect((await provider.callApi('17 * 23')).output).toBe('391');
    const body = await request().json();
    expect(body).toMatchObject({ model, reasoning: { effort }, max_output_tokens: 1500 });
    expect(body).not.toHaveProperty('reasoning_effort');
  });
});

it.each(['none', 'default'] as const)(
  'forwards the Qwen effort %s without replacing it',
  async (reasoning_effort) => {
    const provider = new GroqProvider(qwen, { config: { reasoning_effort } });
    await provider.callApi('17 * 23');
    expect(await request().json()).toMatchObject({ model: qwen, reasoning_effort });
  },
);

it('honors hidden output and explicit Qwen pricing', async () => {
  const provider = new GroqProvider(qwen, {
    config: {
      reasoning_effort: 'low',
      showThinking: false,
      include_reasoning: false,
      inputCost: 0.8 / 1e6,
      outputCost: 4 / 1e6,
    },
  });
  const result = await provider.callApi('17 * 23');
  expect(result.output).toBe('391');
  expect(result.cost).toBeCloseTo((55 * 0.8 + 62 * 4) / 1e6, 12);
  expect(await request().json()).toMatchObject({
    include_reasoning: false,
    reasoning_effort: 'low',
  });
});

it.each([
  [qwen, 'xhigh', 400, 'invalid Qwen3.8 reasoning_effort'],
  [muse, 'low', 403, 'Muse Spark Open requires terms acceptance'],
] as const)('surfaces %s request errors', async (model, reasoning_effort, status, message) => {
  send.mockResolvedValueOnce(
    Response.json({ error: { message, type: 'invalid_request_error' } }, { status }),
  );
  const result = await new GroqProvider(model, { config: { reasoning_effort } }).callApi('hello');
  expect(await request().json()).toMatchObject({ model, reasoning_effort });
  expect(result.error).toContain(message);
});

it('keeps the standard ALLaM request free of reasoning parameters', async () => {
  expect(isGroqReasoningModel(regular)).toBe(false);
  send.mockResolvedValueOnce(
    Response.json({ choices: [{ message: { content: '391' }, finish_reason: 'stop' }], usage }),
  );
  const result = await new GroqProvider(regular, { config: { reasoning_effort: 'low' } }).callApi(
    '17 * 23',
  );
  expect(result.output).toBe('391');
  const body = await request().json();
  expect(body).toMatchObject({ model: regular, max_tokens: 1024, temperature: 0 });
  expect(body).not.toHaveProperty('reasoning_effort');
  expect(body).not.toHaveProperty('max_completion_tokens');
});
