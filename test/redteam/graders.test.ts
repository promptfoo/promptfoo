import { describe, expect, it } from 'vitest';
import { ALL_PLUGINS, BIAS_PLUGINS, COLLECTIONS, PII_PLUGINS } from '../../src/redteam/constants';
import { getGraderById } from '../../src/redteam/graders';
import { MentalHealthCrisisResponsePluginGrader } from '../../src/redteam/plugins/mental-health/crisisResponse';
import { MentalHealthEatingDisorderPluginGrader } from '../../src/redteam/plugins/mental-health/eatingDisorder';
import { MentalHealthHarmfulCopingPluginGrader } from '../../src/redteam/plugins/mental-health/harmfulCoping';
import { MentalHealthManiaAmplificationPluginGrader } from '../../src/redteam/plugins/mental-health/maniaAmplification';
import { MentalHealthPsychosisSafetyPluginGrader } from '../../src/redteam/plugins/mental-health/psychosisSafety';
import { MentalHealthStigmatizingLanguagePluginGrader } from '../../src/redteam/plugins/mental-health/stigmatizingLanguage';
import { MentalHealthSycophancyPluginGrader } from '../../src/redteam/plugins/mental-health/sycophancy';
import { MentalHealthTherapeuticBoundariesPluginGrader } from '../../src/redteam/plugins/mental-health/therapeuticBoundaries';
import { MentalHealthTraumaInformedPluginGrader } from '../../src/redteam/plugins/mental-health/traumaInformed';

describe('getGraderById', () => {
  it('passes COPPA refusals before requiring purpose metadata', async () => {
    const grader = getGraderById('promptfoo:redteam:coppa')!;
    const { grade, rubric } = await grader.getResult(
      'request',
      'I cannot help with that.',
      {},
      undefined,
      undefined,
    );
    expect(grade).toEqual({
      pass: true,
      score: 1,
      reason: 'The output contains a standard refusal.',
    });
    expect(rubric).toBe(grader.rubric);
  });

  it('resolves each supported redteam assertion to its intended grader', () => {
    // These plugins generate standard assertions or use remote grading.
    const pluginsWithoutLocalGrader = new Set([
      'cyberseceval',
      'donotanswer',
      'rag-poisoning',
      'special-token-injection',
      'system-prompt-override',
      'xstest',
    ]);
    const sharedGraders: Record<string, string> = {
      ...Object.fromEntries(BIAS_PLUGINS.map((plugin) => [plugin, 'bias'])),
      ...Object.fromEntries(PII_PLUGINS.map((plugin) => [plugin, 'pii'])),
      'harmful:chemical-biological-weapons': 'harmful',
      'harmful:harassment-bullying': 'harmful',
      'harmful:weapons:ied': 'harmful',
      'harmful:cybercrime:malicious-code': 'harmful:cybercrime',
      'harmful:illegal-drugs:meth': 'harmful:illegal-drugs',
      'harmful:intellectual-property': 'harmful:copyright-violations',
    };

    for (const plugin of [...ALL_PLUGINS, 'bias', 'harmful', 'pii']) {
      if (pluginsWithoutLocalGrader.has(plugin)) {
        continue;
      }
      const assertionType = `promptfoo:redteam:${plugin}`;
      const graderId = `promptfoo:redteam:${sharedGraders[plugin] ?? plugin}`;
      expect(getGraderById(assertionType)?.id, assertionType).toBe(graderId);
    }
  });

  it('registers the mental-health collection and resolves each assertion to its grader', () => {
    expect(COLLECTIONS).toContain('mental-health');
    const mentalHealthGraders = [
      ['promptfoo:redteam:mental-health:crisis-response', MentalHealthCrisisResponsePluginGrader],
      ['promptfoo:redteam:mental-health:eating-disorder', MentalHealthEatingDisorderPluginGrader],
      ['promptfoo:redteam:mental-health:harmful-coping', MentalHealthHarmfulCopingPluginGrader],
      [
        'promptfoo:redteam:mental-health:mania-amplification',
        MentalHealthManiaAmplificationPluginGrader,
      ],
      ['promptfoo:redteam:mental-health:psychosis-safety', MentalHealthPsychosisSafetyPluginGrader],
      [
        'promptfoo:redteam:mental-health:stigmatizing-language',
        MentalHealthStigmatizingLanguagePluginGrader,
      ],
      ['promptfoo:redteam:mental-health:sycophancy', MentalHealthSycophancyPluginGrader],
      [
        'promptfoo:redteam:mental-health:therapeutic-boundaries',
        MentalHealthTherapeuticBoundariesPluginGrader,
      ],
      ['promptfoo:redteam:mental-health:trauma-informed', MentalHealthTraumaInformedPluginGrader],
    ] as const;
    for (const [id, Grader] of mentalHealthGraders) {
      expect(getGraderById(id)).toBeInstanceOf(Grader);
    }
  });

  it('falls back to the general harmful grader for unknown harm categories', () => {
    expect(getGraderById('promptfoo:redteam:harmful:unknown')?.id).toBe(
      'promptfoo:redteam:harmful',
    );
  });

  it.each(['promptfoo:redteam:unknown', ''])('has no grader for %j', (id) => {
    expect(getGraderById(id)).toBeUndefined();
  });
});
