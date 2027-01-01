import * as fs from 'node:fs';
import * as path from 'node:path';

import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { getDb } from '../src/database';
import logger from '../src/logger';
import { runDbMigrations } from '../src/migrate';
import { evaluate } from '../src/node/evaluate';
import { ResultFailureReason } from '../src/types';
import { sleepWithAbort } from '../src/util/time';
import { createMockProvider } from './factories/provider';
import { clearEvalTables } from './util/evalDb';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from './util/utils';

import type { EvaluateResult } from '../src/types';

function artifact(extension = '.jsonl') {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return path.join(dir, 'results' + extension);
}

function read(outputPath: string): EvaluateResult[] {
  const text = fs.readFileSync(outputPath, 'utf8').trimEnd();
  const lines = text ? text.split('\n') : [];
  return lines
    .map((line) => JSON.parse(line) as EvaluateResult)
    .sort((a, b) => a.testIdx - b.testIdx || a.promptIdx - b.promptIdx);
}

async function rejectPromptInsert(index: number) {
  const db = await getDb();
  await db.run(`CREATE TRIGGER reject_prompt BEFORE INSERT ON eval_results WHEN NEW.prompt_idx = ${index}
    BEGIN SELECT RAISE(ABORT,'result write failed'); END`);
  onTestFinished(async () => {
    await db.run('DROP TRIGGER reject_prompt');
  });
}

const timeout = {
  error: expect.stringContaining('timed out'),
  failureReason: ResultFailureReason.ERROR,
  success: false,
};
const timedProvider = createMockProvider({
  callApi: async (prompt, _context, options) => {
    if (prompt === 'slow') {
      await sleepWithAbort(60_000, options!.abortSignal!);
    }
    return { output: 'fast response' };
  },
});
const contains = { type: 'contains', value: 'hello' } as const;
const maxScore = { type: 'max-score' } as const;

