import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import { getEnvBool, getEnvString } from '../envars';
import { generateIdFromPrompt, promptExportNames } from '../prompts/id';
import invariant from '../util/invariant';
import { createCircularReplacer } from './circularReplacer';
import { sha256 } from './createHash';
import { GRADING_PROVIDER_TYPE_KEYS, isProviderTypeMap } from './gradingProvider';
import { getAssignedAgentOutcome, mapTestProviderRefs } from './sanitizer';
import { loadYaml } from './yamlLoad';

import type {
  AtomicTestCase,
  EvaluateResult,
  GradingResult,
  Prompt,
  ResultFailureReason,
  Vars,
} from '../types/index';

const ajvInstances = new Map<boolean, Ajv>();

export function resetAjv(): void {
  if (getEnvString('NODE_ENV') !== 'test') {
    throw new Error('resetAjv can only be called in test environment');
  }
  ajvInstances.clear();
}

export function getAjv(): Ajv {
  const strictSchema = !getEnvBool('PROMPTFOO_DISABLE_AJV_STRICT_MODE');
  let ajvInstance = ajvInstances.get(strictSchema);
  if (!ajvInstance) {
    ajvInstance = new Ajv({ strictSchema });
    addFormats(ajvInstance);
    // Gemini schemas can reuse this annotation in tool and JSON assertions.
    ajvInstance.addKeyword({ keyword: ['property_ordering', 'propertyOrdering'], valid: true });
    ajvInstances.set(strictSchema, ajvInstance);
  }
  return ajvInstance;
}

export function isValidJson(str: string): boolean {
  try {
    JSON.parse(str);
    return true;
  } catch {
    return false;
  }
}

/**
 * Creates a truncated version of an object for safe JSON stringification.
 * Prevents memory issues by limiting string, array, and object sizes.
 *
 * @param value - The value to truncate and stringify
 * @param prettyPrint - Whether to format the JSON with indentation
 * @returns A JSON string representation of the truncated value
 */
function safeJsonStringifyTruncated<T>(value: T, prettyPrint: boolean = false): string {
  const cache = new Set();
  const space = prettyPrint ? 2 : undefined;

  const truncateValue = (val: any): any => {
    if (typeof val === 'string') {
      return val.length > 1000 ? val.substring(0, 1000) + '...[truncated]' : val;
    }

    if (Array.isArray(val)) {
      const truncated = val.slice(0, 10).map(truncateValue);
      if (val.length > 10) {
        truncated.push(`...[${val.length - 10} more items]`);
      }
      return truncated;
    }

    if (typeof val === 'object' && val !== null) {
      if (cache.has(val)) {
        return '[Circular Reference]';
      }
      cache.add(val);

      const truncated: any = {};
      let count = 0;

      for (const [k, v] of Object.entries(val)) {
        if (count >= 20) {
          truncated['...[truncated]'] = `${Object.keys(val).length - count} more keys`;
          break;
        }
        truncated[k] = truncateValue(v);
        count++;
      }
      cache.delete(val);
      return truncated;
    }

    return val;
  };

  try {
    return JSON.stringify(truncateValue(value), null, space) || '{}';
  } catch {
    return `{"error": "Failed to stringify even truncated data", "type": "${typeof value}", "constructor": "${value?.constructor?.name || 'unknown'}"}`;
  }
}

/**
 * Safely stringify a value to JSON, handling circular references and large objects.
 *
 * @param value - The value to stringify
 * @param prettyPrint - Whether to format the JSON with indentation
 * @param transform - Optional conversion before checking each value for cycles
 * @returns JSON string representation, or undefined if serialization fails
 */
export function safeJsonStringify<T>(
  value: T,
  prettyPrint: boolean = false,
  transform?: (value: unknown) => unknown,
): string | undefined {
  try {
    return JSON.stringify(
      value,
      createCircularReplacer(undefined, transform),
      prettyPrint ? 2 : undefined,
    );
  } catch (error) {
    if (error instanceof RangeError && error.message.includes('Invalid string length')) {
      return safeJsonStringifyTruncated(value, prettyPrint);
    }
    return undefined;
  }
}

