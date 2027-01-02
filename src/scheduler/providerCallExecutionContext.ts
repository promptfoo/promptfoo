import { AsyncLocalStorage } from 'node:async_hooks';

import type {
  ApiProvider,
  CallApiContextParams,
  ProviderResponse,
  RateLimitRegistryRef,
  TokenUsage,
} from '../types/index';
import type { ProviderCallQueue } from './providerCallQueue';

/** Runtime-only membership used to replace partial snapshots with an aggregate. */
export interface TargetResponseMetadata {
  scopes?: readonly object[];
  replaces?: object;
  /** This returned aggregate is already represented by the detailed target snapshots. */
  aggregateOnly?: boolean;
  /** Completed generation usage omitted by those detailed target snapshots. */
  additionalUsage?: { scope: object; tokenUsage: TokenUsage; cached: boolean };
  /** Paid scopes omitted by a partial error return remain separate snapshots. */
  retains?: readonly object[];
}

/**
 * Runtime-only scheduler context for provider calls made below the evaluator.
 *
 * This keeps scheduler internals out of CallApiContextParams, which providers
 * can inspect, while still letting matcher helpers reuse the evaluator's
 * cancellation and rate-limit orchestration.
 */
export interface ProviderCallExecutionContext {
  abortSignal?: AbortSignal;
  providerCallQueue?: ProviderCallQueue;
  rateLimitRegistry?: RateLimitRegistryRef;
  /** Provider whose evaluator-owned slot is active for this call. */
  rateLimitProvider?: ApiProvider;
  /** A child scheduler owns retries; the parent must not replay the whole operation. */
  onNestedScheduledCall?: () => void;
  /** Match a decorated return value to its original target notification. */
  getReportedTargetResponse?: (response: ProviderResponse) => ProviderResponse;
  /** Preserve completed target work when cancellation interrupts evaluation. */
  onTargetResponse?: (
    prompt: string,
    response: ProviderResponse,
    metadata?: TargetResponseMetadata,
  ) => void;
  /** Exact receiver of the current target invocation; other calls cannot report partial targets. */
  targetProvider?: ApiProvider;
}

interface TracedProviderCallOptions {
  provider: ApiProvider;
  callContext?: CallApiContextParams;
  operationName?: 'embeddings';
  role?: 'target' | 'grader';
  promptLabel?: string;
  evalId?: string;
  testIndex?: number;
}

interface TracedGraderOptions {
  graderId: string;
  traceparent?: string;
  evalId?: string;
  testIndex?: number;
}

/** Runtime-only instrumentation hooks injected by the evaluator for one traced execution. */
export interface ProviderCallTracingContext {
  getActiveTraceparent: () => string | undefined;
  testIndex?: number;
  withGraderSpan: <T>(options: TracedGraderOptions, fn: () => Promise<T>) => Promise<T>;
  withProviderSpan: (
    options: TracedProviderCallOptions,
    fn: (callContext: CallApiContextParams | undefined) => Promise<ProviderResponse>,
  ) => Promise<ProviderResponse>;
}

const providerCallExecutionContext = new AsyncLocalStorage<ProviderCallExecutionContext>();
const providerCallTracingContext = new AsyncLocalStorage<ProviderCallTracingContext>();

export function getProviderCallExecutionContext(): ProviderCallExecutionContext | undefined {
  return providerCallExecutionContext.getStore();
}

/** Prefer an exact notification when an enclosing provider has already reported the decorated value. */
export function getTargetResponseRecord<T>(
  records: WeakMap<ProviderResponse, T>,
  response: ProviderResponse,
): T | undefined {
  const source = getProviderCallExecutionContext()?.getReportedTargetResponse?.(response);
  return records.get(response) ?? (source && records.get(source));
}

export function withProviderCallExecutionContext<T>(
  context: ProviderCallExecutionContext,
  fn: () => Promise<T>,
): Promise<T> {
  return providerCallExecutionContext.run(context, fn);
}

/** Scope partial target accounting to one invocation, or clear it for a grader. */
export function withTargetProviderCall<T>(
  targetProvider: ApiProvider | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const context = getProviderCallExecutionContext();
  return context ? withProviderCallExecutionContext({ ...context, targetProvider }, fn) : fn();
}

export function runProviderCallWithAbort<T>(
  call: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return call();
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let pendingAbort: NodeJS.Immediate | undefined;
    const finish = (complete: () => void) => {
      if (settled) {
        return;
      }
      settled = true;
      signal.removeEventListener('abort', onAbort);
      if (pendingAbort) {
        clearImmediate(pendingAbort);
      }
      complete();
    };
    const onAbort = () => {
      // Preserve a provider failure already unwinding this turn, then stop waiting.
      pendingAbort = setImmediate(() => finish(() => reject(signal.reason)));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      void call().then(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

export function getProviderCallTracingContext(): ProviderCallTracingContext | undefined {
  return providerCallTracingContext.getStore();
}

export function withProviderCallTracingContext<T>(
  tracingContext: ProviderCallTracingContext,
  fn: () => Promise<T>,
): Promise<T> {
  return providerCallTracingContext.run(tracingContext, fn);
}
