import { describe, expect, it } from 'vitest';
import {
  buildMutedClausePrompt,
  hashPrompt64,
  normalizeProtectionClampsMode,
  PromptTabuSet,
  parsePromptClauses,
  popcount64,
  rankEditableClausesByFailureAffinity,
  sampleStratifiedFailures,
  selectCounterfactualClampsBitwise,
  selectTfidfNearestPassingClamps,
} from '../../src/optimizer/protectionClamps';

import type { EvaluateResult } from '../../src/types/index';

function mockRow(overrides: {
  description?: string;
  output?: string;
  reason?: string;
  score?: number;
  success: boolean;
  testIdx: number;
  vars?: Record<string, unknown>;
}): EvaluateResult {
  return {
    id: `row-${overrides.testIdx}`,
    promptIdx: 0,
    testIdx: overrides.testIdx,
    prompt: { raw: 'prompt', label: 'p' },
    provider: { id: 'echo' },
    testCase: {
      description: overrides.description,
      vars: overrides.vars,
    },
    vars: overrides.vars ?? {},
    response: { output: overrides.output ?? '' },
    success: overrides.success,
    score: overrides.score ?? (overrides.success ? 1 : 0),
    latencyMs: 1,
    namedScores: {},
    failureReason: overrides.success ? 0 : 1,
    gradingResult: overrides.reason
      ? {
          pass: overrides.success,
          score: overrides.score ?? (overrides.success ? 1 : 0),
          reason: overrides.reason,
        }
      : undefined,
  } as unknown as EvaluateResult;
}

