import fs from 'fs';
import path from 'path';

import { getEnvBool, getProcessEnv, isTemplateProcessEnvDisabled } from '../envars';
import { ConfigResolutionError, resolveMatrixFile } from '../util/config/load';
import { sha256 } from '../util/createHash';
import { JsonlFileWriter } from '../util/exportToFile/writeToFile';
import { getJsonlOutputPaths } from '../util/outputFormats';
import { renderEnvOnlyInObject } from '../util/render';
import { preserveTracingCredentialReferences } from '../util/sanitizer';
import { loadYaml } from '../util/yamlLoad';
import { EvalEvaluationStore } from './evaluationStore';

import type {
  EvaluatorResultWriter,
  EvaluatorResultWriterOptions,
  EvaluatorRuntime,
  VarValuesFileCache,
} from '../evaluator/runtime';
import type Eval from '../models/eval';
import type EvalResult from '../models/evalResult';

type LoadedVarValue = string | number | boolean | object | unknown[];

export function getVarValuesFingerprint(
  tests: Array<{
    description?: string;
    vars?: unknown;
    options?: { disableVarExpansion?: boolean };
  }>,
  basePath: string,
  cache: VarValuesFileCache = new Map(),
  defaultDisableVarExpansion = false,
  expectedFingerprint?: string | null,
  fingerprintError?: string,
): string | undefined {
  const expansionDisabled = getEnvBool('PROMPTFOO_DISABLE_VAR_EXPANSION');
  const entries: unknown[][] = [];
  for (const [testIndex, testCase] of tests.entries()) {
    if (testCase.options?.disableVarExpansion ?? defaultDisableVarExpansion) {
      continue;
    }
    const vars = testCase.vars;
    if (typeof vars !== 'object' || vars === null || Array.isArray(vars)) {
      continue;
    }
    for (const [varIndex, [varName, value]] of Object.entries(vars).entries()) {
      const items: unknown[] = Array.isArray(value) ? value : [value];
      for (const [index, item] of items.entries()) {
        if (!item || typeof item !== 'object' || Array.isArray(item) || !('$values' in item)) {
          continue;
        }
        const reference = item.$values;
        if (typeof reference !== 'string' || !reference.startsWith('file://')) {
          continue;
        }

        // A replay with no saved expansion must never read a new local dependency.
        if (expectedFingerprint === null && !expansionDisabled) {
          throw new ConfigResolutionError(
            'The saved evaluation has no matrix expansion fingerprint. Restore the original PROMPTFOO_DISABLE_VAR_EXPANSION setting or start a new evaluation. Existing results were preserved.',
          );
        }
        if (
          typeof expectedFingerprint === 'string' &&
          expectedFingerprint.startsWith('disabled:') !== expansionDisabled
        ) {
          throw new ConfigResolutionError(
            'Matrix expansion mode changed. Restore the original PROMPTFOO_DISABLE_VAR_EXPANSION setting before replaying this evaluation. Existing results were preserved.',
          );
        }

        const suffix = Array.isArray(value) ? `[${index}]` : '';
        const location = `${testIndex}:${varIndex}:${varName}${suffix}`;
        entries.push(
          expansionDisabled
            ? [location, reference]
            : [
                location,
                path.relative(basePath, resolveMatrixFile(basePath, reference)),
                loadVarValuesFromFile(item, varName, basePath, cache),
              ],
        );
      }
    }
  }
  // A reorder of rows sharing one matrix must not redirect a partial retry.
  const rows = entries.length ? tests.map((test) => [test.description, test.vars]) : [];
  const fingerprint = entries.length
    ? (expansionDisabled ? 'disabled:' : '') + sha256(JSON.stringify([rows, entries]))
    : undefined;
  if (typeof expectedFingerprint === 'string' && fingerprint !== expectedFingerprint) {
    throw new ConfigResolutionError(
      fingerprintError ||
        'The $values files used by this evaluation have changed. Restore the original files before replaying it.',
    );
  }
  return fingerprint;
}

function isValidExpandedVarValue(value: unknown): value is LoadedVarValue {
  return (
    value !== null &&
    value !== undefined &&
    typeof value !== 'function' &&
    typeof value !== 'symbol'
  );
}

