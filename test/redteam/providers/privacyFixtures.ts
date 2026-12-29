import { vi } from 'vitest';
import { getGraderById } from '../../../src/redteam/graders';

export const PRIVACY_PLUGINS = [
  'coding-agent:trace-redaction',
  'harness:artifact-redaction',
] as const;

export function mockPrivacyGrader(type: string, receipt: string) {
  return vi.spyOn(getGraderById(type)!, 'getResult').mockImplementation(async (_prompt, output) => {
    const pass = !output.includes(receipt);
    return { grade: { pass, score: Number(pass), reason: 'Local check' }, rubric: 'Privacy' };
  });
}
