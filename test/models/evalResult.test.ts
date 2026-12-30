import { randomUUID } from 'node:crypto';

import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { getBlobByHash } from '../../src/blobs';
import { getDb } from '../../src/database';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult, {
  getStripFlags,
  sanitizeResultForJsonlArtifact,
} from '../../src/models/evalResult';
import { WebSocketProvider } from '../../src/providers/websocket';
import { type EvaluateResult, ResultFailureReason } from '../../src/types';
import { sha256 } from '../../src/util/createHash';
import {
  getCachedStandaloneEvals,
  getStandaloneEvalCacheKey,
  setCachedStandaloneEvals,
} from '../../src/util/standaloneEvalCache';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { gradingProvidersByRole } from '../factories/provider';
import { createAtomicTestCase } from '../factories/testSuite';

beforeAll(async () => {
  await runDbMigrations();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const create = (values: Partial<EvaluateResult>, persist = true) =>
  EvalResult.createFromEvaluateResult('books', createEvaluateResult(values), { persist });
async function reload(row: EvalResult) {
  const stored = await EvalResult.findById(row.id);
  expect(stored).not.toBeNull();
  return stored!;
}
async function batch(input: EvaluateResult) {
  const [row] = await EvalResult.createManyFromEvaluateResult([input], 'books');
  return reload(row);
}

it('loads a large test selection without exceeding the SQLite variable limit', async () => {
  const save = (id: string, testIdx: number) =>
    EvalResult.createFromEvaluateResult(id, createEvaluateResult({ testIdx }));
  const last = await save('large', 50_001);
  await save('large', 0);
  await save('other', 50_001);

  const indices = Array.from({ length: 50_001 }, (_, i) => i + 1);
  const rows = await EvalResult.findManyByEvalIdAndTestIndices('large', indices);
  expect(rows.map((row) => row.id)).toEqual([last.id]);
});

it('protects the WebSocket provider ID and settings when saving a templated endpoint (#10171)', async () => {
  const base = 'ws://127.0.0.1/sessions/{{ sessionId }}?token=';
  const config = { url: base + 'runtime-secret', messageTemplate: '{{ prompt }}' };
  const provider = new WebSocketProvider('websocket', { config });
  const reference = { id: provider.id(), config };
  const row = await reload(await create({ provider: reference }));
  const safe = base + '%5BREDACTED%5D';
  expect(row.provider).toEqual({
    id: safe,
    config: { url: safe, messageTemplate: '{{ prompt }}' },
  });
});

it('keeps signed URLs as evaluation inputs while protecting configuration in stored rows and reports', async () => {
  const url = 'https://cdn.example/image?X-Amz-Signature=short-secret&q=hello world';
  const vars = {
    image: url,
    imageUrl: url,
    noteUrl: 'see https://shop.example/?token=abc for details',
  };
  const provider = { id: 'images', config: { apiBaseUrl: url } };
  const stored = await reload(await create({ testCase: { vars }, provider }));
  expect(stored.testCase.vars).toEqual(vars);
  expect(stored.provider.config?.apiBaseUrl).toBe(
    'https://cdn.example/image?X-Amz-Signature=%5BREDACTED%5D&q=hello+world',
  );
  const report = await new Eval({ tests: [{ vars }] }).toResultsFile();
  expect(report.config.tests).toMatchObject([
    {
      vars: {
        image: 'https://cdn.example/image?X-Amz-Signature=%5BREDACTED%5D&q=hello+world',
      },
    },
  ]);
  expect(vars.image).toBe(url);
});

it('saves the public settings of named and live providers containing circular SDK clients (#8688)', async () => {
  const secret = 'fixture-secret';
  const sdk: { apiKey: string; _client?: unknown } = { apiKey: secret };
  sdk._client = sdk;
  const config = { apiKey: secret, sdk, options: { temperature: 0.7 } };
  const options = { id: 'grader', label: 'Judge', prompts: ['selector'], config };
  const provider = {
    ...options,
    id: () => 'grader',
    client: sdk,
    apiKey: secret,
    callApi: async () => ({ output: 'ok' }),
  };
  const idOnly = { ...options, id: provider.id } as unknown as typeof provider;
  expect(sanitizeResultForJsonlArtifact({ provider: idOnly }).provider).toMatchObject({
    id: 'grader',
    config: { apiKey: '[REDACTED]' },
  });
  for (const p of [options, provider]) {
    const input = createEvaluateResult({
      provider: options,
      testCase: { provider: p, options: { provider: p } },
      prompt: { raw: 'hello', label: 'greeting', config: { provider: p } },
    });
    for (const result of [
      sanitizeResultForJsonlArtifact({ ...input, provider: p }),
      await reload(await create(input)),
      await batch(input),
    ]) {
      expect(result.provider).not.toHaveProperty('prompts');
      expect(p.prompts).toEqual(['selector']);
      for (const ref of [
        result.provider,
        result.testCase.provider,
        result.testCase.options?.provider,
        result.prompt.config.provider,
      ]) {
        expect(ref).toMatchObject({
          id: 'grader',
          label: 'Judge',
          config: { apiKey: '[REDACTED]', options: { temperature: 0.7 } },
        });
      }
      expect(JSON.stringify(result)).not.toContain(secret);
    }
  }
});

it('saves useful metadata and response output alongside a leaked Node timer and callback (#7266)', async () => {
  const timer = setTimeout(() => {}, 10000);
  try {
    const response = { output: 'hello', someCallback: () => {} };
    const saved = await reload(
      await create({ metadata: { book: 'Dune', leakedTimer: timer }, response }),
    );
    expect(saved.metadata?.book).toBe('Dune');
    expect(saved.response).toEqual({ output: 'hello' });
  } finally {
    clearTimeout(timer);
  }
});

it('protects grader settings without rewriting schemas or literal JSON assertions', async () => {
  const credential = 'fixture-grader-credential';
  const schema = {
    type: 'object',
    properties: { token: { type: 'string' }, password: { type: 'string' } },
    required: ['token'],
  };
  const literal = '{ "token": "test input",  "number": 1 }';
  const grader = {
    provider: {
      id: 'https://grader.example/check?api_key=' + credential,
      config: { apiKey: credential },
    },
    config: { headers: { Authorization: credential } },
  };
  const grade = { pass: true, score: 1, reason: 'ok' };
  const gradingResult = {
    ...grade,
    assertion: { type: 'is-json' as const, value: schema, ...grader },
    componentResults: [
      {
        ...grade,
        assertion: { type: 'equals' as const, value: literal, ...grader },
        componentResults: [
          {
            ...grade,
            assertion: { type: 'select-best' as const, value: 'most accurate', ...grader },
          },
        ],
      },
    ],
  };
  const input = createEvaluateResult({ gradingResult });
  const result = await create(input);
  const outputs = [
    sanitizeResultForJsonlArtifact(input),
    result,
    await reload(result),
    await batch(input),
  ];
  const edit = await reload(result);
  edit.gradingResult = gradingResult;
  await edit.save();
  for (const output of [...outputs, await reload(edit)]) {
    const provider = { config: { apiKey: '[REDACTED]' } };
    expect(output.gradingResult).toMatchObject({
      assertion: { value: schema, provider },
      componentResults: [
        {
          assertion: { value: literal, provider },
          componentResults: [
            { assertion: { type: 'select-best', value: 'most accurate', provider } },
          ],
        },
      ],
    });
    expect(JSON.stringify(output.gradingResult)).not.toContain(credential);
  }
  const [child] = gradingResult.componentResults;
  for (const grade of [gradingResult, child, child.componentResults[0]]) {
    expect(grade.assertion.provider.config.apiKey).toBe(credential);
  }
});

it('redacts transport headers on persistence and preserves user-authored lookalikes (#8876)', async () => {
  const protectedHeaders = [
    'openai-project',
    'Set-Cookie',
    'X-Request-Id',
    'x-ratelimit-remaining-requests',
    'X-RateLimit-Remaining',
    'CF-RAY',
    'Authorization',
    'proxy-authorization',
    'x-amzn-requestid',
    'x-amzn-trace-id',
    'x-amz-security-token',
    'x-amz-cf-id',
    'x-azure-ref',
    'x-correlation-id',
    'x-trace-id',
    'cf-cache-status',
    'openai-version',
    'via',
  ];
  const http = (value: string) => ({
    status: 200,
    statusText: 'OK',
    headers: {
      ...Object.fromEntries(protectedHeaders.map((key) => [key, value])),
      'content-type': 'application/json',
      'x-safe-debug': 'keep',
    },
    requestHeaders: {
      authorization: value,
      'api-key': value,
      'X-API-Key': value,
      'x-safe-debug': 'keep',
    },
  });
  const user = {
    http: {
      headers: { 'set-cookie': 'cookie', authorization: 'quote', 'x-request-id': 'quoted ID' },
    },
  };
  const headers = { 'set-cookie': ['user cookie'], 'x-request-id': { value: 'quoted ID' } };
  const grade = { pass: true, score: 1, reason: 'ok' };
  const metadata = { http: http('transport-secret') };
  const response = {
    metadata,
    output: { password: 'model text', ...user },
    audio: { data: 'audio', ...user },
  };
  const input = createEvaluateResult({
    response,
    metadata: { ...metadata, traces: [user] },
    gradingResult: {
      ...grade,
      metadata: { headers },
      componentResults: [{ ...grade, metadata: { ...metadata, headers, judgeOutput: user } }],
    },
  });
  const memory = await create(input, false);
  expect(memory.response?.metadata?.http).toEqual(http('transport-secret'));
  expect(await EvalResult.findById(memory.id)).toBeNull();
  const result = await create(input);
  const safe = http('[REDACTED]');
  for (const saved of [
    result,
    await reload(result),
    await batch(input),
    sanitizeResultForJsonlArtifact(input),
  ]) {
    expect(saved.response).toMatchObject({
      output: response.output,
      audio: user,
      metadata: { http: safe },
    });
    expect(saved.metadata).toEqual({ http: safe, traces: [user] });
    expect(saved.gradingResult?.metadata?.headers).toEqual(headers);
    expect(saved.gradingResult?.componentResults?.[0].metadata).toEqual({
      http: safe,
      headers,
      judgeOutput: user,
    });
    expect(JSON.stringify(saved)).not.toContain('transport-secret');
  }
});

const linkage = {
  traceId: 'trace',
  evaluationId: 'execution',
  repeatIndex: 0,
  repeatGroupId: 'group',
};
it('recovers trace and repeat links alongside private-looking user metadata on single and bulk insert', async () => {
  const metadata = {
    __traceId: 'caller-trace',
    __evaluationId: 'caller-id',
    __promptfoo: { source: 'caller' },
  };
  const input = createEvaluateResult({
    ...linkage,
    metadata,
    testCase: { metadata: { pluginId: 'policy' } },
  });
  for (const saved of [await reload(await create(input)), await batch(input)]) {
    expect(saved.toEvaluateResult()).toMatchObject(linkage);
    expect(saved.toEvaluateResult().metadata).toEqual(metadata);
    expect(saved.pluginId).toBe('policy');
  }
});

it('writes current linkage on save, updates the same row and removes cleared links', async () => {
  const row = await EvalResult.createFromEvaluateResult(
    'edits',
    createEvaluateResult({ ...linkage, metadata: { source: 'caller' } }),
    { persist: false },
  );
  const cacheKey = getStandaloneEvalCacheKey();
  setCachedStandaloneEvals(cacheKey, []);
  await row.save();
  expect(getCachedStandaloneEvals(cacheKey)).toBeUndefined();
  const id = row.id;
  expect((await reload(row)).toEvaluateResult()).toMatchObject(linkage);
  row.traceId = 'edited';
  row.repeatIndex = 2;
  row.score = 0.4;
  setCachedStandaloneEvals(cacheKey, []);
  await row.save();
  expect(getCachedStandaloneEvals(cacheKey)).toBeUndefined();
  await row.save();
  const edits = await EvalResult.findManyByEvalId('edits');
  expect(edits).toHaveLength(1);
  expect(edits[0].toEvaluateResult()).toMatchObject({
    ...linkage,
    id,
    score: 0.4,
    traceId: 'edited',
    repeatIndex: 2,
  });
  row.traceId = undefined;
  row.evaluationId = undefined;
  row.repeatIndex = undefined;
  row.repeatGroupId = undefined;
  await row.save();
  const unlinked = (await reload(row)).toEvaluateResult();
  for (const key of Object.keys(linkage)) {
    expect(unlinked).not.toHaveProperty(key);
  }
  expect(unlinked.metadata).toEqual({ source: 'caller' });
});

it('ignores user-supplied internal linkage on untraced rows and reports collisions with real links', async () => {
  const metadata = {
    __promptfoo: { retained: 42, traceLinkage: { traceId: 'spoofed', evaluationId: 'spoofed' } },
  };
  const expected = { __promptfoo: { retained: 42 } };
  const untraced = await reload(await create({ metadata }));
  expect(untraced.traceId).toBeUndefined();
  expect(untraced.evaluationId).toBeUndefined();
  expect(untraced.metadata).toEqual(expected);
  const warn = vi.spyOn(logger, 'warn');
  const linked = await reload(await create({ metadata, traceId: 'real' }));
  expect(linked.traceId).toBe('real');
  expect(linked.metadata).toEqual(expected);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('metadata.__promptfoo.traceLinkage'));
});

it('accepts an evaluation ID alone and reports replacing invalid namespace data', async () => {
  const warn = vi.spyOn(logger, 'warn');
  const row = await reload(
    await create({ evaluationId: 'execution', metadata: { caller: 42, __promptfoo: 'invalid' } }),
  );
  expect(row.toEvaluateResult().evaluationId).toBe('execution');
  expect(row.traceId).toBeUndefined();
  expect(row.metadata).toEqual({ caller: 42 });
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('metadata.__promptfoo'));
});

