import { randomBytes } from 'crypto';
import fs from 'fs/promises';
import * as path from 'path';
import { isProxy } from 'util/types';

import { z } from 'zod';
import { toSerializableProviderRef } from '../models/evalResult';
import { sha256 } from '../util/createHash';
import {
  buildConfiguredProviderMap,
  GRADING_PROVIDER_TYPE_KEYS,
  isProviderTypeMap,
  resolveConfiguredProviderReference,
} from '../util/gradingProvider';

const SHA256_HEX = /^[a-f0-9]{64}$/;
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

declare const __PROMPTFOO_VERSION__: string | undefined;
const IMPLEMENTATION_VERSION =
  typeof __PROMPTFOO_VERSION__ === 'undefined'
    ? (process.env.npm_package_version ?? '0.0.0-development')
    : __PROMPTFOO_VERSION__;

// PRML v0.1 canonicalization follows the portable YAML scalar rules in section 3.6.
const YAML_INDICATORS = new Set([
  '#',
  ',',
  '[',
  ']',
  '{',
  '}',
  '&',
  '*',
  '!',
  '|',
  '>',
  "'",
  '"',
  '%',
  '@',
  '`',
]);
const YAML_IMPLICIT_VALUES = [
  /^(?:yes|Yes|YES|no|No|NO|true|True|TRUE|false|False|FALSE|on|On|ON|off|Off|OFF)$/,
  /^(?:[-+]?(?:[0-9][0-9_]*)\.[0-9_]*(?:[eE][-+][0-9]+)?|\.[0-9][0-9_]*(?:[eE][-+][0-9]+)?|[-+]?[0-9][0-9_]*(?::[0-5]?[0-9])+\.[0-9_]*|[-+]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$/,
  /^(?:[-+]?0b[0-1_]+|[-+]?0[0-7_]+|[-+]?(?:0|[1-9][0-9_]*)|[-+]?0x[0-9a-fA-F_]+|[-+]?[1-9][0-9_]*(?::[0-5]?[0-9])+)$/,
  /^(?:~|null|Null|NULL)$/,
  /^(?:[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]?[0-9]-[0-9]?[0-9](?:[Tt]|[ \t]+)[0-9]?[0-9]:[0-9]{2}:[0-9]{2}(?:\.[0-9]*)?(?:[ \t]*(?:Z|[-+][0-9]?[0-9](?::[0-9]{2})?))?)$/,
  /^(?:<<|=|!|&|\*)$/,
];

const PrmlManifestSchema = z
  .object({
    version: z.literal('prml/0.1'),
    claim_id: z.string().regex(UUID_V7),
    created_at: z.iso.datetime(),
    metric: z.literal('pass_rate'),
    comparator: z.literal('>='),
    threshold: z.number().min(0).max(1),
    dataset: z
      .object({
        id: z.literal('promptfoo-resolved-eval-bar-v1'),
        hash: z.string().regex(SHA256_HEX),
      })
      .strict(),
    seed: z.null(),
    producer: z.object({ id: z.literal('promptfoo') }).strict(),
  })
  .strict();

const EvalLockFileSchema = z
  .object({
    manifest: PrmlManifestSchema,
    locked: z.string().regex(SHA256_HEX),
  })
  .strict();

export type PrmlManifest = z.infer<typeof PrmlManifestSchema>;
export type EvalLockFile = z.infer<typeof EvalLockFileSchema>;

type EvalBarSource = {
  defaultTest?: unknown;
  tests?: unknown;
  scenarios?: unknown;
  extensions?: unknown;
  nunjucksFilters?: unknown;
  providers?: unknown;
  providerPromptMap?: unknown;
  redteam?: unknown;
  derivedMetrics?: unknown;
};

export type EvalBar = {
  version: 1;
  implementation: {
    id: 'promptfoo';
    version: string;
  };
  defaultTest: unknown;
  tests: unknown;
  scenarios: unknown;
  redteam: unknown;
  execution: {
    repeat: number;
    filterRange: string | null;
    disableTemplating: boolean;
    disableVarExpansion: boolean;
    shortCircuitTestFailures: boolean;
  };
};

const DATA_ONLY_ASSERTION_TYPES = new Set([
  'bleu',
  'contains',
  'contains-all',
  'contains-any',
  'contains-html',
  'contains-json',
  'contains-sql',
  'contains-xml',
  'cost',
  'equals',
  'finish-reason',
  'gleu',
  'guardrails',
  'icontains',
  'icontains-all',
  'icontains-any',
  'is-html',
  'is-json',
  'is-sql',
  'is-xml',
  'latency',
  'levenshtein',
  'meteor',
  'perplexity',
  'perplexity-score',
  'regex',
  'rouge-l',
  'rouge-n',
  'rouge-s',
  'skill-used',
  'starts-with',
  'tool-call-f1',
  'word-count',
]);

const DEFERRED_TEST_OPTION_KEYS = ['postprocess', 'transform', 'transformVars'] as const;

function isRuntimeApiProvider(value: unknown): value is {
  id: () => string;
  callApi: (...args: unknown[]) => unknown;
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    !isProxy(value) &&
    'id' in value &&
    typeof value.id === 'function' &&
    'callApi' in value &&
    typeof value.callApi === 'function'
  );
}

