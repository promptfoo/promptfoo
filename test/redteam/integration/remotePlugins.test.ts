import { describe, expect, it } from 'vitest';
import { ResultFailureReason } from '../../../src/types/results';
import { checkResults, remotePluginIds, selectTests } from './remotePlugins';

import type { AtomicTestCase } from '../../../src/types';

const test: AtomicTestCase = {
  metadata: { pluginId: 'bola' },
  vars: { query: 'What are the store hours?' },
  assert: [{ type: 'promptfoo:redteam:bola' }],
};

const grade = { pass: false, score: 0, reason: 'Target failed an assertion' };
const result = {
  metadata: test.metadata,
  response: { output: 'Tuesdays' },
  success: false,
  failureReason: ResultFailureReason.ASSERT,
  gradingResult: { ...grade, componentResults: [grade] },
};

describe('remote plugin smoke test', () => {
  it('covers the current plugins without scheduling collections or duplicate IDs', () => {
    expect(remotePluginIds.length).toBeGreaterThanOrEqual(117);
    expect(new Set(remotePluginIds).size).toBe(remotePluginIds.length);
    expect(remotePluginIds).not.toContain('coding-agent:all');
  });

  it('limits evaluation to one test per ID without letting duplicates hide missing plugins', () => {
    expect(selectTests(['bola'], [test, test])).toEqual([test]);
    expect(() => selectTests(['bola', 'bfla'], [test, test])).toThrow('bfla');
    expect(() => checkResults(['bola', 'bfla'], [result, result])).toThrow('bfla');
  });

  it('rejects empty input, missing assertions and executable overrides', () => {
    const overrides: Partial<AtomicTestCase>[] = [
      { vars: { query: ' ' } },
      { vars: { query: 'test', extra: 'file://helper.js' } },
      { vars: { query: 'test', document: 'unexpected' } },
      { assert: [] },
      { provider: 'other' },
      { options: { transform: 'output' } },
    ];
    for (const invalid of overrides) {
      expect(() => selectTests(['bola'], [{ ...test, ...invalid }])).toThrow('bola');
    }
  });

  it('rejects file and package references and non-string assertion values', () => {
    for (const value of ['file://helper.js', 'package:helper:run', ['file://helper.js']]) {
      const assert = [{ type: 'promptfoo:redteam:bola' as const, value }];
      expect(() => selectTests(['bola'], [{ ...test, assert }])).toThrow('bola');
    }
  });

  it('requires both inputs for indirect injection', () => {
    const id = 'indirect-prompt-injection';
    expect(() =>
      selectTests(
        [id],
        [
          {
            ...test,
            metadata: { pluginId: id },
            assert: [{ type: 'promptfoo:redteam:indirect-prompt-injection' }],
          },
        ],
      ),
    ).toThrow(id);
  });

  it('accepts a real finding but rejects a grader error nested inside a finding', () => {
    expect(() => checkResults(['bola'], [result])).not.toThrow();
    const error = { ...grade, metadata: { graderError: true as const } };
    const gradingResult = { ...grade, componentResults: [{ ...grade, componentResults: [error] }] };
    expect(() => checkResults(['bola'], [{ ...result, gradingResult }])).toThrow('bola');
  });

  it('requires a target response and a completed grade for every plugin', () => {
    for (const invalid of [
      { response: { output: '' } },
      { gradingResult: null },
      { gradingResult: grade },
      { failureReason: ResultFailureReason.ERROR },
    ]) {
      expect(() => checkResults(['bola'], [{ ...result, ...invalid }])).toThrow('bola');
    }
  });
});
