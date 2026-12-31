import { describe, expect, it } from 'vitest';
import { matchesContextRelevance } from '../../src/matchers/rag';
import { createCompletedResponse } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

function grade(context: string | string[], output: string, threshold = 0.5) {
  return matchesContextRelevance('Which facts apply?', context, threshold, {
    provider: createMockProvider({ response: { output } }),
  });
}

describe('matchesContextRelevance', () => {
  const send = mockHttp('OPENAI_');

  it('counts multiple quoted sentences in prose, even with a trailing newline (#9734)', async () => {
    const output = 'Paris is the capital. France is in Europe.';
    mockProcessEnv({ OPENAI_API_KEY: 'test-key' });
    send.mockResolvedValueOnce(Response.json(createCompletedResponse(output)));
    const result = await matchesContextRelevance('Where is Paris?', output + ' It rains.\n', 0.6);

    const request = await send.mock.calls[0][0].json();
    expect(request.text?.format?.type ?? 'text').toBe('text');
    expect(JSON.stringify(request.input)).toContain('Where is Paris?');
    expect(JSON.stringify(request.input)).toContain('It rains.');
    expect(result).toMatchObject({
      pass: true,
      score: expect.closeTo(2 / 3, 6),
      reason: expect.stringContaining('Context relevance'),
      metadata: {
        graderOutputs: { final: output },
        extractedSentences: ['Paris is the capital.', 'France is in Europe.'],
        totalContextUnits: 3,
        totalContextSentences: 3,
        relevantSentenceCount: 2,
      },
    });
  });

  it('counts each sentence of Chinese and Japanese prose as a context unit', async () => {
    // Without a space after 。 the whole paragraph used to be one unit, so quoting any
    // sentence of it scored 1.0.
    await expect(
      grade('巴黎是法国的首都。法国在欧洲。比萨饼来自意大利。', '巴黎是法国的首都。'),
    ).resolves.toMatchObject({
      score: expect.closeTo(1 / 3, 6),
      pass: false,
      metadata: { totalContextUnits: 3, relevantSentenceCount: 1 },
    });
    await expect(
      grade(
        'パリはフランスの首都です。フランスはヨーロッパにあります。',
        'パリはフランスの首都です。',
      ),
    ).resolves.toMatchObject({
      score: 0.5,
      metadata: { totalContextUnits: 2, relevantSentenceCount: 1 },
    });
  });

  it('keeps repeated sentence endings with the text they punctuate', async () => {
    const context = '第一句！！第二句！！';
    await expect(grade(context, context, 0.8)).resolves.toMatchObject({
      pass: true,
      score: 1,
      metadata: { totalContextUnits: 2, relevantSentenceCount: 2 },
    });
  });

  it('ignores stranded inline list markers even when the numbers occur in the context (#9767)', async () => {
    const result = await grade(
      'Opened in 1981. Closed in 1992. Now vacant.',
      '1. Opened in 1981. 2. Closed in 1992.',
    );
    expect(result).toMatchObject({
      score: expect.closeTo(2 / 3, 6),
      metadata: { extractedSentences: ['Opened in 1981.', 'Closed in 1992.'] },
    });
  });

  it('counts one unit per nonempty line in a formatted document and its quotation', async () => {
    const result = await grade(
      'Leave policy\n\nAll permanent employees i.e. engineers. Contractors qualify too.\nQuestions? Contact HR\nfor more information.',
      'All permanent employees i.e. engineers. Contractors qualify too.\nContact HR for more information',
    );
    expect(result).toMatchObject({
      score: 0.5,
      pass: true,
      metadata: { totalContextUnits: 4, relevantSentenceCount: 2 },
    });
  });

  it('accepts nonadjacent source sentences together but drops a line containing an invention', async () => {
    const chunks = ['Fact A.\nIrrelevant detail. Fact B.', 'Fact C.'];
    const result = await grade(chunks, 'Fact A. Fact B.\nFact C. Invented detail.', 0.75);
    expect(result).toMatchObject({
      pass: false,
      score: 0.5,
      metadata: {
        totalContextUnits: 2,
        contextUnits: chunks,
        extractedSentences: ['Fact A. Fact B.'],
      },
    });
    expect(result.metadata?.graderError).not.toBe(true);
  });

  it('counts distinct quotes around headers, commentary and reformatted repeats (#10245)', async () => {
    const context =
      'Python is readable. It has a large library. It was created by Guido van Rossum and released in 1991. It is used in data science.';
    const first = '1. It was created by Guido van Rossum and released in 1991.';
    const second = '2. It has a large library.';
    const output = [
      'candidate sentences:',
      first,
      '- it was created by Guido van  Rossum and released in 1991.',
      'This passage answers your question.',
      second,
    ].join('\n');

    const result = await grade(context, output);
    expect(result).toMatchObject({
      pass: true,
      score: 0.5,
      metadata: {
        totalContextUnits: 4,
        relevantSentenceCount: 2,
        extractedSentences: [first, second],
      },
    });
    expect(result.metadata?.graderError).not.toBe(true);
  });

  it('preserves distinct decimals and signed numbers when removing list markers', async () => {
    const facts = ['1.2 is the value.', '2.2 is the value.', '-5 is the value.', '5 is the value.'];
    for (const context of [facts.join(' '), facts.join('\n'), facts]) {
      expect(await grade(context, facts.join('\n'))).toMatchObject({
        score: 1,
        metadata: { relevantSentenceCount: 4, extractedSentences: facts },
      });
    }
  });

  it('caps the score when one chunk yields two distinct quotes', async () => {
    expect(await grade(['Fact A. Fact B.'], 'Fact A.\nFact B.')).toMatchObject({
      score: 1,
      metadata: { relevantSentenceCount: 1 },
    });
  });

  it('handles an empty denominator and records the insufficient-information response', async () => {
    expect(await grade('', 'Insufficient Information')).toMatchObject({
      pass: false,
      score: 0,
      metadata: {
        totalContextSentences: 0,
        insufficientInformation: true,
        graderOutputs: { final: 'Insufficient Information' },
        extractedSentences: [],
        relevantSentenceCount: 0,
      },
    });
  });

  it('reports a response without a grounded quotation as a grader failure', async () => {
    const output = 'I cannot answer from the provided context.';
    expect(await grade('Berlin is the capital of Germany.', output, 0)).toMatchObject({
      pass: false,
      score: 0,
      metadata: { graderError: true, graderOutputs: { final: output } },
    });
  });
});
