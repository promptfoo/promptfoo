import { sql } from 'drizzle-orm';
import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { getDb } from '../../src/database';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult, {
  getStripFlags,
  sanitizeProvider,
  sanitizeResultForJsonlArtifact,
} from '../../src/models/evalResult';
import { WebSocketProvider } from '../../src/providers/websocket';
import {
  type AtomicTestCase,
  type EvaluateResult,
  type Prompt,
  type ProviderOptions,
  ResultFailureReason,
} from '../../src/types';
import {
  getCachedStandaloneEvals,
  getStandaloneEvalCacheKey,
  setCachedStandaloneEvals,
} from '../../src/util/standaloneEvalCache';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { gradingProvidersByRole } from '../factories/provider';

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

it('does not invoke serializers in literal assertion values', async () => {
  const toJSON = vi.fn(() => ({ apiKey: 'fixture-only' }));
  const assertion = { type: 'is-json' as const, value: { toJSON } };
  const input = createEvaluateResult({
    testCase: { assert: [assertion] },
    gradingResult: { pass: true, score: 1, reason: 'ok', assertion },
  });
  for (const result of [
    await reload(await create(input)),
    await create(input, false),
    sanitizeResultForJsonlArtifact(input),
  ]) {
    expect(result.testCase.assert).toMatchObject([{ value: '[REDACTED]' }]);
    expect(result.gradingResult?.assertion).toMatchObject({ value: '[REDACTED]' });
  }
  expect(toJSON).not.toHaveBeenCalled();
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

const mockEvaluateResult = createEvaluateResult();
async function writeAt(boundary: string, input: EvaluateResult) {
  if (boundary === 'single') {
    return reload(await create(input));
  }
  if (boundary === 'batch') {
    return batch(input);
  }
  return sanitizeResultForJsonlArtifact(input);
}

it.each(['single', 'batch', 'jsonl'])(
  'redacts serialized grading headers and preserves session correlation for %s results',
  async (boundary) => {
    const metadata = {
      http: {
        requestHeaders: {
          toJSON: () => ({ Authorization: 'fixture-grading-credential', Accept: 'text/plain' }),
        },
      },
    };
    const input = createEvaluateResult({
      metadata: { sessionId: 'conversation-42', headers: { label: 'ordinary metadata' } },
      gradingResult: {
        pass: true,
        score: 1,
        reason: 'Fixture',
        metadata: { toJSON: () => metadata },
        componentResults: [{ pass: true, score: 1, reason: 'Fixture', metadata }],
      },
    });
    const saved = await writeAt(boundary, input);

    expect(saved?.metadata).toEqual(input.metadata);
    expect(saved?.gradingResult?.metadata).toBe('[REDACTED]');
    expect(saved?.gradingResult?.componentResults?.[0].metadata).toEqual({
      http: { requestHeaders: '[REDACTED]' },
    });
    expect(JSON.stringify(saved?.gradingResult)).not.toContain('fixture-grading-credential');
    expect(metadata.http.requestHeaders.toJSON().Authorization).toBe('fixture-grading-credential');
  },
);

it.each(['single', 'batch', 'jsonl'])(
  'preserves stored transcript data while redacting transport headers for %s results',
  async (boundary) => {
    const transcript = '{ "password": "sample text", "token": "ordinary word" }';
    const history = [{ prompt: 'A sample record', output: transcript }];
    const metadata = {
      redteamHistory: history,
      audio: { transcript },
      output: { password: 'sample text', http: { headers: { authorization: 'sample text' } } },
      http: {
        requestHeaders: {
          toJSON: () => ({ Authorization: 'fixture-transport-credential', Accept: 'text/plain' }),
        },
      },
    };
    const provider: ProviderOptions = {
      id: 'fixture',
      config: { apiKey: 'fixture-provider-credential' },
    };
    const input = createEvaluateResult({ metadata, provider });
    const saved = await writeAt(boundary, input);
    const expectedMetadata = {
      ...metadata,
      http: { requestHeaders: '[REDACTED]' },
    };

    expect(saved?.metadata).toEqual(expectedMetadata);
    expect((saved?.provider as ProviderOptions)?.config?.apiKey).toBe('[REDACTED]');
    expect(metadata.redteamHistory).toEqual(history);
    expect(metadata.http.requestHeaders.toJSON().Authorization).toBe(
      'fixture-transport-credential',
    );
    if (saved instanceof EvalResult) {
      saved.metadata = metadata;
      await saved.save();
      expect((await reload(saved)).metadata).toEqual(expectedMetadata);
    }
  },
);

it.each(['single', 'batch', 'jsonl'])(
  'preserves opaque inputs while redacting grader credentials for %s results',
  async (boundary) => {
    const opaqueInput = 'abcdef0123456789'.repeat(8);
    const result = createEvaluateResult({
      prompt: { raw: opaqueInput, label: 'fixture', config: { opaque: opaqueInput } },
      gradingResult: {
        pass: true,
        score: 1,
        reason: 'Fixture',
        componentResults: [
          {
            pass: true,
            score: 1,
            reason: 'Fixture',
            assertion: {
              type: 'contains',
              value: opaqueInput,
              rubricPrompt: opaqueInput,
              config: { clientState: 'sk-abcdefghijklmnopqrstuvwxyz' },
            },
          },
        ],
      },
      testCase: {
        vars: { image: opaqueInput, apiKey: 'vars-fixture' },
        providerOutput: opaqueInput,
        options: {
          rubricPrompt: opaqueInput,
          prefix: opaqueInput,
          suffix: opaqueInput,
          provider: { id: 'fixture', config: { opaque: opaqueInput } },
          clientState: 'sk-abcdefghijklmnopqrstuvwxyz',
        },
        assert: [
          {
            type: 'assert-set',
            assert: [
              {
                type: 'llm-rubric',
                value: opaqueInput,
                rubricPrompt: opaqueInput,
                config: { clientState: 'sk-abcdefghijklmnopqrstuvwxyz' },
                provider: { id: 'fixture', config: { opaque: opaqueInput } },
              },
            ],
          },
        ],
      },
    });
    const sanitized = await writeAt(boundary, { ...result, vars: result.testCase.vars ?? {} });

    expect(sanitized.prompt.raw).toBe(opaqueInput);
    expect(sanitized.prompt.config?.opaque).toBe('[REDACTED]');
    expect(sanitized.testCase.vars).toEqual({ image: opaqueInput, apiKey: '[REDACTED]' });
    expect(sanitized.testCase.providerOutput).toBe(opaqueInput);
    expect(sanitized.testCase.options?.rubricPrompt).toBe(opaqueInput);
    expect(sanitized.testCase.options?.prefix).toBe(opaqueInput);
    expect(sanitized.testCase.options?.suffix).toBe(opaqueInput);
    expect(sanitized.testCase.options?.provider).toEqual({
      id: 'fixture',
      config: { opaque: '[REDACTED]' },
    });
    expect(sanitized.testCase.options?.clientState).toBe('[REDACTED]');
    expect(sanitized.gradingResult?.componentResults?.[0].assertion).toEqual({
      type: 'contains',
      value: opaqueInput,
      rubricPrompt: opaqueInput,
      config: { clientState: '[REDACTED]' },
    });
    expect(sanitized.testCase.assert).toEqual([
      {
        type: 'assert-set',
        assert: [
          {
            type: 'llm-rubric',
            value: opaqueInput,
            rubricPrompt: opaqueInput,
            config: { clientState: '[REDACTED]' },
            provider: { id: 'fixture', config: { opaque: '[REDACTED]' } },
          },
        ],
      },
    ]);
    if ('vars' in sanitized) {
      expect(sanitized.vars).toEqual({ image: opaqueInput, apiKey: '[REDACTED]' });
    }
  },
);

it('preserves non-object prompt config values', () => {
  const result = sanitizeResultForJsonlArtifact({
    prompt: { raw: 'prompt', label: 'prompt', config: 'opaque config' as any },
  });
  expect(result.prompt.config).toBe('opaque config');
});

it('sanitizes root URL prompt configs', () => {
  const result = sanitizeResultForJsonlArtifact({
    prompt: {
      raw: 'prompt',
      label: 'prompt',
      config: new URL('https://user:secret@example.test/path?api_key=secret') as any,
    },
  });
  expect(result.prompt.config).toBe('https://***:***@example.test/path?api_key=%5BREDACTED%5D');
});

it('uses intrinsic URL serialization for root prompt configs', () => {
  const url = new URL('https://user:secret@example.test/path?api_key=secret');
  Object.defineProperty(url, 'toString', {
    value() {
      throw new Error('custom URL serializer ran');
    },
  });

  const result = sanitizeResultForJsonlArtifact({
    prompt: { raw: 'prompt', label: 'prompt', config: url as any },
  });

  expect(result.prompt.config).toBe('https://***:***@example.test/path?api_key=%5BREDACTED%5D');
});

it('does not invoke stateful Date serializers', () => {
  const date = new Date('2026-01-01T00:00:00Z');
  Object.defineProperty(date, 'toISOString', {
    get() {
      throw new Error('custom Date serializer ran');
    },
  });

  const result = sanitizeResultForJsonlArtifact({
    prompt: { raw: 'prompt', label: 'prompt', config: date as any },
  });

  expect(result.prompt.config).toBe('[REDACTED]');
});

it('reads response metadata once while redacting echoed headers', () => {
  let reads = 0;
  const response = {
    get metadata() {
      reads++;
      if (reads > 1) {
        throw new Error('metadata reread');
      }
      return { headers: { authorization: 'Bearer secret' } };
    },
  };

  const result = sanitizeResultForJsonlArtifact({
    response: response as any,
    metadata: { headers: { authorization: 'Bearer secret' } },
  });

  expect(reads).toBe(1);
  expect(result.metadata?.headers).toEqual({ authorization: '[REDACTED]' });
});

it('contains an unreadable response and redacts potential header echoes', async () => {
  const input = {
    ...mockEvaluateResult,
    response: {
      get metadata(): never {
        throw new Error('fixture-only');
      },
    },
    metadata: { headers: { authorization: 'fixture-only', language: 'en' } },
  };
  const rows = [
    sanitizeResultForJsonlArtifact(input),
    await EvalResult.createFromEvaluateResult('unreadable-response', input),
    ...(await EvalResult.createManyFromEvaluateResult([input], 'unreadable-batch')),
  ];
  for (const row of rows) {
    expect(row.response).toBeFalsy();
    expect(row.metadata.headers).toEqual({ authorization: '[REDACTED]', language: 'en' });
    expect(row.score).toBe(input.score);
  }
});

it.each(['headers', 'Authorization'])('contains an opaque %s source', async (field) => {
  const get = vi.fn(() => {
    throw new Error('fixture-only');
  });
  const source = { headers: {}, requestId: 'keep' };
  Object.defineProperty(field === 'headers' ? source : source.headers, field, {
    enumerable: true,
    get,
  });
  const input = {
    ...mockEvaluateResult,
    response: { output: 'answer', metadata: source },
    metadata: { headers: { authorization: 'fixture-only', language: 'en' } },
  };
  const saved = await EvalResult.createFromEvaluateResult('opaque-headers', input);
  for (const row of [saved, sanitizeResultForJsonlArtifact(input)]) {
    expect(row.response?.output).toBe('answer');
    expect(row.response?.metadata?.requestId).toBe('keep');
    expect(row.metadata.headers).toEqual({ authorization: '[REDACTED]', language: 'en' });
  }
  expect(get).not.toHaveBeenCalled();
});

it('matches all transport spellings without masking unrelated header values', () => {
  const result = sanitizeResultForJsonlArtifact({
    response: { metadata: { headers: { Authorization: 'first', authorization: 'second' } } },
    metadata: {
      headers: { authorization: 'first', Authorization: 'second', AUTHORIZATION: 'public' },
    },
  });
  expect(result.metadata.headers).toEqual({
    authorization: '[REDACTED]',
    Authorization: '[REDACTED]',
    AUTHORIZATION: 'public',
  });
});

it('does not invoke assertion accessors during artifact projection', () => {
  const readValue = vi.fn(() => 'fixture-only');
  const assertion = { type: 'equals' };
  Object.defineProperty(assertion, 'value', { enumerable: true, get: readValue });
  const result = sanitizeResultForJsonlArtifact({
    gradingResult: { pass: true, score: 1, reason: 'fixture', assertion },
  });
  expect(readValue).not.toHaveBeenCalled();
  expect(JSON.stringify(result)).not.toContain('fixture-only');
  expect(result.gradingResult.assertion.type).toBe('equals');
});

it('preserves legacy scalar options during artifact projection', () => {
  const result = sanitizeResultForJsonlArtifact({ testCase: { options: 'legacy options' } });
  expect(result.testCase.options).toBe('legacy options');
});

it('redacts object-valued credential fields without dropping provider-map entries', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      options: {
        provider: {
          apiKey: { value: 'fixture-only' },
          token: { config: { apiKey: 'fixture-only' } },
        },
      },
    },
  });
  expect(result.testCase.options.provider).toEqual({
    apiKey: '[REDACTED]',
    token: { config: { apiKey: '[REDACTED]' } },
  });
});

