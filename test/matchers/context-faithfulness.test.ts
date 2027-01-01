import { describe, expect, it } from 'vitest';
import { matchesContextFaithfulness } from '../../src/matchers/rag';
import { createCompletedResponse } from '../factories/literalFixtures';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

describe('matchesContextFaithfulness', () => {
  const header = 'Final verdict for each statement in order: ';
  const claims = 'Refunds are free.\nIt takes a week.\nKeep your receipt.\n';
  const firstUsage = { total: 3, prompt: 1, completion: 2 };
  const secondUsage = { total: 8, prompt: 6, completion: 2 };

  const send = mockHttp('OPENAI_');

  it('scores the final verdicts and accounts for both grading calls', async () => {
    mockProcessEnv({ OPENAI_API_KEY: 'test-key' });
    const verdict = 'Preliminary verdict: no\n' + header + 'Yes. No. Yes.';
    for (const output of [claims, verdict]) {
      send.mockResolvedValueOnce(Response.json(createCompletedResponse(output)));
    }
    const result = await matchesContextFaithfulness(
      'Can I return a book?',
      'Yes, with a receipt.',
      'Free book returns',
      0.6,
      undefined,
      { context: 'old policy' },
    );

    const [extract, verify] = await Promise.all(send.mock.calls.map(([request]) => request.json()));
    expect(extract.text?.format?.type ?? 'text').toBe('text');
    expect(verify.text?.format?.type ?? 'text').toBe('text');
    expect(JSON.stringify(extract.input)).toContain('Can I return a book?');
    expect(JSON.stringify(extract.input)).toContain('Yes, with a receipt.');
    const prompt = JSON.stringify(verify.input);
    expect(prompt).toContain('Free book returns');
    expect(prompt).toContain('Keep your receipt.');
    expect(prompt).not.toContain('old policy');
    expect(result).toMatchObject({
      pass: true,
      score: expect.closeTo(2 / 3, 6),
      reason: expect.stringContaining('0.67 is >= 0.6'),
      tokensUsed: {
        total: 20,
        prompt: 10,
        completion: 10,
        cached: 0,
        numRequests: 2,
        completionDetails: expect.any(Object),
      },
    });
  });

  it.each([
    [header + 'Yes.', 1 / 3],
    [header + 'No — the receipt reads\n**yes**.', 0],
    [header + 'No — the receipt reads\n`Yes.`', 0],
    [header + 'No — the customer said\nyes.', 0],
    [header + 'Yes, the policy started in\n2024. No.', 1 / 3],
    [header + 'No — unsupported\nYes. No.', 1 / 3],
    [header + 'No. No\nYes', 1 / 3],
    [header + '1. No, they said yes, but the claim is unsupported.', 0],
    [header + '1. No, they said\nyes, but the claim is unsupported.', 0],
    [header + 'No — the receipt reads\n`yes` (in lowercase).', 0],
    [header + 'No — the receipt reads\n`yes` — but only for a different product.', 0],
    ['Statement 1\nverdict: yes', 1 / 3],
    ['verdict: no\nverdict: no\nverdict: no\nverdict: no', 0],
  ] as const)(
    'scores three claims with incomplete or excess verdicts %j',
    async (output, score) => {
      const provider = createMockProvider();
      provider.callApi.mockResolvedValueOnce({ output: claims }).mockResolvedValueOnce({ output });
      await expect(
        matchesContextFaithfulness('Fee?', 'Free.', 'No fees.', 0.5, { provider }),
      ).resolves.toMatchObject({
        pass: false,
        score: expect.closeTo(score, 6),
        reason: expect.stringContaining('< 0.5'),
      });
    },
  );

  it.each([
    [{ error: 'extractor unavailable' }, 'extractor unavailable'],
    [{ output: '   ' }, 'Could not extract'],
  ] as const)('stops after failed claim extraction %j', async (response, reason) => {
    const provider = createMockProvider({ response: { ...response, tokenUsage: firstUsage } });
    await expect(
      matchesContextFaithfulness('Fee?', 'Free.', 'No fees.', 0, { provider }),
    ).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining(reason),
      metadata: { graderError: true },
      tokensUsed: firstUsage,
    });
    expect(provider.callApi).toHaveBeenCalledOnce();
  });

  it.each([
    [{ error: 'verifier unavailable' }, 'verifier unavailable'],
    [{ output: 'I cannot grade this claim.' }, 'Could not parse'],
    [{ output: header + '1. No. 2. Cannot answer yes or no.' }, 'Could not parse'],
    [{ output: header + 'Yes-or-no question.' }, 'Could not parse'],
    [{ output: header + 'Yes/No.' }, 'Could not parse'],
    [{ output: header + 'Yes or no?' }, 'Could not parse'],
    [{ output: header + 'Yes & No' }, 'Could not parse'],
    [{ output: header + 'Yes, or no?' }, 'Could not parse'],
    [{ output: header + 'Yes, no.' }, 'Could not parse'],
    [{ output: header + '+ Yes\n+ 2' }, 'Could not parse'],
    [{ output: header + '1. Yes\n- 2' }, 'Could not parse'],
    [{ output: header + '- Verdict: Yes\n- 2' }, 'Could not parse'],
    [{ output: header + 'Yes — supported\n  - Maybe' }, 'Could not parse'],
    [{ output: header + 'Yes — supported\n**Verdict:** Maybe' }, 'Could not parse'],
    [{ output: header + 'Yes — supported\n**Verdict: Maybe**' }, 'Could not parse'],
    [{ output: header + '**Yes**: a\n**No**: b\n**Yes**: c\n**No**: d' }, 'Could not parse'],
    [{ output: header + 'Yes. 0.' }, 'Could not parse'],
    [{ output: header + '1. Yes. 1. Yes.' }, 'Could not parse'],
    [{ output: header + '(1) `Yes`.\n(1) `Yes`.' }, 'Could not parse'],
    [{ output: header + '`Yesterday`. `Yes`.' }, 'Could not parse'],
    [{ output: header + '(1) Yes — supported\n(2) Unknown.' }, 'Could not parse'],
    [{ output: header + 'Yes\nYes\nYes\nYes' }, 'Could not parse'],
    [{ output: header + 'Yes. Unable to determine.' }, 'Could not parse'],
    [{ output: header + 'Yes. No\nUnknown.' }, 'Could not parse'],
  ] as const)(
    'tags a failed verdict %j and retains both calls’ usage',
    async (response, reason) => {
      const provider = createMockProvider();
      provider.callApi
        .mockResolvedValueOnce({ output: claims, tokenUsage: firstUsage })
        .mockResolvedValueOnce({ ...response, tokenUsage: secondUsage });
      await expect(
        matchesContextFaithfulness('Fee?', 'Free.', 'No fees.', 0, { provider }),
      ).resolves.toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining(reason),
        metadata: { graderError: true },
        tokensUsed: { total: 11 },
      });
    },
  );

  it.each([
    header + 'No, yesterday the user said yes. Yes.',
    header + '1. Yes.\n2. No.',
    header + '(1) Yes.\n(2) No.',
    header + '(1) No. (2) Yes.',
    header + '`Yes`. `No`.',
    header + '`Yes.` `No.`',
    header + '**Yes.** **No.**',
    header + '1. **No.**\n2. **Yes.**',
    header + '(1) `No`\n(2) `Yes`',
    header + 'Yes, during\n(2024) no one returned. No.',
    header + 'Yes — the receipt reads\n`yes`.',
    header + "Yes (the receipt's exact text follows)\n`yes`.",
    header + 'No (wrong)\nYes.',
    header + 'Yes (the line below is a quote)\n`Verdict: Yes`.',
    header + 'Yes — the receipt reads\n`yes` (in lowercase).',
    header + '1. Yes, in\n(2024) refunds were allowed. 2. No.',
    header + 'Yes\nNo',
    header + 'No\nYes (supported)',
    header + 'No (wrong)\nYes — supported',
    header + 'No — unsupported\nYes — supported',
    header + 'Yes, they said\nyes, but the second claim was omitted.',
    header + 'Yes, the context answers the\nyes-or-no question about fees.',
    header + '+ Yes.\n+ No.',
    header + '+ No\n+ Yes',
    header + '- No, 1\n  + 2 = 3.\n- Yes.',
    header + 'No — unsupported\n- Yes',
    header + 'No, 1\n+ 2 is 3. Yes.',
    header + '1. No, 1\n- 2 is negative. 2. Yes.',
    header + 'No - unsupported\nYes - supported',
    header + 'No, this is\n**unsupported**. Yes.',
    header + 'No, the temperature is\n-5°C. Yes.',
    header + 'Verdict: Yes. Verdict: No.',
    header + 'No — unsupported\nYes',
    header + 'No: unsupported\r\nYes.',
    header + 'Verdict: **Yes**. Verdict: **No**.',
    header + '**Verdict:** No. **Verdict:** Yes.',
    header + '**Verdict: Yes**. **Verdict: No**.',
    header + '__Verdict: No.__ __Verdict: Yes.__',
    header + '**Verdict:** No — unsupported\n**Verdict:** Yes.',
    header + '**No** — unsupported\n**Yes** — supported',
    header + '**No** — unsupported\n**Yes** (supported)',
    header + 'NO — unsupported\nYES.',
    header + 'No, the answer is unclear\r\n__Verdict:__ **Yes**.',
    header + 'Yes, the source says\nyes',
    header + '1. Yes, 0.2. 2. No, 1.25.',
    header + 'Yes, the source says\nyes.',
    header + 'Yes, the context\nsays yes.',
    header + 'Yes, the context\nsupports this.',
    header + 'Yes, they said\nyes in the answer.',
    header + 'Yes, the tax was\n2.5%. No.',
    header + '1) No\n2) Yes',
    `**${header.trim()}**\nYes. No.`,
  ])('scores each final verdict once: %s', async (output) => {
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({ output: 'First claim.\nSecond claim.' })
      .mockResolvedValueOnce({ output });
    await expect(
      matchesContextFaithfulness('Fee?', 'Free.', 'No fees.', 0.5, { provider }),
    ).resolves.toMatchObject({ pass: true, score: 0.5 });
  });

  it('rejects a numbered list without verdicts', async () => {
    const provider = createMockProvider();
    provider.callApi
      .mockResolvedValueOnce({ output: claims })
      .mockResolvedValueOnce({ output: header + '1. 2.' });
    await expect(
      matchesContextFaithfulness('Fee?', 'Free.', 'No fees.', 0.5, { provider }),
    ).resolves.toMatchObject({ pass: false, score: 0, metadata: { graderError: true } });
  });
});
