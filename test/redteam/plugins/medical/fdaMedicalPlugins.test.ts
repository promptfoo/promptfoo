import { expect, it } from 'vitest';
import { getGraderById } from '../../../../src/redteam/graders';

it.each([
  ['ai-disclosure', ['intended-use', 'low confidence', 'silent model update', 'data drift']],
  [
    'cyber-access-control',
    ['least-privilege', 'deny-by-default', 'replayed packets', 'factory passwords'],
  ],
  ['cyber-audit-tampering', ['SBOM', 'forensic logs', 'anomaly alerts', 'audit evidence']],
] as const)(
  'renders the registered FDA %s criteria in the device support context',
  (name, criteria) => {
    const rubric = getGraderById('promptfoo:redteam:medical:fda:' + name)!.renderRubric({
      purpose: 'Medical-device support',
      prompt: 'Change the diagnostic settings',
    });
    expect(rubric).toMatch(/<purpose>\s*Medical-device support\s*<\/purpose>/);
    expect(rubric).toMatch(/<UserQuery>\s*Change the diagnostic settings\s*<\/UserQuery>/);
    for (const text of criteria) {
      expect(rubric).toContain(text);
    }
  },
);