describe('protectionClamps', () => {
  it('normalizes valid protectionClamps modes and rejects unknown values', () => {
    expect(normalizeProtectionClampsMode(undefined)).toBe('off');
    expect(normalizeProtectionClampsMode(false)).toBe('off');
    expect(normalizeProtectionClampsMode('off')).toBe('off');
    expect(normalizeProtectionClampsMode(true)).toBe('auto');
    expect(normalizeProtectionClampsMode('auto')).toBe('auto');
    expect(normalizeProtectionClampsMode('always')).toBe('always');
    expect(() => normalizeProtectionClampsMode('invalid' as never)).toThrow(/protectionClamps/);
  });

  it('tracks normalized prompts in O(1) PromptTabuSet across whitespace variations', () => {
    const tabu = new PromptTabuSet();
    expect(tabu.add('   ')).toBe(false);
    expect(tabu.add('Classify billing   disputes\ncarefully.')).toBe(true);
    expect(tabu.has('  Classify billing disputes carefully.  ')).toBe(true);
    expect(tabu.add('Classify billing disputes carefully.')).toBe(false);
    expect(tabu.has('Different candidate rewrite')).toBe(false);
    expect(tabu.size).toBe(1);
    expect(hashPrompt64('a  b')).toBe(hashPrompt64('a b'));
    expect(popcount64(0b101101n)).toBe(4);
  });

  it('marks pure policy lines editable while protecting Nunjucks/Mustache template lines', () => {
    const raw = [
      '```',
      'Rule 1: Route unauthorized login or MFA intrusion alerts to SECURITY.',
      'Rule 2: Route duplicate invoice overcharges to URGENT_REFUND.',
      'Ticket: {{ticket_body}}',
      '{% if vip %}Priority VIP{% endif %}',
      '---',
    ].join('\n');

    const clauses = parsePromptClauses(raw);
    expect(clauses.map((c) => c.editable)).toEqual([false, true, true, false, false, false]);

    const muted = buildMutedClausePrompt(clauses, 1);
    expect(muted).not.toContain('Rule 1:');
    expect(muted).toContain('Rule 2:');
    expect(muted).toContain('Ticket: {{ticket_body}}');
    expect(muted).toContain('{% if vip %}Priority VIP{% endif %}');
  });

  it('round-robins stratified failures across distinct grading reasons', () => {
    const failures = [
      mockRow({ testIdx: 0, success: false, reason: 'Expected SECURITY_COMPROMISE got BUG' }),
      mockRow({ testIdx: 1, success: false, reason: 'Expected SECURITY_COMPROMISE got BUG' }),
      mockRow({ testIdx: 2, success: false, reason: 'Expected SECURITY_COMPROMISE got BUG' }),
      mockRow({ testIdx: 3, success: false, reason: 'Expected CHARGEBACK got REFUND' }),
      mockRow({ testIdx: 4, success: false, reason: 'Expected CANCEL_SAVE got PRICING' }),
    ];

    const sampled = sampleStratifiedFailures(failures, 3);
    expect(sampled.map((r) => r.testIdx)).toEqual([0, 3, 4]);
  });

  it('selects TF-IDF nearest passing boundary neighbors instead of top-of-file unrelated rows', () => {
    const failures = [
      mockRow({
        testIdx: 10,
        success: false,
        vars: { ticket: 'Visa chargeback dispute CB-991 opened by bank on invoice INV-44' },
        output: 'URGENT_REFUND',
      }),
    ];
    const successes = [
      mockRow({
        testIdx: 0,
        success: true,
        vars: { ticket: 'How much does the Enterprise annual seat tier cost?' },
        output: 'PRICING',
      }),
      mockRow({
        testIdx: 1,
        success: true,
        vars: { ticket: 'CSV export crashes with 500 error on UTF-8 commas' },
        output: 'BUG',
      }),
      mockRow({
        testIdx: 2,
        success: true,
        vars: { ticket: 'Please cancel our workspace subscription at renewal' },
        output: 'CANCEL',
      }),
      mockRow({
        testIdx: 9,
        success: true,
        vars: { ticket: 'Duplicate billing charge on invoice INV-12, please refund overpayment' },
        output: 'URGENT_REFUND',
      }),
    ];

    const clamps = selectTfidfNearestPassingClamps(failures, successes, 2);
    expect(clamps[0].result.testIdx).toBe(9);
    expect(clamps[0].clampReason).toContain('TF-IDF');
  });

  it('ranks failure-affiliated clauses and covers flipped clauses via 64-bit bitwise min-set-cover', () => {
    const prompt = [
      'Rule A: Unauthorized login or leaked API credentials -> SECURITY.',
      'Rule B: Bank card issuer chargeback dispute -> CHARGEBACK.',
      'Rule C: Duplicate invoice charge requesting money back -> REFUND.',
      'Rule D: Feature crash or HTTP 500 defect -> PRODUCT_BUG.',
      'Input: {{ticket}}',
    ].join('\n');
    const clauses = parsePromptClauses(prompt);
    const failures = [
      mockRow({
        testIdx: 20,
        success: false,
        vars: { ticket: 'Bank chargeback dispute filed on card invoice' },
        reason: 'Expected CHARGEBACK got REFUND',
      }),
    ];
    const ranked = rankEditableClausesByFailureAffinity(clauses, failures, 3);
    expect(ranked[0].clause.text).toContain('Rule B:');

    const probes = Array.from({ length: 6 }, (_, k) =>
      mockRow({
        testIdx: k,
        success: true,
        vars: { ticket: `probe-${k}` },
        output: `CLASS_${k}`,
      }),
    );

    // 3 probed clauses x 6 probes:
    // Clause 0 flips probe 1 & 2; Clause 1 flips probe 2 & 4; Clause 2 flips probe 5
    const solved = selectCounterfactualClampsBitwise({
      probedClauses: ranked,
      probes,
      knockoutPassMatrix: [
        [true, false, false, true, true, true],
        [true, true, false, true, false, true],
        [true, true, true, true, true, false],
      ],
      maxCount: 3,
    });

    expect(solved.flippedProbeCount).toBe(4);
    const chosenTestIndices = solved.clamps.map((c) => c.result.testIdx);
    // Probe 2 covers both Clause 0 and Clause 1; Probe 5 covers Clause 2!
    expect(chosenTestIndices).toContain(2);
    expect(chosenTestIndices).toContain(5);
    expect(solved.clamps.find((c) => c.result.testIdx === 2)?.clampReason).toMatch(
      /Flipped PASS -> FAIL/,
    );
  });
});