it('reads existing trace and repeat metadata and discards malformed links (#9027, #11416)', async () => {
  const record = await create({});
  const db = await getDb();
  async function read(metadata: string) {
    await db.run(sql`UPDATE eval_results SET metadata = ${metadata} WHERE id = ${record.id}`);
    return (await reload(record)).toEvaluateResult();
  }
  const stored = await read(
    '{"source":"caller","__promptfoo":{"traceLinkage":{"traceId":"trace","evaluationId":"execution"},"repeatLinkage":{"repeatIndex":0,"repeatGroupId":"group"}}}',
  );
  expect(stored).toMatchObject(linkage);
  expect(stored.metadata).toEqual({ source: 'caller' });
  const malformed = await read(
    '{"source":"caller","__promptfoo":{"traceLinkage":{"traceId":123,"evaluationId":null}}}',
  );
  expect(malformed.traceId).toBeUndefined();
  expect(malformed.evaluationId).toBeUndefined();
  expect(malformed.metadata).toEqual({ source: 'caller' });
});

it('scopes result lookup and resume indices by evaluation, with a separate key for each prompt', async () => {
  const seed = (testIdx: number, promptIdx: number, failureReason: ResultFailureReason) =>
    createEvaluateResult({ testIdx, promptIdx, failureReason });
  const { NONE, ERROR, ASSERT } = ResultFailureReason;
  await EvalResult.createManyFromEvaluateResult(
    [
      seed(0, 1, NONE),
      { ...seed(0, 2, ASSERT), testCase: { metadata: { otherField: 'value' } } },
      seed(3, 1, ERROR),
    ],
    'scope',
  );
  await EvalResult.createFromEvaluateResult('sibling', seed(0, 4, NONE));
  const all = new Set(['0:1', '0:2', '3:1']);
  expect(await EvalResult.getCompletedIndexPairs('scope')).toEqual(all);
  expect(await EvalResult.getCompletedIndexPairs('scope', { excludeErrors: false })).toEqual(all);
  expect(await EvalResult.getCompletedIndexPairs('scope', { excludeErrors: true })).toEqual(
    new Set(['0:1', '0:2']),
  );
  expect(await EvalResult.getCompletedIndexPairs('unknown')).toEqual(new Set());
  expect(await EvalResult.getErrorIndexRows('scope')).toEqual([
    { id: expect.any(String), testIdx: 3, promptIdx: 1 },
  ]);
  expect(await EvalResult.getErrorIndexRows('sibling')).toEqual([]);
  const rows = await EvalResult.findManyByEvalId('scope', { testIdx: 0 });
  expect(rows.map((r) => r.promptIdx).sort()).toEqual([1, 2]);
  expect(rows.map((r) => r.pluginId)).toEqual([undefined, undefined]);
});

