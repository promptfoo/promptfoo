import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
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
  ['a simulated user template', '{{env.DEFAULT_JUDGE}}'],
  ['simulated user options', { id: simulated }],
  ['a redacted simulated user', { id: simulated, config: { apiKey: '[REDACTED]' } }],
  ['a live simulated user', createMockProvider({ id: simulated })],
] as const)(
  'sends the fallback rubric to its Azure deployment when the default provider is %s',
  async (_, provider) => {
    vi.stubEnv('DEFAULT_JUDGE', simulated);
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

it('selects non-text graders from defaultTest.options.provider when text is a simulated user', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'fallback-key');
  const classifier = createMockProvider({
    id: 'custom-classifier',
    callClassificationApi: vi.fn().mockResolvedValue({ classification: { positive: 0.95 } }),
  });

  await cliState.withConfig(
    {
      defaultTest: {
        options: {
          provider: {
            text: simulated,
            embedding: {
              id: 'azureopenai:embedding:custom-emb',
              config: { apiHost: 'tenant.openai.azure.com', apiKey: 'emb-key' },
            },
            moderation: {
              id: 'openai:moderation:omni-moderation-latest',
              config: { apiBaseUrl: 'https://custom-mod.example/v1', apiKey: 'mod-key' },
            },
            classification: classifier,
          },
        },
      },
    },
    async () => {
      send.mockImplementation(async (request) => {
        if (request.url.includes('/embeddings')) {
          return Response.json({ data: [{ embedding: [1, 0] }] });
        }
        if (request.url.endsWith('/moderations')) {
          return Response.json({ results: [{ flagged: false, categories: {} }] });
        }
        return Response.json(createCompletedResponse(verdict));
      });

      expect(await grade({ type: 'similar', value: 'Expected' })).toMatchObject({ pass: true });
      const embeddingReq = send.mock.calls[0][0];
      expect(embeddingReq.url).toContain(
        'https://tenant.openai.azure.com/openai/deployments/custom-emb/embeddings',
      );
      expect(embeddingReq.headers.get('api-key')).toBe('emb-key');

      expect(await grade({ type: 'moderation', value: undefined })).toMatchObject({ pass: true });
      const moderationReq = send.mock.calls[2][0];
      expect(moderationReq.url).toBe('https://custom-mod.example/v1/moderations');
      expect(moderationReq.headers.get('Authorization')).toBe('Bearer mod-key');

      expect(await grade({ type: 'classifier', value: 'positive', threshold: 0.8 })).toMatchObject({
        pass: true,
        score: 0.95,
      });
      expect(classifier.callClassificationApi).toHaveBeenCalledTimes(1);

      expect((await grade()).reason).toBe('remote judge');
      const rubricReq = send.mock.calls[3][0];
      expect(new URL(rubricReq.url).pathname).toBe('/v1/responses');
      expect(rubricReq.headers.get('Authorization')).toBe('Bearer fallback-key');
    },
  );
});

it('falls back to the default grader when defaultTest.options.provider omits the requested type', async () => {
  vi.stubEnv('OPENAI_API_KEY', 'fallback-key');

  await cliState.withConfig(
    {
      defaultTest: {
        options: {
          provider: {
            embedding: {
              id: 'openai:embedding:text-embedding-3-small',
              config: { apiKey: 'emb-key' },
            },
          },
        },
      },
    },
    async () => {
      send.mockResolvedValueOnce(Response.json(createCompletedResponse(verdict)));
      expect((await grade()).reason).toBe('remote judge');
      const rubricReq = send.mock.calls[0][0];
      expect(new URL(rubricReq.url).pathname).toBe('/v1/responses');
      expect(rubricReq.headers.get('Authorization')).toBe('Bearer fallback-key');
    },
  );

  await cliState.withConfig(
    {
      defaultTest: {
        options: {
          provider: {
            text: {
              id: 'openai:chat:gpt-4o',
              config: { apiKey: 'text-key' },
            },
          },
        },
      },
    },
    async () => {
      send.mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }));
      expect(await grade({ type: 'similar', value: 'Expected' })).toMatchObject({ pass: true });
      expect(
        send.mock.calls
          .slice(1)
          .map(([r]) => [new URL(r.url).pathname, r.headers.get('Authorization')]),
      ).toEqual([
        ['/v1/embeddings', 'Bearer fallback-key'],
        ['/v1/embeddings', 'Bearer fallback-key'],
      ]);
    },
  );
});

it('preserves evaluation env overrides over file defaults for typed defaultTest fallbacks', async () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-typed-fallback-'));
  const filePath = path.join(tempDir, 'grader.yaml');
  fs.writeFileSync(
    filePath,
    [
      'id: openai:embedding:{{env.EMBED_MODEL}}',
      'env:',
      '  OPENAI_API_KEY: file-default-key',
      '  EMBED_MODEL: file-default-model',
    ].join('\n'),
  );

  try {
    send.mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }));

    await cliState.withConfig(
      {
        defaultTest: {
          options: {
            provider: {
              embedding: `file://${filePath}`,
            },
          },
        },
      },
      () =>
        cliState.withEnv(
          {
            OPENAI_API_KEY: 'eval-override-key',
            EMBED_MODEL: 'eval-override-model',
          },
          async () => {
            expect(await grade({ type: 'similar', value: 'Expected' })).toMatchObject({
              pass: true,
            });
          },
        ),
    );

    expect(send).toHaveBeenCalledTimes(2);
    for (const [request] of send.mock.calls) {
      expect(request.headers.get('Authorization')).toBe('Bearer eval-override-key');
      expect((await request.json()).model).toBe('eval-override-model');
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

it.each([false, null, '', 42, { id: '' }])(
  'rejects a malformed implicit text role (%j) without sending a fallback request',
  async (text) => {
    vi.stubEnv('OPENAI_API_KEY', 'fallback-key');
    const provider = { text, embedding: 'echo' };
    await cliState.withConfig({ defaultTest: { options: { provider } } }, async () => {
      await expect(grade()).rejects.toThrow("Invalid provider definition for output type 'text'");
    });
    expect(send).not.toHaveBeenCalled();
  },
);

it('does not resolve the text grader for an implicit classification request', async () => {
  const classifier = createMockProvider({
    id: 'custom-classifier',
    callClassificationApi: vi.fn().mockResolvedValue({ classification: { positive: 0.91 } }),
  });
  const provider = { text: 'file://not-a-grader.yaml', classification: classifier };
  const result = await cliState.withConfig({ defaultTest: { options: { provider } } }, () =>
    grade({ type: 'classifier', value: 'positive', threshold: 0.9 }),
  );
  expect(result).toMatchObject({ pass: true, score: 0.91 });
  expect(send).not.toHaveBeenCalled();
});