type ConfiguredProviderMap = ReturnType<typeof buildConfiguredProviderMap>;

// Only schema envelopes contain optional loader fields. User data inside vars,
// values, metadata, and configs must retain its exact semantics.
function omitUndefinedFields(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}

function snapshotProviderReference(value: unknown, providerMap: ConfiguredProviderMap): unknown {
  const provider = resolveConfiguredProviderReference(value, providerMap);
  if (isRuntimeApiProvider(provider)) {
    return portableProviderRef(provider);
  }
  if (Array.isArray(provider)) {
    assertPlainDataObject(provider);
    return provider.map((entry) => snapshotProviderReference(entry, providerMap));
  }
  if (isProviderTypeMap(provider)) {
    assertPlainDataObject(provider);
    return Object.fromEntries(
      Object.entries(provider).map(([key, entry]) => [
        key,
        GRADING_PROVIDER_TYPE_KEYS.some((type) => type === key)
          ? snapshotProviderReference(entry, providerMap)
          : entry,
      ]),
    );
  }
  return provider;
}

function snapshotAssertions(assertions: unknown[], providerMap: ConfiguredProviderMap): unknown[] {
  assertPlainDataObject(assertions);
  return assertions.map((entry) => snapshotAssertionEnvelope(entry, providerMap));
}

function snapshotAssertionEnvelope(value: unknown, providerMap: ConfiguredProviderMap): unknown {
  const assertion = asRecord(value);
  if (!assertion) {
    return value;
  }
  assertPlainDataObject(assertion);
  // An explicitly undefined value is acceptance data, not an absent option.
  if (Object.hasOwn(assertion, 'value') && assertion.value === undefined) {
    throw new Error('Evaluation locks cannot include undefined assertion values');
  }
  return {
    ...omitUndefinedFields(assertion),
    ...(assertion.provider !== undefined && {
      provider: snapshotProviderReference(assertion.provider, providerMap),
    }),
    ...(Array.isArray(assertion.assert) && {
      assert: snapshotAssertions(assertion.assert, providerMap),
    }),
  };
}