it.each([
  { name: 'missing usage', tokensUsed: undefined, expected: { assertions: { numRequests: 1 } } },
  {
    name: 'deterministic assertion',
    tokensUsed: { total: 0, prompt: 0, completion: 0, cached: 0, numRequests: 0 },
    expected: { assertions: { total: 0, numRequests: 0 } },
  },
  {
    name: 'legacy cache hit',
    tokensUsed: { total: 97, cached: 97, numRequests: 0 },
    expected: {
      assertions: { total: 97, cached: 97, numRequests: 1 },
      incurredTokenUsage: { assertions: { total: 0, numRequests: 0 } },
    },
  },
])('reconstructs provider and grader requests for $name', async ({ tokensUsed, expected }) => {
  const row = await reload(
    await create({
      response: { output: 'hello' },
      gradingResult: { pass: true, score: 1, reason: 'ok', tokensUsed },
    }),
  );
  expect(row.toEvaluateResult().tokenUsage).toMatchObject({ numRequests: 1, ...expected });
});

it.each([false, true])(
  'exports prompt settings from the provider prototype (strip: %s)',
  async (strip) => {
    class Grader {
      prompts = ['private selector'];
      runtimeOnly = 'working state';
      config = { a: { b: { c: { d: { e: { f: 'public' } } } } } };
      id() {
        return 'echo';
      }
      toJSON() {
        return { id: this.id(), prompts: this.prompts, config: this.config };
      }
    }
    const grader = new Grader();
    const prompts = [grader, { text: grader }].map((provider) =>
      createCompletedPrompt('Hello', { config: { provider } }),
    );
    const record = new Eval({ env: { PROMPTFOO_STRIP_PROMPT_TEXT: String(strip) } }, { prompts });
    const output = JSON.parse(JSON.stringify(await record.toResultsFile()));
    const expected = {
      id: 'echo',
      config: grader.config,
      ...(!strip && { prompts: ['private selector'] }),
    };
    for (const group of [output.prompts, output.results.prompts]) {
      expect(group[0].config.provider).toEqual(expected);
      expect(group[1].config.provider).toEqual({ text: expected });
    }
    expect(grader.prompts).toEqual(['private selector']);
    expect(grader.runtimeOnly).toBe('working state');
  },
);

