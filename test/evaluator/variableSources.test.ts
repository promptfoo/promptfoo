import { beforeAll, expect, it } from 'vitest';
import { generateVarCombinations } from '../../src/evaluator/engine';
import {
  collectFileMetadata,
  renderPrompt,
  withReplaySources,
  withVariableSources,
} from '../../src/evaluatorHelpers';
import { runDbMigrations } from '../../src/migrate';
import { evaluateSuite } from './helpers';

beforeAll(() => runDbMigrations());

it('preserves literal inputs copied by a replay transform', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ picture }} {{ note }}', label: 'echo' }],
    tests: [
      {
        vars: { sessionId: 'file://sample.png', _note: '{{ place }}', place: 'home' },
        options: {
          transformVars: '({picture: vars.sessionId, note: vars._note, place: vars.place})',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('file://sample.png {{ place }}');
});

it('still expands configured file patterns on replay', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ greeting }}', label: 'echo' }],
    tests: [
      {
        vars: {
          sessionId: 'restored',
          name: 'Lee',
          greeting: 'file://test/smoke/fixtures/prompts/greet*.txt',
        },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('Hello Lee, welcome!');
});

it('keeps copied runtime values literal across variable expansion and rendering', async () => {
  const test = { vars: { sessionId: { reference: 'file://sample.png' } } };
  await withReplaySources({ tests: [test], prompts: [], providers: [] }, async () => {
    const vars = {
      copied: structuredClone(test.vars.sessionId),
      name: test.vars.sessionId.reference,
    };
    expect(generateVarCombinations(vars)).toEqual([vars]);
    await withVariableSources([{ vars }], [], async () => {
      expect(collectFileMetadata(vars)).toEqual({});
      const raw = '{{ copied.reference }} {{ name }}';
      expect(await renderPrompt({ raw, label: raw }, vars)).toBe(
        'file://sample.png file://sample.png',
      );
    });
  });
});

it('keeps configured sources and register aliases separate', async () => {
  const vars = { authored: 'file://portrait.png' };
  await withVariableSources([{ vars }], ['saved'], async () => {
    expect(collectFileMetadata(vars)).toHaveProperty('authored');
    const runtime = { saved: vars.authored, alias: vars.authored };
    expect(collectFileMetadata(runtime)).toEqual({});
    const raw = '{{ alias }}';
    expect(await renderPrompt({ raw, label: raw }, runtime)).toBe(vars.authored);
  });
});

it('preserves hydrated values copied by a transform', async () => {
  const record = await evaluateSuite({
    providers: [{ id: () => 'echo', callApi: async (input) => ({ output: input }) }],
    prompts: [{ raw: '{{ copied }}', label: 'echo' }],
    tests: [
      {
        vars: { original: { path: 'file://sample.png' } },
        metadata: { __promptfoo: { varsFileKeys: ['original'] } },
        options: { transformVars: '({copied: vars.original.path})' },
      },
    ],
  });
  const { results } = await record.toEvaluateSummary();
  expect(results[0].response?.output).toBe('file://sample.png');
});
