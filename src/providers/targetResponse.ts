import {
  getProviderCallExecutionContext,
  type ProviderCallExecutionContext,
  withTargetProviderCall,
} from '../scheduler/providerCallExecutionContext';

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

export function isRecordingTargets(): boolean {
  return Boolean(getProviderCallExecutionContext()?.onTargetResponse);
}