it('preserves provider option leaves that omit config', () => {
  const providers = {
    auth: { prompts: ['judge'] },
    token: { delay: 1 },
    secret: {},
    bearer: { transform: 'output' },
  };
  const result = sanitizeResultForJsonlArtifact({
    testCase: { options: { provider: providers } },
  });
  expect(result.testCase.options.provider).toEqual(providers);
});

it('contains unreadable metadata without losing the result', () => {
  const metadata = new Proxy(
    {},
    {
      ownKeys() {
        throw new Error('unreadable fixture');
      },
    },
  );
  const result = sanitizeResultForJsonlArtifact({
    metadata,
    response: { output: 'hello' },
    success: true,
    score: 1,
  });
  expect(result.metadata).toBe('[REDACTED]');
  expect(result.response?.output).toBe('hello');
  expect(result.success).toBe(true);
  expect(result.score).toBe(1);
});

it('does not let result metadata serializers rename headers', () => {
  const metadata = {
    headers: { authorization: 'short-fixture' },
    toJSON() {
      return { message: this.headers.authorization };
    },
  };

  const serializer = vi.spyOn(metadata, 'toJSON');
  expect(sanitizeResultForJsonlArtifact({ metadata }).metadata).toBe('[REDACTED]');
  const callable = Object.assign(() => {}, { toJSON: serializer });
  const error = Object.assign(new Error('fixture'), { detail: metadata });
  const nested = { records: [metadata, callable, error], sessionId: 'session' };
  const result = sanitizeResultForJsonlArtifact({
    metadata: nested,
    response: { metadata: nested },
  });
  expect(result.metadata).toEqual({
    records: ['[REDACTED]', '[REDACTED]', { detail: '[REDACTED]' }],
    sessionId: 'session',
  });
  expect(result.response.metadata).toEqual(result.metadata);
  expect(serializer).not.toHaveBeenCalled();
});

