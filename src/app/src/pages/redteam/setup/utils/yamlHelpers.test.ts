import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { generateOrderedYaml } from './yamlHelpers';

import type { Config } from '../types';

const config: Config = {
  description: 'Support assistant',
  prompts: ['Ask about {{prompt}}'],
  target: { id: 'openai:chat:support', config: {} },
  plugins: ['bola', 'file://custom-plugin.ts'],
  strategies: ['basic'],
  applicationDefinition: {},
  entities: [],
};

describe('generateOrderedYaml', () => {
  it('exports the wizard settings in a readable order for the CLI', () => {
    const settings = {
      ...config,
      target: {
        ...config.target,
        config: Object.freeze({ stateful: true, sessionSource: 'client', apiKey: 'test-key' }),
      },
      strategies: [
        'basic',
        { id: 'base64', config: {} },
        'goat',
        { id: 'custom', config: { option: true } },
      ],
      extensions: ['file://hooks.js'],
      purpose: 'Answer questions\n\nOnly for the current tenant',
      provider: 'openai:chat:generator',
      frameworks: ['owasp:llm', 'nist:ai:measure'],
      entities: ['Member'],
      testGenerationInstructions: 'Use billing terminology',
      language: 'English',
      numTests: 3,
      maxCharsPerMessage: 120,
      maxConcurrency: 4,
      defaultTest: { vars: { tenantId: 'acme' }, options: { disableVarExpansion: true } },
    };

    const yaml = generateOrderedYaml(settings);
    const exported = load(yaml) as { redteam: Record<string, unknown> };
    expect(yaml.split('\n')[0]).toBe(
      '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
    );
    expect(Object.keys(exported)).toEqual([
      'description',
      'targets',
      'prompts',
      'extensions',
      'redteam',
      'defaultTest',
    ]);
    expect(exported).toMatchObject({
      description: 'Support assistant',
      prompts: ['Ask about {{prompt}}'],
      extensions: ['file://hooks.js'],
      defaultTest: {
        vars: { tenantId: 'acme' },
        options: {
          disableVarExpansion: true,
          transformVars: '{ ...vars, sessionId: context.uuid }',
        },
      },
    });
    expect(exported).toHaveProperty('targets', [
      {
        id: 'openai:chat:support',
        config: { apiKey: 'test-key' },
      },
    ]);
    const expectedRedteam = {
      purpose: 'Answer questions\n\nOnly for the current tenant',
      provider: 'openai:chat:generator',
      frameworks: ['owasp:llm', 'nist:ai:measure'],
      entities: ['Member'],
      plugins: [{ id: 'bola' }, { id: 'file://custom-plugin.ts' }],
      testGenerationInstructions: 'Use billing terminology',
      strategies: [
        { id: 'basic' },
        { id: 'base64' },
        { id: 'goat', config: { stateful: true } },
        { id: 'custom', config: { option: true, stateful: true } },
      ],
      language: 'English',
      numTests: 3,
      maxCharsPerMessage: 120,
      maxConcurrency: 4,
    };
    expect(Object.entries(exported.redteam)).toEqual(Object.entries(expectedRedteam));
  });

  it('annotates known plugin and strategy IDs and leaves custom IDs unannotated', () => {
    const yaml = generateOrderedYaml(config);
    expect(yaml).toMatch(/- id: bola +# .*object-level authorization/i);
    expect(yaml).toMatch(/- id: basic +# .*without any additional strategies/i);
    expect(yaml).toContain('- id: file://custom-plugin.ts\n');
    const { redteam } = load(yaml) as { redteam: Record<string, unknown> };
    expect(redteam).not.toHaveProperty('entities');
    expect(redteam).not.toHaveProperty('purpose');
    expect(redteam).not.toHaveProperty('provider');
    expect(redteam).not.toHaveProperty('maxConcurrency');
  });

  it('keeps plugin-like text in multiline values unchanged', () => {
    const text = 'Examples:\nplugins:\n  - id: bola\n- id: basic';
    const yaml = generateOrderedYaml({
      ...config,
      description: text,
      prompts: [text],
      purpose: text,
    });
    expect(load(yaml)).toMatchObject({
      description: text,
      prompts: [text],
      redteam: { purpose: text },
    });
  });

  it('writes shared values in full at both editing sites without wrapping long lines', () => {
    const text = 'A long description with spaces '.repeat(5).trim();
    const shared = [text];
    const yaml = generateOrderedYaml({ ...config, prompts: shared, entities: shared });
    expect(yaml.split(text)).toHaveLength(3);
  });
});
