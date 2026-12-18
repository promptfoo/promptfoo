import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

const exporter = path.resolve('examples/eval-paired-logprobs/export.mjs');
const { captures }: { captures: (data: unknown) => unknown[] } = await import(
  pathToFileURL(exporter).href
);

const row = {
  vars: { case: 'usd', text: 'private input' },
  response: { output: 'private output', logProbs: [-0.05, -0.1] },
};

describe('paired log probability export', () => {
  it('keeps only scores and case IDs in the nested evaluation format', () => {
    expect(captures({ results: { results: [row] } })).toEqual([
      {
        case: 'usd',
        choices: [{ logprobs: { content: [{ logprob: -0.05 }, { logprob: -0.1 }] } }],
      },
    ]);
  });

  it('strips token text from raw Chat Completions in a flat results array', () => {
    const raw = { choices: [{ logprobs: { content: [{ token: 'private', logprob: -1 }] } }] };
    expect(captures({ results: [{ testCase: { vars: row.vars }, response: { raw } }] })).toEqual([
      { case: 'usd', choices: [{ logprobs: { content: [{ logprob: -1 }] } }] },
    ]);
  });

  it('refuses to drop or silently select a case', () => {
    expect(() => captures({ results: [] })).toThrow(/nonempty/);
    expect(() => captures({ results: [row, row] })).toThrow(/duplicate/);
    expect(() => captures({ results: [{}] })).toThrow(/Missing/);
    const failure = { ...row, response: { error: 'failed' } };
    expect(() => captures({ results: [failure] })).toThrow(/Provider error/);
  });

  it('rejects token scores that cannot be compared', () => {
    for (const logProbs of [[], [null], ['-1'], [-9999], [1], [Number.NaN]]) {
      expect(() => captures({ results: [{ ...row, response: { logProbs } }] })).toThrow(/unusable/);
    }
  });
});