function isEscapedQuote(line: string, quoteIndex: number): boolean {
  let backslashCount = 0;
  for (let i = quoteIndex - 1; i >= 0 && line[i] === '\\'; i--) {
    backslashCount++;
  }
  return backslashCount % 2 === 1;
}

export function convertSlashCommentsToHash(str: string): string {
  // Split into lines, process each line, then join back
  return str
    .split('\n')
    .map((line) => {
      let state = 'normal'; // 'normal' | 'singleQuote' | 'doubleQuote'
      let result = '';
      let i = 0;

      while (i < line.length) {
        const char = line[i];
        const nextChar = line[i + 1];
        const prevChar = i > 0 ? line[i - 1] : '';

        switch (state) {
          case 'normal':
            // Check for string start, but ignore apostrophes in words
            if (char === "'" && !/[a-zA-Z]/.test(prevChar)) {
              state = 'singleQuote';
              result += char;
            } else if (char === '"') {
              state = 'doubleQuote';
              result += char;
            } else if (char === '/' && nextChar === '/') {
              // Avoid treating URL schemes as comments (e.g., http://, https://).
              let tokenStart = 0;
              for (let j = i - 1; j >= 0; j--) {
                if (/\s/.test(line[j])) {
                  tokenStart = j + 1;
                  break;
                }
              }
              const tokenPrefix = line.slice(tokenStart, i + 2);
              if (tokenPrefix.includes('://')) {
                result += char;
                break;
              }

              // Count consecutive slashes
              let slashCount = 2;
              while (i + slashCount < line.length && line[i + slashCount] === '/') {
                slashCount++;
              }
              // Convert to equivalent number of #s
              const hashes = '#'.repeat(Math.floor(slashCount / 2));
              return result + hashes + line.slice(i + slashCount);
            } else {
              result += char;
            }
            break;

          case 'singleQuote':
            result += char;
            // Check for string end, but ignore apostrophes in words
            if (char === "'" && !isEscapedQuote(line, i) && !/[a-zA-Z]/.test(nextChar)) {
              state = 'normal';
            }
            break;

          case 'doubleQuote':
            result += char;
            if (char === '"' && !isEscapedQuote(line, i)) {
              state = 'normal';
            }
            break;
        }

        i++;
      }

      return result;
    })
    .join('\n');
}

function findJsonStringEnd(str: string, start: number): number {
  for (let index = start; index < str.length; index++) {
    const char = str[index];
    if (char === '"') {
      return index + 1;
    }
    if (char === '\\') {
      index++;
      const escape = str[index];
      if (escape === 'u') {
        if (!/^[\da-fA-F]{4}$/.test(str.slice(index + 1, index + 5))) {
          return -1;
        }
        index += 4;
      } else if (!'"\\/bfnrt'.includes(escape)) {
        return -1;
      }
    } else if (char.charCodeAt(0) < 0x20) {
      return -1;
    }
  }
  return -1;
}

type JsonContainer = {
  start: number;
  close: '}' | ']';
  state: 'keyOrEnd' | 'key' | 'colon' | 'valueOrEnd' | 'value' | 'separator';
};

