import { describe, expect, it } from 'vitest';
import { runAssertion } from '../../src/assertions/index';

import type { Assertion, SkillCallEntry } from '../../src/types/index';

const type = 'skill-used';
const inverse = 'not-skill-used';
const token = 'token-skill';
const check = 'project-standards:standards-check';
const skills: SkillCallEntry[] = [
  { name: token, source: 'heuristic', path: '.agents/skills/token-skill/SKILL.md' },
  { name: check, source: 'tool' },
];

function grade(assertion: Assertion, skillCalls = skills, attemptedSkillCalls?: SkillCallEntry[]) {
  return runAssertion({
    assertion,
    test: {},
    providerResponse: { output: 'Done', metadata: { skillCalls, attemptedSkillCalls } },
  });
}

describe(type, () => {
  it('reports an observed skill with its source', async () => {
    const result = await grade({ type, value: token });
    expect(result.pass).toBe(true);
    expect(result.reason).toContain('Observed required skill(s): token-skill');
    expect(result.reason).toContain('heuristic, .agents/skills/token-skill/SKILL.md');
  });

  it('requires every skill in a list', async () => {
    expect((await grade({ type, value: [token, check] })).pass).toBe(true);
    const value = [token, 'missing', ' token-* ', 'missing'];
    expect(await grade({ type, value })).toMatchObject({
      pass: false,
      reason: expect.stringContaining('Missing required skill(s): missing, token-*, missing.'),
    });
  });

  it('reports no observed skills for empty and errored calls', async () => {
    const errored = { name: token, source: 'tool', is_error: true } as const;
    for (const calls of [[], [errored]]) {
      const result = await grade({ type, value: token }, calls);
      expect(result.pass).toBe(false);
      expect(result.reason).toContain('Missing required skill(s): token-skill');
      expect(result.reason).toContain('Actual skills: (none)');
    }
  });

  it('trims the pattern and counts matching calls against both bounds', async () => {
    const pattern = ' project-*:* ';
    const result = await grade({ type, value: { pattern, min: 1, max: 1 } });
    expect(result).toMatchObject({
      pass: true,
      reason: expect.stringContaining('Matched skill "project-*:*" 1 time(s)'),
    });
    expect((await grade({ type, value: { pattern, min: 2 } })).pass).toBe(false);
    expect((await grade({ type, value: { pattern, max: 0 } })).pass).toBe(false);
  });

  it('rejects any forbidden skill in a list', async () => {
    expect((await grade({ type: inverse, value: 'missing' })).pass).toBe(true);
    const value = ['missing', token, ' token-skill ', 'project-*:*'];
    expect(await grade({ type: inverse, value })).toMatchObject({
      pass: false,
      reason: expect.stringContaining(
        'Forbidden skill(s) were used or attempted: token-skill, token-skill.',
      ),
    });
  });

  it.each([
    { value: token },
    { value: [token] },
    { value: { name: token, max: 0 } },
    { value: { pattern: 'token-*' } },
  ])(
    'checks failed and attempted calls for $value without counting them as successes',
    async ({ value }) => {
      const call = { name: token, source: 'tool' } as const;
      const error = { ...call, is_error: true };
      for (const [confirmed, attempts] of [
        [[error], []],
        [[], [error]],
        [[], [call]],
      ] as const) {
        const result = await grade({ type: inverse, value }, [...confirmed], [...attempts]);
        expect(result).toMatchObject({ pass: false, score: 0 });
        expect(result.reason).toContain('used or attempted');
        expect(result.reason).toContain('token-skill (tool)');
      }
    },
  );

  it('keeps successful evidence alongside unrelated attempts', async () => {
    const attempted = { name: 'other', source: 'tool', is_error: true } as const;
    expect(await grade({ type: inverse, value: token }, skills, [attempted])).toMatchObject({
      pass: false,
      reason: expect.stringContaining('Forbidden skill(s) were used or attempted: token-skill'),
    });
  });

  it('does not satisfy positive checks with attempted-only evidence', async () => {
    const result = await grade({ type, value: token }, [], skills);
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Missing required skill(s): token-skill'),
    });
  });

  it('reports overlapping evidence once without collapsing successful counts', async () => {
    const call = { name: 'lookup', source: 'tool' } as const;
    const calls = [call, call];
    const attempts = [{ ...call }];
    const list = await grade({ type: inverse, value: call.name }, calls, attempts);
    expect(list.reason).toBe(
      'Forbidden skill(s) were used or attempted: lookup. Actual skills: lookup (tool)',
    );
    const count = await grade({ type: inverse, value: { name: call.name } }, calls, attempts);
    expect(count.reason).toBe(
      'Forbidden skill "lookup" was used or attempted. Matches: lookup (tool)',
    );
    const required = await grade(
      { type, value: { name: call.name, min: 2, max: 2 } },
      calls,
      attempts,
    );
    expect(required).toMatchObject({ pass: true, score: 1 });
  });

  it.each([{}, { max: 0 }])('forbids any matching call with bounds %j', async (bounds) => {
    const assertion = { type: inverse, value: { pattern: 'token-*', ...bounds } } as const;
    expect(await grade(assertion)).toMatchObject({
      pass: false,
      reason: expect.stringContaining('Forbidden skill "token-*" was used or attempted.'),
    });
    expect(await grade(assertion, [skills[1]])).toMatchObject({
      pass: true,
      reason: expect.stringContaining('Forbidden skill "token-*" was not used'),
    });
  });

  it.each([{ min: 0 }, { max: 1 }])('rejects ambiguous negated bounds %j', async (bounds) => {
    await expect(
      grade({ type: inverse, value: { pattern: 'token-*', ...bounds } }),
    ).rejects.toThrow('no count bounds, or max: 0');
  });

  it.each([
    [{ min: 1 }, 'name or pattern'],
    [{ pattern: 'token-*', min: -1 }, 'min must be a finite non-negative integer'],
    [{ pattern: 'token-*', min: 2, max: 1 }, 'max must be greater than or equal to min'],
  ])('rejects invalid matcher %j', async (value, error) => {
    await expect(grade({ type, value })).rejects.toThrow(error);
  });
});