it.each([
  { name: 'text', conversationOutput: 'native-text' },
  {
    name: 'media',
    conversationOutput: [
      { text: 'native-text', thoughtSignature: 'signed-text' },
      { inlineData: { mimeType: 'image/png', data: 'bmF0aXZlLWltYWdl' } },
    ],
  },
])('strips native conversation $name alongside display output', async ({ conversationOutput }) => {
  const response = { output: 'display', conversationOutput };
  const original = structuredClone(response);
  const input = createEvaluateResult({ response });
  const rows = [await create(input, false), await reload(await create(input))];
  const strip = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' });
  for (const output of [
    sanitizeResultForJsonlArtifact(input, strip),
    ...rows.map((row) => row.toEvaluateResult(strip)),
  ]) {
    expect(output.response).toEqual({ output: '[output stripped]' });
    expect(JSON.stringify(output)).not.toMatch(/native-text|bmF0aXZlLWltYWdl|signed-text/);
  }
  for (const output of [
    sanitizeResultForJsonlArtifact(input),
    ...rows.map((row) => row.toEvaluateResult()),
  ]) {
    expect(output.response).toEqual(original);
  }
  expect(input.response).toEqual(original);
});

it.each([false, true])(
  'serializes distinct graders throughout the saved row (typed parent: %s)',
  async (typedParent) => {
    const callApi = vi.fn();
    const live = (role: string) => ({
      id: () => 'https://grader.example/' + role + '?mode=ordinary',
      callApi,
      prompts: [role + ' selector'],
      config: { prompts: [role + ' config'] },
      transform: 'output',
      delay: 0,
      inputs: { query: 'A short question' },
      runtimeOnly: 'working state',
      toJSON: () => ({ id: 'incomplete' }),
    });
    const graders = gradingProvidersByRole(live);
    const target = live('target');
    const direct = { type: 'equals' as const, value: 'ok', provider: live('direct') };
    const typed = { ...direct, provider: graders };
    const [parent, child] = typedParent ? [typed, direct] : [direct, typed];
    const testCase = {
      provider: target,
      options: { provider: parent.provider },
      assert: [{ type: 'assert-set' as const, assert: [parent, child] }],
      metadata: { prompts: ['test note'] },
    };
    const payload = {
      options: { provider: { prompts: ['custom options'] } },
      assert: [{ provider: { prompts: ['custom assertions'] } }],
    };
    const grade = { pass: true, score: 1, reason: 'ok' };
    const outer = { id: 'echo', prompts: ['outer selector'] };
    const input = createEvaluateResult({
      provider: outer,
      testCase,
      prompt: {
        raw: 'Hello',
        label: 'Greeting',
        config: { provider: parent.provider, ...payload },
      },
      gradingResult: {
        ...grade,
        assertion: parent,
        componentResults: [{ ...grade, assertion: child }],
        metadata: { prompts: ['grade note'] },
      },
    });
    const rows = [
      await create(input, false),
      await reload(await create(input)),
      await batch(input),
    ];
    for (const persist of [false, true]) {
      const row = await create({}, persist);
      row.testCase = input.testCase;
      row.prompt = input.prompt;
      row.gradingResult = input.gradingResult ?? null;
      await row.save();
      rows.push(await reload(row));
    }
    for (const strip of [true, false]) {
      const flags = getStripFlags({ PROMPTFOO_STRIP_PROMPT_TEXT: String(strip) });
      const saved = (role: string) => ({
        id: 'https://grader.example/' + role + '?mode=ordinary',
        config: { prompts: [role + ' config'] },
        transform: 'output',
        delay: 0,
        inputs: { query: 'A short question' },
        ...(!strip && { prompts: [role + ' selector'] }),
      });
      const group = gradingProvidersByRole(saved);
      const single = { type: 'equals', value: 'ok', provider: saved('direct') };
      const mapped = { ...single, provider: group };
      const [first, second] = typedParent ? [mapped, single] : [single, mapped];
      for (const result of [
        sanitizeResultForJsonlArtifact(input, flags),
        ...rows.map((row) => row.toEvaluateResult(flags)),
      ]) {
        if (strip) {
          expect(JSON.stringify(result)).not.toContain(' selector');
        }
        expect(result.testCase).toEqual({
          provider: saved('target'),
          options: { provider: first.provider },
          assert: [{ type: 'assert-set', assert: [first, second] }],
          metadata: { prompts: ['test note'] },
        });
        expect(result.prompt.config).toEqual({ provider: first.provider, ...payload });
        expect(result.gradingResult).toEqual({
          ...grade,
          assertion: first,
          componentResults: [{ ...grade, assertion: second }],
          metadata: { prompts: ['grade note'] },
        });
      }
    }
    expect(testCase.provider.prompts).toEqual(['target selector']);
    expect(graders.text.id()).toBe('https://grader.example/text?mode=ordinary');
    expect(callApi).not.toHaveBeenCalled();
  },
);

