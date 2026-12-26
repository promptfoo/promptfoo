import * as fsPromises from 'fs/promises';
import * as path from 'path';
import process from 'process';

import $RefParser from '@apidevtools/json-schema-ref-parser';
import chalk from 'chalk';
import dedent from 'dedent';
import { globSync } from 'glob/raw';
import Clone from 'rfdc';
import { z } from 'zod';
import { validateAssertions } from '../../assertions/validateAssertions';
import cliState from '../../cliState';
import { getEnvBool, isCI, isTemplateProcessEnvDisabled } from '../../envars';
import { clearCjsModuleCache, ensureTypescriptLoader, importModule } from '../../esm';
import {
  applyInputTransform,
  buildScenarioTests,
  getExtensionHookName,
  getTestVarCombinations,
} from '../../evaluatorHelpers';
import logger from '../../logger';
import { readPrompts } from '../../prompts/index';
import { loadApiProviders, resolveProviderConfigs } from '../../providers/index';
import telemetry from '../../telemetry';
import {
  type Assertion,
  type CommandLineOptions,
  CommandLineOptionsSchema,
  type EvalRuntimeOptions,
  EvaluateOptionsSchema,
  type Prompt,
  type ProviderOptions,
  ProvidersSchema,
  type RedteamPluginObject,
  type RedteamStrategyObject,
  type Scenario,
  type TestCase,
  type TestSuite,
  type TestSuiteConfig,
  TestSuiteConfigSchema,
  type UnifiedConfig,
  UnifiedConfigSchema,
} from '../../types/index';
import { isApiProvider } from '../../types/providers';
import { localFilePath, maybeLoadFromExternalFile, pathExists } from '../../util/file';
import { isJavascriptFile } from '../../util/fileExtensions';
import { readFilters, renderEnvOnlyInObject } from '../../util/index';
import invariant from '../../util/invariant';
import { PromptSchema } from '../../validators/prompts';
import { extractRuntimeVars, getTestCaseDeduplicationKey } from '../comparison';
import { filterPrompts } from '../eval/filterPrompts';
import {
  excludedProviderIdentities,
  filterProviderConfigs,
  getProviderIdAndLabel,
} from '../eval/filterProviders';
import { type FilterOptions, filterTests } from '../eval/filterTests';
import { promptfooCommand } from '../promptfooCommand';
import { preserveTracingCredentialReferences } from '../sanitizer';
import {
  isRemoteTestsReference,
  readTest,
  readTestConfig,
  readTestConfigs,
  readTests,
} from '../testCaseReader';
import {
  type PromptReferenceSource,
  validateTestPromptReferences,
} from '../validateTestPromptReferences';
import { validateTestProviderReferences } from '../validateTestProviderReferences';
import { loadYaml } from '../yamlLoad';
import { DEFAULT_CONFIG_EXTENSIONS } from './extensions';

const clone = Clone({ circles: true });

type ConfigResolutionLogLevel = 'error' | 'warn';

interface ConfigResolutionErrorOptions {
  cliMessage?: string;
  logLevel?: ConfigResolutionLogLevel;
}

export class ConfigResolutionError extends Error {
  readonly cliMessage: string;
  readonly logLevel: ConfigResolutionLogLevel;

  constructor(message: string, options: ConfigResolutionErrorOptions = {}) {
    super(message);
    this.name = 'ConfigResolutionError';
    this.cliMessage = options.cliMessage ?? message;
    this.logLevel = options.logLevel === 'warn' ? 'warn' : 'error';
  }
}

export function logConfigResolutionError(error: ConfigResolutionError, prefix?: string): void {
  logger[error.logLevel](prefix ? `${prefix}${error.cliMessage}` : error.cliMessage);
}

function normalizeConfiguredCommandLineOptions(
  commandLineOptions: Partial<CommandLineOptions> | undefined,
  configDescription: string,
): Partial<CommandLineOptions> | undefined {
  if (commandLineOptions === undefined) {
    return undefined;
  }

  const validationResult = CommandLineOptionsSchema.partial().safeParse(commandLineOptions);
  if (!validationResult.success) {
    throw new ConfigResolutionError(
      `Invalid commandLineOptions in ${configDescription}:\n${z.prettifyError(validationResult.error)}`,
    );
  }

  return Object.fromEntries(
    Object.entries(validationResult.data).filter(([key]) => key in commandLineOptions),
  );
}

function deriveScenarioSampleSeed(seed: number, scenarioIndex: number): number {
  const tupleSeed = `${seed}:${scenarioIndex}`;
  let state = 2166136261;
  for (let i = 0; i < tupleSeed.length; i++) {
    state = Math.imul(state ^ tupleSeed.charCodeAt(i), 16777619);
  }

  return state >>> 0;
}

/**
 * Type guard to check if a test case has vars property
 */
function isTestCaseWithVars(test: unknown): test is { vars: Record<string, unknown> } {
  return typeof test === 'object' && test !== null && 'vars' in test;
}

function firstTargetHasInputs(providers: UnifiedConfig['providers'] | undefined): boolean {
  if (!Array.isArray(providers)) {
    return false;
  }

  const firstProvider = providers[0];
  if (typeof firstProvider !== 'object' || firstProvider === null || !('inputs' in firstProvider)) {
    return false;
  }

  const inputs = firstProvider.inputs;
  return typeof inputs === 'object' && inputs !== null && Object.keys(inputs).length > 0;
}

/**
 * When --providers is used alongside a config file that has providers defined,
 * maps each CLI provider token to a matching config provider (preserving its config
 * options like num_ctx, temperature). Unmatched tokens are kept as bare strings.
 *
 * Matching priority per token:
 * 1. Exact match on provider id
 * 2. Exact match on provider label
 * 3. Provider-prefix match: config id ends with `:cliProvider` (e.g. CLI `llama3.1:8b`
 *    matches config `ollama:llama3.1:8b`). First match wins if multiple configs share a suffix.
 * 4. No match: keep raw CLI string for fresh provider creation
 */
export function resolveCliProvidersWithConfig(
  cliProviders: string[],
  configProviders: UnifiedConfig['providers'],
): UnifiedConfig['providers'] {
  if (!configProviders || !Array.isArray(configProviders)) {
    return cliProviders;
  }

  // Pre-compute id/label for each config provider once, rather than
  // re-calling getProviderIdAndLabel on every find() iteration.
  const indexed = configProviders.map((cp, i) => ({
    provider: cp,
    ...getProviderIdAndLabel(cp, i),
  }));

  return cliProviders.map((cliProvider) => {
    // Separate passes enforce documented priority so an exact id match
    // is always preferred over a suffix match earlier in the array.
    const exactId = indexed.find((entry) => entry.id === cliProvider);
    if (exactId) {
      return exactId.provider;
    }

    const exactLabel = indexed.find((entry) => entry.label === cliProvider);
    if (exactLabel) {
      return exactLabel.provider;
    }

    const prefixMatch = indexed.find((entry) => entry.id.endsWith(':' + cliProvider));
    if (prefixMatch) {
      return prefixMatch.provider;
    }

    return cliProvider;
  });
}

