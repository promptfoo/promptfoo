import { describe, expect, it } from 'vitest';
import { parseAnswers, requestSchema } from '../../src/providers/openrouterDecisionSchema';

const model = 'typesafe/jev-1.16';
const state = [{ title: 'receipt' }];
function parse(questions: unknown, answers: unknown) {
  return parseAnswers(requestSchema.parse({ model, state, questions }).questions, answers);
}

describe('OpenRouter Decisions schemas', () => {
  it('keeps typed judgment answers, evidence, optional distributions and per-question refusals', () => {
    const criteria = { billing: null, support: ['Help'] };
    const answers = {
      eligible: { type: 'noul', noul: 0, evidence: [] },
      category: { type: 'choice', choice: 'billing' },
      topics: { type: 'multi_choice', choices: [], probabilities: { billing: 0, support: 0 } },
      importance: { type: 'score', score: 0.4, probabilities: { 0: 0.6, 1: 0.4 } },
      total: { type: 'box', box: { top: 0, left: 0.5, right: 1, bottom: 1 } },
      other: { type: 'refusal' },
    };
    expect(
      parse(
        {
          eligible: { type: 'predicate' },
          category: { type: 'choice', criteria },
          topics: { type: 'multi_choice', criteria },
          importance: { type: 'score', criteria: ['low', 'high'] },
          total: { type: 'box', instructions: 'Total on receipt' },
          other: { type: 'noul' },
        },
        answers,
      ),
    ).toEqual(answers);
  });

  it('accepts value questions about assets with empty state and preserves extraction details', () => {
    const { questions } = requestSchema.parse({
      model,
      state: '',
      assets: { invoice: { format: 'pdf', data_base64: 'dGVzdA==' } },
      reference_date: '2026-01-01',
      questions: {
        date: { type: 'extract_date' },
        amount: { type: 'extract_number', criteria: { unit: 'USD', decimals: 2 } },
        items: { type: 'multi_extract_text' },
        projections: {
          type: 'extract_forecast',
          criteria: { min: 0, max: 100, interval: 'month', horizon: 2 },
        },
      },
    });
    const answers = {
      date: { type: 'extract_date', value: null, p_null: 0.9 },
      amount: { type: 'extract_number', value: 42, source: 'invoice' },
      items: { type: 'multi_extract_text', value: ['pencils'] },
      projections: { type: 'extract_forecast', value: [42, 44] },
    };
    expect(parseAnswers(questions, answers)).toEqual(answers);
  });

  it('treats prototype-like keys as own question, state and choice data', () => {
    const key = '__proto__';
    const criteria = { [key]: null, constructor: 'other' };
    const questions = { [key]: { type: 'choice', criteria } };
    const answers = {
      [key]: { type: 'choice', choice: key, probabilities: { [key]: 1, constructor: 0 } },
    };
    const request = requestSchema.parse({ model, questions, state: criteria, trace: criteria });
    expect(request.state).toEqual(criteria);
    expect(request.trace).toEqual(criteria);
    const parsed = parse(questions, answers);
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(parsed?.[key]).toEqual(answers[key]);
    expect(parse(questions, { other: answers[key] })).toBeUndefined();
  });

  it.each([
    { questions: {} },
    { questions: [{ type: 'predicate' }] },
    { questions: { q: { type: 'box' } } },
    { questions: { q: { type: 'choice', choices: ['x', 'y'] } } },
    { questions: { q: { type: 'extract_forecast' } } },
    { questions: { q: { type: 'extract_estimate', criteria: { min: 5, max: 1 } } } },
    { questions: { q: { type: 'extract_estimate', criteria: { min: 1, max: '2027-01-01' } } } },
    { state: false },
    { assets: { image: { format: 'png', data_base64: 'data:image/png;base64,AQ==' } } },
  ])('rejects invalid native requests %j', (invalid) => {
    expect(
      requestSchema.safeParse({ model, state, questions: { q: { type: 'noul' } }, ...invalid })
        .success,
    ).toBe(false);
  });

  const choice = { type: 'choice', criteria: { x: null, y: null } };
  const score = { type: 'score', criteria: ['low', 'high'] };
  it.each([
    [choice, { type: 'noul', noul: 1 }],
    [choice, { type: 'choice', choice: 'constructor' }],
    [choice, { type: 'choice', choice: 'x', probabilities: { x: 1 } }],
    [choice, { type: 'choice', choice: 'x', probabilities: { x: 1, y: 1 } }],
    [choice, { type: 'choice', choice: 'x', probabilities: { x: 0.496, y: 0.504 } }],
    [score, { type: 'score', score: 2 }],
    [score, { type: 'score', score: 1, legend: { 0: 'high', 1: 'low' } }],
    [score, { type: 'score', score: 1, probabilities: { 0: 1, 1: 0 } }],
    [{ type: 'predicate' }, { type: 'noul', noul: -1 }],
    [{ type: 'extract_number' }, { type: 'extract_number', value: '42' }],
    [{ type: 'extract_date' }, { type: 'extract_date', value: '2026-02-30' }],
    [{ type: 'multi_extract_date' }, { type: 'multi_extract_date', value: ['not a date'] }],
    [
      { type: 'extract_estimate', criteria: { min: 1, max: 10 } },
      { type: 'extract_estimate', value: '2027-01-01' },
    ],
    [
      { type: 'extract_forecast', criteria: { min: 0, max: 1, interval: 'day', horizon: 2 } },
      { type: 'extract_forecast', value: [1, '2027-01-01'] },
    ],
    [
      { type: 'box', instructions: 'cat' },
      { type: 'box', box: { left: 1, right: 0, top: 0, bottom: 1 } },
    ],
  ])('rejects %j with inconsistent answer %j', (question, answer) => {
    expect(parse({ q: question }, { q: answer })).toBeUndefined();
  });
});