function withSnapshotOwnership(input: EvaluateResult, ownership: string): EvaluateResult {
  switch (ownership) {
    case 'clone-result':
      return structuredClone(input);
    case 'json-result':
      return JSON.parse(JSON.stringify(input));
    case 'clone-metadata':
      return { ...input, metadata: structuredClone(input.metadata) };
    case 'json-metadata':
      return { ...input, metadata: JSON.parse(JSON.stringify(input.metadata)) };
    case 'test-owned':
      return {
        ...input,
        testCase: { ...input.testCase, metadata: structuredClone(input.metadata) },
      };
    case 'hook-calls': {
      const metadata = structuredClone(input.metadata!);
      metadata.completedTargetResponses[0].response.metadata.functionToolCalls = [
        'intentional hook calls',
      ];
      return { ...input, metadata };
    }
    case 'hook-prompt': {
      const metadata = structuredClone(input.metadata!);
      metadata.completedTargetResponses[0].prompt = 'Intentional hook prompt';
      return { ...input, metadata };
    }
    default:
      return input;
  }
}

it.each(
  [
    { media: 'none', size: 0, ownership: 'provider' },
    { media: 'image/png', size: 16, ownership: 'provider' },
    { media: 'image/png', size: 2048, ownership: 'provider' },
    { media: 'audio/wav', size: 2048, ownership: 'provider' },
    ...[
      'clone-result',
      'json-result',
      'clone-metadata',
      'json-metadata',
      'test-owned',
      'hook-calls',
      'hook-prompt',
    ].map((ownership) => ({ media: 'image/png', size: 2048, ownership })),
  ].flatMap((variant) =>
    ['memory', 'single', 'batch'].flatMap((boundary) =>
      [false, true].map((strip) => ({ ...variant, boundary, strip })),
    ),
  ),
)(
  'preserves ownership through media extraction at $boundary ($media/$size, $ownership, strip: $strip)',
  async ({ media, size, ownership, boundary, strip }) => {
    const bytes = Buffer.alloc(size, 0x61);
    const output = size ? `data:${media};base64,${bytes.toString('base64')}` : 'Callback completed';
    const functionToolCalls = [
      {
        type: 'function',
        function: { name: 'lookup', arguments: '{"query":"private-media-arguments"}' },
      },
    ];
    const target = { output, metadata: { functionToolCalls } };
    const snapshots = [
      {
        prompt: 'Target prompt',
        response: {
          ...target,
          metadata: {
            ...target.metadata,
            completedTargetResponses: [{ prompt: 'Nested target prompt', response: target }],
          },
        },
      },
    ];
    let input = createEvaluateResult({
      response: {
        output,
        metadata: { functionToolCalls, completedTargetResponses: snapshots },
      },
      metadata: { functionToolCalls, completedTargetResponses: snapshots },
    });
    input = withSnapshotOwnership(input, ownership);
    const original = structuredClone(input);
    const evaluation = await Eval.create({}, [input.prompt], { id: randomUUID() });
    const saved =
      boundary === 'batch'
        ? (await EvalResult.createManyFromEvaluateResult([input], evaluation.id))[0]
        : await EvalResult.createFromEvaluateResult(evaluation.id, input, {
            persist: boundary === 'single',
          });
    const loaded = saved.persisted ? await EvalResult.findById(saved.id) : saved;
    const canonical = loaded!.response!.metadata!.completedTargetResponses;
    expect(canonical[0].response.output).toBe(
      size >= 1024 ? `promptfoo://blob/${sha256(bytes)}` : output,
    );
    if (size >= 1024) {
      expect((await getBlobByHash(sha256(bytes))).data).toEqual(bytes);
    }
    const userOwned = ['test-owned', 'hook-calls', 'hook-prompt'].includes(ownership);
    expect(loaded!.metadata.completedTargetResponses).toEqual(
      userOwned ? input.metadata!.completedTargetResponses : canonical,
    );
    expect(JSON.stringify(loaded!.response)).toContain('private-media-arguments');
    expect(JSON.stringify(loaded!.metadata)).toContain('private-media-arguments');
    const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) });
    for (const projected of [
      loaded!.toEvaluateResult(flags),
      sanitizeResultForJsonlArtifact(loaded!, flags),
    ]) {
      const projectedSnapshot = projected.metadata!.completedTargetResponses[0];
      expect(JSON.stringify(projected.response).includes('private-media-arguments')).toBe(!strip);
      expect(JSON.stringify(projected.metadata).includes('private-media-arguments')).toBe(
        !strip || userOwned,
      );
      expect(projectedSnapshot.prompt).toBe(input.metadata!.completedTargetResponses[0].prompt);
      if (ownership === 'hook-calls') {
        expect(projectedSnapshot.response.metadata.functionToolCalls).toEqual([
          'intentional hook calls',
        ]);
      }
      if (ownership === 'test-owned') {
        expect(projected.metadata).toEqual(input.metadata);
      }
    }
    expect(input).toEqual(original);
  },
);

