import type { GradingResult } from '../../src/types/index';

export function createGradingResult(overrides: Partial<GradingResult> = {}): GradingResult {
  return { pass: true, score: 1, reason: 'Test grading output', ...overrides };
}

// A partial expectation should only check the fields specified by the test.
export function passingGrade(score: number, reason?: string) {
  return reason === undefined ? { pass: true, score } : { pass: true, score, reason };
}

export function failingGrade(score: number, reason?: string) {
  return reason === undefined ? { pass: false, score } : { pass: false, score, reason };
}
