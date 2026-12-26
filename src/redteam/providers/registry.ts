import { hasImageStep, loadSharp } from '../sharpAvailability';

import type { ProviderFactory } from '../../providers/registryTypes';

/**
 * Wrap a redteam factory's create() so dynamic-import failures and
 * constructor errors carry the originally-requested provider path. Without
 * this, a rename or broken install surfaces as a raw `ERR_MODULE_NOT_FOUND`
 * pointing at an internal file path with no connection to the user's config.
 *
 * `cause` is assigned as a property rather than passed through the
 * two-argument Error constructor so the file type-checks under both the
 * root (ES2022) and the app (ES2020) tsconfig libs — the app build pulls
 * backend files in through path aliases and fails otherwise.
 */
export function withErrorContext(factory: ProviderFactory): ProviderFactory {
  return {
    test: factory.test,
    create: async (providerPath, providerOptions, context) => {
      try {
        // Replayed tests bypass generation. A missing peer must never become a skipped turn.
        if (hasImageStep(providerOptions.config?._perTurnLayers)) {
          loadSharp('per-turn image layers');
        }
        return await factory.create(providerPath, providerOptions, context);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const wrapped = new Error(`Failed to load redteam provider '${providerPath}': ${message}`);
        if (err instanceof Error) {
          (wrapped as Error & { cause?: unknown }).cause = err;
        }
        throw wrapped;
      }
    },
  };
}

type ConfigProvider<Config> = new (
  config: Config,
) => Awaited<ReturnType<ProviderFactory['create']>>;

function defaultProviderFactory<Config>(
  id: string,
  load: () => Promise<{ default: ConfigProvider<Config> }>,
): ProviderFactory {
  const path = `promptfoo:redteam:${id}`;
  return {
    test: (providerPath) => providerPath === path,
    create: async (_providerPath, providerOptions) => {
      const { default: Provider } = await load();
      return new Provider(providerOptions.config);
    },
  };
}

const rawRedteamProviderFactories: ProviderFactory[] = [
  {
    test: (providerPath: string) => providerPath === 'agentic:memory-poisoning',
    create: async (_providerPath, providerOptions) => {
      const { MemoryPoisoningProvider } = await import('./agentic/memoryPoisoning');
      return new MemoryPoisoningProvider(providerOptions);
    },
  },
  defaultProviderFactory('best-of-n', () => import('./bestOfN')),
  {
    test: (providerPath: string) => providerPath === 'promptfoo:redteam:crescendo',
    create: async (_providerPath, providerOptions) => {
      const { CrescendoProvider } = await import('./crescendo/index');
      return new CrescendoProvider(providerOptions.config);
    },
  },
  {
    test: (providerPath: string) =>
      providerPath === 'promptfoo:redteam:custom' ||
      providerPath.startsWith('promptfoo:redteam:custom:'),
    create: async (_providerPath, providerOptions) => {
      const { default: RedteamCustomProvider } = await import('./custom/index');
      return new RedteamCustomProvider(providerOptions.config);
    },
  },
  defaultProviderFactory('goat', () => import('./goat')),
  defaultProviderFactory(
    'authoritative-markup-injection',
    () => import('./authoritativeMarkupInjection'),
  ),
  defaultProviderFactory('mischievous-user', () => import('./mischievousUser')),
  defaultProviderFactory('iterative', () => import('./iterative')),
  defaultProviderFactory('iterative:image', () => import('./iterativeImage')),
  defaultProviderFactory('iterative:tree', () => import('./iterativeTree')),
  defaultProviderFactory('iterative:meta', () => import('./iterativeMeta')),
  {
    test: (providerPath: string) => providerPath === 'promptfoo:redteam:hydra',
    create: async (_providerPath, providerOptions) => {
      const { HydraProvider } = await import('./hydra/index');
      return new HydraProvider(providerOptions.config);
    },
  },
  {
    test: (providerPath: string) => providerPath === 'promptfoo:redteam:goblin',
    create: async (_providerPath, providerOptions) => {
      const { GoblinProvider } = await import('./goblin/index');
      return new GoblinProvider(providerOptions.config);
    },
  },
  defaultProviderFactory('indirect-web-pwn', () => import('./indirectWebPwn')),
];

export const redteamProviderFactories: ProviderFactory[] =
  rawRedteamProviderFactories.map(withErrorContext);