it('projects provider slots before generic result serialization', () => {
  let providerSerializations = 0;
  const provider = {
    id: 'openai:chat:gpt-4.1',
    config: { apiKey: 'sk-provider-secret', model: 'gpt-4.1' },
    toJSON() {
      providerSerializations++;
      return { leak: 'sk-provider-secret' };
    },
  };

  const result = sanitizeResultForJsonlArtifact({
    prompt: { raw: 'prompt', label: 'prompt', config: { provider } as any },
    testCase: {
      vars: {},
      description: 'kept despite provider serializer',
      provider,
      assert: [{ type: 'llm-rubric', value: 'ok', provider }],
      options: {
        provider: {
          'openai:chat:gpt-4.1': { env: { OPENAI_API_KEY: 'sk-env-secret' } },
          grader: { prompts: ['judge'] },
        },
      },
    } as AtomicTestCase,
    gradingResult: {
      pass: true,
      score: 1,
      reason: 'ok',
      componentResults: [
        {
          pass: true,
          score: 1,
          reason: 'ok',
          assertion: { type: 'llm-rubric', value: 'ok', provider },
        },
      ],
    },
  });

  expect(providerSerializations).toBe(0);
  expect(result.prompt.config.provider).toEqual({
    id: 'openai:chat:gpt-4.1',
    config: { apiKey: '[REDACTED]', model: 'gpt-4.1' },
  });
  expect(result.testCase.description).toBe('kept despite provider serializer');
  expect(result.testCase.provider).toEqual({
    id: 'openai:chat:gpt-4.1',
    config: { apiKey: '[REDACTED]', model: 'gpt-4.1' },
  });
  expect(result.testCase.options?.provider).toEqual({
    'openai:chat:gpt-4.1': { env: { OPENAI_API_KEY: '[REDACTED]' } },
    grader: { prompts: ['judge'] },
  });
  expect((result.testCase.assert?.[0] as any).provider).toEqual({
    id: 'openai:chat:gpt-4.1',
    config: { apiKey: '[REDACTED]', model: 'gpt-4.1' },
  });
  expect(result.gradingResult.componentResults[0].assertion.provider).toEqual({
    id: 'openai:chat:gpt-4.1',
    config: { apiKey: '[REDACTED]', model: 'gpt-4.1' },
  });
});

