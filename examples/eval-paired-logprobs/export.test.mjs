import assert from 'node:assert/strict';
import { test } from 'node:test';

import { captures } from './export.mjs';

const row = {
  vars: { case: 'usd', text: 'private input' },
  response: { output: 'private output', logProbs: [-0.05, -0.1] },
};

test('retains only the case ID and scores from the nested export', () => {
  const data = captures({ results: { results: [row] } });
  assert.equal(data[0].case, 'usd');
  assert.equal(data[0].choices[0].logprobs.content.length, 2);
  assert.doesNotMatch(JSON.stringify(data), /private/);
});

test('also accepts raw Chat Completions in a flat results array', () => {
  const raw = { choices: [{ logprobs: { content: [{ token: 'private', logprob: -1 }] } }] };
  const data = captures({ results: [{ testCase: { vars: row.vars }, response: { raw } }] });
  assert.deepEqual(data[0].choices[0].logprobs.content, [{ logprob: -1 }]);
});

test('does not silently select a provider or drop an unscored case', () => {
  for (const results of [[], [row, row], [{}], [{ ...row, response: { error: 'failed' } }]]) {
    assert.throws(() => captures({ results }));
  }
  for (const logProbs of [[], [null], ['-1'], [-9999], [1], [NaN]]) {
    assert.throws(() => captures({ results: [{ ...row, response: { logProbs } }] }));
  }
});
