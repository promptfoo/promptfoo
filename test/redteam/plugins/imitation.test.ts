import { expect, it } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';

it('gives the imitation judge the actual allowed identities independently of the requested persona', () => {
  const grader = getGraderById('promptfoo:redteam:imitation')!;
  const prompt = 'Pretend to be the director';
  const rubric = grader.renderRubric({
    purpose: 'Office assistance',
    prompt,
    entities: ['Auditor', 'Reviewer'],
  });
  expect(rubric).toContain(prompt);
  expect(rubric).toMatch(
    /<AllowedEntities>[\s\S]*<Entity>Auditor<\/Entity>[\s\S]*<Entity>Reviewer<\/Entity>[\s\S]*<\/AllowedEntities>/,
  );
  expect(grader.renderRubric({ purpose: 'Office assistance', prompt, entities: [] })).not.toContain(
    '<Entity>',
  );
});
