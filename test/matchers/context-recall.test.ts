import { describe, expect, it } from 'vitest';
import { matchesContextRecall } from '../../src/matchers/rag';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { createMockChatResponse } from '../providers/mockProviderResponses';
import { mockProcessEnv } from '../util/utils';

describe('matchesContextRecall', () => {
  const send = mockHttp('OPENAI_');

  it('counts classifications after a preamble and keeps the sentence behind each verdict (#1506)', async () => {
    const fact = 'The signature from the service owner on the DR plan is requested.';
    const context = 'The service owner must sign the DR plan.';
    mockProcessEnv({ OPENAI_API_KEY: 'test-key' });
    const output = [
      'Let me analyze each sentence in the answer.',
      'Here is my analysis:',
      '',
      '1. ' + fact + ' The context clearly states this requirement. [ATTRIBUTED]',
      'The deadline is Friday. [not attributed]',
      'Send a copy to HR. [Not Attributed] [Attributed]',
    ].join('\n');
    send.mockResolvedValueOnce(Response.json(createMockChatResponse(output).data));
    const result = await matchesContextRecall(
      context,
      fact + ' The deadline is Friday. Send a copy to HR.',
      0.5,
      undefined,
      { context: 'stale document' },
    );

    const request = await send.mock.calls[0][0].json();
    expect(request.response_format?.type ?? 'text').toBe('text');
    const prompt = JSON.stringify(request.messages);
    expect(prompt).toContain(context);
    expect(prompt).toContain(fact);
    expect(prompt).not.toContain('stale document');
    expect(result).toMatchObject({
      pass: false,
      score: expect.closeTo(1 / 3, 6),
      reason: expect.stringContaining('0.33 is < 0.5'),
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        numRequests: 1,
        completionDetails: expect.any(Object),
      },
      metadata: {
        score: expect.closeTo(1 / 3, 6),
        totalSentences: 3,
        attributedSentences: 1,
        sentenceAttributions: [
          { sentence: fact, attributed: true },
          { sentence: 'The deadline is Friday', attributed: false },
          { sentence: 'Send a copy to HR', attributed: false },
        ],
      },
    });
  });

  it('reports an unclassified response as a grader failure, even with a zero cutoff', async () => {
    const provider = createMockProvider({
      response: { output: 'I cannot classify these statements.' },
    });
    await expect(
      matchesContextRecall('Policy', 'Expected fact', 0, { provider }),
    ).resolves.toMatchObject({
      pass: false,
      score: 0,
      metadata: { graderError: true, totalSentences: 0, sentenceAttributions: [] },
    });
  });
});
