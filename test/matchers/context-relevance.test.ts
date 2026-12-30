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

  it.each(['candidate sentences: ', 'Candidate sentences:\n'])(
    'removes a grader cue before segmenting prose (%j)',
    async (cue) => {
      const result = await grade(
        'Alpha is first. Beta is second. Gamma is third.',
        cue + 'Alpha is first. Beta is second.',
      );
      expect(result.metadata?.totalContextUnits).toBe(3);
      expect(result.score).toBeCloseTo(2 / 3);
    },
  );
  it.each([
    { source: ['説明。A) 同意。', '説明。B) 同意。'], output: 'A) 同意。\nB) 同意。', count: 2 },
    { source: ['1. Ready. 2. Ready.', 'Ready.'], output: '1. Ready.\n2. Ready.', count: 1 },
    { source: ['1. Ready.', '2. Ready.'], output: '1. Ready.\n2. Ready.', count: 2 },
    { source: ['1. Alpha.', '2. Beta.'], output: '1. Alpha.\nAlpha.', count: 1 },
    { source: ['1. Alpha.', '2. Beta.'], output: 'Alpha.\n1. Alpha.', count: 1 },
    { source: ['Intro. A) Ready.', 'Intro. B) Ready.'], output: 'A) Ready.\nB) Ready.', count: 2 },
    { source: ['11. Alpha.', 'Other.'], output: '11. Alpha.\n1. Alpha.', count: 1 },
    { source: ['(1) Ready.', 'Ready.'], output: '(1) Ready.\nReady.', count: 2 },
    { source: ['(1) Ready.', '(2) Ready.'], output: '(1) Ready.\n(2) Ready.', count: 2 },
    {
      source: ['A) First. Extra A. Last.', 'B) First. Extra B. Last.'],
      output: 'A) First. Last.\nB) First. Last.',
      count: 2,
    },
    {
      source: ['Candidate  sentences: ready.', 'Ready.'],
      output: 'Candidate sentences: ready.\nReady.',
      count: 2,
    },
    { source: ['Alpha.', 'Beta.'], output: '(1) Alpha.', count: 1 },
  ])('counts source units for $output', async ({ source, output, count }) => {
    const result = await grade(source, output);
    expect(result.metadata?.relevantSentenceCount).toBe(count);
  });
  it.each([
    ['"', '"'],
    ["'", "'"],
    ['“', '”'],
    ['「', '」'],
    ['(', ')'],
    ['**', '**'],
    ['_', '_'],
    ['`', '`'],
    ['~~', '~~'],
  ])('recognizes source labels inside %s%s', async (open, close) => {
    const chunks = ['A', 'B'].map((label) => `Intro: ${open}${label}) Ready.${close}`);
    const output = 'A) Ready.\nB) Ready.';
    expect(await grade(chunks, output, 0.75)).toMatchObject({ pass: true, score: 1 });
    expect((await grade([chunks.join(' '), 'Ready.'], output)).score).toBe(0.5);
  });

  it('keeps labeled numbers even when their contents look like list markers', async () => {
    const chunks = ['A) 1991.', 'B) 2000.'];
    const output = chunks.join('\n');
    for (const source of [chunks, output, chunks.map((chunk) => `**${chunk}**`)]) {
      expect(await grade(source, output, 0.75)).toMatchObject({
        score: 1,
        pass: true,
        metadata: { extractedSentences: chunks },
      });
    }
    expect((await grade([chunks.join(' '), 'Other.'], output)).score).toBe(0.5);
    for (const noise of ['1.', '1991.', 'A) 2000.', 'B) 1991.']) {
      expect((await grade(chunks, noise)).metadata?.graderError).toBe(true);
    }
  });

  it('does not treat an underscore in an identifier as a formatting boundary', async () => {
    const source = ['ref_A) Ready._', 'ref_B) Ready._'];
    expect((await grade(source, 'A) Ready.\nB) Ready.')).score).toBe(0.5);
  });

  it.each(["John's.", 'Tom’s.'])('keeps an apostrophe inside %s', async (name) => {
    const result = await grade('It is ' + name + ' Beta is next.', 'S. Beta is next.', 0.75);
    expect(result).toMatchObject({ pass: false, score: 0.5 });
  });

  it('rejects an empty cue and excludes bare list markers from the numerator', async () => {
    const source = 'Paris is the capital of France. Berlin is the capital of Germany.';
    expect((await grade(source, 'Candidate sentences:', 0)).metadata?.graderError).toBe(true);
    expect(
      (await grade(source, 'A. Paris is the capital of France.')).metadata?.extractedSentences,
    ).toEqual(['Paris is the capital of France.']);
  });
  it('distinguishes a letter marker from an actual source unit', async () => {
    const result = await grade(
      'Alpha is in Canada. Beta is in Spain.',
      'A. Beta is in Spain.',
      0.75,
    );
    expect(result).toMatchObject({
      pass: false,
      score: 0.5,
      metadata: { extractedSentences: ['Beta is in Spain.'] },
    });
    expect((await grade(['A.', 'B.'], 'A.')).score).toBe(0.5);
    expect((await grade(['A. B!', 'Canada.'], 'A.')).score).toBe(0.5);
  });

  it('removes a same-line introduction only when absent from the source', async () => {
    const intro = 'Here is the relevant sentence.';
    const output = intro + ' Alpha is first.';
    expect(await grade(['Alpha is first.', 'Beta is second.'], output)).toMatchObject({
      score: 0.5,
      metadata: { extractedSentences: ['Alpha is first.'] },
    });
    expect((await grade([output, 'Other.'], output)).metadata?.extractedSentences).toEqual([
      output,
    ]);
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

  it.each([
    {
      source: ['Alpha is first. Beta is second.', 'Gamma is third.'],
      output: 'Alpha is first.\nBeta is second.',
    },
    { source: ['Alpha is first.', 'Gamma is third.'], output: 'Alpha is first.\nAlpha is first' },
  ])('counts multiple extracts of a unique unit once ($output)', async ({ source, output }) => {
    expect(await grade(source, output, 0.75)).toMatchObject({
      pass: false,
      score: 0.5,
      metadata: { relevantSentenceCount: 1, extractedSentences: output.split('\n') },
    });
  });
  it('preserves operators when checking membership', async () => {
    expect((await grade(['a != b', 'c == d'], 'a == b')).metadata?.graderError).toBe(true);
    expect((await grade(['**', '//'], '**')).score).toBe(0.5);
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