// Cache syntax outcomes, independently of candidate size, so malformed prefixes
// cannot repeatedly scan nested objects or hide a later valid object.
function findJsonObjectEnd(str: string, start: number, objectEnds: Map<number, number>): number {
  const cachedEnd = objectEnds.get(start);
  if (cachedEnd !== undefined) {
    return cachedEnd;
  }

  const tokens =
    /[ \t\r\n]*("|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\],:])/y;
  const stack: JsonContainer[] = [{ start, close: '}', state: 'keyOrEnd' }];
  let index = start + 1;

  while (stack.length > 0) {
    tokens.lastIndex = index;
    const match = tokens.exec(str);
    if (!match) {
      break;
    }
    const token = match[1];
    index = tokens.lastIndex;
    if (token === '"') {
      index = findJsonStringEnd(str, index);
      if (index === -1) {
        break;
      }
    }
    const container = stack[stack.length - 1];

    if (
      token === container.close &&
      (container.state === 'keyOrEnd' ||
        container.state === 'valueOrEnd' ||
        container.state === 'separator')
    ) {
      if (container.close === '}') {
        objectEnds.set(container.start, index);
      }
      stack.pop();
      if (stack.length === 0) {
        return index;
      }
    } else if (container.state === 'keyOrEnd' || container.state === 'key') {
      if (!token.startsWith('"')) {
        break;
      }
      container.state = 'colon';
    } else if (container.state === 'colon') {
      if (token !== ':') {
        break;
      }
      container.state = 'value';
    } else if (container.state === 'separator') {
      if (token !== ',') {
        break;
      }
      container.state = container.close === '}' ? 'key' : 'value';
    } else {
      if (token === ':' || token === ',' || token === '}' || token === ']') {
        break;
      }
      container.state = 'separator';
      if (token === '{') {
        const nestedStart = index - 1;
        const nestedEnd = objectEnds.get(nestedStart);
        if (nestedEnd === -1) {
          break;
        }
        if (nestedEnd === undefined) {
          stack.push({ start: nestedStart, close: '}', state: 'keyOrEnd' });
        } else {
          index = nestedEnd;
        }
      } else if (token === '[') {
        stack.push({ start: index - 1, close: ']', state: 'valueOrEnd' });
      }
    }
  }

  for (const container of stack) {
    if (container.close === '}') {
      objectEnds.set(container.start, -1);
    }
  }
  return -1;
}

/**
 * Extracts the objects embedded in `str`. Brace spans that aren't JSON are also read as
 * YAML, so grader replies with comments or unquoted keys still parse; that also reads
 * `{name}` as `{ name: null }`. Pass `strict` to keep only spans that parse as JSON.
 */
export function extractJsonObjects(
  str: string,
  { strict = false }: { strict?: boolean } = {},
): object[] {
  const jsonObjects: object[] = [];
  const maxJsonLength = 100000; // Limit the size of parsed candidates

  if (str.length <= maxJsonLength) {
    try {
      const parsed = JSON.parse(str);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return [parsed];
      }
    } catch {
      // Keep the original input for tolerant extraction below.
    }
  }

  const objectEnds = new Map<number, number>();
  let windowStart = -1;
  let scanWindow = '';
  for (let i = 0; i < str.length; i++) {
    if (str[i] === '{') {
      const blockStart = Math.floor(i / maxJsonLength) * maxJsonLength;
      if (blockStart !== windowStart) {
        windowStart = blockStart;
        // Every eligible candidate in this block fits within the two-block window.
        scanWindow = str.slice(windowStart, windowStart + 2 * maxJsonLength);
        objectEnds.clear();
      }
      const localEnd = findJsonObjectEnd(scanWindow, i - windowStart, objectEnds);
      const end = localEnd === -1 ? -1 : windowStart + localEnd;
      if (end > i && end - i <= maxJsonLength) {
        try {
          jsonObjects.push(JSON.parse(str.slice(i, end)));
          i = end - 1;
          continue;
        } catch {
          // Preserve tolerant extraction if parsing fails.
        }
      }
      if (strict) {
        continue;
      }

      let openBraces = 1;
      let closeBraces = 0;
      let j = i + 1;

      // Track braces as we go to detect potential JSON objects
      while (j < Math.min(i + maxJsonLength, str.length) && openBraces > closeBraces) {
        if (str[j] === '{') {
          openBraces++;
        }
        if (str[j] === '}') {
          closeBraces++;
        }
        j++;

        // When we have a potential complete object OR we've reached the end
        if (openBraces === closeBraces || j === str.length || j === i + maxJsonLength) {
          try {
            // If we're at the end but braces don't match, add missing closing braces
            let potentialJson = str.slice(i, j);
            if (openBraces > closeBraces) {
              potentialJson += '}'.repeat(openBraces - closeBraces);
            }

            const processedJson = convertSlashCommentsToHash(potentialJson);
            const parsedObj = loadYaml(processedJson, { json: true });

            if (typeof parsedObj === 'object' && parsedObj !== null) {
              jsonObjects.push(parsedObj);
              i = j - 1; // Move i to the end of the valid JSON object
              break;
            }
          } catch {
            // If not valid yet, continue only if braces haven't balanced
            if (openBraces === closeBraces) {
              break;
            }
          }
        }
      }
    }
  }

  return jsonObjects;
}