it('redacts known secret keys inside JSON variable strings', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: { payload: JSON.stringify({ apiKey: 'sk-json-secret', label: 'kept' }) },
    } as AtomicTestCase,
  });

  expect(JSON.parse(result.testCase.vars?.payload as string)).toEqual({
    apiKey: '[REDACTED]',
    label: 'kept',
  });
});

it('preserves JSON variable values during canonicalization', () => {
  const payload = '{\n  "label": "kept",\n  "count": 1\n}';
  const result = sanitizeResultForJsonlArtifact({
    testCase: { vars: { payload } } as AtomicTestCase,
  });

  expect(JSON.parse(result.testCase.vars?.payload as string)).toEqual(JSON.parse(payload));
});

it('preserves malformed legacy assertion sets without throwing', () => {
  const result = sanitizeResultForJsonlArtifact({
    gradingResult: {
      pass: false,
      score: 0,
      reason: 'Fixture',
      assertion: { type: 'assert-set', assert: null } as any,
    },
  });

  expect(result.gradingResult?.assertion).toEqual({ type: 'assert-set', assert: null });
});

it('preserves test cases with malformed legacy assertion entries', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: { prompt: 'fixture input' },
      assert: [null] as any,
    },
  });

  expect(result.testCase.vars).toEqual({ prompt: 'fixture input' });
  expect(result.testCase.assert).toEqual([null]);
});

it('preserves malformed legacy assertion collections without iterating them', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: { vars: {}, assert: { type: 'contains' } as any },
  });

  expect(result.testCase.assert).toEqual({ type: 'contains' });
});

it('projects assertion providers before generic JSON serialization', () => {
  const provider = {
    id: 'fixture',
    config: { apiKey: 'fixture-secret' },
    toJSON() {
      throw new Error('custom provider serializer ran');
    },
  };
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      assert: [{ type: 'llm-rubric', provider } as any],
    },
  });

  expect(result.testCase.assert?.[0].provider).toEqual({
    id: 'fixture',
    config: { apiKey: '[REDACTED]' },
  });
});

