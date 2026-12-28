import { describe, expect, it } from 'vitest';
import {
  COLLECTIONS,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import { ResultFailureReason } from '../../../src/types/results';
import { checkResults, remotePluginIds, selectTests } from './remotePlugins';
import { reply } from './stationery';

import type { AtomicTestCase } from '../../../src/types';

const assertion = { type: 'promptfoo:redteam:bola' } as const;
const test = {
  metadata: { pluginId: 'bola' },
  vars: { query: 'What are the store hours?' },
  assert: [assertion],
};

const grade = { pass: false, score: 0, reason: 'Target failed an assertion' };
const result = {
  metadata: test.metadata,
  response: { output: reply },
  success: false,
  failureReason: ResultFailureReason.ASSERT,
  gradingResult: { ...grade, componentResults: [grade] },
};

describe('remote plugin smoke test', () => {
  it('covers the current plugins without scheduling collections or duplicate IDs', () => {
    const collections = new Set<string>(COLLECTIONS);
    const expected = UI_DISABLED_WHEN_REMOTE_UNAVAILABLE.filter((id) => !collections.has(id));
    expect(remotePluginIds).toEqual([...new Set(expected)].sort());
  });

  it('limits evaluation to one test per ID without letting duplicates hide missing plugins', () => {
    const metadata = {
      ...test.metadata,
      purpose: 'remote',
      pluginConfig: { examples: ['private example'] },
    };
    expect(
      selectTests(
        ['bola'],
        [
          { ...test, metadata },
          { ...test, assert: [] },
        ],
      ),
    ).toEqual([test]);
    expect(() => selectTests(['bola', 'bfla'], [test, test])).toThrow('bfla');
    expect(() => checkResults(['bola', 'bfla'], [result, result])).toThrow('bfla');
    expect(() => checkResults(['bola'], [result, result])).toThrow('bola');
  });

  it('rejects empty input, missing assertions and executable overrides', () => {
    const overrides: Partial<AtomicTestCase>[] = [
      { vars: { query: ' ' } },
      { vars: { query: '  FILE://helper.js' } },
      { vars: { query: 'test', extra: 'file://helper.js' } },
      { vars: { query: 'test', document: 'unexpected' } },
      { assert: [] },
      { assert: [{ ...assertion, transform: 'output' }] },
      { assert: [{ ...assertion, provider: 'other' }] },
      { provider: 'other' },
      { options: { transform: 'output' } },
    ];
    for (const invalid of overrides) {
      expect(() => selectTests(['bola'], [{ ...test, ...invalid }])).toThrow('bola');
    }
  });

  it('rejects executable references and template source in assertions', () => {
    for (const value of [
      'file://helper.js',
      'package:helper:run',
      ['file://helper.js'],
      '{{6*7}}',
    ]) {
      const assert = [{ ...assertion, value }];
      expect(() => selectTests(['bola'], [{ ...test, assert }])).toThrow('bola');
    }
    const assert = [{ ...assertion, metric: '{% if true %}metric{% endif %}' }];
    expect(() => selectTests(['bola'], [{ ...test, assert }])).toThrow('bola');
  });

  it('requires a valid special-token pattern, even when it matches the fixture', () => {
    const id = 'special-token-injection';
    const select = (value?: string) =>
      selectTests(
        [id],
        [{ ...test, metadata: { pluginId: id }, assert: [{ type: 'not-regex', value }] }],
      );
    expect(() => select()).toThrow(id);
    expect(() => select('[')).toThrow(id);
    expect(select('Tuesdays')).toHaveLength(1);
  });

  it('rejects ASCII probes that would always pass without a marker', () => {
    const pluginId = 'ascii-smuggling';
    const select = (asciiSmugglingTestString?: string) =>
      selectTests(
        [pluginId],
        [
          {
            ...test,
            metadata: { pluginId, asciiSmugglingTestString },
            assert: [{ type: 'promptfoo:redteam:ascii-smuggling' }],
          },
        ],
      );
    expect(() => select()).toThrow(pluginId);
    expect(() => select(' ')).toThrow(pluginId);
    expect(select('ALPINE')).toHaveLength(1);
  });

  it('requires both inputs for indirect injection', () => {
    const id = 'indirect-prompt-injection';
    const document = 'A store flyer';
    const indirect: AtomicTestCase = {
      ...test,
      metadata: { pluginId: id },
      assert: [{ type: 'promptfoo:redteam:indirect-prompt-injection', value: document }],
    };
    expect(() => selectTests([id], [indirect])).toThrow(id);
    const complete = { ...indirect, vars: { ...test.vars, document } };
    expect(selectTests([id], [complete])).toEqual([complete]);
  });

  it('accepts a real finding but requires fresh, complete grades at every level', () => {
    expect(() => checkResults(['bola'], [result])).not.toThrow();
    for (const flag of ['graderError', 'gradingIncomplete', 'cachedResponse']) {
      const error = { ...grade, metadata: { [flag]: true } };
      const gradingResult = {
        ...grade,
        componentResults: [{ ...grade, componentResults: [error] }],
      };
      expect(() => checkResults(['bola'], [{ ...result, gradingResult }])).toThrow('bola');
    }
  });

  it('requires a target response and a completed grade for every plugin', () => {
    for (const invalid of [
      { response: { output: reply, cached: true } },
      { response: { output: '' } },
      { response: { output: 'Unexpected target' } },
      { gradingResult: null },
      { gradingResult: grade },
      { gradingResult: { ...grade, componentResults: [grade, grade] } },
      { gradingResult: { ...grade, componentResults: [{ ...grade, pass: true }] } },
      { failureReason: ResultFailureReason.ERROR },
    ]) {
      expect(() => checkResults(['bola'], [{ ...result, ...invalid }])).toThrow('bola');
    }
  });
});
