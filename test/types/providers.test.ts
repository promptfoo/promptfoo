import { expect, expectTypeOf, it } from 'vitest';
import { isApiProvider, isProviderOptions } from '../../src/types/providers';

import type { ProviderResponse as PortableProviderResponse } from '../../src/contracts/providers';
import type { ProviderResponse } from '../../src/types/providers';

it('distinguishes callable providers from config objects before dispatch', () => {
  const provider = { id: () => 'model', callApi: async () => ({ output: 'answer' }) };
  expect(isApiProvider(provider)).toBe(true);
  expect(isApiProvider({ ...provider, config: { temperature: 0 } })).toBe(true);
  expect(isProviderOptions(provider)).toBe(false);

  const options = { id: 'model', config: { temperature: 0 }, delay: 0 };
  expect(isProviderOptions(options)).toBe(true);
  expect(isProviderOptions({ id: 'model' })).toBe(true);
  expect(isProviderOptions({ id: 'model', config: null })).toBe(true);
  expect(isApiProvider(options)).toBe(false);
  expect(isApiProvider({ ...options, callApi: provider.callApi })).toBe(false);
});

it('rejects missing and malformed provider interfaces', () => {
  for (const value of [null, undefined, 'model', {}, { id: 1 }, { id: () => 'model' }]) {
    expect(isApiProvider(value)).toBe(false);
    expect(isProviderOptions(value)).toBe(false);
  }
  expect(isApiProvider({ id: () => 'model', callApi: true })).toBe(false);
});

it('supports third-party errorOrigin values in both provider response types', () => {
  type CustomResponse = { metadata: { errorOrigin: string | number | { source: string } } };
  expectTypeOf<CustomResponse>().toExtend<ProviderResponse>();
  expectTypeOf<ProviderResponse>().toExtend<PortableProviderResponse>();
});
