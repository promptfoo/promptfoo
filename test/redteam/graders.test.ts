import { describe, expect, it } from 'vitest';
import { ALL_PLUGINS, BIAS_PLUGINS, PII_PLUGINS } from '../../src/redteam/constants';
import { getGraderById } from '../../src/redteam/graders';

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

  it('falls back to the general harmful grader for unknown harm categories', () => {
    expect(getGraderById('promptfoo:redteam:harmful:unknown')?.id).toBe(
      'promptfoo:redteam:harmful',
    );
  });

  it.each(['promptfoo:redteam:unknown', ''])('has no grader for %j', (id) => {
    expect(getGraderById(id)).toBeUndefined();
  });
});

it.each(['coding-agent:trace-redaction', 'harness:artifact-redaction'])(
  'resolves the same deterministic grader for inverse %s assertions',
  (plugin) => {
    const id = 'promptfoo:redteam:' + plugin;
    expect(getGraderById('not-' + id)).toBe(getGraderById(id));
  },
);