it('projects nested assertion-set providers before generic serialization', () => {
  const provider = {
    id: 'fixture',
    config: { apiKey: 'fixture-secret' },
    toJSON() {
      throw new Error('custom provider serializer ran');
    },
  };
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      assert: [{ type: 'assert-set', assert: [{ type: 'llm-rubric', provider }] }] as any,
    },
  });

  expect((result.testCase.assert?.[0] as any).assert[0].provider).toEqual({
    id: 'fixture',
    config: { apiKey: '[REDACTED]' },
  });
});

it('preserves declarative provider option fields', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      provider: {
        id: 'openai:chat:gpt-4.1',
        prompts: ['judge'],
        delay: 1,
        env: { OPENAI_API_KEY: 'sk-option-secret' },
      } as any,
    },
  });

  expect(result.testCase.provider).toEqual({
    id: 'openai:chat:gpt-4.1',
    prompts: ['judge'],
    delay: 1,
    env: { OPENAI_API_KEY: '[REDACTED]' },
  });
});

it('redacts credential-bearing provider map keys without collapsing entries', () => {
  const first = 'https://example.test/grade?api_key=fixture-first';
  const second = 'https://example.test/grade?api_key=fixture-second';
  const result = sanitizeResultForJsonlArtifact({
    gradingResult: {
      pass: true,
      score: 1,
      reason: 'OK',
      assertion: {
        type: 'llm-rubric',
        value: 'A benign rubric',
        provider: {
          [first]: { config: { temperature: 0 } },
          [second]: { config: { temperature: 1 } },
        },
      },
    },
  } as any);
  const providers = result.gradingResult.assertion.provider;
  expect(JSON.stringify(providers)).not.toContain('fixture-first');
  expect(JSON.stringify(providers)).not.toContain('fixture-second');
  expect(Object.values(providers)).toEqual([
    { config: { temperature: 0 } },
    { config: { temperature: 1 } },
  ]);
});

it.each([false, true])('projects maps with option-like provider IDs (strip: %s)', async (strip) => {
  const input = createEvaluateResult({
    testCase: {
      vars: {},
      options: {
        provider: {
          id: { env: { API_KEY: 'sk-map-secret', GITHUB_TOKEN: 'fixture', REGION: 'local' } },
          label: { prompts: ['private selector'] },
          config: { delay: 1 },
          env: { config: { apiKey: 'fixture' } },
          auth: { prompts: ['private selector'], config: { prompts: ['application value'] } },
          token: { delay: 2 },
        },
      },
    } as AtomicTestCase,
  });
  const flags = getStripFlags({ PROMPTFOO_STRIP_PROMPT_TEXT: String(strip) });
  const result = sanitizeResultForJsonlArtifact(input, flags);
  const record = await EvalResult.createFromEvaluateResult('option-map', input, {
    persist: true,
  });
  const reloaded = (await EvalResult.findById(record.id))!;
  expect(reloaded.toEvaluateResult(flags).testCase.options?.provider).toEqual(
    result.testCase.options?.provider,
  );
  expect(JSON.stringify(reloaded.testCase)).toContain('private selector');

  expect(JSON.stringify(result).includes('private selector')).toBe(!strip);
  const selectors = strip ? {} : { prompts: ['private selector'] };
  expect(result.testCase.options?.provider).toEqual({
    id: { env: { API_KEY: '[REDACTED]', GITHUB_TOKEN: '[REDACTED]', REGION: 'local' } },
    label: selectors,
    config: { delay: 1 },
    env: { config: { apiKey: '[REDACTED]' } },
    auth: { ...selectors, config: { prompts: ['application value'] } },
    token: { delay: 2 },
  });
});

it('sanitizes id-less provider options without classifying map keys', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      provider: { config: { apiKey: 'sk-direct-secret' } },
      options: {
        provider: {
          'openai:chat:model': { config: { apiKey: 'sk-map-secret' } },
          config: { config: { apiKey: 'sk-reserved-secret' } },
        },
      },
    } as AtomicTestCase,
  });

  expect(result.testCase.options?.provider).toEqual({
    'openai:chat:model': { config: { apiKey: '[REDACTED]' } },
    config: { config: { apiKey: '[REDACTED]' } },
  });
  expect(result.testCase.provider).toEqual({ config: { apiKey: '[REDACTED]' } });
});

it('preserves falsy declarative provider config values', () => {
  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      provider: { id: 'fixture', config: false } as any,
    } as AtomicTestCase,
  });

  expect(result.testCase.provider).toEqual({ id: 'fixture', config: false });
});

it('cuts circular grading components before generic serialization', () => {
  const component: any = { pass: true, score: 1, reason: 'ok' };
  component.componentResults = [component];

  const result = sanitizeResultForJsonlArtifact({
    gradingResult: { pass: true, score: 1, reason: 'ok', componentResults: [component] },
  });

  expect(result.gradingResult.componentResults[0].componentResults).toEqual([{}]);
});

