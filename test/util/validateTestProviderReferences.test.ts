import { describe, expect, it } from 'vitest';
import {
  ProviderReferenceValidationError,
  validateTestProviderReferences,
} from '../../src/util/validateTestProviderReferences';
import { createMockProvider } from '../factories/provider';

describe('validateTestProviderReferences', () => {
  const providers = [
    createMockProvider({ id: 'openai:gpt-4', label: 'smart' }),
    createMockProvider({ id: 'openai:gpt-3.5-turbo', label: 'fast' }),
  ];
  const valid = { providers: ['fast'] };
  const invalid = { providers: ['smart', 'missing'] };

  it('accepts an absent filter, labels, ids, wildcards and legacy prefixes', () => {
    const tests = [{}, valid, { providers: ['smart', 'openai:gpt-4', 'openai:*', 'openai'] }];
    expect(() =>
      validateTestProviderReferences(tests, providers, valid, [
        { config: [valid], tests: [valid] },
      ]),
    ).not.toThrow();
  });

  it('identifies the test and bad reference and lists available providers', () => {
    const row = { ...invalid, description: 'named' };
    const validate = () => validateTestProviderReferences([valid, row], providers);
    expect(validate).toThrow(ProviderReferenceValidationError);
    expect(validate).toThrow(
      /Test #2 \("named"\) references provider "missing".*does not exist.*Available providers.*smart.*fast/,
    );
  });

  it('validates defaultTest even without other tests', () => {
    expect(() => validateTestProviderReferences([], providers, invalid)).toThrow(
      /defaultTest references provider "missing"/,
    );
  });

  it('rejects a scalar providers field', () => {
    // @ts-expect-error Invalid filter in user config
    expect(() => validateTestProviderReferences([{ providers: 'smart' }], providers)).toThrow(
      'must be an array',
    );
  });

  it('identifies an invalid provider in a named scenario test', () => {
    const scenarios = [
      { config: [], tests: [valid] },
      { description: 'named', config: [], tests: [valid, invalid] },
    ];
    expect(() => validateTestProviderReferences([], providers, undefined, scenarios)).toThrow(
      'Scenario #2 ("named") test #2 references provider "missing"',
    );
  });

  it('identifies an invalid provider in a scenario config', () => {
    expect(() =>
      validateTestProviderReferences([], providers, undefined, [
        { config: [valid, invalid], tests: [] },
      ]),
    ).toThrow('Scenario #1 config[1] references provider "missing"');
  });
});
