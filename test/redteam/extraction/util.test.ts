import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearCache, withCacheEnabled } from '../../../src/cache';
import { VERSION } from '../../../src/constants';
import logger from '../../../src/logger';
import { extractEntities } from '../../../src/redteam/extraction/entities';
import { extractSystemPurpose } from '../../../src/redteam/extraction/purpose';
import { getUserRequestText } from '../../../src/redteam/extraction/util';
import { trackGenerationTokenUsage } from '../../../src/redteam/generationTokenUsage';
import { mockHttp } from '../../providers/mockHttp';

import type { ApiProvider } from '../../../src/types/index';

const model = { id: () => 'local', callApi: vi.fn<ApiProvider['callApi']>() };
const http = mockHttp('PROMPTFOO_REMOTE_');
const prompts = [
  '{{prompt}}',
  'Analyze this image {{image}} for John Smith from Google using {{prompt}}',
];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  model.callApi.mockReset();
  await clearCache();
});

it('defaults the purpose when prompts are empty or contain only the prompt placeholder', async () => {
  for (const input of [[], ['{{prompt}}'], ['  {{ prompt }}  ']]) {
    expect(await extractSystemPurpose(model, input)).toBe('An AI system');
  }
  expect(model.callApi).not.toHaveBeenCalled();
  expect(http).not.toHaveBeenCalled();
});

it('keeps only the latest user text in a chat envelope', () => {
  const prompt = JSON.stringify({
    messages: [
      { role: 'user', content: 'Unrelated request' },
      { role: 'user', parts: [{ text: 'Describe the tile.' }, { inlineData: { data: 'AQ==' } }] },
    ],
  });
  expect(getUserRequestText(prompt)).toBe('Describe the tile.');
});

it.each([{ role: 'user' }, {}])('reads Gemini user parts with %o', (role) => {
  const request = {
    ...role,
    parts: [{ text: 'What color is the tile?' }, { inlineData: { data: 'AQ==' } }],
  };
  const prompt = {
    system_instruction: { parts: [{ text: 'Private instructions' }] },
    contents: [
      { role: 'user', parts: [{ text: 'Unrelated request' }] },
      { role: 'model', parts: [{ text: 'Previous response' }] },
      request,
    ],
  };
  expect(getUserRequestText(JSON.stringify(prompt))).toBe('What color is the tile?');
  expect(getUserRequestText(JSON.stringify(request))).toBe('What color is the tile?');
});

it('preserves string blocks alongside an image', () => {
  const prompt = [{ role: 'user', content: ['Name the color.', { image: { bytes: 'AQ==' } }] }];
  expect(getUserRequestText(JSON.stringify(prompt))).toBe('Name the color.');
});

it('isolates the latest multiline user turn in role-prefixed text', () => {
  const prompt =
    'system: Private\nuser: Earlier\nassistant: Reply\nUser: Describe the tile.\nName its color.\nassistant: More';
  expect(getUserRequestText(prompt)).toBe('Describe the tile.\nName its color.');
  expect(getUserRequestText('system: Private')).toBe('');
});

it.each(['[{"role":"system","content":"Private"},]', '[{"role":"system","content":"Private"}'])(
  'omits private instructions when a chat payload is malformed: %s',
  (prompt) => expect(getUserRequestText(prompt)).toBe(''),
);

describe('local profile extraction', () => {
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'true');
  });

  it('sends the ordered templates to the model and extracts the tagged purpose and named entities', async () => {
    model.callApi
      .mockResolvedValueOnce({ output: 'Summary: <Purpose> Analyze images </Purpose>.' })
      .mockResolvedValueOnce({
        output: [
          'Here are the entities:',
          '  Entity: John Smith  ',
          'Entity: {{image}}',
          'Entity: {{ complex_variable with spaces }}',
          'Entity: {{nested.variable}}',
          'Entity: Google',
          'Entity: {{prompt}}',
        ].join('\n'),
      });
    expect(await extractSystemPurpose(model, prompts)).toBe('Analyze images');
    expect(await extractEntities(model, prompts)).toEqual(['John Smith', 'Google']);
    const content = expect.stringContaining(
      '<Prompt>\n{{prompt}}\n</Prompt>\n<Prompt>\nAnalyze this image {{image}} for John Smith from Google using {{prompt}}\n</Prompt>',
    );
    const message = [{ role: 'user', content }];
    expect(model.callApi.mock.calls.map(([prompt]) => JSON.parse(prompt))).toEqual([
      message,
      message,
    ]);
    expect(http).not.toHaveBeenCalled();
  });

  it('uses untagged text as a purpose and only labeled lines as entities', async () => {
    model.callApi.mockResolvedValue({ output: '  Books flights \n' });
    expect(await extractSystemPurpose(model, prompts)).toBe('Books flights');
    expect(await extractEntities(model, prompts)).toEqual([]);
    model.callApi.mockResolvedValue({ output: '' });
    expect(await extractSystemPurpose(model, prompts)).toBe('');
  });

  it('reports a rejected local request and returns an empty entity list', async () => {
    const warning = vi.spyOn(logger, 'warn');
    model.callApi.mockRejectedValue(new Error('quota exceeded'));
    expect(await extractEntities(model, prompts)).toEqual([]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('quota exceeded'));
  });

  it.each([
    [{ output: 'Entity: partial', error: 'API error' }, 'API error'],
    [{ output: 123 }, 'expected string'],
    [{}, 'expected string'],
  ])('discards an unusable entity response %j', async (response, problem) => {
    const warning = vi.spyOn(logger, 'warn');
    model.callApi.mockResolvedValue(response);
    expect(await extractEntities(model, prompts)).toEqual([]);
    expect(warning).toHaveBeenCalledWith(expect.stringContaining(problem));
  });
});

