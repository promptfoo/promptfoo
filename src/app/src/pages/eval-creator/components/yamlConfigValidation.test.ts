import { describe, expect, it } from 'vitest';
import {
  INVALID_FULL_CONFIG_YAML_MESSAGE,
  isFullYamlConfig,
  validateYamlConfigDraft,
} from './yamlConfigValidation';

it('accepts an empty mapping but rejects empty YAML, scalars and lists as drafts', () => {
  expect(validateYamlConfigDraft({})).toEqual({ success: true, config: {} });
  for (const value of [null, undefined, 42, ['not a config']]) {
    expect(validateYamlConfigDraft(value)).toEqual({
      success: false,
      error: 'Invalid YAML configuration',
    });
  }
});

describe('isFullYamlConfig', () => {
  it('requires a configuration object', () => {
    for (const value of [null, undefined, 'providers: []', [{ vars: {} }]]) {
      expect(isFullYamlConfig(value)).toBe(false);
    }
  });

  it('recognizes individual test cases even with prompt and provider filters', () => {
    expect(isFullYamlConfig({ vars: {} })).toBe(false);
    expect(isFullYamlConfig({ assert: [] })).toBe(false);
    expect(isFullYamlConfig({ prompts: ['Greeting'] })).toBe(false);
    expect(isFullYamlConfig({ prompts: ['Greeting'], provider: 'echo', threshold: 0.8 })).toBe(
      false,
    );
    expect(
      isFullYamlConfig({ prompts: ['Greeting'], providers: ['echo'], vars: {}, options: {} }),
    ).toBe(false);
    expect(INVALID_FULL_CONFIG_YAML_MESSAGE).toMatch(
      /full configuration.*import individual test cases/i,
    );
  });

  it('accepts configs with a test list or red team options despite overlapping case fields', () => {
    expect(isFullYamlConfig({ providers: ['echo'], prompts: ['hello'], tests: [] })).toBe(true);
    expect(isFullYamlConfig({ tests: [{ vars: { a: 1 } }] })).toBe(true);
    expect(isFullYamlConfig({ vars: {}, tests: [] })).toBe(true);
    expect(isFullYamlConfig({ redteam: { plugins: [] } })).toBe(true);
  });
});
