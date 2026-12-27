import { describe, expect, it } from 'vitest';
import {
  extractEditablePromptLines,
  mutePromptLine,
  normalizePromptKey,
  normalizeProtectionClampsMode,
  rankEditableLines,
  selectCounterfactualClamps,
  selectTfidfClamps,
} from '../../src/optimizer/protectionClamps';

import type { ClampCandidateRow } from '../../src/optimizer/protectionClamps';

function row(vars?: Record<string, unknown>, reason?: string): ClampCandidateRow {
  return {
    vars: vars ?? {},
    gradingResult: reason ? { reason } : undefined,
  };
}

describe('protectionClamps', () => {
  it('normalizes modes and preserves meaningful interior whitespace in prompt keys', () => {
    expect(normalizeProtectionClampsMode(undefined)).toBe('off');
    expect(normalizeProtectionClampsMode(false)).toBe('off');
    expect(normalizeProtectionClampsMode(true)).toBe('auto');
    expect(normalizeProtectionClampsMode('auto')).toBe('auto');
    expect(normalizeProtectionClampsMode('always')).toBe('always');
    expect(() => normalizeProtectionClampsMode('bad' as never)).toThrow(/protectionClamps/);
    expect(normalizePromptKey('  Rule 1:\r\n    indented  ')).toBe('Rule 1:\n    indented');
  });

  it('skips fenced blocks, multiline templates, and structured JSON prompts when finding editable lines', () => {
    expect(
      extractEditablePromptLines('{\n  "role": "system",\n  "rule": "keep valid json"\n}'),
    ).toEqual([]);

    const raw = [
      'Rule 1: Route unauthorized login alerts to SECURITY.',
      '```json',
      '{"inside_fence": "must never be muted individually"}',
      '```',
      '{% if vip',
      '   and priority %}',
      'Rule inside multiline template header',
      '{% endif %}',
      'Rule 2: Route duplicate invoice charges to REFUND.',
      'Ticket: {{ticket_body}}',
    ].join('\n');

    const lines = extractEditablePromptLines(raw);
    expect(lines.map((l) => l.lineIndex)).toEqual([0, 8]);
    const muted = mutePromptLine(raw, 0);
    expect(muted).not.toContain('Rule 1:');
    expect(muted).toContain('{"inside_fence": "must never be muted individually"}');
    expect(muted).toContain('Ticket: {{ticket_body}}');
  });

  it('selects TF-IDF nearest guards and greedy set-cover knockout clamps with TF-IDF fill', () => {
    const failures = [row({ ticket: 'Visa chargeback dispute on invoice' }, 'Expected CHARGEBACK')];
    const successes = [
      { id: 0, ...row({ ticket: 'Enterprise annual seat pricing quote' }) },
      { id: 1, ...row({ ticket: 'CSV export HTTP 500 crash on commas' }) },
      { id: 9, ...row({ ticket: 'Duplicate billing charge on invoice refund' }) },
    ];
    expect(selectTfidfClamps(failures, successes, 2)[0].row.id).toBe(9);

    const editable = extractEditablePromptLines(
      [
        'Rule A: Unauthorized login or leaked credentials -> SECURITY.',
        'Rule B: Bank card chargeback dispute on invoice -> CHARGEBACK.',
        'Rule C: Feature crash or HTTP 500 defect -> BUG.',
        'Input: {{ticket}}',
      ].join('\n'),
    );
    const probedLines = rankEditableLines(editable, failures, 3);
    expect(probedLines[0].text).toContain('Rule B:');

    const probes = Array.from({ length: 5 }, (_, k) => ({ id: k, ...row({ ticket: `p-${k}` }) }));
    const clamps = selectCounterfactualClamps({
      probedLines,
      probes,
      flippedMatrix: [
        [false, true, true, false, false],
        [false, false, true, false, true],
        [false, false, false, false, false],
      ],
      maxCount: 3,
    });
    // Probe 2 covers both flipped lines (L2, L1); remaining slots fill in TF-IDF order (0, 1)
    expect(clamps.map((c) => c.row.id)).toEqual([2, 0, 1]);
    expect(clamps[0].reason).toContain('Flipped PASS -> FAIL');
    expect(clamps[1].reason).toBe('Nearest passing guard (TF-IDF)');
  });
});
