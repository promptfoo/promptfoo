import { AsyncLocalStorage } from 'node:async_hooks';

import { setEnvOverridesProvider } from './envOverrides';
import { parseEnvBool } from './util/parseEnvBool';

import type { EnvOverrides, TestSuite, UnifiedConfig } from './types/index';

export interface ActiveOtlpReceiver {
  host: string;
  port: number;
  acceptFormats: readonly ('json' | 'protobuf')[];
}

interface CliState {
  basePath?: string;
  withBasePath<T>(basePath: string | undefined, fn: () => T): T;
  config?: Partial<UnifiedConfig>;
  withConfig<T>(
    config: Partial<UnifiedConfig> | undefined,
    fn: () => T,
    selectedProviderConfigs?: Partial<UnifiedConfig>['providers'],
  ): T;
  selectedProviderConfigs?: Partial<UnifiedConfig>['providers'];

  // Forces remote inference wherever possible
  remote?: boolean;

  // Safe mode: disables dynamic inline JavaScript execution
  safeMode?: boolean;
  withSafeMode<T>(enabled: boolean, fn: () => T): T;

  // Indicates we're running in web UI mode
  webUI?: boolean;

  // Indicates an evaluation is running in resume mode
  resume?: boolean;

  /**
   * Indicates an evaluation is running in retry mode (retrying ERROR results).
   *
   * Retry mode is a specialized form of resume mode with these differences:
   * - `resume` mode skips all completed (testIdx, promptIdx) pairs
   * - `retryMode` runs only pairs with recorded ERROR results and no replacement
   *
   * When `retryMode` is true, `resume` should also be true.
   * The evaluator's `getCompletedIndexPairs()` uses this flag to exclude ERROR
   * results from the completed set, allowing them to be retried.
   */
  retryMode?: boolean;

  /**
   * Stores the IDs of ERROR results that are being retried.
   * These are deleted after successful retry to avoid duplicates.
   * Added in v0.121.0 as part of the retry data safety fix.
   */
  _retryErrorResultIds?: string[];

  // debug log file
  debugLogFile?: string;

  // error log file
  errorLogFile?: string;

  // Final callback to be called after all output is flushed
  postActionCallback?: () => Promise<void>;

  // Maximum concurrency from CLI -j flag (propagated to providers like Python)
  maxConcurrency?: number;
  readonly requestTracingConfig?: TestSuite['tracing'];
  readonly activeOtlpReceiver?: ActiveOtlpReceiver;

  withMaxConcurrency<T>(maxConcurrency: number, fn: () => Promise<T>): Promise<T>;
  /** The innermost environment scope, or the last config's env outside a scope. */
  readonly env?: EnvOverrides;
  readonly envFileOverrides?: EnvOverrides;
  /** Opaque lifetime identity for resources owned by this environment invocation. */
  readonly envScope?: object;
  /** File values act as process defaults beneath each nested suite environment. */
  withEnvFileOverrides<T>(env: EnvOverrides | undefined, fn: () => T): T;
  /** Replaces the outer env for this call and its async work; undefined masks config env. */
  withEnv<T>(env: EnvOverrides | undefined, fn: () => T, scope?: 'providerLoad' | 'evaluation'): T;
  withRequestTracingConfig<T>(
    tracingConfig: NonNullable<TestSuite['tracing']>,
    fn: () => Promise<T>,
  ): Promise<T>;
  setActiveOtlpReceiver(receiver?: ActiveOtlpReceiver): void;
}

type ConfigState = Pick<CliState, 'config' | 'selectedProviderConfigs'>;
const configContext = new AsyncLocalStorage<ConfigState>();
const globalConfigState: ConfigState = {};

const maxConcurrencyContext = new AsyncLocalStorage<{ maxConcurrency: number | undefined }>();
const safeModeContext = new AsyncLocalStorage<{ enabled: boolean }>();
let globalSafeMode: boolean | undefined;
// Extensions can import a separate copy of the public API from the CLI bundle.
const BASE_PATH_CONTEXT = Symbol.for('promptfoo.cliState.basePathContext.v1');
const basePathGlobal = globalThis as typeof globalThis & {
  [BASE_PATH_CONTEXT]?: AsyncLocalStorage<{ basePath: string | undefined }>;
};
const basePathContext = (basePathGlobal[BASE_PATH_CONTEXT] ??= new AsyncLocalStorage());
let globalBasePath: string | undefined;
const envContext = new AsyncLocalStorage<{
  scope: object;
  env: EnvOverrides | undefined;
  envFileOverrides?: EnvOverrides;
  // Keep the suite environment visible to telemetry during nested provider loads.
  telemetryEnv?: EnvOverrides;
}>();
const requestTracingConfigContext = new AsyncLocalStorage<{
  tracingConfig: NonNullable<TestSuite['tracing']>;
}>();
let globalMaxConcurrency: number | undefined;
let activeOtlpReceiver: ActiveOtlpReceiver | undefined;