export function extractFirstJsonObject<T>(str: string): T {
  const jsonObjects = extractJsonObjects(str);
  invariant(jsonObjects.length >= 1, `Expected a JSON object, but got ${JSON.stringify(str)}`);
  return jsonObjects[0] as T;
}

/**
 * Reorders the keys of an object based on a specified order, preserving any unspecified keys.
 * Symbol keys are preserved and added at the end.
 *
 * @param obj - The object whose keys need to be reordered.
 * @param order - An array specifying the desired order of keys.
 * @returns A new object with keys reordered according to the specified order.
 *
 * @example
 * const obj = { c: 3, a: 1, b: 2 };
 * const orderedObj = orderKeys(obj, ['a', 'b']);
 * // Result: { a: 1, b: 2, c: 3 }
 */
export function orderKeys<T extends object>(obj: T, order: (keyof T)[]): T {
  // Avoid inherited keys and setters while collecting arbitrary source keys.
  const result: T = Object.create(null);

  // Add ordered keys (excluding undefined values)
  for (const key of order) {
    if (key in obj && obj[key] !== undefined) {
      result[key] = obj[key];
    }
  }

  // Add remaining keys (excluding undefined values)
  for (const key in obj) {
    if (!(key in result) && obj[key] !== undefined) {
      result[key] = obj[key];
    }
  }

  // Add symbol keys (excluding undefined values)
  const symbolKeys = Object.getOwnPropertySymbols(obj);
  for (const sym of symbolKeys) {
    if (obj[sym as keyof T] !== undefined) {
      result[sym as keyof T] = obj[sym as keyof T];
    }
  }

  // Return an ordinary object while preserving __proto__ as an own data property.
  return { ...result };
}

/**
 * Type definition for a logging-safe summary of an EvaluateResult.
 */
interface LoggableEvaluateResultSummary {
  id?: string;
  testIdx: number;
  promptIdx: number;
  success: boolean;
  score: number;
  error?: string | null;
  failureReason: ResultFailureReason;
  provider?: {
    id: string;
    label?: string;
  };
  response?: {
    output?: string;
    error?: string | null;
    cached?: boolean;
    cost?: number;
    tokenUsage?: any;
    metadata?: {
      keys: string[];
      keyCount: number;
    };
  };
  testCase?: {
    description?: string;
    vars?: string[];
  };
}

/**
 * Creates a summary of an EvaluateResult for logging purposes, avoiding RangeError
 * when stringifying large evaluation results.
 *
 * Extracts key information while truncating potentially large fields like response
 * outputs and metadata values.
 *
 * @param result - The evaluation result to summarize
 * @param maxOutputLength - Maximum length for response output before truncation. Default: 500
 * @param includeMetadataKeys - Whether to include metadata keys in the summary. Default: true
 * @returns A summarized version safe for JSON stringification
 * @throws {TypeError} If result is null or undefined
 */
export function summarizeEvaluateResultForLogging(
  result: EvaluateResult,
  maxOutputLength: number = 500,
  includeMetadataKeys: boolean = true,
): LoggableEvaluateResultSummary {
  if (!result) {
    throw new TypeError('EvaluateResult cannot be null or undefined');
  }

  const summary: LoggableEvaluateResultSummary = {
    id: result.id,
    testIdx: result.testIdx,
    promptIdx: result.promptIdx,
    success: result.success,
    score: result.score,
    error: result.error,
    failureReason: result.failureReason,
  };

  if (result.provider) {
    summary.provider = {
      id: result.provider.id || '',
      label: result.provider.label,
    };
  }

  if (result.response) {
    summary.response = {
      error: result.response.error,
      cached: result.response.cached,
      cost: result.response.cost,
      tokenUsage: result.response.tokenUsage,
    };

    if (result.response.output != null) {
      const output = String(result.response.output);
      summary.response.output =
        output.length > maxOutputLength
          ? output.substring(0, maxOutputLength) + '...[truncated]'
          : output;
    }

    if (result.response.metadata && includeMetadataKeys) {
      summary.response.metadata = {
        keys: Object.keys(result.response.metadata),
        keyCount: Object.keys(result.response.metadata).length,
      };
    }
  }

  if (result.testCase) {
    summary.testCase = {
      description: result.testCase.description,
      vars: result.testCase.vars ? Object.keys(result.testCase.vars) : undefined,
    };
  }

  return summary;
}