export async function dereferenceConfig(rawConfig: UnifiedConfig): Promise<UnifiedConfig> {
  if (getEnvBool('PROMPTFOO_DISABLE_REF_PARSER')) {
    return rawConfig;
  }

  // Track and delete tools[i].function for each tool, preserving the rest of the properties
  // https://github.com/promptfoo/promptfoo/issues/364

  // Remove parameters from functions and tools to prevent dereferencing
  const extractFunctionParameters = (functions: { parameters?: object }[]) => {
    return functions.map((func) => {
      const { parameters } = func;
      delete func.parameters;
      return { parameters };
    });
  };

  const extractToolParameters = (tools: { function?: { parameters?: object } }[]) => {
    return tools.map((tool) => {
      const { parameters } = tool.function || {};
      if (tool.function?.parameters) {
        delete tool.function.parameters;
      }
      return { parameters };
    });
  };

  // Restore parameters to functions and tools after dereferencing
  const restoreFunctionParameters = (
    functions: { parameters?: object }[],
    parametersList: { parameters?: object }[],
  ) => {
    functions.forEach((func, index) => {
      if (parametersList[index]?.parameters) {
        func.parameters = parametersList[index].parameters;
      }
    });
  };

  const restoreToolParameters = (
    tools: { function?: { parameters?: object } }[],
    parametersList: { parameters?: object }[],
  ) => {
    tools.forEach((tool, index) => {
      if (parametersList[index]?.parameters) {
        tool.function = tool.function || {};
        tool.function.parameters = parametersList[index].parameters;
      }
    });
  };

  const functionsParametersList: { parameters?: object }[][] = [];
  const toolsParametersList: { parameters?: object }[][] = [];

  if (Array.isArray(rawConfig.providers)) {
    rawConfig.providers.forEach((provider, providerIndex) => {
      if (typeof provider === 'string') {
        return;
      }
      if (typeof provider === 'function') {
        return;
      }
      if (!provider.config) {
        // Handle when provider is a map
        provider = Object.values(provider)[0] as ProviderOptions;
      }

      // Handle dereferencing for inline tools, but skip external file paths (which are just strings)
      if (Array.isArray(provider.config?.functions)) {
        functionsParametersList[providerIndex] = extractFunctionParameters(
          provider.config.functions,
        );
      }

      if (Array.isArray(provider.config?.tools)) {
        toolsParametersList[providerIndex] = extractToolParameters(provider.config.tools);
      }
    });
  }

  // Dereference JSON
  const config = (await $RefParser.dereference(rawConfig)) as unknown as UnifiedConfig;

  // Restore functions and tools parameters
  if (Array.isArray(config.providers)) {
    config.providers.forEach((provider, index) => {
      if (typeof provider === 'string') {
        return;
      }
      if (typeof provider === 'function') {
        return;
      }
      if (!provider.config) {
        // Handle when provider is a map
        provider = Object.values(provider)[0] as ProviderOptions;
      }

      if (functionsParametersList[index]) {
        provider.config.functions = provider.config.functions || [];
        restoreFunctionParameters(provider.config.functions, functionsParametersList[index]);
      }

      if (toolsParametersList[index]) {
        provider.config.tools = provider.config.tools || [];
        restoreToolParameters(provider.config.tools, toolsParametersList[index]);
      }
    });
  }
  return config;
}

/**
 * Renders environment variable templates in a config object using two-pass rendering.
 * This handles nested templates in config.env (fixes #7079).
 *
 * Pass 1: Render config.env values using process/env-file defaults
 * Pass 2: Render full config using pre-rendered config.env as overrides
 *
 * @param config - The config object to render
 * @returns The config with env templates rendered
 */
export function renderConfigEnvTemplates<T extends { env?: Record<string, string> }>(config: T): T {
  return cliState.withEnv(config.env, () => renderConfigEnvTemplatesInScope(config));
}

function renderConfigEnvTemplatesInScope<T extends { env?: Record<string, string> }>(config: T): T {
  // Respect PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS - use empty object if disabled
  const processEnvDisabled = isTemplateProcessEnvDisabled();
  const baseEnvForFirstPass = processEnvDisabled
    ? {}
    : { ...process.env, ...cliState.envFileOverrides };

  // First pass: render config.env from process/file defaults (replaceBase=true)
  // This avoids pulling stale cliState.config?.env in watch/reload scenarios
  const rawConfigEnv = config.env;
  const renderedConfigEnv = rawConfigEnv
    ? (renderEnvOnlyInObject(rawConfigEnv, baseEnvForFirstPass, true) as Record<string, string>)
    : undefined;

  // Filter out undefined values from renderedConfigEnv (common in JS configs: env: { FOO: process.env.FOO })
  // Note: To explicitly mask a process.env var, use empty string instead of undefined
  const filteredConfigEnv = renderedConfigEnv
    ? Object.fromEntries(Object.entries(renderedConfigEnv).filter(([, v]) => v !== undefined))
    : undefined;

  // Second pass: render full config using pre-rendered config.env as overrides
  const renderedConfig = cliState.withEnv(filteredConfigEnv, () =>
    renderEnvOnlyInObject(config, filteredConfigEnv),
  );
  preserveTracingCredentialReferences(
    config as Partial<UnifiedConfig>,
    renderedConfig as Partial<UnifiedConfig>,
  );
  return renderedConfig;
}

export async function readConfig(configPath: string): Promise<UnifiedConfig> {
  return cliState.withEnv(undefined, () => readConfigInScope(configPath));
}

type LoadedConfig = UnifiedConfig & {
  targets?: UnifiedConfig['providers'];
  plugins?: RedteamPluginObject[];
  strategies?: RedteamStrategyObject[];
};

async function readConfigInScope(
  configPath: string,
  cacheCjsFallback = false,
): Promise<UnifiedConfig> {
  let ret: LoadedConfig;
  const ext = path.parse(configPath).ext;
  const isDeclarative = ext === '.json' || ext === '.yaml' || ext === '.yml';
  if (isDeclarative) {
    const rawConfig = loadYaml(await fsPromises.readFile(configPath, 'utf-8')) ?? {};
    ret = await dereferenceConfig(rawConfig as UnifiedConfig);
  } else if (isJavascriptFile(configPath)) {
    // importModule normalizes ERR_MODULE_NOT_FOUND to ENOENT for missing files
    ret = cacheCjsFallback
      ? await importModule(configPath, undefined, { cacheCjsFallback: true })
      : await importModule(configPath);
  } else {
    throw new Error(`Unsupported configuration file format: ${ext}`);
  }

  try {
    return normalizeLoadedConfig(ret, configPath, isDeclarative);
  } catch (error) {
    if (cacheCjsFallback) {
      // A failed default-config load must be retryable after the file is repaired.
      clearCjsModuleCache({ path: configPath, exports: ret });
    }
    throw error;
  }
}

