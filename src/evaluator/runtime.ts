import type {
  ApiProvider,
  AtomicTestCase,
  CompletedPrompt,
  EvalRuntimeOptions,
  EvaluateResult,
  ProviderResponse,
  TestSuite,
  UnifiedConfig,
} from '../types/index';

export type GradingProviderResolver = (provider: unknown) => Promise<ApiProvider | null>;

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
  readCompletedIndexPairs(options?: {
    excludeErrors?: boolean;
    interruptedGradingOnly?: boolean;
  }): Promise<Set<string>>;
  /** Persisted stores can avoid reading full outputs to identify retry candidates. */
  readErrorIndexRows?(): Promise<Pick<EvaluateResult, 'id' | 'testIdx' | 'promptIdx'>[]>;
  readFailedResultsByTestIdx(testIdx: number): Promise<TResult[]>;
  readResults(): Promise<Array<TResult | EvaluateResult>>;
  readResultsByTestIdx(testIdx: number): Promise<TResult[]>;
  /** Restore transient grading inputs within this store's serialization and authorization boundary. */
  resolveGradingInputs?(
    response: ProviderResponse,
    savedTest: AtomicTestCase,
    currentTest: AtomicTestCase,
    resolveGradingProvider: GradingProviderResolver,
    result?: Pick<EvaluateResult, 'testIdx' | 'promptIdx'>,
  ): Promise<{ providerResponse: ProviderResponse; test: AtomicTestCase }>;
  recordFinalResult(result: EvaluateResult): void;
  recordResultPersistenceFailure(result: EvaluateResult): void;
  save(): Promise<void>;
  saveResult(result: TResult): Promise<void>;
  setDurationMs(durationMs: number): void;
  setVars(vars: string[]): void;
  toEvaluateResult(result: TResult | EvaluateResult, forGrading?: boolean): EvaluateResult;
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