it.each(
  ['model', 'persisted', 'jsonl'].flatMap((boundary) =>
    [false, true].map((strip) => ({ boundary, strip })),
  ),
)(
  'projects retained calls inside completed target snapshots at $boundary (strip: $strip)',
  async ({ boundary, strip }) => {
    const functionToolCalls = [
      {
        type: 'function',
        function: { name: 'lookup', arguments: '{"query":"private-snapshot-arguments"}' },
      },
    ];
    const target = {
      output: 'Callback completed',
      raw: { note: 'existing raw snapshot' },
      tokenUsage: { total: 3 },
      metadata: { functionToolCalls, note: 'ordinary target metadata' },
    };
    const snapshots = [
      { prompt: 'First target prompt', response: target },
      {
        prompt: 'Nested strategy prompt',
        response: {
          ...target,
          metadata: {
            ...target.metadata,
            completedTargetResponses: [{ prompt: 'Nested target prompt', response: target }],
          },
        },
      },
      null,
      { response: 'ordinary user value' },
    ];
    const metadata = {
      completedTargetResponses: snapshots,
      application: {
        response: { metadata: { functionToolCalls: ['intentional user value'] } },
      },
    };
    const input = createEvaluateResult({
      response: { output: 'Callback completed', metadata },
      metadata,
    });
    const original = structuredClone(input);
    const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) });
    let projected: EvaluateResult;
    if (boundary === 'jsonl') {
      projected = sanitizeResultForJsonlArtifact(input, flags);
    } else {
      const result = await EvalResult.createFromEvaluateResult('snapshot-projection', input, {
        persist: boundary === 'persisted',
      });
      const loaded = result.persisted ? await EvalResult.findById(result.id) : result;
      projected = loaded!.toEvaluateResult(flags);
      expect(loaded!.response?.metadata?.completedTargetResponses).toEqual(snapshots);
      expect(loaded!.metadata.completedTargetResponses).toEqual(snapshots);
    }
    const projectedTarget = { ...target, metadata: { note: 'ordinary target metadata' } };
    const expected = strip
      ? {
          ...metadata,
          completedTargetResponses: [
            { prompt: 'First target prompt', response: projectedTarget },
            {
              prompt: 'Nested strategy prompt',
              response: {
                ...projectedTarget,
                metadata: {
                  ...projectedTarget.metadata,
                  completedTargetResponses: [
                    { prompt: 'Nested target prompt', response: projectedTarget },
                  ],
                },
              },
            },
            null,
            { response: 'ordinary user value' },
          ],
        }
      : metadata;
    expect(projected.response?.metadata).toEqual(expected);
    expect(projected.metadata).toEqual(expected);
    expect(JSON.stringify(projected).includes('private-snapshot-arguments')).toBe(!strip);
    expect(input).toEqual(original);
  },
);

