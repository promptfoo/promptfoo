import { describe, expect, it } from 'vitest';
import { findPredefinedTarget, predefinedTargets } from './constants';

describe('predefinedTargets', () => {
  it('offers supported Anthropic targets instead of retired Opus 4.1', () => {
    const values = predefinedTargets.map((target) => target.value);

    expect(values).toContain('claude-opus-4-6');
    expect(values).toContain('claude-fable-5-2');
    expect(values).toContain('claude-mythos-5-2');
    expect(values).toContain('claude-opus-5-5');
    expect(values).toContain('claude-sonnet-5-5');
    expect(values).toContain('claude-haiku-5-5');
    expect(values).not.toContain('claude-opus-4-1-20250805');
  });

  it('still resolves retired targets saved in existing configurations', () => {
    expect(findPredefinedTarget('claude-opus-4-1-20250805')).toEqual({
      value: 'claude-opus-4-1-20250805',
      label: 'Anthropic Claude 4.1 Opus',
    });
  });

  it('resolves saved Fable 5.1 targets that the picker replaced with 5.2', () => {
    const values = predefinedTargets.map((target) => target.value);
    expect(values).not.toContain('claude-fable-5-1');
    expect(findPredefinedTarget('claude-fable-5-1')?.label).toBe('Anthropic Claude Fable 5.1');
    expect(findPredefinedTarget('claude-mythos-5-1')?.label).toBe(
      'Anthropic Claude Mythos 5.1 (limited access)',
    );
  });

  it.each([
    'openai:gpt-5.4-nano',
    'openai:gpt-4o',
    'google:gemini-3.7-flash',
    'vertex:gemini-3.6-flash',
  ])('only displays %s for saved targets', (value) => {
    expect(predefinedTargets.map((target) => target.value)).not.toContain(value);
    expect(findPredefinedTarget(value)?.value).toBe(value);
  });

  it('offers Helium on both Google services and Argon only on Vertex', () => {
    const values = predefinedTargets.map((target) => target.value);
    expect(values).toContain('google:gemini-helium');
    expect(values).toContain('vertex:gemini-helium');
    expect(values).toContain('vertex:gemini-4-argon');
    expect(values).not.toContain('google:gemini-4-argon');
  });

  it('resolves saved Vertex Gemini 2.5 Pro targets without offering the retired model', () => {
    expect(predefinedTargets.map((target) => target.value)).not.toContain('vertex:gemini-2.5-pro');
    expect(findPredefinedTarget('vertex:gemini-2.5-pro')?.label).toBe(
      'Google Vertex AI Gemini 2.5 Pro',
    );
  });

  it.each(['claude-sonnet-4-5', 'claude-sonnet-4-5-20250929'])(
    'resolves saved %s targets without offering the retired model',
    (value) => {
      expect(predefinedTargets.map((target) => target.value)).not.toContain(value);
      expect(findPredefinedTarget(value)).toEqual({ value, label: 'Anthropic Claude 4.5 Sonnet' });
    },
  );
});
