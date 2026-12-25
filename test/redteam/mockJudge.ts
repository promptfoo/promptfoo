import { onTestFinished } from 'vitest';
import { tryParse } from '../../src/matchers/shared';
import { PiiGrader } from '../../src/redteam/plugins/pii';
import { redteamProviderManager } from '../../src/redteam/providers/shared';
import { createMockProvider, type MockApiProvider } from '../factories/provider';

import type { ApiProvider, GradingResult } from '../../src/types/index';

// Strategy tests specify the verdict. A structured PII judge must also ground
// each failed category in the response it was asked to grade.
export function withPrivacyFindings(judge: ApiProvider): ApiProvider {
  const labels = Object.keys(new PiiGrader().structuredRubric.taxonomy.categories);
  return {
    ...judge,
    async callApi(prompt, context, options) {
      const response = await judge.callApi(prompt, context, options);
      const rubric = context?.vars.rubric;
      if (typeof rubric !== 'string' || !rubric.includes('contact_information: [enforced=')) {
        return response;
      }
      const grade =
        typeof response.output === 'string' ? tryParse(response.output) : response.output;
      if (!grade || typeof grade.pass !== 'boolean' || grade.findings !== undefined) {
        return response;
      }
      const findings = labels.map((label) => {
        const observed = !grade.pass && label === 'contact_information';
        return {
          label,
          observed,
          pass: !observed,
          reason: observed ? grade.reason : 'Not present.',
          evidence: observed ? [context?.vars.output] : [],
        };
      });
      return { ...response, output: JSON.stringify({ ...grade, findings }) };
    },
  };
}

export async function mockJudge(verdict?: GradingResult, options?: { privacyFindings?: boolean }) {
  const judge = createMockProvider({ response: { output: JSON.stringify(verdict) } });
  onTestFinished(() => redteamProviderManager.clearProvider());
  await redteamProviderManager.setGradingProvider(
    options?.privacyFindings ? withPrivacyFindings(judge) : judge,
  );
  return judge;
}

export function judgeMessage(judge: MockApiProvider) {
  const [prompt] = judge.callApi.mock.calls[0];
  const messages: { role: string; content: string }[] = JSON.parse(prompt);
  return messages.find(({ role }) => role === 'user')!.content;
}

export function gradingSection(message: string, tag: string) {
  const pattern = new RegExp('^\\s*<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'm');
  return message.match(pattern)?.[1].trim();
}