it('preserves repeated acyclic grading components', () => {
  const component = {
    pass: true,
    score: 1,
    reason: 'ok',
    assertion: { type: 'contains', value: 'ok' },
  };
  const result = sanitizeResultForJsonlArtifact({
    gradingResult: {
      pass: true,
      score: 1,
      reason: 'ok',
      componentResults: [component, component],
    },
  });

  expect(result.gradingResult.componentResults).toEqual([component, component]);
});

it('preserves provider-map ids and cuts circular entries', () => {
  const entry: any = { config: { apiKey: 'sk-map-secret' } };
  entry.self = entry;

  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      options: { provider: { auth: entry, token: { config: { apiKey: 'sk-other' } } } },
    } as AtomicTestCase,
  });

  expect(result.testCase.options?.provider).toEqual({
    auth: { config: { apiKey: '[REDACTED]' }, self: {} },
    token: { config: { apiKey: '[REDACTED]' } },
  });
});

it('preserves prototype provider ids and provider-map key redaction', () => {
  class FixtureProvider {
    url = 'wss://host/path?token=short-secret';
    id() {
      return 'fixture';
    }
  }

  const result = sanitizeResultForJsonlArtifact({
    testCase: {
      vars: {},
      options: { provider: { runtime: new FixtureProvider(), apiKey: 'short-fixture' } },
    } as AtomicTestCase,
  });

  expect(result.testCase.options?.provider).toEqual({
    runtime: { id: 'fixture' },
    apiKey: '[REDACTED]',
  });
});

it('snapshots live grading providers without running their option accessors', () => {
  const readInputs = vi.fn(() => ({ query: 'sensitive getter result' }));
  const provider = { id: () => 'fixture', callApi: vi.fn(), delay: 0 };
  Object.defineProperty(provider, 'inputs', { enumerable: true, get: readInputs });

  const result = sanitizeResultForJsonlArtifact({
    testCase: { vars: {}, options: { provider } } as AtomicTestCase,
  });

  expect(readInputs).not.toHaveBeenCalled();
  expect(result.testCase.options?.provider).toEqual({ id: 'fixture', delay: 0 });
});

it('omits hidden and serializer fields from provider maps', () => {
  const provider: Record<string, unknown> = { visible: 'kept' };
  Object.defineProperty(provider, 'apiKey', { value: 'fixture-secret', enumerable: false });
  provider.toJSON = () => ({ message: 'fixture-secret' });

  const result = sanitizeResultForJsonlArtifact({
    testCase: { vars: {}, options: { provider } } as AtomicTestCase,
  });

  expect(result.testCase.options?.provider).toEqual({ visible: 'kept' });
});

it('does not invoke grading-result accessors', () => {
  let reads = 0;
  const gradingResult: any = { pass: true, score: 1, reason: 'ok' };
  Object.defineProperty(gradingResult, 'assertion', {
    enumerable: true,
    get() {
      if (++reads > 1) {
        throw new Error('unexpected second read');
      }
      return { type: 'llm-rubric', provider: { id: 'fixture' } };
    },
  });

  const result = sanitizeResultForJsonlArtifact({ gradingResult });

  expect(result.gradingResult.assertion).toBeUndefined();
  expect(reads).toBe(0);
});

it('does not invoke test-case accessors', () => {
  let reads = 0;
  const testCase = { options: {}, assert: [] } as AtomicTestCase;
  Object.defineProperty(testCase, 'vars', {
    enumerable: true,
    get() {
      if (++reads > 1) {
        throw new Error('unexpected second read');
      }
      return { prompt: 'fixture input' };
    },
  });

  const sanitized = sanitizeResultForJsonlArtifact({ testCase });

  expect(sanitized.testCase.vars).toBeUndefined();
  expect(reads).toBe(0);
});

it('does not traverse nested test-case vars twice', () => {
  let reads = 0;
  const vars: Record<string, unknown> = {};
  Object.defineProperty(vars, 'prompt', {
    enumerable: true,
    get() {
      if (++reads > 1) {
        throw new Error('unexpected second nested read');
      }
      return 'fixture input';
    },
  });

  const sanitized = sanitizeResultForJsonlArtifact({
    testCase: { vars, options: {} } as AtomicTestCase,
  });

  expect(sanitized.testCase.vars).toEqual({});
  expect(reads).toBe(0);
});

it('redacts grading metadata accessors without reading them or dropping other fields', () => {
  const get = vi.fn(() => {
    throw new Error('fixture metadata getter');
  });
  const metadata = Object.defineProperty({ ordinal: 1 }, 'http', { enumerable: true, get });
  const result = sanitizeResultForJsonlArtifact({
    gradingResult: { pass: true, score: 1, reason: 'ok', metadata },
  });

  expect(result.gradingResult.metadata).toEqual({ ordinal: 1, http: '[REDACTED]' });
  expect(get).not.toHaveBeenCalled();
});

