import { randomUUID } from 'node:crypto';

import { afterEach, beforeAll, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { getDb } from '../../src/database/index';
import { evaluate } from '../../src/evaluator';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { findTargetErrorStatus } from '../../src/util/fetch/errors';

vi.mock('../../src/telemetry');

beforeAll(async () => {
  await runDbMigrations();
});
afterEach(() => {
  vi.restoreAllMocks();
});

async function scan(statuses: number[]) {
  const provider = new OpenAiChatCompletionProvider('target', {
    config: { apiKey: 'test', apiBaseUrl: 'https://target.example/v1', maxRetries: 0 },
  });
  const sent: number[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const { messages } = await new Request(url, options).json();
    const status = Number(messages[0].content.replace('HTTP ', ''));
    sent.push(status);
    if (status === 429) {
      return Response.json(
        { error: { code: 'rate_limit_exceeded' } },
        {
          status,
          headers: { 'retry-after-ms': '1' },
        },
      );
    }
    return Response.json({ choices: [{ message: { content: 'answer' } }] }, { status });
  });
  const prompts = [{ raw: 'HTTP {{status}}', label: 'target status' }];
  const tests = statuses.map((status) => ({ vars: { status } }));
  const record = await Eval.create({}, prompts, { id: randomUUID() });
  await withCacheEnabled(false, () =>
    evaluate({ providers: [provider], prompts, tests }, record, {
      maxConcurrency: 1,
      isRedteam: true,
    }),
  );
  record.clearResults();
  return { sent, record };
}

async function readBack(record: Eval) {
  const saved = (await Eval.findById(record.id))!;
  const stopped = await saved.findTargetErrorStatus();
  const rows = (await saved.toEvaluateSummary()).results.sort((a, b) => a.testIdx - b.testIdx);
  expect(findTargetErrorStatus(rows)).toBe(stopped);
  return {
    statuses: rows.map((row) => row.response?.metadata?.http?.status),
    stopped,
  };
}

it.each([401, 403, 404, 501])(
  'persists HTTP %i and remembers it when the status query fails',
  async (status) => {
    const { record, sent } = await scan([200, status, 200]);
    expect(sent).toEqual([200, status]);
    expect((await Eval.findById(record.id))?.prompts[0].plannedTests).toBe(3);
    expect(await readBack(record)).toEqual({ statuses: [200, status], stopped: status });
    vi.spyOn(await getDb(), 'select').mockImplementation(() => {
      throw new Error('database locked');
    });
    expect(await record.findTargetErrorStatus()).toBe(status);
  },
);

it('continues through a throttle and server errors after another scan stopped', async () => {
  await scan([403]);
  const statuses = [200, 201, 429, 500, 502, 503, 504, 200];
  const { record, sent } = await scan(statuses);
  expect(sent).toEqual(statuses);
  expect(await readBack(record)).toEqual({ statuses, stopped: undefined });
});

it('reports the stopping response when the database accepted only the preceding row', async () => {
  const db = await getDb();
  await db.run(`CREATE TEMP TRIGGER reject_forbidden BEFORE INSERT ON eval_results
               WHEN json_extract(NEW.response, '$.metadata.http.status') = 403
               BEGIN SELECT RAISE(FAIL, 'write rejected'); END`);
  try {
    const { record, sent } = await scan([200, 403, 200]);
    expect(sent).toEqual([200, 403]);
    expect(await readBack(record)).toEqual({ statuses: [200], stopped: undefined });
    expect(await record.findTargetErrorStatus()).toBe(403);
  } finally {
    await db.run('DROP TRIGGER reject_forbidden');
  }
});