describe('programmatic JSONL output', () => {
  beforeAll(async () => {
    await runDbMigrations();
  });

  afterEach(() => clearEvalTables());

  it('makes completed rows readable while a later test is still running', async () => {
    const outputPath = artifact();
    const finishSecondTest = createDeferred<void>();
    const provider = createMockProvider({
      callApi: async (prompt) => {
        if (prompt === 'second') {
          await finishSecondTest.promise;
        }
        return { output: prompt };
      },
    });

    const run = evaluate(
      {
        outputPath,
        providers: [provider],
        prompts: ['first', 'second'],
        tests: [{ vars: {} }],
      },
      { maxConcurrency: 1 },
    );
    try {
      await vi.waitFor(() => {
        expect(read(outputPath)).toMatchObject([
          { promptIdx: 0, success: true, response: { output: 'first' } },
        ]);
      });
    } finally {
      finishSecondTest.resolve();
      await run;
    }
    expect(read(outputPath).map((row) => row.response?.output)).toEqual(['first', 'second']);
  });

  it('includes synthetic timeout rows in the finalized artifact', async () => {
    const outputPath = artifact();
    await evaluate(
      { outputPath, providers: [timedProvider], prompts: ['slow'], tests: [{ vars: {} }] },
      { timeoutMs: 50 },
    );
    expect(read(outputPath)).toMatchObject([{ promptIdx: 0, ...timeout }]);
  });

  it('combines a streamed answer rejected by SQLite with a later timeout', async () => {
    const outputPath = artifact();
    await rejectPromptInsert(0);
    const warning = vi.spyOn(logger, 'warn');
    onTestFinished(() => warning.mockRestore());
    const record = await evaluate(
      {
        outputPath,
        providers: [timedProvider],
        prompts: ['fast', 'slow'],
        tests: [{ vars: {} }],
        writeLatestResults: true,
      },
      { timeoutMs: 50, maxConcurrency: 1 },
    );
    expect(read(outputPath)).toMatchObject([
      { promptIdx: 0, success: true, response: { output: 'fast response' } },
      { promptIdx: 1, ...timeout },
    ]);
    expect(await record.getResults()).toMatchObject([{ promptIdx: 1, ...timeout }]);
    expect(warning).toHaveBeenCalledWith(expect.stringMatching(/JSONL.*failed to persist/i));
  });

  it.each(['memory', 'failed insert'] as const)(
    'writes max-score losers after comparison (%s)',
    async (mode) => {
      const outputPath = artifact();
      const persisted = mode === 'failed insert';
      if (persisted) {
        await rejectPromptInsert(2);
      }
      const prompts = ['hello A', 'hello B', 'hello C'];
      const record = await evaluate({
        outputPath,
        providers: ['echo'],
        prompts,
        tests: [{ assert: [contains, maxScore] }],
        writeLatestResults: persisted,
      });
      const lost = { success: false, failureReason: ResultFailureReason.ASSERT };
      const rows = [
        { promptIdx: 0, response: { output: 'hello A' }, success: true },
        { promptIdx: 1, response: { output: 'hello B' }, ...lost },
        { promptIdx: 2, response: { output: 'hello C' }, ...lost },
      ];
      expect(read(outputPath)).toMatchObject(rows);
      if (persisted) {
        expect(await record.getResults()).toHaveLength(2);
      }
    },
  );

  it('composes select-best then max-score grading for a row that failed to persist', async () => {
    const outputPath = artifact();
    await rejectPromptInsert(2);
    const judge = createMockProvider({ id: 'judge', response: { output: '0' } });
    const assertion = {
      type: 'select-best',
      value: 'Choose the best one',
      provider: judge,
    } as const;
    const record = await evaluate({
      outputPath,
      writeLatestResults: true,
      providers: ['echo'],
      prompts: ['first', 'second', 'hello winner'],
      tests: [{ assert: [contains, assertion, maxScore] }],
    });
    expect(await record.getResults()).toHaveLength(2);
    const rows = read(outputPath);
    expect(rows).toHaveLength(3);
    expect(rows[2]).toMatchObject({
      promptIdx: 2,
      success: false,
      response: { output: 'hello winner' },
    });
    expect(rows[2].gradingResult?.componentResults).toMatchObject([
      { assertion: contains, pass: true },
      { assertion: { type: 'select-best' }, pass: false },
      { assertion: maxScore, pass: true },
    ]);
  });

  it('preserves provider and model-graded assertion token usage when finalizing persisted rows', async () => {
    const outputPath = artifact();
    const provider = createMockProvider({
      response: {
        output: 'answer',
        tokenUsage: { total: 6, prompt: 4, completion: 2, completionDetails: { reasoning: 1 } },
      },
    });
    const grader = createMockProvider({
      id: 'judge',
      response: {
        output: '{"pass":true}',
        tokenUsage: { total: 9, prompt: 5, completion: 4, completionDetails: { reasoning: 2 } },
      },
    });
    await evaluate({
      outputPath,
      providers: [provider],
      prompts: ['question'],
      tests: [{ assert: [{ type: 'llm-rubric', value: 'Useful', provider: grader }] }],
      writeLatestResults: true,
    });
    const details = {
      reasoning: 1,
      acceptedPrediction: 0,
      rejectedPrediction: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    expect(read(outputPath)[0].tokenUsage).toEqual({
      total: 6,
      prompt: 4,
      completion: 2,
      cached: 0,
      numRequests: 1,
      completionDetails: details,
      assertions: {
        total: 9,
        prompt: 5,
        completion: 4,
        cached: 0,
        numRequests: 1,
        completionDetails: { ...details, reasoning: 2 },
      },
    });
  });

  it.each(['memory', 'saved', 'recovered'] as const)(
    'redacts transport headers and preserves user data (%s)',
    async (mode) => {
      const outputPath = artifact(mode === 'recovered' ? '.JSONL' : '.jsonl');
      if (mode === 'recovered') {
        await rejectPromptInsert(0);
      }
      const output = {
        http: { status: 200, statusText: 'OK', headers: { authorization: 'model output' } },
      };
      const provider = createMockProvider({
        id: 'metadata-provider',
        config: { apiKey: 'sk-private-provider-config' },
        response: {
          output: structuredClone(output),
          metadata: {
            headers: {
              'x-request-id':
                mode === 'memory' ? 'private-request-id' : { value: 'private-request-id' },
              'api-key': 'private-legacy-key',
              'set-cookie': ['private-session'],
              'x-safe-debug': 'keep-legacy',
            },
            http: {
              status: 200,
              statusText: 'OK',
              headers: {
                'content-type': 'application/json',
                'set-cookie': 'session=private-cookie',
                'x-request-id': 'private-response-id',
              },
              requestHeaders: {
                authorization: 'Bearer sk-private-auth',
                'api-key': 'private-azure',
                'X-API-Key': 'private-key',
                'x-safe-debug': 'keep-me',
              },
            },
          },
        },
      });
      const record = await evaluate({
        outputPath,
        providers: [provider],
        prompts: ['question'],
        tests: [{ vars: { topic: 'weather' } }],
        writeLatestResults: mode !== 'memory',
      });
      expect(await record.getResults()).toHaveLength(mode === 'recovered' ? 0 : 1);
      const redacted = '[REDACTED]';
      const headers = {
        'x-request-id': redacted,
        'api-key': redacted,
        'set-cookie': redacted,
        'x-safe-debug': 'keep-legacy',
      };
      const rows = read(outputPath);
      expect(rows).toHaveLength(1);
      const [result] = rows;
      if (mode === 'recovered') {
        expect(result.provider.id).toBe('metadata-provider');
      } else {
        expect(result.provider).toEqual({ id: 'metadata-provider' });
      }
      expect(result.vars).toEqual({ topic: 'weather' });
      expect(result.response?.output).toEqual(output);
      expect(result.metadata?.headers).toEqual(headers);
      expect(result.response?.metadata?.headers).toEqual(headers);
      expect(result.response?.metadata?.http).toEqual({
        status: 200,
        statusText: 'OK',
        headers: {
          'content-type': 'application/json',
          'set-cookie': redacted,
          'x-request-id': redacted,
        },
        requestHeaders: {
          authorization: redacted,
          'api-key': redacted,
          'X-API-Key': redacted,
          'x-safe-debug': 'keep-me',
        },
      });
      expect(fs.readFileSync(outputPath, 'utf8')).not.toContain('private-');
    },
  );

  it('preserves arbitrary test metadata headers when finalizing persisted rows', async () => {
    const outputPath = artifact();
    await evaluate({
      outputPath,
      providers: ['echo'],
      prompts: ['question'],
      tests: [{ metadata: { headers: { 'x-request-id': 'user-defined-reporting-id' } } }],
      writeLatestResults: true,
    });
    expect(read(outputPath)[0].metadata?.headers).toEqual({
      'x-request-id': 'user-defined-reporting-id',
    });
  });

  it('applies strip projections to recovered streamed rows after persistence fails', async () => {
    const outputPath = artifact();
    await rejectPromptInsert(0);
    onTestFinished(
      mockProcessEnv({
        PROMPTFOO_STRIP_METADATA: 'true',
        PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
        PROMPTFOO_STRIP_TEST_VARS: 'true',
      }),
    );
    const provider = createMockProvider({
      response: {
        output: 'private-output',
        conversationOutput: [
          { text: 'private-conversation', thoughtSignature: 'private-signature' },
          { inlineData: { mimeType: 'image/png', data: 'bmF0aXZlLXByaXZhdGU=' } },
        ],
        metadata: { debug: 'private-response' },
        tokenUsage: { total: 6 },
      },
    });
    const record = await evaluate({
      outputPath,
      providers: [provider],
      prompts: ['question'],
      writeLatestResults: true,
      tests: [
        {
          vars: { customerEmail: 'private-user@example.com' },
          metadata: { debug: 'private-test' },
        },
      ],
    });
    expect(await record.getResults()).toHaveLength(0);
    const rows = read(outputPath);
    expect(rows).toHaveLength(1);
    const [row] = rows;
    expect(row.response).toEqual({
      output: '[output stripped]',
      tokenUsage: expect.objectContaining({ total: 6 }),
    });
    expect(row.vars).toEqual({});
    expect(row.testCase.vars).toBeUndefined();
    expect(row.testCase.metadata).toBeUndefined();
    expect(row.metadata).toEqual({});
    expect(fs.readFileSync(outputPath, 'utf8')).not.toMatch(/private-|bmF0aXZlLXByaXZhdGU=/);
  });

  it('applies prompt-text and grading-result strip projections to finalized JSONL', async () => {
    const outputPath = artifact();
    onTestFinished(
      mockProcessEnv({
        PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
        PROMPTFOO_STRIP_GRADING_RESULT: 'true',
      }),
    );
    await evaluate({
      outputPath,
      providers: ['echo'],
      prompts: ['hello {{topic}}'],
      tests: [{ vars: { topic: 'alpha' }, assert: [contains] }],
    });
    expect(read(outputPath)).toMatchObject([
      { prompt: { raw: '[prompt stripped]' }, gradingResult: null },
    ]);
  });
});
