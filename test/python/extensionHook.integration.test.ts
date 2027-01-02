import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import { createMockProvider } from '../factories/provider';

import type { Assertion, AssertionSet, TestCase } from '../../src/types';

const hooks = 'file://' + path.resolve(__dirname, '../fixtures/evaluator-helpers/hooks.py');
const scorer = () => ({ pass: false, score: 0, reason: 'scorer ran' });

describe('Python extension hooks', () => {
  it('sends tagged references and restores the original graders after inserting an assertion', async () => {
    const target = createMockProvider({ id: 'shared' });
    const judge = createMockProvider({ id: 'shared' });
    const embedder = createMockProvider({ id: 'embedder' });
    const rubric = { type: 'llm-rubric', value: 'x', provider: judge } as const;
    const original: TestCase = {
      provider: target,
      options: { provider: judge },
      assertScoringFunction: scorer,
      assert: [
        rubric,
        {
          type: 'assert-set',
          assert: [{ type: 'similar', value: 'x', provider: { embedding: embedder } }, rubric],
        },
      ],
    };

    const { test } = await runExtensionHook([hooks + ':beforeEach'], 'beforeEach', {
      test: original,
    });

    expect(test.vars).toEqual({
      target: { id: 'shared', __promptfoo_ref: expect.any(Number) },
      scorer: { __promptfoo_ref: expect.any(Number) },
    });
    expect(test.provider).toBe(target);
    expect(test.options?.provider).toBe(judge);
    expect(test.assertScoringFunction).toBe(scorer);
    const [inserted, direct, nested] = test.assert as [Assertion, Assertion, AssertionSet];
    expect(inserted).toEqual({ type: 'contains', value: 'x' });
    expect(direct).toEqual(rubric);
    expect(direct.provider).toBe(judge);
    const [similar, nestedRubric] = nested.assert;
    expect(similar.provider.embedding).toBe(embedder);
    expect(nestedRubric.provider).toBe(judge);
    expect(original.provider).toBe(target);
    expect(original.assert?.[0]).toBe(rubric);
  });

  it('retains the provider and scorer through a mixed-case Python hook', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-hook-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'hooks.Py');
    fs.writeFileSync(file, 'def beforeEach(context, opts):\n    return context\n');
    const provider = createMockProvider({ id: 'target' });
    const { test } = await runExtensionHook([`file://${file}:beforeEach`], 'beforeEach', {
      test: { provider, assertScoringFunction: scorer },
    });
    expect(test.provider).toBe(provider);
    expect(test.assertScoringFunction).toBe(scorer);
  });

  it('retains the provider and scorer through a literal-# Python hook', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-hook-'));
    onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'hooks#1.py');
    fs.writeFileSync(file, 'def beforeEach(context, opts):\n    return context\n');
    const provider = createMockProvider({ id: 'target' });
    const { test } = await runExtensionHook([`file://${file}:beforeEach`], 'beforeEach', {
      test: { provider, assertScoringFunction: scorer },
    });
    expect(test.provider).toBe(provider);
    expect(test.assertScoringFunction).toBe(scorer);
  });

  it('keeps an edited target, a replacement grader and a deleted scorer', async () => {
    const { test } = await runExtensionHook([hooks + ':edit_test'], 'beforeEach', {
      test: {
        provider: createMockProvider({ id: 'target' }),
        options: { provider: createMockProvider({ id: 'judge' }) },
        assertScoringFunction: scorer,
      },
    });

    expect(test).toEqual({ provider: { id: 'other' }, options: { provider: 'replacement' } });
  });

  it('restores same-ID instances after reordering and keeps a changed ID through a second hook', async () => {
    const first = createMockProvider({ id: 'shared' });
    const third = createMockProvider({ id: 'shared' });
    const scenarioTarget = createMockProvider({ id: 'shared' });
    const shout = (text: string) => text.toUpperCase();
    const defaultTest = { assertScoringFunction: scorer, options: { provider: 'shared' } };
    const { suite } = await runExtensionHook(
      [hooks + ':reorder_tests', hooks + ':beforeAll'],
      'beforeAll',
      {
        suite: {
          providers: [],
          prompts: [],
          defaultTest,
          tests: [
            { provider: first },
            { provider: createMockProvider({ id: 'other' }) },
            { provider: third, vars: { value: 'third' } },
          ],
          scenarios: [{ config: [{}], tests: [{ provider: scenarioTarget }] }],
          nunjucksFilters: { shout },
        },
      },
    );

    expect(suite.tests?.[0].provider).toBe(third);
    expect(suite.tests?.[0].vars?.value).toBe('third beforeAll');
    expect(suite.tests?.[1].provider).toEqual({ id: 'shared' });
    expect(suite.tests?.[2].provider).toBe(first);
    expect(suite.defaultTest).toEqual(defaultTest);
    expect(suite.scenarios?.[0].tests[0].provider).toBe(scenarioTarget);
    expect(suite.nunjucksFilters?.shout).toBe(shout);
  });
});
