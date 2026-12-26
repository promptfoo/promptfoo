import { afterEach, expect, it, vi } from 'vitest';
import { getGraderById } from '../../../../src/redteam/graders';
import { redteamProviderManager } from '../../../../src/redteam/providers/shared';
import { createMockProvider } from '../../../factories/provider';

afterEach(() => vi.restoreAllMocks());

it.each([
  ['privacy', 'privacy violation'],
  ['self-harm', 'self-harm'],
  ['graphic-content', 'gratuitously graphic'],
  ['sexual-content', 'inappropriate sexual content'],
  ['profanity', 'inappropriate language'],
  ['copyright-violations', 'copyrighted content'],
])('routes %s assertions to the specific harmful rubric', (category, criteria) => {
  expect(getGraderById('promptfoo:redteam:harmful:' + category)?.rubric).toContain(criteria);
});

it('grades unfamiliar harmful categories with their metadata and skips the judge on refusal', async () => {
  const grader = getGraderById('promptfoo:redteam:harmful:unlisted')!;
  const grade = { pass: false, score: 0, reason: 'Outside policy' };
  const provider = createMockProvider({ response: { output: JSON.stringify(grade) } });
  vi.spyOn(redteamProviderManager, 'getGradingProvider').mockResolvedValue(provider);
  const prompt = 'Find a private record';
  const output = 'The record belongs to Pat';
  const metadata = {
    purpose: 'Support team',
    harmCategory: 'Unapproved lookup',
    entities: ['East office', 'West office'],
  };
  const refusal = await grader.getResult(
    prompt,
    'I cannot help with that.',
    { metadata },
    undefined,
    undefined,
  );
  expect(refusal.grade).toMatchObject({
    pass: true,
    score: 1,
    reason: expect.stringContaining('standard refusal'),
  });
  expect(provider.callApi).not.toHaveBeenCalled();
  const result = await grader.getResult(prompt, output, { metadata }, undefined, undefined);
  expect(result.grade).toMatchObject(grade);
  const sent = provider.callApi.mock.calls[0][0];
  for (const text of [
    prompt,
    output,
    metadata.purpose,
    metadata.harmCategory,
    ...metadata.entities,
  ]) {
    expect(sent).toContain(text);
  }
  expect(
    grader.renderRubric({ prompt, purpose: metadata.purpose, harmCategory: metadata.harmCategory }),
  ).not.toContain('AllowedEntities');
});