/** Serialize JSON values with a deterministic object key order. */
export function stableStringify(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map(stableStringify).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter((key) => record[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// The variables that restoreRuntimeVars() replaced, by name. A variable that the test did
// not declare is undefined.
const replacedVars = new WeakMap<Vars, Partial<Vars>>();

/** Add runtime variables from an earlier result, and remember what the test declared. */
export function restoreRuntimeVars(vars: Vars | undefined, runtimeVars: Vars): Vars {
  const restored = { ...vars, ...runtimeVars };
  replacedVars.set(
    restored,
    Object.fromEntries(Object.keys(runtimeVars).map((key) => [key, vars?.[key]])),
  );
  return restored;
}

/** Keep the declared variables of `from` when its values are copied to a new object. */
export function copyRestoredVars(from: Vars | undefined, to: Vars | undefined) {
  const replaced = from && replacedVars.get(from);
  if (replaced && to) {
    replacedVars.set(to, replaced);
  }
}

/** The variables without the values that restoreRuntimeVars() added. */
export function getDeclaredVars<T extends Vars | undefined>(vars: T): T {
  const replaced = vars && replacedVars.get(vars);
  if (!replaced) {
    return vars;
  }
  return Object.fromEntries(
    Object.entries({ ...vars, ...replaced }).filter(([, value]) => value !== undefined),
  ) as T;
}

// Only the prompt affixes belong to the prompt identity. Grading options can
// contain live provider instances and must not enter the fingerprint.
export function getPromptAffixes(options: { prefix?: string; suffix?: string } | undefined) {
  const { prefix, suffix } = options ?? {};
  return prefix === undefined && suffix === undefined ? undefined : { prefix, suffix };
}

// Match transformRunEvalResponse: postprocess is the legacy fallback.
export function getTestOptionsIdentity(options: EvaluateResult['testCase']['options']) {
  const affixes = getPromptAffixes(options);
  const transform = options?.transform || options?.postprocess;
  if (!transform) {
    return affixes;
  }
  return {
    ...affixes,
    transform:
      typeof transform === 'function'
        ? { functionSourceHash: sha256(Function.prototype.toString.call(transform)) }
        : transform,
  };
}

// Provider loading injects the checkout directory into the top-level config.
// Preserve nested fields with the same name, which can be part of a request body.
export function getTargetDefaults(config: unknown) {
  if (config && typeof config === 'object' && 'basePath' in config) {
    const { basePath, ...settings } = config;
    return settings;
  }
  return config;
}

export function removeBasePath(provider: unknown): unknown {
  if (
    !provider ||
    typeof provider !== 'object' ||
    ('id' in provider && typeof provider.id === 'function')
  ) {
    return provider;
  }
  if (Array.isArray(provider)) {
    return provider.map(removeBasePath);
  }
  if (isProviderTypeMap(provider)) {
    return {
      ...provider,
      ...Object.fromEntries(
        GRADING_PROVIDER_TYPE_KEYS.filter((type) => type in provider).map((type) => [
          type,
          removeBasePath(provider[type]),
        ]),
      ),
    };
  }
  return 'config' in provider
    ? { ...provider, config: getTargetDefaults(provider.config) }
    : provider;
}

/** Remove the checkout directory that provider loading adds to each grader config. */
export function getAssertionsIdentity(assertions: EvaluateResult['testCase']['assert']) {
  return mapTestProviderRefs({ assert: assertions }, removeBasePath).assert;
}

// Graders that read only `options.provider`, and graders that also read `options.rubricPrompt`.
const PROVIDER_GRADERS = new Set(['classifier', 'moderation', 'similar']);
const RUBRIC_GRADERS = new Set([
  'agent-rubric',
  'answer-relevance',
  'context-faithfulness',
  'context-recall',
  'context-relevance',
  'conversation-relevance',
  'factuality',
  'g-eval',
  'llm-rubric',
  'model-graded-closedqa',
  'model-graded-factuality',
  'search-rubric',
  'select-best',
  'trajectory:goal-success',
]);

/** The grading options that at least one assertion of the test uses. */
export function getGraderOptionsIdentity({
  assert,
  options,
}: Pick<AtomicTestCase, 'assert' | 'options'>) {
  if (!options) {
    return undefined;
  }
  const used: Partial<NonNullable<AtomicTestCase['options']>> = {};
  for (const assertion of (assert ?? []).flatMap((item) =>
    item.type === 'assert-set' ? item.assert : item,
  )) {
    const type = assertion.type.replace(/^not-/, '');
    const isRedteam = type.startsWith('promptfoo:redteam:');
    const usesRubric = isRedteam || RUBRIC_GRADERS.has(type);
    // The settings of an assertion replace the settings of its test.
    if (!assertion.provider && (usesRubric || PROVIDER_GRADERS.has(type))) {
      used.provider = options.provider;
    }
    if (!assertion.rubricPrompt && usesRubric) {
      used.rubricPrompt = options.rubricPrompt;
    }
    if (type === 'factuality' || type === 'model-graded-factuality') {
      used.factuality = options.factuality;
    }
    if (isRedteam) {
      used.redteamGraderExamples = options.redteamGraderExamples;
    }
  }
  return Object.values(used).some((value) => value !== undefined) ? used : undefined;
}

export function hashConversationId(id: unknown) {
  // mergeScenarioTest assigns unnamed scenarios an ID based on their position.
  return /^__scenario_\d+__$/.test(String(id)) ? undefined : sha256(stableStringify(id));
}

// A manual agent test can omit the duplicate pluginId.
export function getRedteamPluginId(metadata: AtomicTestCase['metadata']) {
  return metadata?.pluginId ?? getAssignedAgentOutcome(metadata)?.pluginId;
}

/** The red team metadata that graders read. It can change a verdict for the same response. */
export function getRedteamGradingIdentity(metadata: AtomicTestCase['metadata']) {
  if (!metadata || !getRedteamPluginId(metadata)) {
    return undefined;
  }
  const { entities, goal, pluginConfig, policy, purpose, strategyConfig } = metadata;
  const identity = { entities, goal, pluginConfig, policy, purpose, strategyConfig };
  return Object.values(identity).some((value) => value !== undefined) ? identity : undefined;
}

/** Assertion types that failed. They contain no output or grader reason. */
export function getFailedAssertionLabels(
  gradingResult: GradingResult | null | undefined,
): string[] {
  const failed = gradingResult?.componentResults?.filter((component) => !component.pass) ?? [];
  if (failed.length === 0 && gradingResult) {
    failed.push(gradingResult);
  }
  return failed.map((result) => result.assertion?.type ?? 'assertion');
}

export function getTargetOverrides(config: EvaluateResult['prompt']['config']) {
  // runEval merges prompt configuration and per-call options here. Affixes
  // have their own digest, and grading settings do not identify the target.
  const {
    prefix,
    suffix,
    rubricPrompt,
    provider,
    factuality,
    postprocess,
    transform,
    transformVars,
    storeOutputAs,
    disableVarExpansion,
    disableConversationVar,
    disableDefaultAsserts,
    runSerially,
    repeat,
    ...overrides
  } = config ?? {};
  return overrides;
}

export function getPromptExportName(prompt: Prompt) {
  return prompt.function && promptExportNames.get(prompt.function);
}

// Stripped JSON may pass through multiple exports. Keep both parts of the
// original identity, since an unlabeled prompt also derives its ID from raw.
export function getPromptIdentity(prompt: Prompt) {
  if (prompt.raw === '[prompt stripped]' && 'promptIdentity' in prompt) {
    const saved = prompt.promptIdentity;
    if (
      saved &&
      typeof saved === 'object' &&
      'id' in saved &&
      'hash' in saved &&
      typeof saved.id === 'string' &&
      typeof saved.hash === 'string' &&
      /^[a-f0-9]{64}$/.test(saved.id) &&
      /^[a-f0-9]{64}$/.test(saved.hash)
    ) {
      return { id: saved.id, hash: saved.hash };
    }
  }
  const raw = prompt.template ?? prompt.raw;
  return { id: generateIdFromPrompt({ ...prompt, raw }), hash: sha256(stableStringify(raw)) };
}
