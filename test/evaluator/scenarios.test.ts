import { beforeAll, expect, it } from 'vitest';
import { runDbMigrations } from '../../src/migrate';
import { createMockProvider } from '../factories/provider';
import { evaluateSuite, toPrompt } from './helpers';

beforeAll(async () => {
  await runDbMigrations();
});

it('crosses scenario configs with tests, expanding variables and grading against the corresponding config', async () => {
  const provider = createMockProvider({ callApi: async (input) => ({ output: input }) });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('{{greeting}} {{name}}')],
    scenarios: [
      {
        config: [
          { vars: { greeting: 'Hola', expected: 'Hola' } },
          { vars: { greeting: 'Bonjour', expected: 'Bonjour' } },
        ],
        tests: [
          {
            vars: { name: ['Ada', 'Bo'] },
            assert: [{ type: 'equals', value: '{{expected}} {{name}}' }],
          },
          { vars: { name: 'Cam' }, assert: [{ type: 'contains', value: 'Cam' }] },
        ],
      },
    ],
  });
  const summary = await record.toEvaluateSummary();
  expect(summary.results.map((r) => r.response?.output).sort()).toEqual([
    'Bonjour Ada',
    'Bonjour Bo',
    'Bonjour Cam',
    'Hola Ada',
    'Hola Bo',
    'Hola Cam',
  ]);
  expect(summary.stats).toMatchObject({ successes: 6, failures: 0 });
  for (const result of summary.results) {
    const type = String(result.response?.output).endsWith('Cam') ? 'contains' : 'equals';
    expect(result.gradingResult?.componentResults).toMatchObject([
      { assertion: { type }, pass: true },
    ]);
  }
});

it('merges metadata and assertions from defaults, scenario config and test', async () => {
  const provider = createMockProvider({ response: { output: 'Hello, World' } });
  const record = await evaluateSuite({
    providers: [provider],
    prompts: [toPrompt('hello')],
    defaultTest: {
      metadata: { source: 'default', item: 'base' },
      assert: [{ type: 'starts-with', value: 'Hello' }],
    },
    scenarios: [
      {
        config: [
          {
            metadata: { source: 'config', section: 'greetings' },
            assert: [{ type: 'contains', value: ',' }],
          },
        ],
        tests: [
          {
            metadata: { source: 'test', name: 'case' },
            assert: [{ type: 'icontains', value: 'moon' }],
          },
        ],
      },
    ],
  });
  const [result] = (await record.toEvaluateSummary()).results;
  expect(result.testCase.metadata).toMatchObject({
    source: 'test',
    item: 'base',
    section: 'greetings',
    name: 'case',
  });
  expect(result.gradingResult?.componentResults).toMatchObject([
    { assertion: { type: 'starts-with' }, pass: true },
    { assertion: { type: 'contains' }, pass: true },
    { assertion: { type: 'icontains' }, pass: false },
  ]);
  expect(result.success).toBe(false);
});

it('inherits the scenario repeat and honors per-test overrides', async () => {
  const provider = createMockProvider();
  const record = await evaluateSuite(
    {
      providers: [provider],
      prompts: [toPrompt('{{name}}')],
      scenarios: [
        {
          config: [{ options: { repeat: 3 } }],
          tests: [{ vars: { name: 'a' } }, { vars: { name: 'b' }, options: { repeat: 2 } }],
        },
      ],
    },
    { repeat: 1 },
  );
  expect((await record.toEvaluateSummary()).results.map((r) => r.prompt.raw).sort()).toEqual([
    'a',
    'a',
    'a',
    'b',
    'b',
  ]);
});

it('isolates conversation history by scenario and shares an explicit conversation across scenarios (#384)', async () => {
  const shared = { conversationId: 'shared' };
  const provider = createMockProvider({ response: { output: 'answer' } });
  await evaluateSuite({
    providers: [provider],
    prompts: [
      toPrompt(
        '{% for turn in _conversation %}{{turn.input}}:{{turn.output}};{% endfor %}{{question}}',
      ),
    ],
    scenarios: [
      {
        config: [{}],
        tests: [
          { vars: { question: 'books' } },
          { vars: { question: 'more' } },
          { vars: { question: 'shared first' }, metadata: shared },
        ],
      },
      {
        config: [{}],
        tests: [
          { vars: { question: 'pasta' } },
          { vars: { question: 'how long' } },
          { vars: { question: 'shared next' }, metadata: shared },
        ],
      },
    ],
  });
  expect(provider.callApi.mock.calls.map(([prompt]) => prompt)).toEqual([
    'books',
    'books:answer;more',
    'shared first',
    'pasta',
    'pasta:answer;how long',
    'shared first:answer;shared next',
  ]);
});