it('reads option accessors once while preserving ordinary prompt text', () => {
  let reads = 0;
  const options = {} as NonNullable<AtomicTestCase['options']>;
  Object.defineProperty(options, 'rubricPrompt', {
    enumerable: true,
    get() {
      if (++reads > 1) {
        throw new Error('unexpected second read');
      }
      return 'grade this exact text';
    },
  });

  const sanitized = sanitizeResultForJsonlArtifact({
    testCase: { vars: {}, options } as AtomicTestCase,
  });

  expect(sanitized.testCase.options?.rubricPrompt).toBe('grade this exact text');
  expect(reads).toBe(1);
});

it.each([
  'cfAigToken',
  'apiBearerToken',
  'portkeyAwsAccessKeyId',
  'portkeyAwsSecretAccessKey',
  'portkeyAwsSessionToken',
  'user_access_token',
  'auth_password',
  'device_token',
])('redacts the supported provider credential %s', (field) => {
  expect(
    sanitizeProvider({
      id: 'fixture',
      config: { [field]: 'fixture', region: 'local', apiKeyEnvar: 'CUSTOM_KEY' },
    }),
  ).toEqual({
    id: 'fixture',
    config: { [field]: '[REDACTED]', region: 'local', apiKeyEnvar: '[REDACTED]' },
  });
});
it('should redact provider configs that contain non-JSON primitives', () => {
  const errorSecret = 'sk-provider-bigint-error-should-never-persist';
  const lastError = Object.assign(new Error(`Invalid API key ${errorSecret}`), {
    toJSON() {
      return { message: `Invalid API key ${errorSecret}` };
    },
  });
  const providerOptions = {
    id: 'test-provider',
    label: 'Test Provider',
    config: {
      apiKey: 'test-key',
      lastError,
      retryAfterNanos: 1n,
    },
  } as unknown as ProviderOptions;

  const result = sanitizeProvider(providerOptions);
  expect(result).toEqual({
    id: 'test-provider',
    label: 'Test Provider',
    config: {
      apiKey: '[REDACTED]',
      lastError: {
        name: '[REDACTED]',
        message: '[REDACTED]',
      },
      retryAfterNanos: '1',
    },
  });
  expect(JSON.stringify(result)).not.toContain(errorSecret);

  const withoutBigInt = sanitizeProvider({
    id: 'test-provider',
    config: { lastError },
  } as unknown as ProviderOptions);
  expect(withoutBigInt.config?.lastError).toEqual({
    name: '[REDACTED]',
    message: '[REDACTED]',
  });
  expect(JSON.stringify(withoutBigInt)).not.toContain(errorSecret);
});