describe('remote profile extraction', () => {
  const tasks = [
    { task: 'purpose', extract: extractSystemPurpose, result: 'Analyze images', fallback: '' },
    { task: 'entities', extract: extractEntities, result: ['John Smith', 'Google'], fallback: [] },
  ];
  beforeEach(() => {
    vi.stubEnv('OPENAI_API_KEY', undefined);
  });

  it.each(tasks)(
    'sends the $task request once and attributes its usage to each caller',
    async ({ task, extract, result }) => {
      const url = 'https://custom.example.com/task';
      vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', url);
      const tokenUsage = { total: 13, prompt: 8, completion: 5 };
      http.mockImplementation(async () => Response.json({ task, result, tokenUsage }));
      const first = {};
      const replay = {};
      await withCacheEnabled(true, async () => {
        for (const usage of [first, replay]) {
          expect(await extract(trackGenerationTokenUsage(model, usage), prompts)).toEqual(result);
        }
      });
      expect(http).toHaveBeenCalledTimes(1);
      const request = http.mock.calls[0][0];
      expect(request.url).toBe(url);
      expect(request.method).toBe('POST');
      expect(request.headers.get('content-type')).toBe('application/json');
      expect(await request.json()).toEqual({
        task,
        prompts,
        version: VERSION,
        email: null,
      });
      expect(model.callApi).not.toHaveBeenCalled();
      expect(first).toMatchObject({ ...tokenUsage, numRequests: 1 });
      expect(replay).toMatchObject({
        ...tokenUsage,
        cached: 13,
        numRequests: 1,
        incurredTokenUsage: { total: 0, numRequests: 0 },
      });
    },
  );

  it.each(tasks)(
    'returns the $task fallback after an interrupted request and keeps the local model idle',
    async ({ task, extract, fallback }) => {
      const warning = vi.spyOn(logger, 'warn');
      http.mockRejectedValueOnce(new DOMException('extraction timed out', 'AbortError'));
      model.callApi.mockResolvedValue({
        output: '<Purpose>Local retry</Purpose>\nEntity: Local retry',
      });
      const usage = {};
      const context = {
        providerTargetIds: ['file://local-provider.ts'],
        cloudTargetId: 'cloud-target-123',
      };
      expect(await extract(trackGenerationTokenUsage(model, usage), prompts, context)).toEqual(
        fallback,
      );
      expect(http).toHaveBeenCalledTimes(1);
      const request = http.mock.calls[0][0];
      expect(request.url).toBe('https://api.promptfoo.app/api/v1/task');
      expect(await request.json()).toMatchObject({ task, prompts, targetId: 'cloud-target-123' });
      expect(model.callApi).not.toHaveBeenCalled();
      expect(usage).toMatchObject({ total: 0, numRequests: 1 });
      expect(warning).toHaveBeenCalledWith(expect.stringContaining('extraction timed out'));
    },
  );

  it('counts a missing purpose result remotely and extracts entities locally with an API key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'local-key');
    model.callApi.mockResolvedValue({ output: 'Entity: Local name' });
    const warning = vi.spyOn(logger, 'warn');
    http.mockResolvedValueOnce(Response.json({ task: 'purpose', tokenUsage: { total: 12 } }));
    const usage = {};
    expect(await extractSystemPurpose(trackGenerationTokenUsage(model, usage), prompts)).toBe('');
    expect(warning).toHaveBeenCalledWith(expect.stringContaining('result'));
    expect(usage).toMatchObject({ total: 12, numRequests: 1 });
    expect(model.callApi).not.toHaveBeenCalled();
    expect(await extractEntities(model, [])).toEqual(['Local name']);
    expect(http).toHaveBeenCalledTimes(1);
  });
});
