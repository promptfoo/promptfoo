import {
  getProviderCallExecutionContext,
  type ProviderCallExecutionContext,
} from '../scheduler/providerCallExecutionContext';

/** Only the current target may publish partial work. A nested grader or auxiliary call must not. */
export function getTargetResponseHandler(
  provider: NonNullable<ProviderCallExecutionContext['targetProvider']>,
) {
  const context = getProviderCallExecutionContext();
  return context?.targetProvider === provider ? context.onTargetResponse : undefined;
}

export function isRecordingTargets(): boolean {
  return Boolean(getProviderCallExecutionContext()?.onTargetResponse);
}
