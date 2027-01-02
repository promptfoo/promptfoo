import {
  getProviderCallExecutionContext,
  type ProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';
import { isCallerAbortError } from './shared';

import type { FetchWithCacheResult } from '../cache';
import type { ProviderResponse } from '../types/index';

type TargetProvider = NonNullable<ProviderCallExecutionContext['targetProvider']>;

/** Transparent adapters may forward their own target scope, never an unrelated caller's. */
export function callTargetDelegate<T>(
  adapter: TargetProvider,
  delegate: TargetProvider,
  call: () => Promise<T>,
) {
  return getProviderCallExecutionContext()?.targetProvider === adapter
    ? withTargetProviderCall(delegate, call)
    : call();
}

/** Only the current target may publish partial work. A nested grader or auxiliary call must not. */
export function getTargetResponseHandler(provider: TargetProvider) {
  const context = getProviderCallExecutionContext();
  return context?.targetProvider === provider ? context.onTargetResponse : undefined;
}

/** A request count alone does not make an empty retry completed work. */
export function hasCompletedAccounting({
  cost,
  incurredCost,
  tokenUsage,
}: ProviderResponse): boolean {
  if ((cost ?? 0) > 0 || (incurredCost ?? 0) > 0) {
    return true;
  }
  return [tokenUsage, tokenUsage?.incurredTokenUsage].some((usage) =>
    [
      usage?.total,
      usage?.prompt,
      usage?.completion,
      usage?.cached,
      ...Object.values(usage?.completionDetails ?? {}),
    ].some((value) => (value ?? 0) > 0),
  );
}

/**
 * Keep fresh deliveries when cancellation interrupts handoff or cache publication.
 * Normalize locally without starting callbacks or further requests after cancellation.
 */
export function getTargetFetchObserver<T>(provider: TargetProvider, signal?: AbortSignal) {
  const publish = signal && getTargetResponseHandler(provider);
  if (!publish) {
    return undefined;
  }
  let prepared: FetchWithCacheResult<T> | undefined;
  return {
    onPrepared(result: FetchWithCacheResult<T>) {
      if (
        !result.cached &&
        !result.bodyCompletedAfterAbort &&
        result.status >= 200 &&
        result.status < 300
      ) {
        prepared = result;
      }
    },
    async publishOnAbort(
      error: unknown,
      prompt: string,
      normalize: (
        result: FetchWithCacheResult<T>,
      ) => ProviderResponse | Promise<ProviderResponse> | undefined,
    ) {
      if (!prepared || !isCallerAbortError(error, signal, { requireReasonMatch: true })) {
        return;
      }
      let completed: ProviderResponse | undefined;
      try {
        completed = await normalize(prepared);
      } catch {
        // Invalid provider data must not replace the caller's cancellation reason.
        return;
      }
      if (
        completed &&
        ((!completed.error && completed.output !== undefined) || hasCompletedAccounting(completed))
      ) {
        publish(prompt, completed);
      }
    },
  };
}

export function isRecordingTargets(): boolean {
  return Boolean(getProviderCallExecutionContext()?.onTargetResponse);
}