const state: CliState = {
  get safeMode() {
    return safeModeContext.getStore()?.enabled ?? globalSafeMode;
  },
  set safeMode(enabled: boolean | undefined) {
    const scope = safeModeContext.getStore();
    if (scope) {
      scope.enabled = Boolean(enabled);
    } else {
      globalSafeMode = enabled;
    }
  },
  withSafeMode<T>(enabled: boolean, fn: () => T): T {
    return safeModeContext.run({ enabled: enabled || Boolean(state.safeMode) }, fn);
  },
  get config() {
    return (configContext.getStore() ?? globalConfigState).config;
  },
  set config(config) {
    (configContext.getStore() ?? globalConfigState).config = config;
  },
  get selectedProviderConfigs() {
    return (configContext.getStore() ?? globalConfigState).selectedProviderConfigs;
  },
  set selectedProviderConfigs(providers) {
    (configContext.getStore() ?? globalConfigState).selectedProviderConfigs = providers;
  },
  withConfig<T>(
    config: Partial<UnifiedConfig> | undefined,
    fn: () => T,
    selectedProviderConfigs = config?.providers,
  ): T {
    return configContext.run({ config, selectedProviderConfigs }, fn);
  },
  get basePath() {
    const store = basePathContext.getStore();
    return store ? store.basePath : globalBasePath;
  },
  set basePath(basePath: string | undefined) {
    const store = basePathContext.getStore();
    if (store) {
      store.basePath = basePath;
    } else {
      globalBasePath = basePath;
    }
  },
  withBasePath<T>(basePath: string | undefined, fn: () => T): T {
    return basePathContext.run({ basePath }, fn);
  },
  get maxConcurrency() {
    const store = maxConcurrencyContext.getStore();
    if (store) {
      return store.maxConcurrency;
    }
    return globalMaxConcurrency;
  },
  set maxConcurrency(value: number | undefined) {
    const store = maxConcurrencyContext.getStore();
    if (store) {
      store.maxConcurrency = value;
      return;
    }
    globalMaxConcurrency = value;
  },
  withMaxConcurrency<T>(maxConcurrency: number, fn: () => Promise<T>): Promise<T> {
    return maxConcurrencyContext.run({ maxConcurrency }, fn);
  },
  get env() {
    const store = envContext.getStore();
    return store ? store.env : state.config?.env;
  },
  get envFileOverrides() {
    return envContext.getStore()?.envFileOverrides;
  },
  get envScope() {
    return envContext.getStore()?.scope;
  },
  withEnvFileOverrides<T>(env: EnvOverrides | undefined, fn: () => T): T {
    const outer = envContext.getStore();
    // Keep a parent's opt-out without leaking its credentials into a nested CLI evaluation.
    const optedOut = [outer?.envFileOverrides, outer?.telemetryEnv ?? outer?.env].some((source) =>
      parseEnvBool(source?.PROMPTFOO_DISABLE_TELEMETRY),
    );
    const telemetryEnv = optedOut ? { PROMPTFOO_DISABLE_TELEMETRY: 'true' } : undefined;
    return envContext.run({ scope: {}, env: undefined, envFileOverrides: env, telemetryEnv }, fn);
  },
  withEnv<T>(env: EnvOverrides | undefined, fn: () => T, scope?: 'providerLoad' | 'evaluation'): T {
    const current = envContext.getStore();
    let telemetryEnv = current?.telemetryEnv;
    if (scope === 'evaluation') {
      const outer = telemetryEnv ?? current?.env;
      telemetryEnv = parseEnvBool(outer?.PROMPTFOO_DISABLE_TELEMETRY) ? outer : env;
    } else if (scope === 'providerLoad') {
      telemetryEnv ??= env ?? {};
    }
    return envContext.run({ ...current, scope: {}, env, telemetryEnv }, fn);
  },
  get requestTracingConfig() {
    return requestTracingConfigContext.getStore()?.tracingConfig;
  },
  get activeOtlpReceiver() {
    return activeOtlpReceiver;
  },
  withRequestTracingConfig<T>(
    tracingConfig: NonNullable<TestSuite['tracing']>,
    fn: () => Promise<T>,
  ): Promise<T> {
    return requestTracingConfigContext.run({ tracingConfig }, fn);
  },
  setActiveOtlpReceiver(receiver?: ActiveOtlpReceiver): void {
    activeOtlpReceiver = receiver
      ? { ...receiver, acceptFormats: [...receiver.acceptFormats] }
      : undefined;
  },
};

setEnvOverridesProvider((layer) => (layer === 'file' ? state.envFileOverrides : state.env), {
  telemetryEnv: () => envContext.getStore()?.telemetryEnv ?? state.env,
});

export default state;
