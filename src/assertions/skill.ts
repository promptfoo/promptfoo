import { matchesPattern } from './traceUtils';

import type { AssertionParams, GradingResult, SkillCallEntry } from '../types/index';

interface SkillCountValue {
  max?: number;
  min?: number;
  name?: string;
  pattern?: string;
}

function getSkillCalls(params: AssertionParams): SkillCallEntry[] {
  const rawSkillCalls = params.providerResponse?.metadata?.skillCalls;
  if (!Array.isArray(rawSkillCalls)) {
    return [];
  }

  return rawSkillCalls.filter(
    (entry): entry is SkillCallEntry =>
      Boolean(entry) &&
      typeof entry === 'object' &&
      typeof entry.name === 'string' &&
      entry.is_error !== true,
  );
}

function matchesSkill(skill: SkillCallEntry, name?: string, pattern?: string): boolean {
  return (!name || skill.name === name) && (!pattern || matchesPattern(skill.name, pattern));
}

function formatSkillCall(skillCall: SkillCallEntry): string {
  const details = [skillCall.source, skillCall.path].filter(Boolean).join(', ');
  return details ? `${skillCall.name} (${details})` : skillCall.name;
}

function resolveSkillExpectation(value: unknown): string[] | SkillCountValue {
  const normalizeText = (text: unknown) => (typeof text === 'string' ? text.trim() : undefined);
  const validateCount = (field: 'max' | 'min', count: unknown) => {
    if (!Number.isFinite(count) || !Number.isInteger(count) || (count as number) < 0) {
      throw new Error(`skill-used assertion object ${field} must be a finite non-negative integer`);
    }
  };

  const names = typeof value === 'string' ? [value] : value;
  if (
    Array.isArray(names) &&
    names.length > 0 &&
    names.every((item) => typeof item === 'string' && item.trim())
  ) {
    return names.map((item) => item.trim());
  }

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    const matcher = value as SkillCountValue;
    const name = normalizeText(matcher.name);
    const pattern = normalizeText(matcher.pattern);
    if (!name && !pattern) {
      throw new Error('skill-used assertion object must include a name or pattern property');
    }
    if ('min' in matcher) {
      validateCount('min', matcher.min);
    }
    if ('max' in matcher) {
      validateCount('max', matcher.max);
    }
    if (
      typeof matcher.min === 'number' &&
      typeof matcher.max === 'number' &&
      matcher.max < matcher.min
    ) {
      throw new Error('skill-used assertion object max must be greater than or equal to min');
    }

    return {
      max: typeof matcher.max === 'number' ? matcher.max : undefined,
      min: typeof matcher.min === 'number' ? matcher.min : undefined,
      name,
      pattern,
    };
  }

  throw new Error('skill-used assertion must have a string, string array, or object value');
}

function handleListSkillAssertion(
  params: AssertionParams,
  skillCalls: SkillCallEntry[],
  actualSkills: string[],
  expected: string[],
) {
  // Custom providers can expose skill names through getters. Preserve the two lookup passes.
  const used = (name: string) => skillCalls.some((skill) => matchesSkill(skill, name));
  const missing = expected.filter((name) => !used(name));
  const matched = expected.filter(used);
  const pass = params.inverse ? matched.length === 0 : missing.length === 0;
  const actualSummary = actualSkills.length > 0 ? actualSkills.join(', ') : '(none)';

  let reason: string;
  if (params.inverse) {
    reason = pass
      ? `Forbidden skill(s) were not used: ${expected.join(', ')}`
      : `Forbidden skill(s) were used: ${matched.join(', ')}. Actual skills: ${actualSummary}`;
  } else if (pass) {
    reason = `Observed required skill(s): ${expected.join(', ')}. Actual skills: ${actualSummary}`;
  } else {
    reason = `Missing required skill(s): ${missing.join(', ')}. Actual skills: ${actualSummary}`;
  }

  return { pass, reason };
}

function handleCountSkillAssertion(
  params: AssertionParams,
  skillCalls: SkillCallEntry[],
  actualSkills: string[],
  matcher: SkillCountValue,
) {
  const hasExplicitMin = matcher.min !== undefined;
  const hasExplicitMax = matcher.max !== undefined;
  const min = matcher.min ?? (hasExplicitMax ? 0 : 1);
  const max = matcher.max;
  const matchingSkillCalls = skillCalls.filter((skill) =>
    matchesSkill(skill, matcher.name, matcher.pattern),
  );
  const count = matchingSkillCalls.length;
  const matcherLabel = matcher.pattern || matcher.name || '*';

  if (params.inverse) {
    if (hasExplicitMin || (hasExplicitMax && max !== 0)) {
      throw new Error(
        'not-skill-used object assertions only support name/pattern with no count bounds, or max: 0',
      );
    }

    const pass = count === 0;
    const actualSummary = actualSkills.length > 0 ? actualSkills.join(', ') : '(none)';

    return {
      pass,
      reason: pass
        ? `Forbidden skill "${matcherLabel}" was not used. Actual skills: ${actualSummary}`
        : `Forbidden skill "${matcherLabel}" was used ${count} time(s). Matches: ${matchingSkillCalls.map(formatSkillCall).join(', ')}`,
    };
  }

  const pass = count >= min && (max === undefined || count <= max);

  let reason = `Matched skill "${matcherLabel}" ${count} time(s)`;
  reason += max === undefined ? ` (expected at least ${min})` : ` (expected ${min}-${max})`;
  if (matchingSkillCalls.length > 0) {
    reason += `. Matches: ${matchingSkillCalls.map(formatSkillCall).join(', ')}`;
  }

  return { pass, reason };
}

export function handleSkillUsed(params: AssertionParams): GradingResult {
  const skillCalls = getSkillCalls(params);
  const actualSkills = skillCalls.map(formatSkillCall);
  const expected = resolveSkillExpectation(params.renderedValue ?? params.assertion.value);

  const { pass, reason } = Array.isArray(expected)
    ? handleListSkillAssertion(params, skillCalls, actualSkills, expected)
    : handleCountSkillAssertion(params, skillCalls, actualSkills, expected);
  return { pass, score: pass ? 1 : 0, reason, assertion: params.assertion };
}
