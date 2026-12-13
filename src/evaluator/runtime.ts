import {
  type CompletedPrompt,
  type EvalRuntimeOptions,
  type EvaluateResult,
  isApiProvider,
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
    (Pick<EvaluateResult, 'id' | 'testIdx' | 'promptIdx'> &
      Partial<Pick<EvaluateResult, 'testCase'>>)[]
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
