import { afterEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { createCompletedResponse } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';

import type { Assertion } from '../../src/types';

const send = mockHttp('OPENAI_');
afterEach(() => vi.unstubAllEnvs());
const simulated = 'promptfoo:simulated-user';
const grade = (assertion: Partial<Assertion> = {}) =>
  withCacheEnabled(false, () =>
    runAssertion({
      assertion: { type: 'llm-rubric', value: 'Matches the reference', ...assertion },
      prompt: 'Question',
      providerResponse: { output: 'Answer' },
      test: {},
    }),
  );
const verdict = '{"pass":true,"reason":"remote judge"}';
const reply = (content = verdict) =>
  Response.json({
    choices: [{ message: { content, role: 'assistant' }, finish_reason: 'stop' }],
  });

it('uses the assertion grader before the default provider and its options', async () => {
  const judge = (reason: string) =>
    createMockProvider({
      response: { output: JSON.stringify({ pass: true, reason }) },
    });
  await cliState.withConfig(
    {
      defaultTest: {
        provider: judge('default'),
        options: { provider: judge('options') },
      },
    },
    async () => {
      expect((await grade({ provider: judge('explicit') })).reason).toBe('explicit');
      expect((await grade()).reason).toBe('default');
    },
  );
});

it.each([
  ['absent', undefined],
  ['a simulated user ID', simulated],
  ['simulated user options', { id: simulated }],
  ['a live simulated user', createMockProvider({ id: simulated })],
] as const)(
  'sends the fallback rubric to its Azure deployment when the default provider is %s',
  async (_, provider) => {
    const text = {
      id: 'azureopenai:chat:custom-judge',
      config: { apiHost: 'tenant.openai.azure.com', apiKey: 'tenant-key', temperature: 0 },
    };
    send.mockResolvedValueOnce(reply());
    const result = await cliState.withConfig(
      { defaultTest: { provider, options: { provider: { text } } } },
      () => grade(),
    );
    expect(result.reason).toBe('remote judge');
    const request = send.mock.calls[0][0];
    expect(request.url).toContain(
      'https://tenant.openai.azure.com/openai/deployments/custom-judge/',
    );
    expect(request.headers.get('api-key')).toBe('tenant-key');
    expect((await request.json()).temperature).toBe(0);
  },
);

it('uses the built-in judge for both G-Eval phases when the typed fallback is a simulated user', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'fallback-key');
  send
    .mockResolvedValueOnce(Response.json(createCompletedResponse('{"steps":["Check relevance"]}')))
    .mockResolvedValueOnce(
      Response.json(createCompletedResponse('{"score":8,"reason":"Relevant"}')),
    );
  const result = await cliState.withConfig(
    { defaultTest: { options: { provider: { text: simulated } } } },
    () => grade({ type: 'g-eval' }),
  );
  expect(result).toMatchObject({ pass: true, score: 0.8, reason: 'Relevant' });
  expect(send).toHaveBeenCalledTimes(2);
  for (const [request] of send.mock.calls) {
    expect(request.headers.get('Authorization')).toBe('Bearer fallback-key');
    expect((await request.json()).model).toBe('gpt-6-sol');
  }
});

it('authenticates each use of a typed judge with the current evaluation credentials', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'ambient');
  const id = 'openai:chat:{{env.JUDGE_MODEL}}';
  const typed = { text: { id, config: { temperature: 0 } }, embedding: 'file://missing.yaml' };
  for (const [key, provider] of [
    ['first', typed],
    ['second', typed],
    ['third', { text: id }],
  ] as const) {
    send.mockResolvedValueOnce(reply());
    const result = await cliState.withEnv(
      { OPENAI_API_KEY: key, JUDGE_MODEL: 'judge-' + key },
      () => grade({ provider }),
    );
    expect(result.reason).toBe('remote judge');
    const request = send.mock.lastCall![0];
    expect(request.headers.get('Authorization')).toBe('Bearer ' + key);
    const body = await request.json();
    expect(body.model).toBe('judge-' + key);
    if (provider === typed) {
      expect(body.temperature).toBe(0);
    }
  }
});

it('rejects nested arrays, missing roles and an absent classifier', async () => {
  const grader = { id: 'openai:chat:grader', config: { apiKey: 'synthetic-grader-secret' } };
  const nested = grade({ provider: [grader] });
  await expect(nested).rejects.toThrow('received an array');
  await expect(nested).rejects.not.toThrow(grader.config.apiKey);
  const missing = grade({ provider: { embedding: { ...grader, id: 'openai:embedding:foo' } } });
  await expect(missing).rejects.toThrow("Invalid provider definition for output type 'text'");
  await expect(missing).rejects.not.toThrow(grader.config.apiKey);
  await expect(grade({ type: 'classifier' })).rejects.toThrow(/No provider.*classification.*check/);
});

it('rejects explicit graders with the wrong capability before calling a fallback', async () => {
  const provider = createMockProvider({ id: 'wrong' });
  await expect(grade({ type: 'similar', provider })).rejects.toThrow(
    /wrong.*embedding.*similarity check/,
  );
  await expect(grade({ type: 'moderation', value: undefined, provider })).rejects.toThrow(
    /wrong.*moderation.*check/,
  );
  await expect(grade({ type: 'classifier', provider })).rejects.toThrow(
    /wrong.*classification.*check/,
  );
  expect(send).not.toHaveBeenCalled();
});

it('uses implicit alternatives for moderation and similarity but diagnoses an unusable implicit classifier', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'fallback-key');
  const provider = createMockProvider({ id: 'wrong' });
  await cliState.withConfig({ defaultTest: { provider } }, async () => {
    await expect(grade({ type: 'classifier' })).rejects.toThrow(/wrong.*classification.*check/);
    send.mockResolvedValueOnce(Response.json({ results: [{ flagged: false, categories: {} }] }));
    expect(await grade({ type: 'moderation', value: undefined })).toMatchObject({ pass: true });
    send.mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }));
    expect(await grade({ type: 'similar' })).toMatchObject({ pass: true });
    expect(send.mock.calls.map(([r]) => new URL(r.url).pathname)).toEqual([
      '/v1/moderations',
      '/v1/embeddings',
      '/v1/embeddings',
    ]);
  });
});

it('warns only once per run when the target is selected as an implicit text grader', async () => {
  const judge = createMockProvider({ response: { output: verdict } });
  const warning = vi.spyOn(logger, 'warn');
  const count = () =>
    warning.mock.calls.filter(([message]) => String(message).includes('Using defaultTest.provider'))
      .length;
  try {
    for (const run of [1, 2]) {
      await cliState.withConfig({ defaultTest: { provider: judge } }, async () => {
        await grade({ provider: judge });
        expect(count()).toBe(run - 1);
        await grade();
        await grade();
        expect(count()).toBe(run);
      });
    }
  } finally {
    warning.mockRestore();
  }
});