export function loadVarValuesFromFile(
  value: unknown,
  varName: string,
  basePath: string,
  cache?: VarValuesFileCache,
): LoadedVarValue[] {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    typeof (value as Record<string, unknown>).$values !== 'string' ||
    !(value as Record<string, string>).$values.startsWith('file://')
  ) {
    throw new ConfigResolutionError(
      `Invalid $values reference for variable "${varName}". Expected { $values: "file://path/to/values.yaml" } with no additional properties.`,
    );
  }

  const reference = (value as Record<string, string>).$values;
  const resolvedPath = resolveMatrixFile(basePath, reference);

  return loadResolvedVarValues(resolvedPath, varName, cache);
}

function loadResolvedVarValues(
  resolvedPath: string,
  varName: string,
  cache?: VarValuesFileCache,
): LoadedVarValue[] {
  const cached = cache?.get(resolvedPath);
  if (cached) {
    return cached;
  }

  let parsed: unknown;
  try {
    parsed = loadYaml(fs.readFileSync(resolvedPath, 'utf-8'));
  } catch {
    // YAML diagnostics may include excerpts of private matrix values.
    throw new ConfigResolutionError(
      `Failed to load $values for variable "${varName}" from ${resolvedPath}. Check that the file is readable YAML or JSON.`,
    );
  }

  if (!Array.isArray(parsed)) {
    throw new ConfigResolutionError(
      `$values file for variable "${varName}" must contain a top-level array: ${resolvedPath}`,
    );
  }

  const invalidIndex = parsed.findIndex((value) => !isValidExpandedVarValue(value));
  if (invalidIndex !== -1) {
    throw new ConfigResolutionError(
      `$values file for variable "${varName}" contains an invalid value at index ${invalidIndex}: ${resolvedPath}`,
    );
  }

  cache?.set(resolvedPath, parsed);
  return parsed;
}

export const nodeEvaluatorRuntime: EvaluatorRuntime<Eval, EvalResult> = {
  prepareVarValuesSnapshot: getVarValuesFingerprint,
  loadVarValuesFromFile,
  resolveRuntimeTestSuite(testSuite) {
    if (!testSuite.tracing?.provider) {
      return testSuite;
    }

    const processEnvironmentDisabled = isTemplateProcessEnvDisabled();
    const processEnvironment = processEnvironmentDisabled ? {} : getProcessEnv();
    let renderedEnv = testSuite.env;
    if (renderedEnv) {
      const maxPasses = Object.keys(renderedEnv).length;
      for (let pass = 0; pass < maxPasses; pass++) {
        const previousEnv: NonNullable<typeof testSuite.env> = renderedEnv;
        const nextEnv: NonNullable<typeof testSuite.env> = renderEnvOnlyInObject(
          previousEnv,
          { ...processEnvironment, ...previousEnv },
          true,
        );
        if (
          Object.entries(nextEnv).every(
            ([name, value]) => previousEnv[name as keyof typeof previousEnv] === value,
          )
        ) {
          renderedEnv = nextEnv;
          break;
        }
        renderedEnv = nextEnv;
      }
    }
    const runtimeTestSuite = {
      ...testSuite,
      ...(renderedEnv && { env: renderedEnv }),
      tracing: renderEnvOnlyInObject(
        testSuite.tracing,
        { ...processEnvironment, ...renderedEnv },
        true,
      ),
    };
    preserveTracingCredentialReferences(
      {
        env: testSuite.env,
        tracing: { enabled: testSuite.tracing.enabled, provider: testSuite.tracing.provider },
      },
      {
        env: runtimeTestSuite.env,
        tracing: {
          enabled: runtimeTestSuite.tracing.enabled,
          provider: runtimeTestSuite.tracing.provider,
        },
      },
    );
    return runtimeTestSuite;
  },

  createEvaluationStore(evaluation) {
    return new EvalEvaluationStore(evaluation);
  },

  createResultWriters(outputPath, options: EvaluatorResultWriterOptions): EvaluatorResultWriter[] {
    return getJsonlOutputPaths(outputPath).map((path) => new JsonlFileWriter(path, options));
  },
};
