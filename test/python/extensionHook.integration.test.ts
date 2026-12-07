import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runExtensionHook } from '../../src/evaluatorHelpers';
import { createMockProvider } from '../factories/provider';

import type { TestCase, TestSuite } from '../../src/types/index';

describe('Python extension hooks', () => {
  let directory: string;

  beforeEach(() => {
    vi.resetAllMocks();
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-python-hook-'));
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('gets live providers and the scorer back after a real Python round trip', async () => {
    const hookPath = path.join(directory, 'hooks.py');
    fs.writeFileSync(
      hookPath,
      [
        'def beforeEach(context, *args):',
        '    test = context["test"]',
        '    test["vars"]["seen"] = test["provider"]["id"]',
        '    test["assert"].insert(0, {"type": "contains", "value": "x"})',
        '    return context',
        '',
      ].join('\n'),
    );
    // Two instances share an id, as when two tests override the same provider.
    const target = createMockProvider({ id: 'shared' });
    const judge = createMockProvider({ id: 'shared' });
    const scorer = () => ({ pass: false, score: 0, reason: 'scorer ran' });

    const out = await runExtensionHook([`file://${hookPath}:beforeEach`], 'beforeEach', {
      test: {
        vars: {},
        provider: target,
        options: { provider: judge },
        assert: [{ type: 'llm-rubric', value: 'x', provider: judge }],
        assertScoringFunction: scorer,
      } as TestCase,
    });

    expect(out.test.vars).toEqual({ seen: 'shared' });
    expect(out.test.provider).toBe(target);
    expect(out.test.options?.provider).toBe(judge);
    expect(out.test.assert?.[1]).toMatchObject({ type: 'llm-rubric', provider: judge });
    expect(out.test.assertScoringFunction).toBe(scorer);
  });
  it('keeps beforeAll edits and restores scenarios and filters across chained hooks', async () => {
    const hookPath = path.join(directory, 'hooks.py');
    fs.writeFileSync(
      hookPath,
      [
        // Custom function names get the hook name first, then the context.
        'def repoint(hook_name, context, *args):',
        '    tests = context["suite"]["tests"]',
        '    tests[1]["provider"]["id"] = tests[0]["provider"]["id"]',
        '    return context',
        '',
        'def beforeAll(context, *args):',
        '    return context',
        '',
      ].join('\n'),
    );
    const first = createMockProvider({ id: 'shared' });
    const third = createMockProvider({ id: 'shared' });
    const scenarioTarget = createMockProvider({ id: 'scenario' });
    const shout = (text: string) => text.toUpperCase();
    const suite = {
      providers: [],
      prompts: [],
      tests: [
        { provider: first },
        { provider: createMockProvider({ id: 'other' }) },
        { provider: third },
      ],
      scenarios: [{ config: [{}], tests: [{ provider: scenarioTarget }] }],
      nunjucksFilters: { shout },
    } as unknown as TestSuite;

    const out = await runExtensionHook(
      [`file://${hookPath}:repoint`, `file://${hookPath}:beforeAll`],
      'beforeAll',
      { suite },
    );

    expect(out.suite.tests?.[0].provider).toBe(first);
    expect(out.suite.tests?.[1].provider).toEqual({ id: 'shared' });
    expect(out.suite.tests?.[2].provider).toBe(third);
    expect(out.suite.scenarios?.[0].tests[0].provider).toBe(scenarioTarget);
    expect(out.suite.nunjucksFilters?.shout).toBe(shout);
  });
});