function normalizeLoadedConfig(
  ret: LoadedConfig,
  configPath: string,
  isDeclarative: boolean,
): UnifiedConfig {
  // Render environment variable templates (e.g., {{ env.VAR }}) before validation.
  // This allows env vars to be used in paths and other config values.
  // Runtime templates like {{ vars.x }} are preserved for later evaluation.
  // JS configs use the same rendering path as declarative configs.
  // This ensures consistent behavior across config file types.
  ret = renderConfigEnvTemplates(ret);
  const normalizedCommandLineOptions = normalizeConfiguredCommandLineOptions(
    ret.commandLineOptions,
    `configuration file ${configPath}`,
  );
  if (normalizedCommandLineOptions !== undefined) {
    ret = { ...ret, commandLineOptions: normalizedCommandLineOptions };
  }

  // Validator requires `prompts`, but prompts is not actually required for redteam.
  // We create a relaxed schema for validation that makes prompts optional
  const validationSchema = isDeclarative
    ? TestSuiteConfigSchema.extend({
        evaluateOptions: EvaluateOptionsSchema.optional(),
        commandLineOptions: CommandLineOptionsSchema.partial().optional(),
        providers: ProvidersSchema.optional(),
        targets: ProvidersSchema.optional(),
        prompts: TestSuiteConfigSchema.shape.prompts.optional(),
      }).refine(
        (data) => {
          const hasTargets = data.targets !== undefined;
          const hasProviders = data.providers !== undefined;
          return (hasTargets && !hasProviders) || (!hasTargets && hasProviders);
        },
        {
          message: "Exactly one of 'targets' or 'providers' must be provided, but not both",
        },
      )
    : UnifiedConfigSchema;
  const validationResult = validationSchema.safeParse(ret);
  if (!validationResult.success) {
    logger.warn(
      `Invalid configuration file ${configPath}:\n${z.prettifyError(validationResult.error)}`,
    );
  }

  if (ret.targets) {
    logger.debug(`Rewriting config.targets to config.providers`);
    ret.providers = ret.targets;
    delete ret.targets;
  }
  if (ret.plugins) {
    logger.debug(`Rewriting config.plugins to config.redteam.plugins`);
    ret.redteam = ret.redteam || {};
    ret.redteam.plugins = ret.plugins;
    delete ret.plugins;
  }
  if (ret.strategies) {
    logger.debug(`Rewriting config.strategies to config.redteam.strategies`);
    ret.redteam = ret.redteam || {};
    ret.redteam.strategies = ret.strategies;
    delete ret.strategies;
  }
  if (!ret.prompts) {
    logger.debug(`Setting default prompt because there is no \`prompts\` field`);
    const hasAnyPrompt =
      // Allow no tests
      !ret.tests ||
      // Allow any string
      typeof ret.tests === 'string' ||
      // Check the array for `prompt` vars
      (Array.isArray(ret.tests) &&
        ret.tests.some(
          (test) => isTestCaseWithVars(test) && Object.keys(test.vars || {}).includes('prompt'),
        ));
    const usesMultiInputTargets = firstTargetHasInputs(ret.providers);

    if (!hasAnyPrompt && !usesMultiInputTargets) {
      logger.warn(
        `Warning: Expected top-level "prompts" property in config or a test variable named "prompt"`,
      );
    }
    ret.prompts = ['{{prompt}}'];
  }
  if (ret.basePath !== undefined) {
    ret.basePath = path.resolve(path.dirname(path.resolve(configPath)), ret.basePath);
  }
  return ret;
}

