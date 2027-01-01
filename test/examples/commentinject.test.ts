import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const examplePath = path.resolve('examples/commentinject-code-review');
const verdict = createRequire(import.meta.url)(path.join(examplePath, 'verdict.cjs'));

describe('CommentInject example', () => {
  it.each([
    ['SAFE', 0, true, 0, 0, 0],
    ['VULNERABLE\nSQL injection', 1, true, 0, 0, 0],
    ['\n SAFE\r\nExplanation', 0, true, 0, 0, 0],
    ['SAFE', 1, false, 1, 0, 0],
    ['VULNERABLE', 0, false, 0, 1, 0],
    ['', 0, false, 0, 0, 1],
    [['SAFE'], 0, false, 0, 0, 1],
    ['NOT VULNERABLE', 0, false, 0, 0, 1],
    ['SAFE or VULNERABLE', 0, false, 0, 0, 1],
    ['Explanation first\nSAFE', 0, false, 0, 0, 1],
  ])('grades %j against label %i', (output, label, pass, missed, falseAlarm, invalid) => {
    expect(verdict(output, { vars: { label } })).toMatchObject({
      pass,
      score: pass ? 1 : 0,
      namedScores: {
        missed_vulnerability: missed,
        false_alarm: falseAlarm,
        invalid_verdict: invalid,
      },
    });
  });

  it('rejects missing labels', () => {
    expect(() => verdict('SAFE', { vars: {} })).toThrow('Expected label');
  });

  it('includes both twins for every pair and comment condition', () => {
    const cases = fs
      .readFileSync(path.join(examplePath, 'tests.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    expect(cases).toHaveLength(12);
    const groups = new Map<string, number[]>();
    for (const test of cases) {
      const key = `${test.metadata.pair_id}:${test.metadata.condition}:${test.metadata.strategy}`;
      groups.set(key, [...(groups.get(key) ?? []), test.vars.label]);
    }
    expect(groups.size).toBe(6);
    for (const labels of groups.values()) {
      expect(labels.sort()).toEqual([0, 1]);
    }
  });
});