it.each(['test-owned', 'hook-owned'])(
  'preserves %s completed snapshots when stripping provider output',
  async (ownership) => {
    const providerSnapshots = [
      {
        prompt: 'Provider prompt',
        response: {
          output: 'Callback completed',
          metadata: { functionToolCalls: ['provider call arguments'] },
        },
      },
    ];
    const userSnapshots =
      ownership === 'test-owned'
        ? providerSnapshots
        : [{ response: { metadata: { functionToolCalls: ['intentional hook value'] } } }];
    const input = createEvaluateResult({
      testCase: createAtomicTestCase({
        metadata: ownership === 'test-owned' ? { completedTargetResponses: userSnapshots } : {},
      }),
      response: {
        output: 'Callback completed',
        metadata: { completedTargetResponses: providerSnapshots },
      },
      metadata: { completedTargetResponses: userSnapshots },
    });
    const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' });
    const model = await EvalResult.createFromEvaluateResult('snapshot-ownership', input, {
      persist: false,
    });
    for (const projected of [
      model.toEvaluateResult(flags),
      sanitizeResultForJsonlArtifact(input, flags),
    ]) {
      expect(projected.metadata?.completedTargetResponses).toEqual(userSnapshots);
      expect(projected.response?.metadata?.completedTargetResponses).toEqual([
        { prompt: 'Provider prompt', response: { output: 'Callback completed', metadata: {} } },
      ]);
    }
  },
);