function snapshotTestEnvelope(value: unknown, providerMap: ConfiguredProviderMap): unknown {
  const test = asRecord(value);
  if (!test) {
    return value;
  }
  assertPlainDataObject(test);
  const snapshot = omitUndefinedFields(test);
  if (test.provider !== undefined) {
    snapshot.provider = snapshotProviderReference(test.provider, providerMap);
  }
  const options = asRecord(test.options);
  if (options) {
    assertPlainDataObject(options);
    snapshot.options = omitUndefinedFields(options);
    if (options.provider !== undefined) {
      (snapshot.options as Record<string, unknown>).provider = snapshotProviderReference(
        options.provider,
        providerMap,
      );
    }
  }
  const metadata = asRecord(test.metadata);
  const internalMetadata = asRecord(metadata?.__promptfoo);
  if (metadata && internalMetadata) {
    assertPlainDataObject(metadata);
    assertPlainDataObject(internalMetadata);
    const { providerBasePath: _loaderBasePath, ...portableMetadata } = internalMetadata;
    snapshot.metadata = { ...metadata, __promptfoo: portableMetadata };
  }
  if (Array.isArray(test.assert)) {
    snapshot.assert = snapshotAssertions(test.assert, providerMap);
  }
  return snapshot;
}

function assertPlainDataObject(value: object): void {
  if (isProxy(value)) {
    throw new Error('Evaluation locks cannot include proxies');
  }
  if (
    Object.getPrototypeOf(value) !== (Array.isArray(value) ? Array.prototype : Object.prototype)
  ) {
    throw new Error(
      'Evaluation locks require plain JSON data with standard object and array prototypes',
    );
  }
  if (
    Object.entries(Object.getOwnPropertyDescriptors(value)).some(
      ([key, descriptor]) => !descriptor.enumerable && !(Array.isArray(value) && key === 'length'),
    )
  ) {
    throw new Error('Evaluation locks cannot include non-enumerable properties');
  }
  if (
    Array.isArray(value) &&
    Object.keys(value).some((key) => {
      const index = Number(key);
      return (
        !Number.isInteger(index) || index < 0 || index >= value.length || String(index) !== key
      );
    })
  ) {
    throw new Error('Evaluation locks cannot include non-index array properties');
  }
  if (
    Object.getOwnPropertySymbols(value).length > 0 ||
    Object.values(Object.getOwnPropertyDescriptors(value)).some(
      (descriptor) => descriptor.get || descriptor.set,
    )
  ) {
    throw new Error('Evaluation locks require plain JSON data without symbols or accessors');
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function portableProviderRef(provider: unknown): unknown {
  const serialized = toSerializableProviderRef(provider);
  const providerRecord = asRecord(serialized);
  if (!providerRecord) {
    return serialized;
  }

  // Provider serialization exposes absent optional fields as `undefined`; normalize those
  // implementation details before applying the stricter criteria-level undefined check.
  const portableProvider = Object.fromEntries(
    Object.entries(providerRecord).filter(([, value]) => value !== undefined),
  );
  const config = asRecord(portableProvider.config);
  if (!config || !Object.hasOwn(config, 'basePath')) {
    return portableProvider;
  }

  const { basePath: _basePath, ...portableConfig } = config;
  return { ...portableProvider, config: portableConfig };
}

function validateAssertionTemplate(
  value: unknown,
  validateReference?: (reference: string) => void,
): void {
  if (typeof value !== 'string') {
    return;
  }
  // Remaining templates run during grading, after the lock has been verified.
  // Only literal text and lookups on committed test variables are self-contained.
  const literal = value.replace(
    /\{\{\s*((?!env\b)[a-zA-Z_]\w*(?:\.[a-zA-Z_]\w*)*)\s*\}\}/g,
    (_match, reference: string) => {
      validateReference?.(reference);
      return '';
    },
  );
  if (/\{[{%#]/.test(literal)) {
    throw new Error(
      'Evaluation locks only support literal assertion templates and simple test variable references such as {{expected}} or {{data.expected}}',
    );
  }
}

function validateDataOnlyAssertions(
  assertions: unknown,
  disableTemplating: boolean,
  validateReference?: (reference: string) => void,
): void {
  if (!Array.isArray(assertions)) {
    return;
  }
  assertPlainDataObject(assertions);

  for (const assertionValue of assertions) {
    const assertion = asRecord(assertionValue);
    if (!assertion) {
      continue;
    }
    assertPlainDataObject(assertion);
    if (typeof assertion.type !== 'string') {
      continue;
    }
    if (!disableTemplating) {
      validateAssertionTemplate(assertion.metric, validateReference);
      if (Array.isArray(assertion.value)) {
        assertPlainDataObject(assertion.value);
      }
      for (const value of Array.isArray(assertion.value) ? assertion.value : [assertion.value]) {
        validateAssertionTemplate(value, validateReference);
      }
    }
    if (assertion.type === 'assert-set') {
      validateDataOnlyAssertions(assertion.assert, disableTemplating, validateReference);
      continue;
    }

    const baseType = assertion.type.startsWith('not-')
      ? assertion.type.slice('not-'.length)
      : assertion.type;
    if (!DATA_ONLY_ASSERTION_TYPES.has(baseType)) {
      throw new Error(
        `Evaluation locks only support data-only assertion criteria; "${assertion.type}" may execute code, call an external grader, or require mutable runtime state`,
      );
    }
    if (assertion.transform != null || assertion.contextTransform != null) {
      throw new Error(
        `Evaluation locks do not support transforms on "${assertion.type}" assertions because transforms can depend on mutable runtime state`,
      );
    }
  }
}

function validateDataOnlyTest(test: Record<string, unknown>, disableTemplating: boolean): void {
  assertPlainDataObject(test);
  // Scenario spreads distinguish an undefined override from an absent property.
  // Do not erase an override that can clear an inherited acceptance threshold.
  if (Object.hasOwn(test, 'threshold') && test.threshold === undefined) {
    throw new Error('Evaluation locks cannot include an explicitly undefined threshold');
  }
  if (test.prompts !== undefined || test.providers !== undefined) {
    throw new Error(
      'Evaluation locks do not support prompt or provider selectors: every locked test must run for each selected target and prompt',
    );
  }
  if (test.assertScoringFunction != null) {
    throw new Error(
      'Evaluation locks do not support assertScoringFunction because scoring callbacks can depend on mutable runtime state',
    );
  }
  const options = asRecord(test.options);
  if (options) {
    assertPlainDataObject(options);
    for (const [key, value] of Object.entries(options)) {
      // These absent fields are added by the config loader and affect the target
      // prompt or unsupported external graders, not data-only acceptance criteria.
      if (value === undefined && !['prefix', 'suffix', 'provider'].includes(key)) {
        throw new Error(
          `Evaluation locks cannot include an undefined test option "${key}" that may override inherited settings`,
        );
      }
    }
  }
  for (const key of DEFERRED_TEST_OPTION_KEYS) {
    if (options?.[key] != null) {
      throw new Error(
        `Evaluation locks do not support test option "${key}" because it can execute against mutable runtime state`,
      );
    }
  }
  validateDataOnlyAssertions(test.assert, disableTemplating);
}

function validateDataOnlyCriteria(testSuite: EvalBarSource, disableTemplating: boolean): void {
  const defaultTest = asRecord(testSuite.defaultTest);
  const tests = Array.isArray(testSuite.tests) ? testSuite.tests : [];
  const scenarios = Array.isArray(testSuite.scenarios) ? testSuite.scenarios : [];
  assertPlainDataObject(tests);
  assertPlainDataObject(scenarios);

  if (testSuite.redteam != null) {
    throw new Error(
      'Evaluation locks do not support redteam criteria because redteam grading requires mutable provider execution',
    );
  }

  if (defaultTest) {
    validateDataOnlyTest(defaultTest, disableTemplating);
  }
  for (const testValue of tests) {
    const test = asRecord(testValue);
    if (test) {
      validateDataOnlyTest(test, disableTemplating);
    }
  }

  for (const scenarioValue of scenarios) {
    const scenario = asRecord(scenarioValue);
    if (scenario) {
      assertPlainDataObject(scenario);
    }
    const scenarioConfigs = Array.isArray(scenario?.config) ? scenario.config : [];
    const scenarioTests = Array.isArray(scenario?.tests) ? scenario.tests : [];
    assertPlainDataObject(scenarioConfigs);
    assertPlainDataObject(scenarioTests);
    for (const configValue of scenarioConfigs) {
      const scenarioConfig = asRecord(configValue);
      if (!scenarioConfig) {
        continue;
      }
      validateDataOnlyTest(scenarioConfig, disableTemplating);
    }
    for (const testValue of scenarioTests) {
      const test = asRecord(testValue);
      if (test) {
        validateDataOnlyTest(test, disableTemplating);
      }
    }
  }
}

function committedVariableValidator(
  vars: Record<string, unknown>,
  disableVarExpansion: boolean,
): (reference: string) => void {
  const checkedAliases = new Set<string>();
  const readProperty = (value: unknown, key: string, reference: string): unknown => {
    if (value !== null && typeof value === 'object') {
      assertPlainDataObject(value);
    }
    const descriptor = value == null ? undefined : Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor) || descriptor.value === undefined) {
      throw new Error(
        `Evaluation lock template "{{${reference}}}" requires a committed test variable; runtime-only or missing values cannot define locked criteria`,
      );
    }
    return descriptor.value;
  };

  const validateReference = (reference: string): void => {
    const [root, ...members] = reference.split('.');
    const value = readProperty(vars, root, reference);
    if (Array.isArray(value)) {
      assertPlainDataObject(value);
    }
    // Match the evaluator's expansion: only arrays starting with a string expand.
    const candidates =
      !disableVarExpansion && Array.isArray(value) && typeof value[0] === 'string'
        ? value
        : [value];
    const checkAliases = !checkedAliases.has(root);
    checkedAliases.add(root);
    for (const candidate of candidates) {
      // normalizePromptVariables substitutes top-level string aliases before grading.
      // Check their dependencies too, without rendering templates or executing user code.
      if (checkAliases && typeof candidate === 'string') {
        for (const match of candidate.matchAll(/\{\{\s*(\w+)\s*\}\}/g)) {
          validateReference(match[1]);
        }
      }
      let nested = candidate;
      for (const member of members) {
        nested = readProperty(nested, member, reference);
      }
    }
  };
  return validateReference;
}

function validateCommittedTemplateVariables(
  testSuite: EvalBarSource,
  disableVarExpansion: boolean,
): void {
  const defaultTest = asRecord(testSuite.defaultTest);
  const validateRow = (testValue: unknown, scenarioConfig?: unknown) => {
    const test = asRecord(testValue);
    const config = asRecord(scenarioConfig);
    let vars: Record<string, unknown> = {};
    let options: Record<string, unknown> = {};
    for (const record of [defaultTest, config, test]) {
      const testVars = asRecord(record?.vars);
      if (testVars) {
        assertPlainDataObject(testVars);
        vars = { ...vars, ...testVars };
      }
      options = { ...options, ...asRecord(record?.options) };
    }
    const validateReference = committedVariableValidator(
      vars,
      disableVarExpansion || Boolean(options.disableVarExpansion),
    );
    // The evaluator selects defaults before inheriting options on ordinary rows.
    // Scenario rows already have their default, config, and test options merged.
    const rowOptions = config ? options : asRecord(test?.options);
    if (rowOptions?.disableDefaultAsserts !== true) {
      validateDataOnlyAssertions(defaultTest?.assert, false, validateReference);
    }
    validateDataOnlyAssertions(config?.assert, false, validateReference);
    validateDataOnlyAssertions(test?.assert, false, validateReference);
  };

  // Bind references only after default, scenario, and per-test variables are merged.
  const tests = Array.isArray(testSuite.tests) ? testSuite.tests : [];
  for (const test of tests) {
    validateRow(test);
  }
  if (tests.length === 0 && !testSuite.scenarios) {
    validateRow({});
  }
  for (const scenarioValue of Array.isArray(testSuite.scenarios) ? testSuite.scenarios : []) {
    const scenario = asRecord(scenarioValue);
    const configs = Array.isArray(scenario?.config) ? scenario.config : [];
    const scenarioTests = Array.isArray(scenario?.tests) ? scenario.tests : [{}];
    for (const config of configs) {
      for (const test of scenarioTests) {
        validateRow(test, config);
      }
    }
  }
}

function validateDerivedMetrics(metrics: unknown): void {
  if (metrics == null) {
    return;
  }
  if (!Array.isArray(metrics)) {
    throw new Error(
      'Evaluation locks require derived metrics to be an array of data-only formulas',
    );
  }
  assertPlainDataObject(metrics);
  for (const value of metrics) {
    const metric = asRecord(value);
    if (metric) {
      assertPlainDataObject(metric);
    }
    if (typeof metric?.value === 'function') {
      throw new Error(
        'Evaluation locks do not support function-valued derived metrics because callbacks can mutate live test criteria',
      );
    }
    if (typeof metric?.name !== 'string' || typeof metric.value !== 'string') {
      throw new Error('Evaluation locks require derived metrics with string names and formulas');
    }
  }
}

function uuidV7(): string {
  const bytes = randomBytes(16);
  const timestamp = Date.now();
  for (let index = 5; index >= 0; index--) {
    bytes[index] = Math.floor(timestamp / 2 ** (8 * (5 - index))) & 0xff;
  }
  bytes[6] = (bytes[6] & 0x0f) | 0x70;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function needsYamlQuoting(value: string): boolean {
  if (value.length === 0 || YAML_INDICATORS.has(value[0])) {
    return true;
  }
  if (['?', ':', '-'].includes(value[0]) && (value.length === 1 || value[1] === ' ')) {
    return true;
  }
  if (value.startsWith(' ') || value.endsWith(' ')) {
    return true;
  }
  for (let index = 1; index < value.length; index++) {
    if (
      (value[index] === ':' && (index === value.length - 1 || value[index + 1] === ' ')) ||
      (value[index] === '#' && value[index - 1] === ' ')
    ) {
      return true;
    }
  }
  return YAML_IMPLICIT_VALUES.some((pattern) => pattern.test(value));
}

function formatPrmlFloat(value: number): string {
  if (value === 0) {
    return '0.0';
  }
  if (Number.isInteger(value) && Math.abs(value) < 1e16) {
    return value.toFixed(1);
  }
  if (Math.abs(value) >= 1e-4 && Math.abs(value) < 1e16) {
    return value.toString();
  }

  const match = value.toExponential().match(/^(-?)(\d+)(\.\d+)?e([+-])(\d+)$/);
  if (!match) {
    return value.toString();
  }
  const [, sign, integer, fraction = '.0', exponentSign, exponent] = match;
  return `${sign}${integer}${fraction}e${exponentSign}${exponent.padStart(2, '0')}`;
}

function renderPrmlScalar(value: unknown, key: string): string {
  if (value === null) {
    return 'null';
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('PRML manifests cannot include non-finite numbers');
    }
    return key === 'threshold' ? formatPrmlFloat(value) : value.toString();
  }
  if (typeof value === 'boolean') {
    return value ? 'true' : 'false';
  }
  if (typeof value === 'string') {
    return needsYamlQuoting(value) ? `'${value.replaceAll("'", "''")}'` : value;
  }
  throw new Error(`PRML manifests cannot include ${typeof value} scalar values`);
}

function renderPrmlMapping(value: Record<string, unknown>, indent = 0): string {
  const padding = ' '.repeat(indent);
  return Object.keys(value)
    .sort()
    .map((key) => {
      const entry = value[key];
      if (entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
        return `${padding}${key}:\n${renderPrmlMapping(entry as Record<string, unknown>, indent + 2)}`;
      }
      return `${padding}${key}: ${renderPrmlScalar(entry, key)}`;
    })
    .join('\n');
}

export function canonicalPrml(manifest: Record<string, unknown>): string {
  return `${renderPrmlMapping(manifest)}\n`;
}

function canonicalize(value: unknown, ancestors: Set<object>, location: string): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'number') {
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new Error('Evaluation locks cannot include non-finite numbers');
    }
    if (Object.is(value, -0)) {
      throw new Error('Evaluation locks cannot include negative zero');
    }
    return value;
  }

  if (typeof value === 'string') {
    if (value.startsWith('file://') || value.startsWith('package:')) {
      throw new Error(
        `Evaluation locks cannot include unresolved external reference "${value}"; replace it with self-contained criteria before locking`,
      );
    }
    return value;
  }

  if (value === undefined) {
    throw new Error(
      `Evaluation locks cannot include undefined values because they are not represented in JSON (${location})`,
    );
  }

  if (typeof value === 'function') {
    throw new Error(
      'Evaluation locks cannot safely bind function values because captured state is not represented; use self-contained data-backed criteria instead',
    );
  }

  if (typeof value === 'bigint' || typeof value === 'symbol') {
    throw new Error(`Evaluation locks cannot include ${typeof value} values`);
  }

  assertPlainDataObject(value);

  if (ancestors.has(value)) {
    throw new Error('Evaluation locks cannot include circular test data');
  }
  ancestors.add(value);

  try {
    if (Array.isArray(value)) {
      return Array.from({ length: value.length }, (_, index) =>
        canonicalize(value[index], ancestors, `${location}[${index}]`),
      );
    }

    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map(
        (key) =>
          [key, canonicalize(record[key], ancestors, `${location}.${key}`)] as [string, unknown],
      );
    return Object.fromEntries(entries);
  } finally {
    ancestors.delete(value);
  }
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalize(value, new Set(), '$'));
}