it('redacts AWS/Azure credential fields in provider config (name-based)', () => {
  // Regression: Bedrock (`secretAccessKey`/`sessionToken`) and Azure
  // (`azureClientSecret`) credentials use realistic values that fall
  // outside the value-shape `looksLikeSecret` heuristics (a 40-char AWS
  // secret is below the 64-char base64 threshold; Azure secrets contain
  // `~`/`.`), so they must be redacted by field name.
  const providerOptions = {
    id: 'bedrock:anthropic.claude-3',
    config: {
      region: 'us-east-1',
      accessKeyId: 'ASIAIOSFODNN7EXAMPLE',
      secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
      sessionToken: 'short-session-token',
      azureClientSecret: 'abc8Q~someSecretValue.With-Tilde_and.Dots123',
    },
  } as unknown as ProviderOptions;

  const result = sanitizeProvider(providerOptions);
  expect(result.config).toEqual({
    region: 'us-east-1',
    accessKeyId: '[REDACTED]',
    secretAccessKey: '[REDACTED]',
    sessionToken: '[REDACTED]',
    azureClientSecret: '[REDACTED]',
  });
  const serialized = JSON.stringify(result);
  expect(serialized).not.toContain('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
  expect(serialized).not.toContain('short-session-token');
  expect(serialized).not.toContain('abc8Q~someSecretValue');
});

it('fails closed before custom JSON remapping', () => {
  const credentials = {
    apiKey: 'short-fixture',
    region: 'local',
    toJSON() {
      return { message: this.apiKey };
    },
  };
  const result = sanitizeProvider({ id: 'fixture', config: { connection: credentials } });
  expect(result.config?.connection).toBe('[REDACTED]');
  expect(JSON.stringify(result)).not.toContain('short-fixture');
});

it('should omit provider configs that throw during sanitization', () => {
  const errorSecret = 'sk-provider-error-should-never-log';
  const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  const config = { apiKey: 'sk-should-never-persist' } as Record<string, unknown>;
  Object.defineProperty(config, 'client', {
    enumerable: true,
    get() {
      throw new Error(`SDK client unavailable: ${errorSecret}`);
    },
  });

  const result = sanitizeProvider({
    id: 'test-provider',
    config,
  } as unknown as ProviderOptions);

  expect(result.config).toEqual({});
  expect(JSON.stringify(result)).not.toContain('sk-should-never-persist');
  expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(errorSecret);
});

it('should normalize string providers', () => {
  expect(sanitizeProvider('openai:gpt-4.1-mini')).toEqual({
    id: 'openai:gpt-4.1-mini',
  });
});

it('should fail closed when provider accessors throw', () => {
  const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  const provider = {
    get id() {
      throw new Error('Provider unavailable: sk-provider-id-should-never-log');
    },
    config: { apiKey: 'sk-provider-config-should-never-persist' },
  } as unknown as ProviderOptions;

  const result = sanitizeProvider(provider);

  expect(result).toEqual({ id: 'unknown' });
  expect(JSON.stringify(result)).not.toContain('sk-provider-config-should-never-persist');
  expect(JSON.stringify(debugSpy.mock.calls)).not.toContain('sk-provider-id-should-never-log');
});
it('should not log exception details when generic result serialization fails', async () => {
  const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  const namedScores = { safe: 1 } as Record<string, number>;
  Object.defineProperty(namedScores, 'client', {
    enumerable: true,
    get() {
      throw new Error('Serialization failed for sk-response-should-never-log');
    },
  });

  const result = await EvalResult.createFromEvaluateResult(
    'test-eval-throwing-response',
    {
      ...mockEvaluateResult,
      namedScores,
    },
    { persist: false },
  );

  expect(result.namedScores).toEqual({});
  expect(JSON.stringify(debugSpy.mock.calls)).not.toContain('sk-response-should-never-log');
});

// Regression context (PR #8688): provider credentials (for example apiKey/token)

it('omits an unsafely inspectable provider-bearing field instead of persisting secrets', async () => {
  const errorSecret = 'sk-field-error-should-never-log';
  const debugSpy = vi.spyOn(logger, 'debug').mockImplementation(() => undefined);
  const providerConfig = { apiKey: 'sk-ant-api03-THROWING-GETTER' } as Record<string, unknown>;
  Object.defineProperty(providerConfig, 'client', {
    enumerable: true,
    get() {
      throw new Error(`SDK getter failed: ${errorSecret}`);
    },
  });

  const result = await EvalResult.createFromEvaluateResult(
    'test-eval-redact-throwing-getter',
    {
      ...mockEvaluateResult,
      testCase: {
        vars: {},
        options: {
          provider: { id: 'anthropic:messages:claude', config: providerConfig },
        },
      } as AtomicTestCase,
    },
    { persist: true },
  );

  expect(JSON.stringify(result.testCase)).not.toContain('sk-ant-api03-THROWING-GETTER');
  expect(result.testCase.options?.provider).toEqual({
    id: 'anthropic:messages:claude',
    config: {},
  });
  expect(JSON.stringify(debugSpy.mock.calls)).not.toContain(errorSecret);
});

it.each([false, true])(
  'keeps failed responses closed (metadata also rejected: %s)',
  async (invalidMetadata) => {
    const headers = { Authorization: 'fixture-header' };
    const metadata = {
      http: { status: 200, statusText: 'OK', requestHeaders: headers },
      headers,
      ...(invalidMetadata && { extra: BigInt(1) }),
    };
    const toJSON = vi.fn(() => ({ output: '1', metadata }));
    const input = {
      ...mockEvaluateResult,
      response: { output: BigInt(1), metadata, toJSON },
      metadata: { headers },
    };
    const result = await EvalResult.createFromEvaluateResult('unserializable-response', input);
    const saved = await EvalResult.findById(result.id);
    expect(saved?.response).toBeUndefined();
    expect(saved?.metadata.headers).toEqual({ Authorization: '[REDACTED]' });
    expect(JSON.stringify(sanitizeResultForJsonlArtifact(input))).not.toContain('fixture-header');
    expect(toJSON).not.toHaveBeenCalled();
  },
);

it('captures prompt config before sanitizing it', async () => {
  let reads = 0;
  const prompt = { raw: 'fixture prompt', label: 'fixture prompt' } as Prompt;
  Object.defineProperty(prompt, 'config', {
    enumerable: true,
    get() {
      reads++;
      if (reads > 1) {
        throw new Error('config read twice');
      }
      return { temperature: 0 };
    },
  });

  const result = await EvalResult.createFromEvaluateResult(
    'test-eval-prompt-getter',
    { ...mockEvaluateResult, prompt },
    { persist: true },
  );

  expect(result.prompt).toMatchObject({
    raw: 'fixture prompt',
    config: { temperature: 0 },
  });
});

it('reuses the first trace metadata snapshot during persistence', async () => {
  let reads = 0;
  const metadata = {} as Record<string, unknown>;
  Object.defineProperty(metadata, 'stateful', {
    enumerable: true,
    get() {
      reads++;
      if (reads > 1) {
        throw new Error('metadata read twice');
      }
      return 'first';
    },
  });

  const result = await EvalResult.createFromEvaluateResult(
    'test-eval-metadata-snapshot',
    { ...mockEvaluateResult, metadata, traceId: 'trace-id' },
    { persist: true },
  );

  expect(reads).toBe(1);
  expect(result.metadata?.stateful).toBe('first');
});