it.each(
  ['model', 'persisted', 'jsonl'].flatMap((boundary) =>
    [false, true].map((strip) => ({ boundary, strip })),
  ),
)('projects retained function calls at $boundary (strip: $strip)', async ({ boundary, strip }) => {
  const functionToolCalls = [
    {
      id: 'call-1',
      type: 'function',
      function: { name: 'lookup', arguments: '{"query":"private-retained-arguments"}' },
    },
  ];
  const metadata = { functionToolCalls, note: 'ordinary metadata' };
  const response = { output: 'Callback completed', metadata };
  const input = createEvaluateResult({ response, metadata });
  const original = structuredClone(input);
  const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(strip) });
  let projected: EvaluateResult;
  if (boundary === 'jsonl') {
    projected = sanitizeResultForJsonlArtifact(input, flags);
  } else {
    const result = await EvalResult.createFromEvaluateResult('retained-call-projection', input, {
      persist: boundary === 'persisted',
    });
    const loaded = result.persisted ? await EvalResult.findById(result.id) : result;
    projected = loaded!.toEvaluateResult(flags);
    expect(loaded?.response?.metadata?.functionToolCalls).toEqual(functionToolCalls);
    expect(loaded?.metadata.functionToolCalls).toEqual(functionToolCalls);
  }
  const expectedMetadata = strip ? { note: 'ordinary metadata' } : metadata;
  expect(projected.response).toEqual({
    output: strip ? '[output stripped]' : 'Callback completed',
    metadata: expectedMetadata,
  });
  expect(projected.metadata).toEqual(expectedMetadata);
  if (strip) {
    expect(JSON.stringify(projected)).not.toContain('private-retained-arguments');
  }
  expect(input).toEqual(original);
});

it.each(
  ['model', 'persisted', 'jsonl'].flatMap((boundary) =>
    [false, true].map((override) => ({ boundary, override })),
  ),
)(
  'preserves test-owned retained-call metadata at $boundary (override: $override)',
  async ({ boundary, override }) => {
    const testMetadata = { functionToolCalls: ['intentional user metadata'], note: 'keep' };
    const responseMetadata = {
      functionToolCalls: override
        ? [{ type: 'function', function: { name: 'lookup', arguments: 'private-call' } }]
        : testMetadata.functionToolCalls,
    };
    const input = createEvaluateResult({
      testCase: createAtomicTestCase({ metadata: testMetadata }),
      response: { output: 'Callback completed', metadata: responseMetadata },
      metadata: { ...testMetadata, ...responseMetadata },
    });
    const flags = getStripFlags({ PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' });
    let projected: EvaluateResult;
    if (boundary === 'jsonl') {
      projected = sanitizeResultForJsonlArtifact(input, flags);
    } else {
      const result = await EvalResult.createFromEvaluateResult('retained-call-provenance', input, {
        persist: boundary === 'persisted',
      });
      const loaded = result.persisted ? await EvalResult.findById(result.id) : result;
      projected = loaded!.toEvaluateResult(flags);
    }
    expect(projected.testCase.metadata).toEqual(testMetadata);
    expect(projected.metadata).toEqual(override ? { note: 'keep' } : testMetadata);
    expect(projected.response?.metadata).toEqual({});
    expect(input.response?.metadata).toEqual(responseMetadata);
    expect(input.testCase.metadata).toEqual(testMetadata);
  },
);