export function createEvalBar(
  testSuite: EvalBarSource,
  execution: {
    repeat: number;
    filterRange?: string;
    disableTemplating?: boolean;
    disableVarExpansion?: boolean;
    shortCircuitTestFailures?: boolean;
  },
): EvalBar {
  if (Array.isArray(testSuite.extensions) && testSuite.extensions.length > 0) {
    throw new Error(
      'Evaluation locks do not support extension hooks because hooks can mutate tests after verification',
    );
  }
  const nunjucksFilters = asRecord(testSuite.nunjucksFilters);
  if (nunjucksFilters && Object.keys(nunjucksFilters).length > 0) {
    throw new Error(
      'Evaluation locks do not support custom Nunjucks filters because filters can execute against mutable runtime state',
    );
  }
  validateDataOnlyCriteria(testSuite, execution.disableTemplating ?? false);
  if (!execution.disableTemplating) {
    validateCommittedTemplateVariables(testSuite, execution.disableVarExpansion ?? false);
  }
  validateDerivedMetrics(testSuite.derivedMetrics);

  if (
    testSuite.providerPromptMap != null ||
    (Array.isArray(testSuite.providers) &&
      testSuite.providers.some((provider) => asRecord(provider)?.prompts !== undefined))
  ) {
    throw new Error(
      'Evaluation locks do not support provider prompt selectors: every locked test must run for each selected target and prompt',
    );
  }

  const runtimeProviders = Array.isArray(testSuite.providers)
    ? testSuite.providers.filter(isRuntimeApiProvider)
    : [];
  const providerMap = buildConfiguredProviderMap(
    runtimeProviders as Parameters<typeof buildConfiguredProviderMap>[0],
  );
  const snapshotTest = (value: unknown) => snapshotTestEnvelope(value, providerMap);

  return {
    version: 1,
    implementation: { id: 'promptfoo', version: IMPLEMENTATION_VERSION },
    defaultTest: snapshotTest(testSuite.defaultTest ?? null),
    tests: Array.isArray(testSuite.tests)
      ? testSuite.tests.map(snapshotTest)
      : (testSuite.tests ?? []),
    scenarios: Array.isArray(testSuite.scenarios)
      ? testSuite.scenarios.map((scenario) => {
          const record = asRecord(scenario);
          if (record) {
            assertPlainDataObject(record);
          }
          return record
            ? {
                ...omitUndefinedFields(record),
                ...(Array.isArray(record.config) && {
                  config: record.config.map(snapshotTest),
                }),
                ...(Array.isArray(record.tests) && {
                  tests: record.tests.map(snapshotTest),
                }),
              }
            : scenario;
        })
      : (testSuite.scenarios ?? null),
    redteam: testSuite.redteam ?? null,
    execution: {
      repeat: execution.repeat,
      filterRange: execution.filterRange ?? null,
      disableTemplating: execution.disableTemplating ?? false,
      disableVarExpansion: execution.disableVarExpansion ?? false,
      shortCircuitTestFailures: execution.shortCircuitTestFailures ?? false,
    },
  };
}

