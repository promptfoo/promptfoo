import { beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { cloudConfig } from '../../src/globalConfig/cloud';
import { PromptfooModelProvider } from '../../src/providers/promptfooModel';

const config = { temperature: 0, max_tokens: 31 };
const provider = new PromptfooModelProvider('selected', { model: 'unused', config });
const history = [
  { role: 'assistant', content: 'hello' },
  { role: 'user', content: 'next' },
];
const response = {
  result: {
    choices: [{ message: { content: 'first' } }, { message: { content: 'second' } }],
    usage: { total_tokens: 13, prompt_tokens: 8, completion_tokens: 5 },
  },
};
beforeEach(() => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  vi.spyOn(cloudConfig, 'getRequestConfig').mockReturnValue({
    ...cloudConfig.getRequestConfig(),
    apiHost: 'https://tenant.invalid',
    headers: { 'X-Promptfoo-Api-Key': 'synthetic' },
    teamId: 'fixture',
  });
  vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(response));
});

it.each([
  ['plain text', [{ role: 'user', content: 'plain text' }]],
  ['{"k":8}', [{ role: 'user', content: '{"k":8}' }]],
  [JSON.stringify(history), history],
])(
  'sends the selected model, credential and messages for %s and returns the first choice',
  async (prompt, messages) => {
    expect(provider.id()).toBe('promptfoo:model:selected');
    expect(await provider.callApi(prompt)).toEqual({
      output: 'first',
      tokenUsage: { total: 13, prompt: 8, completion: 5, numRequests: 1 },
    });
    expect(fetch).toHaveBeenCalledOnce();
    const [url, options] = vi.mocked(fetch).mock.calls[0];
    expect(String(url)).toBe('https://tenant.invalid/api/v1/task');
    expect(options?.method).toBe('POST');
    expect(new Headers(options?.headers).get('x-promptfoo-api-key')).toBe('synthetic');
    expect(new Headers(options?.headers).get('x-promptfoo-team-id')).toBe('fixture');
    expect(JSON.parse(String(options?.body))).toMatchObject({
      task: 'promptfoo:model',
      model: 'selected',
      messages,
      config,
    });
  },
);

it('uses the alternate model and requires a model name and a credential before sending', async () => {
  const fallback = new PromptfooModelProvider('', { model: 'fallback' });
  expect(fallback.id()).toBe('promptfoo:model:fallback');
  expect(() => new PromptfooModelProvider('')).toThrow('Model name is required');
  cloudConfig.getRequestConfig().headers = undefined;
  await expect(fallback.callApi('hi')).rejects.toThrow('promptfoo auth login');
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [500, 'failed', 'PromptfooModel task API error: HTTP 500 failed'],
  [200, '{}', 'Invalid response'],
] as const)('surfaces an invalid result at HTTP %s', async (status, body, error) => {
  vi.mocked(fetch).mockImplementation(async () => new Response(body, { status }));
  await expect(provider.callApi('hi')).rejects.toThrow(error);
});
