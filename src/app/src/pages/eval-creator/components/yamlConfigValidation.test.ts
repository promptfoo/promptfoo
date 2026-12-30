import { expect, it } from 'vitest';
import { validateYamlConfigDraft } from './yamlConfigValidation';

it('accepts an empty mapping but rejects empty YAML, scalars and lists as drafts', () => {
  expect(validateYamlConfigDraft({})).toEqual({ success: true, config: {} });
  for (const value of [null, undefined, 42, ['not a config']]) {
    expect(validateYamlConfigDraft(value)).toEqual({
      success: false,
      error: 'Invalid YAML configuration',
    });
  }
});

it('accepts partial drafts containing only prompt and provider fields', () => {
  const config = { prompts: ['Greeting'], providers: ['echo'] };
  expect(validateYamlConfigDraft(config)).toEqual({ success: true, config });
});
