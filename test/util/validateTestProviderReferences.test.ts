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

  it('matches raw IDs but redacts credentials in error descriptions and references', () => {
    const id =
      'webhook:https://example-private-user:example-private-pass@host.test/example-private-route';
    const label = 'https://host.test/opaque-example-private-path?token=example-private-token';
    const available = [
      { id, label },
      {
        id: 'exec:run --key=example-private-argv',
        label: 'sk-proj-example-private-fixture-1234567890',
      },
    ];
    expect(() =>
      validateTestProviderReferences([{ providers: [id, label] }], available),
    ).not.toThrow();
    const validate = () =>
      validateTestProviderReferences(
        [{ providers: ['https://other.test/example-private-ref?api_key=example-private-query'] }],
        available,
      );
    expect(validate).toThrow(/which does not exist.*host\.test/);
    expect(validate).not.toThrow(/example-private/);
  });

  it('matches excluded IDs and labels without listing them in diagnostics', () => {
    const excluded = [{ id: 'gemini:private-endpoint', label: 'private-label' }];
    const validate = (refs: string[]) =>
      validateTestProviderReferences(
        [{ providers: refs }],
        providers,
        undefined,
        undefined,
        excluded,
      );
    expect(() => validate(['gemini:*', 'private-label'])).not.toThrow();
    expect(() => validate(['typo'])).toThrow(/Available providers:.*Excluded by filter: 1/);
    expect(() => validate(['typo'])).not.toThrow(/private/);
  });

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
