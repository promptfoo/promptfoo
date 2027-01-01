import type { LoadApiProviderContext } from '../types/index';
import type { ApiProvider, ProviderOptions } from '../types/providers';

/**
 * A single entry in the provider registry. `test` is the authoritative
 * dispatcher: loadApiProvider iterates factories in order and invokes `create`
 * on the first one whose `test` returns true. `create` may only assume its
 * own `test` matched and should not be called otherwise.
 */
export interface ProviderFactory {
  /** Custom modules declare their own runtime identity. */
  isCustomModule?: true;
  test: (providerPath: string) => boolean;
  create: (
    providerPath: string,
    providerOptions: ProviderOptions,
    context: LoadApiProviderContext,
  ) => Promise<ApiProvider>;
}