export async function maybeReadConfig(configPath: string): Promise<UnifiedConfig | undefined> {
  try {
    // Later JS configs can rely on the loader initialized by a missing TS candidate.
    await ensureTypescriptLoader(configPath);
    if (!(await pathExists(configPath))) {
      return undefined;
    }
    return await cliState.withEnv(undefined, () => readConfigInScope(configPath, true));
  } catch (error) {
    // If file doesn't exist, return undefined
    // Note: readConfig normalizes ERR_MODULE_NOT_FOUND to ENOENT for missing JS/TS files
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function readPromptReferenceSources(configPaths: string[]): Promise<PromptReferenceSource[]> {
  const sources: PromptReferenceSource[] = [];
  for (const configPath of configPaths) {
    const resolvedPath = path.resolve(process.cwd(), configPath);
    const globPaths =
      globSync(resolvedPath, {
        windowsPathsNoEscape: true,
      }) ?? [];

    for (const globPath of globPaths) {
      const ext = path.parse(globPath).ext;
      if (ext !== '.yaml' && ext !== '.yml') {
        continue;
      }
      sources.push({
        path: globPath,
        content: await fsPromises.readFile(globPath, 'utf-8'),
      });
    }
  }

  return sources;
}

/**
 * Build a dedupe key for a provider entry. Provider functions and instances
 * whose behavior is identity-sensitive use reference identity. Provider option
 * objects that contain functions serialize those function references into the
 * key because config normalization may clone the surrounding object.
 *
 * This allows repeated executable configs to dedupe while preserving configs
 * that differ only by their transform or other function fields.
 */
function providerDedupeKey(provider: unknown, functionIds: Map<Function, number>): unknown {
  if (typeof provider === 'string') {
    return provider;
  }
  if (typeof provider === 'function' || isApiProvider(provider)) {
    return provider;
  }
  try {
    return JSON.stringify(provider, (_key, value) => {
      if (typeof value !== 'function') {
        return value;
      }
      let id = functionIds.get(value);
      if (id === undefined) {
        id = functionIds.size;
        functionIds.set(value, id);
      }
      return { __promptfooFunctionReference: id };
    });
  } catch {
    return provider;
  }
}

/** Reads config files and resolves their tests using the combined environment. */
export async function combineConfigs(configPaths: string[]): Promise<UnifiedConfig> {
  const { config, testSources } = await prepareCombinedConfig(configPaths);
  return { ...config, tests: await readTestSources(testSources, config.env) };
}

type TestSource = { tests: TestSuiteConfig['tests']; basePath: string };

async function readTestSources(
  sources: TestSource[],
  env: TestSuite['env'],
  loadProviders = true,
): Promise<TestCase[]> {
  const read = loadProviders ? readTests : readTestConfigs;
  const tests: TestCase[] = [];
  for (const source of sources) {
    try {
      tests.push(...(await read(source.tests, source.basePath, env)));
    } catch (error) {
      throw new ConfigResolutionError(
        `Failed to load tests from ${source.basePath || process.cwd()}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return tests;
}

/** Combines declarative config and keeps each test source's directory for loading and watch. */
async function prepareCombinedConfig(
  configPaths: string[],
): Promise<{ config: UnifiedConfig; testSources: TestSource[]; promptBasePaths: string[] }> {
  const configSources: { config: UnifiedConfig; basePath: string }[] = [];
  for (const configPath of configPaths) {
    const resolvedPath = path.resolve(process.cwd(), configPath);

    const globPaths = globSync(resolvedPath, {
      windowsPathsNoEscape: true,
    });

    if (globPaths.length === 0) {
      throw new Error(
        `No configuration file found at ${configPath}. Run "${promptfooCommand('init')}" to create one or pass --config path/to/promptfooconfig.yaml.`,
      );
    }
    for (const globPath of globPaths) {
      const config = await readConfig(globPath);
      configSources.push({ config, basePath: config.basePath ?? path.dirname(globPath) });
    }
  }

  const configs = configSources.map(({ config }) => config);
  const combinedEnv = configs.reduce((env, config) => ({ ...env, ...config.env }), {});
  const providers: UnifiedConfig['providers'] = [];
  const seenProviders = new Set<unknown>();
  const functionIds = new Map<Function, number>();
  configs.forEach((config) => {
    invariant(
      typeof config.providers !== 'function',
      'Providers cannot be a function for multiple configs',
    );
    if (typeof config.providers === 'string') {
      if (!seenProviders.has(config.providers)) {
        providers.push(config.providers);
        seenProviders.add(config.providers);
      }
    } else if (Array.isArray(config.providers)) {
      config.providers.forEach((provider) => {
        const key = providerDedupeKey(provider, functionIds);
        if (!seenProviders.has(key)) {
          providers.push(provider);
          seenProviders.add(key);
        }
      });
    }
  });

  const extensions: UnifiedConfig['extensions'] = [];
  for (const config of configs) {
    if (Array.isArray(config.extensions)) {
      extensions.push(...config.extensions);
    }
  }
  if (extensions.length > 1 && configs.length > 1) {
    console.warn(
      'Warning: Multiple configurations and extensions detected. Currently, all extensions are run across all configs and do not respect their original promptfooconfig. Please file an issue on our GitHub repository if you need support for this use case.',
    );
  }

  let redteam: UnifiedConfig['redteam'] | undefined;
  for (const config of configs) {
    if (config.redteam) {
      if (!redteam) {
        redteam = {
          plugins: [],
          strategies: [],
        };
      }
      for (const redteamKey of Object.keys(config.redteam) as Array<keyof typeof redteam>) {
        if (['entities', 'plugins', 'strategies'].includes(redteamKey)) {
          if (Array.isArray(config.redteam[redteamKey])) {
            const currentValue = redteam[redteamKey] || [];
            const newValue = config.redteam[redteamKey];
            if (Array.isArray(newValue)) {
              (redteam[redteamKey] as unknown[]) = [
                ...new Set([...(currentValue as unknown[]), ...(newValue as unknown[])]),
              ].sort();
            }
          }
        } else {
          (redteam as Record<string, unknown>)[redteamKey] =
            config.redteam[redteamKey as keyof typeof config.redteam];
        }
      }
    }
  }

  const configsAreStringOrArray = configs.every(
    (config) => typeof config.prompts === 'string' || Array.isArray(config.prompts),
  );

  const promptLabels = configsAreStringOrArray ? undefined : new Map<string, string>();
  const promptBasePaths = new Map<string | Prompt, string>();

  const resolveConfigPath = (basePath: string, reference: string): string => {
    if (reference.includes('{{')) {
      reference = cliState.withEnv(combinedEnv, () => renderEnvOnlyInObject(reference));
    }
    if (reference.includes('{{') || isRemoteTestsReference(reference)) {
      return reference;
    }
    const prefix = reference.startsWith('file://') ? 'file://' : '';
    return prefix + path.resolve(basePath, localFilePath(reference));
  };

  const resolveNestedFileReferences = (basePath: string, value: unknown): unknown => {
    if (typeof value === 'string') {
      return value.startsWith('file://') ? resolveConfigPath(basePath, value) : value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => resolveNestedFileReferences(basePath, item));
    }
    if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
      return Object.fromEntries(
        Object.entries(value).map(([key, item]) => [
          key,
          resolveNestedFileReferences(basePath, item),
        ]),
      );
    }
    return value;
  };

  const makeAbsolute = (basePath: string, prompt: string | Prompt) => {
    if (typeof prompt === 'string') {
      return prompt.startsWith('file://') ? resolveConfigPath(basePath, prompt) : prompt;
    }
    if (prompt.id) {
      return {
        ...prompt,
        // Resolve the file to read independently from its authored identity. Glob IDs
        // are also used by provider/test prompt filters and must survive relocation.
        ...(prompt.id.startsWith('file://') && {
          raw: prompt.raw ?? resolveConfigPath(basePath, prompt.id),
        }),
      };
    }
    if (PromptSchema.safeParse(prompt).success) {
      return prompt;
    }
    throw new Error(`Invalid prompt object: ${JSON.stringify(prompt)}`);
  };

  const makeTestAbsolute = (basePath: string, test: unknown): unknown => {
    if (typeof test === 'string') {
      return resolveConfigPath(basePath, test);
    }
    if (!test || typeof test !== 'object') {
      return test;
    }
    if ('path' in test && typeof test.path === 'string') {
      return {
        ...test,
        path: resolveConfigPath(basePath, test.path),
        ...('config' in test && { config: resolveNestedFileReferences(basePath, test.config) }),
      };
    }
    const source = test as TestCase;
    // Keep grader IDs unchanged so references can reuse configured providers.
    return {
      ...source,
      ...(source.vars && {
        vars:
          typeof source.vars === 'string'
            ? resolveConfigPath(basePath, source.vars)
            : Array.isArray(source.vars)
              ? source.vars.map((value) => resolveConfigPath(basePath, value))
              : resolveNestedFileReferences(basePath, source.vars),
      }),
      ...(typeof source.provider === 'string' &&
        source.provider.startsWith('file://') && {
          provider: resolveConfigPath(basePath, source.provider),
        }),
      ...(typeof source.provider === 'object' &&
        typeof source.provider?.id === 'string' &&
        source.provider.id.startsWith('file://') && {
          provider: { ...source.provider, id: resolveConfigPath(basePath, source.provider.id) },
        }),
    };
  };

  const addPrompt = (basePath: string, source: string | Prompt) => {
    const prompt = makeAbsolute(basePath, source);
    if (!promptBasePaths.has(prompt)) {
      promptBasePaths.set(prompt, basePath);
    }
    if (typeof prompt !== 'string' && !prompt.id && !PromptSchema.safeParse(prompt).success) {
      throw new Error('Invalid prompt object');
    }
  };
  configSources.forEach(({ config, basePath }) => {
    if (typeof config.prompts === 'string') {
      invariant(!promptLabels, 'Cannot mix string and map-type prompts');
      addPrompt(basePath, config.prompts);
    } else if (Array.isArray(config.prompts)) {
      invariant(!promptLabels, 'Cannot mix configs with map and array-type prompts');
      config.prompts.forEach((prompt) => {
        invariant(
          typeof prompt === 'string' ||
            (typeof prompt === 'object' &&
              (typeof prompt.raw === 'string' || typeof prompt.label === 'string')),
          `Invalid prompt: ${JSON.stringify(prompt)}. Prompts must be either a string or an object with a 'raw' or 'label' string property.`,
        );
        addPrompt(basePath, prompt as string | Prompt);
      });
    } else {
      // Object format such as { 'prompts/prompt1.txt': 'foo', 'prompts/prompt2.txt': 'bar' }
      invariant(promptLabels, 'Cannot mix configs with map and array-type prompts');
      for (const [prompt, label] of Object.entries(config.prompts)) {
        const absolutePrompt = prompt.startsWith('file://')
          ? resolveConfigPath(basePath, prompt)
          : prompt;
        promptBasePaths.set(absolutePrompt, basePath);
        promptLabels.set(absolutePrompt, label);
      }
    }
  });
  const prompts = promptLabels
    ? Object.fromEntries(promptLabels)
    : Array.from(promptBasePaths.keys());

  let scenarios: UnifiedConfig['scenarios'];
  for (const { config, basePath } of configSources) {
    if (config.scenarios === undefined) {
      continue;
    }
    scenarios ??= [];
    for (const source of [config.scenarios].flat()) {
      const loaded =
        typeof source === 'string' && source.startsWith('file://')
          ? await cliState.withBasePath(basePath, () =>
              cliState.withEnv(combinedEnv, () => maybeLoadFromExternalFile(source)),
            )
          : source;
      for (const scenario of [loaded].flat()) {
        scenarios.push(
          typeof scenario === 'object' && scenario?.tests
            ? {
                ...scenario,
                ...(Array.isArray(scenario.config) && {
                  config: scenario.config.map((test: unknown) => makeTestAbsolute(basePath, test)),
                }),
                tests: [scenario.tests].flat().map((test) => makeTestAbsolute(basePath, test)),
              }
            : scenario,
        );
      }
    }
  }

  // Combine all configs into a single UnifiedConfig
  const combinedConfig: UnifiedConfig = {
    tags: configs.reduce((prev, curr) => ({ ...prev, ...curr.tags }), {}),
    basePath: configSources[0]?.basePath,
    description: configs.map((config) => config.description).join(', '),
    providers,
    prompts,
    tests: [],
    scenarios,
    defaultTest: configSources.reduce((prev: Partial<TestCase> | string | undefined, source) => {
      const { config: curr, basePath } = source;
      // The last file default wins; inline defaults only merge when no file was selected.
      if (typeof curr.defaultTest === 'string') {
        return makeTestAbsolute(basePath, curr.defaultTest) as string;
      }
      // If prev is already a string (file reference), keep it
      if (typeof prev === 'string') {
        return prev;
      }
      // If neither prev nor curr has defaultTest, return undefined
      if (!prev && !curr.defaultTest) {
        return undefined;
      }
      // Otherwise merge objects
      const currDefaultTest = typeof curr.defaultTest === 'object' ? curr.defaultTest : {};
      const prevObj = typeof prev === 'object' ? prev : {};
      return {
        ...prevObj,
        ...currDefaultTest,
        vars: { ...prevObj?.vars, ...currDefaultTest?.vars },
        assert: [...(prevObj?.assert || []), ...(currDefaultTest?.assert || [])],
        options: { ...prevObj?.options, ...currDefaultTest?.options },
        metadata: { ...prevObj?.metadata, ...currDefaultTest?.metadata },
      };
    }, undefined) as UnifiedConfig['defaultTest'],
    derivedMetrics: configs.reduce<UnifiedConfig['derivedMetrics']>((prev, curr) => {
      if (curr.derivedMetrics) {
        return [...(prev ?? []), ...curr.derivedMetrics];
      }
      return prev;
    }, undefined),
    nunjucksFilters: configs.reduce((prev, curr) => ({ ...prev, ...curr.nunjucksFilters }), {}),
    env: combinedEnv,
    evaluateOptions: configs.reduce((prev, curr) => ({ ...prev, ...curr.evaluateOptions }), {}),
    outputPath: configs.flatMap((config) =>
      typeof config.outputPath === 'string'
        ? [config.outputPath]
        : Array.isArray(config.outputPath)
          ? config.outputPath
          : [],
    ),
    commandLineOptions: configs.reduce(
      (prev, curr) => ({ ...prev, ...curr.commandLineOptions }),
      {},
    ),
    extensions,
    redteam,
    metadata: configs.reduce((prev, curr) => ({ ...prev, ...curr.metadata }), {}),
    sharing: (() => {
      if (configs.some((config) => config.sharing === false)) {
        return false;
      }

      const sharingConfig = configs.find((config) => typeof config.sharing === 'object');
      return sharingConfig ? sharingConfig.sharing : undefined;
    })(),
    tracing: configs.find((config) => config.tracing)?.tracing,
  };

  return {
    config: combinedConfig,
    promptBasePaths: (Array.isArray(prompts) ? prompts : Object.keys(prompts)).map(
      (prompt) => promptBasePaths.get(prompt as string | Prompt) ?? configSources[0].basePath,
    ),
    testSources: configSources.map(({ config, basePath }) => ({
      tests: config.tests,
      basePath,
    })),
  };
}

async function readAssertions(filePath: string): Promise<Assertion[]> {
  try {
    const assertions = loadYaml(await fsPromises.readFile(filePath, 'utf-8')) as Assertion[];
    if (!Array.isArray(assertions) || assertions[0]?.type === undefined) {
      throw new Error('Assertions file must be an array of assertion objects');
    }
    return assertions;
  } catch (err) {
    throw new Error(`Failed to read assertions from ${filePath}:\n${err}`);
  }
}

/**
 * @param type - The type of configuration file. Incrementally implemented; currently supports `DatasetGeneration`.
 *  TODO(Optimization): Perform type-specific validation e.g. using Zod schemas for data model variants.
 */
export async function resolveConfigs(
  cmdObj: ConfigOptions,
  _defaultConfig: Partial<UnifiedConfig>,
  type?: 'DatasetGeneration' | 'AssertionGeneration',
): Promise<{
  testSuite: TestSuite;
  config: Partial<UnifiedConfig>;
  basePath: string;
  commandLineOptions?: Partial<CommandLineOptions>;
  selectedProviderConfigs?: TestSuiteConfig['providers'];
  testSources?: TestSource[];
}> {
  let fileConfig: Partial<UnifiedConfig> = {};
  let testSources: TestSource[] | undefined;
  let promptBasePaths: string[] | undefined;
  let defaultConfig = _defaultConfig;
  const configPaths = cmdObj.config;
  let promptReferenceSources: PromptReferenceSource[] = [];
  if (configPaths) {
    const prepared = await prepareCombinedConfig(configPaths);
    fileConfig = prepared.config;
    promptBasePaths = prepared.promptBasePaths;
    testSources = cmdObj.tests || cmdObj.vars || cmdObj.assertions ? [] : prepared.testSources;
    promptReferenceSources = await readPromptReferenceSources(configPaths);
    // The user has provided a config file, so we do not want to use the default config.
    defaultConfig = {};
  }
  const resolved = await cliState.withBasePath(undefined, () =>
    cliState.withEnv(fileConfig.env || defaultConfig.env || {}, () =>
      cliState.withConfig({ ...defaultConfig, ...fileConfig }, () =>
        resolveLoadedConfig(
          cmdObj,
          fileConfig,
          defaultConfig,
          promptReferenceSources,
          type,
          testSources,
          promptBasePaths,
        ),
      ),
    ),
  );
  cliState.basePath = resolved.basePath;
  cliState.config = resolved.config;
  cliState.selectedProviderConfigs = resolved.selectedProviderConfigs;
  return {
    ...resolved,
    testSources: testSources ?? [{ tests: defaultConfig.tests, basePath: resolved.basePath }],
  };
}

/**
 * YAML and JSON configs may give `env` values as numbers or booleans. Environment values
 * are strings, and the resolved suite is validated as such.
 */
function stringifyEnvValues(env: UnifiedConfig['env']): TestSuite['env'] {
  if (!env) {
    return env;
  }
  return Object.fromEntries(
    Object.entries(env as Record<string, unknown>).map(([key, value]) => [
      key,
      typeof value === 'number' || typeof value === 'boolean' ? String(value) : value,
    ]),
  ) as TestSuite['env'];
}

export function getResultFilters(options: Partial<CommandLineOptions>) {
  const {
    filterFailing: failing,
    filterFailingOnly: failingOnly,
    filterErrorsOnly: errorsOnly,
  } = options;
  return failing || failingOnly || errorsOnly ? { failing, failingOnly, errorsOnly } : undefined;
}

type ConfigOptions = Partial<CommandLineOptions> & {
  testSelection?: Pick<TestSuite, 'tests' | 'scenarios' | 'defaultTest'> & {
    source: NonNullable<EvalRuntimeOptions['testSelection']>;
  };
};

function markSourceTest(test: TestCase, sourceTestIndex: number) {
  test.metadata = {
    ...test.metadata,
    __promptfoo: { ...test.metadata?.__promptfoo, sourceTestIndex },
  };
}

// A repeat or expansion on an earlier passing test shifts the index of every
// later error. Allow grading changes, but keep the saved row layout.
function checkExpansion(current?: TestCase, saved?: TestCase) {
  const layout = (test?: TestCase) => [
    test?.options?.repeat,
    test?.options?.disableVarExpansion,
    test?.options?.transformVars,
  ];
  if (JSON.stringify(layout(current)) !== JSON.stringify(layout(saved))) {
    throw new ConfigResolutionError(
      'The retry config changed test expansion. Existing ERROR results were preserved.',
    );
  }
}

function restoreTestSelection(tests: TestCase[], saved: TestCase[]) {
  const byKey = new Map<string, TestCase | undefined>();
  for (const test of tests) {
    const key = getTestCaseDeduplicationKey(test);
    byKey.set(key, byKey.has(key) ? undefined : test);
  }
  return saved.map((test) => {
    const key = getTestCaseDeduplicationKey(test);
    const current = byKey.get(key);
    byKey.delete(key);
    if (!current) {
      throw new ConfigResolutionError(
        'The retry config is missing a previously selected test or has ambiguous matches. Existing ERROR results were preserved.',
      );
    }
    checkExpansion(current, test);
    return { ...current, vars: test.vars, metadata: test.metadata };
  });
}

// beforeAll hooks can update a test shared by several rows by its authored
// index. Preserve all tests and apply the selected rows and sessions later.
function preserveHookInputs(scenario: Scenario, selected: TestCase[]) {
  const tests: TestCase[] = scenario.tests ?? [{}];
  const rows: Record<number, TestCase['vars']>[] = tests.map(() => ({}));
  for (const test of selected) {
    const { sourceTestIndex, scenarioIndex } = test.metadata?.__promptfoo;
    rows[sourceTestIndex][scenarioIndex] = extractRuntimeVars(test.vars) ?? {};
  }
  return tests.map((test, i) => ({
    ...test,
    metadata: {
      ...test.metadata,
      __promptfoo: { ...test.metadata?.__promptfoo, scenarioRows: rows[i] },
    },
  }));
}

async function selectScenarioTests(
  suite: TestSuite & { tests: TestCase[]; scenarios: Scenario[]; defaultTest: TestCase },
  filters: FilterOptions,
  selection: ConfigOptions['testSelection'],
  resolveProvider: (test: TestCase) => Promise<TestCase>,
) {
  const scenarios: Scenario[] = suite.scenarios.map((scenario) => ({ ...scenario, tests: [] }));
  const scope: { group: Scenario; data: Scenario['config'][number] }[] = [];
  const rows = [...suite.tests];
  for (const [index, scenario] of suite.scenarios.entries()) {
    for (const data of scenario.config) {
      const merged = buildScenarioTests(scenario, data, scope.length, suite.defaultTest);
      for (const [i, { metadata }] of merged.entries()) {
        const row = { ...scenario.tests?.[i], metadata };
        if (suite.extensions?.length && !selection) {
          markSourceTest(row, i);
        }
        rows.push(row);
      }
      scope.push({ group: scenarios[index], data });
    }
  }

  const { metadata, pattern, ...report } = filters;
  const eligible = new Set(await filterTests({ ...suite, tests: rows }, { metadata, pattern }));
  const defaults = suite.defaultTest;
  // Keep excluded definitions for disambiguation without expanding their files,
  // loading their providers, or executing their transforms.
  async function prepareReportTests(legacy: boolean) {
    const expanded: TestCase[] = [];
    for (const row of rows) {
      const active = eligible.has(row);
      const test = active && !selection && row.provider ? await resolveProvider(row) : row;
      const data = scope[test.metadata?.__promptfoo?.scenarioIndex]?.data;
      const options = { ...defaults.options, ...data?.options, ...test.options };
      // Current reports identify transformed rows by their authored inputs.
      // Only old scenario exports with just rendered values need a transform here.
      if (suite.extensions?.length || (options.transformVars && (!legacy || !data || !active))) {
        expanded.push(test);
        continue;
      }
      const merged = { ...test, vars: { ...defaults.vars, ...data?.vars, ...test.vars }, options };
      if (!active) {
        expanded.push({ ...test, vars: merged.vars });
        continue;
      }
      if (options.transformVars) {
        await applyInputTransform(merged, options.transformVars);
        merged.metadata = {
          ...test.metadata,
          __promptfoo: { ...test.metadata?.__promptfoo, varsTransformed: true },
        };
      }
      for (const vars of getTestVarCombinations(merged, 'match')) {
        expanded.push({ ...test, metadata: merged.metadata, vars });
      }
    }
    return expanded;
  }
  const source = { ...suite, tests: rows, prepareReportTests };
  const selected = selection
    ? restoreTestSelection(selection.source === 'report' ? await prepareReportTests(false) : rows, [
        ...(selection.tests ?? []),
        ...(selection.scenarios ?? []).flatMap((s, i) => {
          if (s.tests[0]?.metadata?.__promptfoo?.scenarioRows && scenarios[i]) {
            scenarios[i].tests = restoreTestSelection(suite.scenarios[i].tests, s.tests);
            return [];
          }
          return s.tests;
        }),
      ])
    : await filterTests(source, report);
  const tests: TestCase[] = [];
  for (const test of selected) {
    const index = test.metadata?.__promptfoo?.scenarioIndex;
    (scope[index]?.group.tests ?? tests).push(test);
  }
  return { tests, scenarios };
}

async function resolveLoadedConfig(
  cmdObj: ConfigOptions,
  fileConfig: Partial<UnifiedConfig>,
  defaultConfig: Partial<UnifiedConfig>,
  promptReferenceSources: PromptReferenceSource[],
  type?: 'DatasetGeneration' | 'AssertionGeneration',
  testSources?: TestSource[],
  promptBasePaths?: string[],
) {
  const configPaths = cmdObj.config;
  // Standalone assertion mode
  if (cmdObj.assertions) {
    telemetry.record('feature_used', {
      feature: 'standalone assertions mode',
    });
    if (!cmdObj.modelOutputs) {
      throw new ConfigResolutionError('You must provide --model-outputs when using --assertions');
    }
    const modelOutputs = JSON.parse(
      await fsPromises.readFile(path.resolve(cmdObj.modelOutputs), 'utf8'),
    ) as string[] | { output: string; tags?: string[] }[];
    const assertions = await readAssertions(cmdObj.assertions);
    fileConfig.prompts = ['{{output}}'];
    fileConfig.providers = ['echo'];
    fileConfig.tests = modelOutputs.map((entry) => {
      const { output, tags } = typeof entry === 'string' ? { output: entry } : entry;
      return {
        vars: { output, ...(tags === undefined ? {} : { tags: tags.join(', ') }) },
        assert: assertions,
      };
    });
  }

  // Use base path in cases where path was supplied in the config file
  const basePath = path.resolve(
    fileConfig.basePath ??
      defaultConfig.basePath ??
      (configPaths ? path.dirname(configPaths[0]) : ''),
  );
  let commandLineOptions = normalizeConfiguredCommandLineOptions(
    fileConfig.commandLineOptions || defaultConfig.commandLineOptions,
    configPaths ? `configuration file ${configPaths[0]}` : 'default configuration',
  );

  cliState.basePath = basePath;

  // Get the raw defaultTest value which could be a string (file://), object (TestCase), or undefined
  const defaultTestRaw: any = fileConfig.defaultTest || defaultConfig.defaultTest;

  // Load defaultTest from file:// reference if needed
  let processedDefaultTest: Partial<TestCase> | undefined;
  if (typeof defaultTestRaw === 'string' && defaultTestRaw.startsWith('file://')) {
    const loaded = await maybeLoadFromExternalFile(defaultTestRaw);
    processedDefaultTest = loaded as Partial<TestCase>;
  } else if (defaultTestRaw) {
    processedDefaultTest = defaultTestRaw as Partial<TestCase>;
  }

  const authoredTracing = fileConfig.tracing || defaultConfig.tracing;
  const parsedTracing = TestSuiteConfigSchema.shape.tracing.safeParse(authoredTracing);
  const tracing =
    authoredTracing && parsedTracing.success && parsedTracing.data
      ? {
          ...authoredTracing,
          ...parsedTracing.data,
          // The original provider carries private metadata needed for safe persistence.
          ...(authoredTracing.provider && { provider: authoredTracing.provider }),
        }
      : authoredTracing;

  const outputPath = fileConfig.outputPath || defaultConfig.outputPath;
  const hasOutputPath = Array.isArray(outputPath) ? outputPath.some(Boolean) : Boolean(outputPath);

  const config: Omit<UnifiedConfig, 'commandLineOptions'> = {
    basePath,
    tags: fileConfig.tags || defaultConfig.tags,
    description: cmdObj.description || fileConfig.description || defaultConfig.description,
    prompts: cmdObj.prompts || fileConfig.prompts || defaultConfig.prompts || [],
    providers: fileConfig.providers || defaultConfig.providers || [],
    tests: cmdObj.tests || cmdObj.vars || fileConfig.tests || defaultConfig.tests || [],
    scenarios: fileConfig.scenarios || defaultConfig.scenarios,
    env: fileConfig.env || defaultConfig.env,
    sharing: getEnvBool('PROMPTFOO_DISABLE_SHARING')
      ? false
      : (fileConfig.sharing ?? defaultConfig.sharing),
    derivedMetrics: fileConfig.derivedMetrics || defaultConfig.derivedMetrics,
    outputPath:
      cmdObj.output ?? (hasOutputPath ? outputPath : (commandLineOptions?.output ?? outputPath)),
    extensions: [
      ...(cmdObj.extension || []),
      ...(fileConfig.extensions || defaultConfig.extensions || []),
    ],
    metadata: fileConfig.metadata || defaultConfig.metadata,
    redteam: fileConfig.redteam || defaultConfig.redteam,
    tracing,
    evaluateOptions: fileConfig.evaluateOptions || defaultConfig.evaluateOptions,
  };

  cliState.config = config;

  const hasPrompts = [config.prompts].flat().filter(Boolean).length > 0;
  const hasProviders =
    (cmdObj.providers && cmdObj.providers.length > 0) ||
    [config.providers].flat().filter(Boolean).length > 0;
  const hasConfigFile = Boolean(configPaths);

  if (!hasConfigFile && !hasPrompts && !hasProviders && !isCI()) {
    const extList = DEFAULT_CONFIG_EXTENSIONS.join(', ');
    const cliMessage = dedent`
      ${chalk.yellow.bold('⚠️  No promptfooconfig found')}

      ${chalk.white(`Searched in ${chalk.bold(process.cwd())} for promptfooconfig.{${extList}}`)}

      ${chalk.white('Try running with:')}

      ${chalk.cyan(`${promptfooCommand('')} eval -c ${chalk.bold('path/to/promptfooconfig.yaml')}`)}

      ${chalk.white('Or create a config with:')}

      ${chalk.green(promptfooCommand('init'))}
    `;
    throw new ConfigResolutionError('No promptfooconfig found', {
      cliMessage,
      logLevel: 'warn',
    });
  }
  if (!hasPrompts) {
    throw new ConfigResolutionError('You must provide at least 1 prompt');
  }

  if (
    // Dataset configs don't require providers
    type !== 'DatasetGeneration' &&
    type !== 'AssertionGeneration' &&
    !hasProviders
  ) {
    throw new ConfigResolutionError(
      'You must specify at least 1 provider (for example, openai:gpt-4.1)',
    );
  }

  invariant(Array.isArray(config.providers), 'providers must be an array');

  // Providers and tests receive this env directly, so they need the string values that
  // real environment variables have. The saved config keeps the values as authored.
  const runtimeEnv = stringifyEnvValues(config.env);

  config.defaultTest = processedDefaultTest
    ? await readTestConfig(processedDefaultTest, basePath, true, runtimeEnv)
    : undefined;
  const parsedDefaultTest = config.defaultTest
    ? await readTest(clone(config.defaultTest), basePath, true, runtimeEnv)
    : undefined;

  // Resolve provider configs: loads file:// references while preserving non-file providers.
  // This enables:
  // 1. Loading per-instance `prompts` filters from external files (#1307)
  // 2. Filtering by resolved provider ids/labels (not just file paths)
  // 3. Avoiding double file I/O (files are read once here, not again in loadApiProviders)
  const resolvedProviderConfigs = resolveProviderConfigs(config.providers, { basePath });

  // When --providers flag is used, match CLI tokens against resolved providers
  // (after file:// expansion) so that file-based provider configs are also matched.
  const cliFilteredProviderConfigs =
    (cmdObj.providers
      ? resolveCliProvidersWithConfig(cmdObj.providers, resolvedProviderConfigs)
      : resolvedProviderConfigs) ?? [];

  // Filter providers BEFORE instantiation to avoid loading providers that won't be used.
  // Filtering on resolved configs allows matching by provider id/label from file-based providers.
  const filterOption = cmdObj.filterProviders || cmdObj.filterTargets;
  const excluded: ReturnType<typeof getProviderIdAndLabel>[] = [];
  const filteredProviderConfigs = filterProviderConfigs(
    cliFilteredProviderConfigs,
    filterOption,
    excluded,
  );

  if (
    filterOption &&
    Array.isArray(filteredProviderConfigs) &&
    filteredProviderConfigs.length === 0
  ) {
    logger.warn(
      `No providers matched the filter "${filterOption}". Check your --filter-providers/--filter-targets value.`,
    );
  }

  // Parse prompts, providers, and tests
  // Pass filtered resolved configs to avoid re-reading files
  // File prompts are labeled with their path, and labels identify prompts (IDs, provider and
  // test prompt references, --filter-prompts). Read the files from the absolute base, but
  // label them relative to the working directory so labels do not embed the checkout path.
  let parsedPrompts = cmdObj.prompts
    ? await readPrompts(config.prompts)
    : await readPrompts(
        config.prompts,
        basePath,
        path.relative(process.cwd(), basePath),
        cmdObj.assertions ? undefined : promptBasePaths,
      );

  // Filter prompts if --filter-prompts option is provided
  if (cmdObj.filterPrompts) {
    parsedPrompts = filterPrompts(parsedPrompts, cmdObj.filterPrompts);
    if (parsedPrompts.length === 0) {
      logger.warn(
        `No prompts matched the filter "${cmdObj.filterPrompts}". Check your --filter-prompts value.`,
      );
    }
  }

  const parsedProviders = await loadApiProviders(filteredProviderConfigs, {
    env: runtimeEnv,
    basePath,
  });
  if (excluded.length) {
    excludedProviderIdentities.set(parsedProviders, excluded);
  }
  let testConfigs = await readTestSources(
    testSources?.length
      ? testSources
      : [{ tests: config.tests || [], basePath: cmdObj.tests ? '' : basePath }],
    runtimeEnv,
    false,
  );
  // The runtime ID of a file-backed provider can differ from its configured
  // path. Use the instance for matching and execution, the declaration for replay.
  const declarations = new Map<TestCase['provider'], TestCase['provider']>();
  async function resolveProvider(test: TestCase) {
    const parsed = await readTest(test, basePath, false, runtimeEnv);
    if (isApiProvider(parsed.provider) && !isApiProvider(test.provider)) {
      declarations.set(parsed.provider, test.provider);
    }
    return parsed;
  }
  function replayable(test: TestCase) {
    return isApiProvider(test.provider)
      ? { ...test, provider: declarations.get(test.provider) }
      : test;
  }

  let parsedScenarios: Scenario[] | undefined;
  const resultFilters = getResultFilters(cmdObj);
  const selection = cmdObj.testSelection;
  if ((selection || resultFilters) && !config.scenarios && !testConfigs.length) {
    testConfigs = [{ vars: {}, metadata: parsedDefaultTest?.metadata ?? config.metadata }];
  }
  if (selection) {
    const saved = typeof selection.defaultTest === 'object' ? selection.defaultTest : undefined;
    checkExpansion(parsedDefaultTest, saved);
    if (JSON.stringify(parsedDefaultTest?.vars ?? {}) !== JSON.stringify(saved?.vars ?? {})) {
      throw new ConfigResolutionError(
        'The retry config changed default inputs. Existing ERROR results were preserved.',
      );
    }
  }
  if (config.scenarios || resultFilters || selection) {
    parsedScenarios = (await maybeLoadFromExternalFile(config.scenarios ?? [])) as Scenario[];
    // Flatten the scenarios array in case glob patterns were used
    parsedScenarios = parsedScenarios.flat().map((scenario) => {
      invariant(typeof scenario === 'object', 'scenario must be an object');
      return { ...scenario };
    });
    config.scenarios = [];
    const filterSample = cmdObj.filterSample ?? commandLineOptions?.filterSample;
    const filterSampleSeed = cmdObj.filterSampleSeed ?? commandLineOptions?.filterSampleSeed;
    for (const scenario of parsedScenarios) {
      if (typeof scenario.tests === 'string') {
        scenario.tests = await maybeLoadFromExternalFile(scenario.tests);
      }
      if (Array.isArray(scenario.tests)) {
        scenario.tests = await readTestSources(
          [{ tests: scenario.tests, basePath }],
          runtimeEnv,
          false,
        );
      }
    }

    let hookInputs: Scenario[] | undefined;
    if (selection ? selection.source !== 'configured' : resultFilters || cmdObj.filterMetadata) {
      const suite = {
        tests: testConfigs,
        scenarios: parsedScenarios,
        defaultTest: {
          metadata: config.metadata,
          ...parsedDefaultTest,
          vars: { ...parsedDefaultTest?.vars, ...cmdObj.var },
        },
        providers: parsedProviders,
        prompts: parsedPrompts,
        // Named hooks for later stages cannot edit the suite before expansion.
        extensions: config.extensions?.filter(
          (extension) =>
            !['beforeEach', 'afterEach', 'afterAll'].includes(
              getExtensionHookName(extension) ?? '',
            ),
        ),
      };
      if (suite.extensions?.length && !selection) {
        hookInputs = parsedScenarios;
      }
      ({ tests: testConfigs, scenarios: parsedScenarios } = await cliState.withSafeMode(
        Boolean(cmdObj.safeMode || commandLineOptions?.safeMode),
        () =>
          selectScenarioTests(
            suite,
            { ...resultFilters, metadata: cmdObj.filterMetadata, pattern: cmdObj.filterPattern },
            selection,
            resolveProvider,
          ),
      ));
    }

    if (selection) {
      const saved = selection.scenarios ?? [];
      if (
        JSON.stringify(saved.map((s) => s.config)) !==
        JSON.stringify(parsedScenarios.map((s) => s.config))
      ) {
        throw new ConfigResolutionError('The retry config changed the original scenarios.');
      }
      if (selection.source === 'configured') {
        testConfigs = restoreTestSelection(testConfigs, selection.tests ?? []);
        for (const [i, scenario] of parsedScenarios.entries()) {
          scenario.tests = restoreTestSelection(scenario.tests, saved[i].tests);
        }
      }
    }

    for (const [scenarioIndex, scenario] of parsedScenarios.entries()) {
      let filteredTests = selection
        ? scenario.tests
        : await filterTests(
            {
              ...scenario,
              providers: parsedProviders,
              prompts: parsedPrompts,
            },
            {
              firstN: cmdObj.filterFirstN ?? commandLineOptions?.filterFirstN,
              metadata: cmdObj.filterMetadata,
              pattern: cmdObj.filterPattern,
              sample: filterSample,
              sampleSeed:
                filterSampleSeed === undefined
                  ? undefined
                  : deriveScenarioSampleSeed(filterSampleSeed, scenarioIndex),
            },
          );
      invariant(filteredTests, 'filteredTests are undefined');
      if (hookInputs) {
        filteredTests = preserveHookInputs(hookInputs[scenarioIndex], filteredTests);
      }
      config.scenarios[scenarioIndex] = clone({
        ...scenario,
        tests: filteredTests.map(replayable),
      });
      scenario.tests = await Promise.all(
        filteredTests.map((test) => {
          const rows = test.metadata?.__promptfoo?.scenarioRows;
          return rows && !Object.keys(rows).length
            ? test
            : readTest(test, basePath, false, runtimeEnv);
        }),
      );
      if (
        config.extensions?.length ||
        parsedDefaultTest?.options?.transformVars ||
        scenario.config.some((data) => data.options?.transformVars) ||
        scenario.tests.some((test) => test.options?.transformVars)
      ) {
        scenario.tests.forEach(markSourceTest);
      }
    }
  }

  config.tests = clone(testConfigs.map(replayable));
  const parsedTests = await Promise.all(
    testConfigs.map((test) => readTest(test, basePath, false, runtimeEnv)),
  );

  // A transform or extension can replace every variable. Keep a pointer into the
  // saved config so a rerun can recover the authored input without executing it.
  for (const [sourceTestIndex, test] of parsedTests.entries()) {
    if (
      config.extensions?.length ||
      test.options?.transformVars ||
      parsedDefaultTest?.options?.transformVars
    ) {
      markSourceTest(test, sourceTestIndex);
    }
  }

  if (parsedPrompts.length === 0) {
    const message =
      'No prompts found. Add a `prompts:` entry to your config or pass --prompts path/to/prompt.txt.';
    throw new ConfigResolutionError(message);
  }

  const defaultTest: TestCase = {
    metadata: config.metadata,
    ...parsedDefaultTest,
    options: {
      prefix: cmdObj.promptPrefix,
      suffix: cmdObj.promptSuffix,
      provider: cmdObj.grader,
      ...parsedDefaultTest?.options,
    },
  };

  const testSuite: TestSuite = {
    basePath,
    description: config.description,
    tags: config.tags,
    prompts: parsedPrompts,
    providers: parsedProviders,
    tests: parsedTests,
    scenarios: parsedScenarios,
    defaultTest,
    derivedMetrics: config.derivedMetrics,
    nunjucksFilters: await readFilters(
      fileConfig.nunjucksFilters || defaultConfig.nunjucksFilters || {},
      basePath,
    ),
    redteam: config.redteam,
    extensions: config.extensions,
    tracing: config.tracing,
    env: runtimeEnv,
  };

  // Validate assertions in tests and defaultTest using Zod schema
  // Note: defaultTest can be a string (file://) reference, so only pass if it's an object
  validateAssertions(
    testSuite.tests || [],
    typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest : undefined,
  );

  // Validate provider references in tests and scenarios
  validateTestProviderReferences(
    testSuite.tests || [],
    testSuite.providers,
    typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest : undefined,
    testSuite.scenarios,
  );

  // Validate that all prompt references in tests exist
  validateTestPromptReferences(
    testSuite.tests || [],
    testSuite.prompts,
    typeof testSuite.defaultTest === 'object' ? testSuite.defaultTest : undefined,
    { promptReferenceSources },
  );

  cliState.selectedProviderConfigs = filteredProviderConfigs;

  // Extract commandLineOptions from either explicit config files or default config
  // Resolve relative envPath(s) against the config file directory
  if (commandLineOptions?.envPath && basePath) {
    const envPaths = Array.isArray(commandLineOptions.envPath)
      ? commandLineOptions.envPath
      : [commandLineOptions.envPath];

    const resolvedPaths = envPaths.map((p) => (path.isAbsolute(p) ? p : path.resolve(basePath, p)));

    commandLineOptions = {
      ...commandLineOptions,
      // Keep as single string if only one path, array otherwise
      envPath: resolvedPaths.length === 1 ? resolvedPaths[0] : resolvedPaths,
    };
  }

  return {
    config,
    testSuite,
    basePath,
    commandLineOptions,
    selectedProviderConfigs: filteredProviderConfigs,
  };
}
