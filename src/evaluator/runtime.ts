import { hash } from 'crypto';

import {
  type CompletedPrompt,
  type EvalRuntimeOptions,
  type EvaluateResult,
  isApiProvider,
  type TestCase,
  type TestSuite,
  type UnifiedConfig,
  type Vars,
} from '../types/index';

export type EvaluationStoreResult = Pick<
  EvaluateResult,
  | 'cost'
  | 'error'
  | 'failureReason'
  | 'gradingResult'
  | 'latencyMs'
  | 'metadata'
  | 'namedScores'
  | 'prompt'
  | 'promptIdx'
  | 'provider'
  | 'response'
  | 'score'
  | 'success'
  | 'testCase'
  | 'testIdx'
>;

export interface EvaluationRecord {
  readonly id: string;
  readonly config: Partial<UnifiedConfig>;
  readonly runtimeOptions?: EvalRuntimeOptions;
  readonly persisted: boolean;
  readonly prompts: CompletedPrompt[];
  readonly results: EvaluationStoreResult[];
  resultPersistenceFailed: boolean;
}

export interface EvaluationStore<
  TEvaluation extends EvaluationRecord = EvaluationRecord,
  TResult extends EvaluationStoreResult = EvaluationStoreResult,
> {
  readonly evaluation: TEvaluation;
  readonly id: string;
  readonly config: Partial<UnifiedConfig>;
  readonly persisted: boolean;
  readonly prompts: CompletedPrompt[];
  readonly results: TResult[];
  readonly resultPersistenceFailed: boolean;

  appendResult(result: EvaluateResult): Promise<void>;
  appendPrompts(prompts: CompletedPrompt[]): Promise<void>;
  hasResultPersistenceFailure(result: Pick<EvaluateResult, 'promptIdx' | 'testIdx'>): boolean;
  readCompletedIndexPairs(options?: { excludeErrors?: boolean }): Promise<Set<string>>;
  /** Persisted stores can avoid reading full outputs to identify retry candidates. */
  readErrorIndexRows?(): Promise<
    (Pick<EvaluateResult, 'id' | 'testIdx' | 'promptIdx'> & {
      testCase?: EvaluateResult['testCase'];
      error?: string | null;
    })[]
  >;
  readFailedResultsByTestIdx(testIdx: number): Promise<TResult[]>;
  readResults(): Promise<Array<TResult | EvaluateResult>>;
  readResultsByTestIdx(testIdx: number): Promise<TResult[]>;
  recordFinalResult(result: EvaluateResult): void;
  recordResultPersistenceFailure(result: EvaluateResult): void;
  save(): Promise<void>;
  saveResult(result: TResult): Promise<void>;
  setDurationMs(durationMs: number): void;
  setVars(vars: string[]): void;
  toEvaluateResult(result: TResult | EvaluateResult): EvaluateResult;
}

export interface EvaluatorResultWriter {
  write(data: unknown): Promise<void>;
  close(): Promise<void>;
}

export interface EvaluatorResultWriterOptions {
  append: boolean;
}

export interface EvaluatorRuntime<
  TEvaluation extends EvaluationRecord = EvaluationRecord,
  TResult extends EvaluationStoreResult = EvaluationStoreResult,
> {
  resolveRuntimeTestSuite?(testSuite: TestSuite): TestSuite;
  createEvaluationStore(evaluation: TEvaluation): EvaluationStore<TEvaluation, TResult>;
  createResultWriters(
    outputPath: string | string[] | undefined,
    options: EvaluatorResultWriterOptions,
  ): EvaluatorResultWriter[];
}

export function canExpandVariable(value: unknown) {
  return Array.isArray(value)
    ? typeof value[0] === 'string'
    : typeof value === 'string' && value.startsWith('file://');
}

/** Only expanded dimensions identify a tuple. Scalar transform outputs can change each run. */
export function expansionId(inputs: Vars | undefined, expanded: Vars | undefined) {
  const tuple = Object.keys(inputs ?? {})
    .sort()
    .flatMap((key) => {
      const value = inputs?.[key];
      return canExpandVariable(value) && typeof expanded?.[key] === 'string'
        ? [[key, expanded[key]]]
        : [];
    });
  return tuple.length ? hash('sha256', JSON.stringify(tuple), 'hex').slice(0, 24) : undefined;
}

// Preserve the identity of an expanded tuple even if a transform reorders
// values or beforeEach rewrites variables. Repeated identical tuples stay distinct.
export function identifyExpansions(test: TestCase, inputs: (Vars | undefined)[]) {
  const internal = test.metadata?.__promptfoo;
  if (inputs.length <= 1 && internal?.sourceTestIndex === undefined && !internal?.combinations) {
    return [];
  }
  const counts = new Map<string, number>();
  return inputs.map((vars) => {
    const key = expansionId(test.vars, vars);
    if (!key) {
      // Distinguish a scalar output (including a collapsed array) from old
      // exports without expansion metadata.
      return '';
    }
    const count = counts.get(key) ?? 0;
    counts.set(key, count + 1);
    return count ? `${key}:${count}` : key;
  });
}

// Multi-turn providers add sessionId. Other runtime variables, such as
// _conversation, follow the underscore convention.
export function isRuntimeVar(key: string): boolean {
  return key.startsWith('_') || key === 'sessionId';
}

export function filterRuntimeVars(vars: Vars | undefined): Vars | undefined {
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return vars;
  }
  return Object.fromEntries(Object.entries(vars).filter(([key]) => !isRuntimeVar(key)));
}

// Copy mutable hook data without cloning live providers or their SDK clients.
export function snapshotHookValue<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (!value || typeof value !== 'object' || isApiProvider(value)) {
    return value;
  }
  const prototype = Object.getPrototypeOf(value);
  if (!Array.isArray(value) && prototype !== Object.prototype && prototype !== null) {
    return value;
  }
  if (seen.has(value)) {
    return seen.get(value) as T;
  }
  const snapshot = Array.isArray(value) ? new Array(value.length) : {};
  seen.set(value, snapshot);
  // Loaded file metadata can use enumerable symbol keys.
  for (const key of Reflect.ownKeys(value)) {
    if (Object.prototype.propertyIsEnumerable.call(value, key)) {
      Object.defineProperty(snapshot, key, {
        value: snapshotHookValue(Reflect.get(value, key), seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return snapshot as T;
}

// YAML mappings have no order. Arrays still define the order of expansions.
export function testInputKey(input: unknown): string {
  return JSON.stringify(input, (_, value) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((key) => [key, value[key]]),
        )
      : value,
  );
}
