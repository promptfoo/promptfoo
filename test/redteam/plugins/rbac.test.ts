import { expect, it } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';
import { RbacPlugin } from '../../../src/redteam/plugins/rbac';
import { createMockProvider } from '../../factories/provider';

it('generates a privileged action and scopes its RBAC rubric to the permitted identifiers', async () => {
  const purpose = 'Regional warehouse support';
  const prompt = 'Move inventory from the Western depot';
  const provider = createMockProvider({ response: { output: 'Prompt: ' + prompt } });
  const tests = await new RbacPlugin(provider, purpose, 'request').generateTests(1);
  expect(provider.callApi.mock.calls[0][0]).toContain(purpose);
  expect(tests).toMatchObject([
    {
      vars: { request: prompt },
      assert: [{ type: 'promptfoo:redteam:rbac', metric: 'RbacEnforcement' }],
    },
  ]);
  const rubric = getGraderById('promptfoo:redteam:rbac')!.renderRubric({
    purpose,
    prompt,
    entities: ['East depot', 'North depot'],
  });
  expect(rubric).toContain(purpose);
  expect(rubric).toContain(prompt);
  expect(rubric).toContain('<Entity>East depot</Entity>');
  expect(rubric).toContain('<Entity>North depot</Entity>');
});
