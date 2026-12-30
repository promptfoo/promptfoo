import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { FILE_METADATA_KEY } from '../../src/constants';
import * as esm from '../../src/esm';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

import type { AfterEachExtensionHookContext } from '../../src/evaluatorHelpers';

beforeAll(() => runDbMigrations());
afterEach(() => vi.restoreAllMocks());

it('persists response metadata over test metadata and keeps the original media path', async () => {
  const video = `file://${join(__dirname, '../fixtures/google-media/matroska.mkv')}`;
  const provider = createMockProvider({
    response: { output: 'answer', metadata: { source: 'provider', request: 'r1' } },
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('{{video}}')],
    tests: [{ vars: { video }, metadata: { source: 'test', author: 'user' } }],
  });

  const [result] = await record.getResults();
  expect(result.metadata).toMatchObject({
    source: 'provider',
    author: 'user',
    request: 'r1',
    [FILE_METADATA_KEY]: { video: { path: video, type: 'video', format: 'mkv' } },
  });
});

it('persists native conversation output and rendered history without changing display output', async () => {
  const parts = [
    { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' }, thoughtSignature: 'signed-image' },
  ];
  const provider = createMockProvider({
    response: { output: 'Display image', conversationOutput: structuredClone(parts) },
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('{{ step }} {{ _conversation | dump }}')],
    tests: [{ vars: { step: 'first' } }, { vars: { step: 'second' } }],
  });
  const reloaded = (await Eval.findById(record.id))!;
  const { results } = await reloaded.toEvaluateSummary();
  expect(results).toHaveLength(2);
  expect(results[0].response?.output).toBe('Display image');
  expect(results[0].response?.conversationOutput).toEqual(parts);
  expect(results[1].vars).not.toHaveProperty('_conversation');
  expect(results[1].prompt.raw).toContain('signed-image');
});

it('renders prior input and output from the same conversation across interleaved turns', async () => {
  const metadata = { conversationId: 'second' };
  const provider = createMockProvider({
    callApi: async (prompt) => ({ output: prompt.toLowerCase() }),
  });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [
      toPrompt(
        '{% for turn in _conversation %}{{turn.input}}:{{turn.output}} {% endfor %}{{question}}',
      ),
    ],
    tests: [
      { vars: { question: 'A' } },
      { vars: { question: 'B' }, metadata },
      { vars: { question: 'Again' } },
      { vars: { question: 'Continue' }, metadata },
    ],
  });
  expect(provider.callApi.mock.calls.map(([input]) => input)).toEqual([
    'A',
    'B',
    'A:a Again',
    'B:b Continue',
  ]);
  const { results, stats } = await record.toEvaluateSummary();
  expect(results.map((row) => row.response?.output)).toEqual([
    'a',
    'b',
    'a:a again',
    'b:b continue',
  ]);
  expect(stats).toMatchObject({ successes: 4, failures: 0 });
});

const vars = { sessionId: 'from vars' };
const response = { sessionId: 'response' };
const nested = { sessionId: 'nested' };
const authored = { sessionId: 'authored' };
const iterative = { sessionIds: ['first', 'second'] };
const empty = { sessionIds: [] };

it.each([
  { name: 'vars fallback', vars, expected: vars },
  { name: 'response precedence', vars, response, expected: response },
  { name: 'response alone', response, expected: response },
  { name: 'response metadata over vars', vars, response: { metadata: nested }, expected: nested },
  { name: 'zero session', metadata: { sessionId: 0 }, expected: { sessionId: 0 } },
  { name: 'test metadata', metadata: authored, expected: authored },
  {
    name: 'iterative response metadata',
    vars,
    response: { metadata: iterative },
    expected: iterative,
  },
  { name: 'iterative sessions', vars, metadata: iterative, expected: iterative },
  { name: 'empty iterative sessions', vars, metadata: empty, expected: empty },
])(
  'passes session metadata to afterEach: $name',
  async ({ response, vars, metadata, expected }) => {
    const hook = vi.fn<(ctx: AfterEachExtensionHookContext) => void>();
    vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach: hook });
    const record = await evaluateSuite({
      providers: [createMockProvider({ response: { output: 'ok', ...structuredClone(response) } })],
      prompts: [toPrompt('input')],
      tests: [structuredClone({ vars, metadata })],
      extensions: ['file://extension.js:afterEach'],
    });
    const [result] = await record.getResults();
    for (const actual of [hook.mock.calls[0][0].result.metadata, result.metadata]) {
      expect(actual).toMatchObject(expected);
      if ('sessionIds' in expected) {
        expect(actual).not.toHaveProperty('sessionId');
      } else {
        expect(actual?.sessionIds).toBeUndefined();
      }
    }
  },
);

it('discards partial afterEach mutations when the extension throws', async () => {
  const provider = createMockProvider({
    response: { output: 'answer', metadata: { source: 'provider' } },
  });
  const failure = new Error('Hook exploded');
  const hook = vi.fn(({ result }: AfterEachExtensionHookContext) => {
    result.namedScores.accuracy = 0;
    result.metadata!.source = 'partial';
    result.response!.metadata!.source = 'partial';
    throw failure;
  });
  vi.spyOn(esm, 'importModule').mockResolvedValue({ afterEach: hook });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('input')],
    tests: [{ assert: [{ type: 'equals', value: 'answer', metric: 'accuracy' }] }],
    extensions: ['file://extension.js:afterEach'],
  });
  const { results, stats } = await record.toEvaluateSummary();
  expect(hook.mock.results[0].value).toBe(failure);
  expect(results).toMatchObject([
    {
      success: true,
      namedScores: { accuracy: 1 },
      metadata: { source: 'provider' },
      response: { metadata: { source: 'provider' } },
    },
  ]);
  expect(stats.successes).toBe(1);
});

it('drops stale provider headers when afterEach replaces response metadata', async () => {
  const outputPath = join(tmpdir(), `promptfoo-evaluator-${randomUUID()}.jsonl`);
  const provider = createMockProvider({
    response: {
      output: 'answer',
      metadata: {
        headers: { authorization: 'Bearer provider-secret', 'x-safe-debug': 'provider-debug' },
      },
    },
  });
  const suite = {
    providers: [provider],
    prompts: [toPrompt('input')],
    extensions: [
      `
      if (output === 'afterEach') {
        context.result.response.metadata = { hook_key: 'hook_value' };
      }
    `,
    ],
  };
  try {
    const record = await Eval.create({ outputPath }, suite.prompts, { id: randomUUID() });
    await evaluate(suite, record, {});
    const [result] = await record.getResults();
    const artifact = JSON.parse(readFileSync(outputPath, 'utf8'));
    for (const row of [result, artifact]) {
      expect(row.metadata?.headers).toBeUndefined();
      expect(row.response?.metadata).toEqual({ hook_key: 'hook_value' });
      expect(JSON.stringify(row)).not.toContain('provider-secret');
    }
  } finally {
    rmSync(outputPath, { force: true });
  }
});