export function hashEvalBar(bar: EvalBar): string {
  return sha256(canonicalJson(bar));
}

export function hashManifest(manifest: Record<string, unknown>): string {
  return sha256(canonicalPrml(manifest));
}

// Shift the decimal exponent only once. Dividing the binary approximation of
// 7.2 by 100 produces 0.07200000000000001 and wrongly rejects 9 passes in 125.
function shiftDecimal(value: number, places: number): number {
  const [coefficient, exponent] = value.toExponential().split('e');
  return Number(`${coefficient}e${Number(exponent) + places}`);
}

export function createEvalLock(bar: EvalBar, thresholdPercent: number): EvalLockFile {
  if (!Number.isFinite(thresholdPercent) || thresholdPercent < 0 || thresholdPercent > 100) {
    throw new Error('PROMPTFOO_PASS_RATE_THRESHOLD must be between 0 and 100 to create a lock');
  }

  const threshold = shiftDecimal(thresholdPercent, -2);
  if (thresholdPercent > 0 && threshold === 0) {
    throw new Error('Pass-rate threshold is too small to represent in the evaluation lock');
  }

  const manifest: PrmlManifest = {
    version: 'prml/0.1',
    claim_id: uuidV7(),
    created_at: new Date().toISOString(),
    metric: 'pass_rate',
    comparator: '>=',
    threshold,
    dataset: {
      id: 'promptfoo-resolved-eval-bar-v1',
      hash: hashEvalBar(bar),
    },
    seed: null,
    producer: { id: 'promptfoo' },
  };

  return { manifest, locked: hashManifest(manifest) };
}

