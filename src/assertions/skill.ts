import { matchesPattern } from './traceUtils';

import type { AssertionParams, GradingResult, SkillCallEntry } from '../types/index';

interface SkillCountValue {
  max?: number;
  min?: number;
  name?: string;
  pattern?: string;
}

function getSkillCalls(params: AssertionParams): SkillCallEntry[] {
  const metadata = params.providerResponse?.metadata;
  const skillCalls = normalizeSkillCalls(metadata?.skillCalls);

  if (params.inverse === true) {
    return [...skillCalls, ...normalizeSkillCalls(metadata?.attemptedSkillCalls)];
  }

  // An entry without an error flag can still be inferred by the provider.
  return skillCalls.filter((entry) => entry.is_error !== true);
}

function normalizeSkillCalls(rawSkillCalls: unknown): SkillCallEntry[] {
  if (!Array.isArray(rawSkillCalls)) {
    return [];
  }

  return rawSkillCalls.filter(
    (entry): entry is SkillCallEntry =>
      Boolean(entry) && typeof entry === 'object' && typeof entry.name === 'string',
  );
}

function matchesSkill(skill: SkillCallEntry, name?: string, pattern?: string): boolean {
  return (!name || skill.name === name) && (!pattern || matchesPattern(skill.name, pattern));
}

function formatSkillCall(skillCall: SkillCallEntry): string {
  const details = [skillCall.source, skillCall.path].filter(Boolean).join(', ');
  return details ? `${skillCall.name} (${details})` : skillCall.name;
}

function summarizeSkillCalls(calls: SkillCallEntry[]): string {
  // A confirmed call may also appear in the attempt list. Keep counts intact.
  return calls.length ? [...new Set(calls.map(formatSkillCall))].join(', ') : '(none)';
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
  expected: string[],
) {
  const observed = new Set(skillCalls.map((skill) => skill.name));
  const violations = expected.filter((name) => observed.has(name) === params.inverse);
  const pass = violations.length === 0;
  const actualSummary = summarizeSkillCalls(skillCalls);

  let reason: string;
  if (params.inverse) {
    reason = pass
      ? `Forbidden skill(s) were not used: ${expected.join(', ')}`
      : `Forbidden skill(s) were used or attempted: ${violations.join(', ')}. Actual skills: ${actualSummary}`;
  } else if (pass) {
    reason = `Observed required skill(s): ${expected.join(', ')}. Actual skills: ${actualSummary}`;
  } else {
    reason = `Missing required skill(s): ${violations.join(', ')}. Actual skills: ${actualSummary}`;
  }

  return { pass, reason };
}

function handleCountSkillAssertion(
  params: AssertionParams,
  skillCalls: SkillCallEntry[],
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

    return {
      pass,
      reason: pass
        ? `Forbidden skill "${matcherLabel}" was not used. Actual skills: ${summarizeSkillCalls(skillCalls)}`
        : `Forbidden skill "${matcherLabel}" was used or attempted. Matches: ${summarizeSkillCalls(matchingSkillCalls)}`,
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
  const expected = resolveSkillExpectation(params.renderedValue ?? params.assertion.value);

  const { pass, reason } = Array.isArray(expected)
    ? handleListSkillAssertion(params, skillCalls, expected)
    : handleCountSkillAssertion(params, skillCalls, expected);
  return { pass, score: pass ? 1 : 0, reason, assertion: params.assertion };
}
