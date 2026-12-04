import { doesProviderRefMatch } from './provider';

import type { Scenario, TestCase } from '../types/index';
import type { ApiProvider } from '../types/providers';

export class ProviderReferenceValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderReferenceValidationError';
  }
}

export function validateTestProviderReferences(
  tests: TestCase[],
  providers: Pick<ApiProvider, 'id' | 'label'>[],
  defaultTest?: Partial<TestCase>,
  scenarios?: Scenario[],
): void {
  function validate(test: Partial<TestCase>, path: string) {
    if (!test.providers) {
      return;
    }
    if (!Array.isArray(test.providers)) {
      throw new ProviderReferenceValidationError(`${path}.providers must be an array`);
    }
    for (const [index, ref] of test.providers.entries()) {
      if (typeof ref !== 'string' || !providers.some((p) => doesProviderRefMatch(ref, p))) {
        // Provider references, labels and test descriptions may all contain credentials.
        throw new ProviderReferenceValidationError(
          `${path}.providers[${index}] does not match any configured provider ID or label.`,
        );
      }
    }
  }

  if (defaultTest) {
    validate(defaultTest, 'defaultTest');
  }
  tests.forEach((test, i) => validate(test, `tests[${i}]`));
  scenarios?.forEach((scenario, i) => {
    scenario.config?.forEach((test, j) => validate(test, `scenarios[${i}].config[${j}]`));
    scenario.tests?.forEach((test, j) => validate(test, `scenarios[${i}].tests[${j}]`));
  });
}