export async function writeEvalLock(
  lockPath: string,
  bar: EvalBar,
  thresholdPercent: number,
): Promise<EvalLockFile> {
  const lock = createEvalLock(bar, thresholdPercent);
  const resolvedPath = path.resolve(process.cwd(), lockPath);
  try {
    await fs.writeFile(resolvedPath, `${JSON.stringify(lock, null, 2)}\n`, {
      encoding: 'utf8',
      flag: 'wx',
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(
        `Evaluation lock already exists at ${resolvedPath}. Refusing to overwrite a pre-registered bar.`,
      );
    }
    throw error;
  }
  return lock;
}

export async function verifyEvalLock(lockPath: string, bar: EvalBar): Promise<EvalLockFile> {
  const resolvedPath = path.resolve(process.cwd(), lockPath);
  let parsed: unknown;
  try {
    parsed = JSON.parse(await fs.readFile(resolvedPath, 'utf8'));
  } catch (error) {
    throw new Error(
      `Could not read evaluation lock at ${resolvedPath}: ${error instanceof Error ? error.message : error}`,
    );
  }

  const result = EvalLockFileSchema.safeParse(parsed);
  if (!result.success) {
    throw new Error(
      `Evaluation lock at ${resolvedPath} is invalid: ${z.prettifyError(result.error)}`,
    );
  }

  const lock = result.data;
  if (hashManifest(lock.manifest) !== lock.locked) {
    throw new Error('Evaluation lock manifest has changed since it was created');
  }
  if (hashEvalBar(bar) !== lock.manifest.dataset.hash) {
    throw new Error(
      'Resolved tests, assertions, or execution policy do not match the evaluation lock',
    );
  }
  return lock;
}

export function lockedThresholdPercent(lock: EvalLockFile): number {
  return shiftDecimal(lock.manifest.threshold, 2);
}
