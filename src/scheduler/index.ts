/**
 * Adaptive Rate Limit Scheduler
 *
 * An intelligent evaluation orchestrator that learns rate limits from response
 * headers and adapts concurrency dynamically. Zero configuration required.
 *
 * @module scheduler
 */

// Adaptive concurrency
export {
  AdaptiveConcurrency,
  type AdaptiveConcurrencyOptions,
  type ConcurrencyChangeResult,
  WARNING_THRESHOLD,
} from './adaptiveConcurrency';
// Cancellation-aware waits
export { sleepWithAbort } from './cancellation';
// DAG Orchestrator
export {
  CyclicDependencyError,
  type DagExecutionContext,
  type DagExecutionResult,
  DagOrchestrator,
  type DagOrchestratorOptions,
  type DagStats,
  type DagTask,
  MissingDependencyError,
} from './dagOrchestrator';
// Header parsing
export {
  type ParsedRateLimitHeaders,
  parseRateLimitHeaders,
  parseRetryAfter,
} from './headerParser';
export {
  getProviderCallExecutionContext,
  getProviderCallTracingContext,
} from './providerCallExecutionContext';
// Provider state
export {
  type ProviderMetrics,
  ProviderRateLimitState,
} from './providerRateLimitState';
// Provider wrapper
export {
  createProviderRateLimitOptions,
  isRateLimitWrapped,
  wrapProvidersWithRateLimiting,
  wrapProviderWithRateLimiting,
} from './providerWrapper';
// Rate limit key generation
export { getRateLimitKey } from './rateLimitKey';
// Core exports
export {
  RateLimitRegistry,
  type RateLimitRegistryOptions,
} from './rateLimitRegistry';
// Retry policy
export {
  DEFAULT_RETRY_POLICY,
  getRetryDelay,
  type RetryPolicy,
  shouldRetry,
} from './retryPolicy';
// Slot queue
export {
  IndexedDeque,
  SlotQueue,
  type SlotQueueOptions,
} from './slotQueue';

// Shared types
export type { RateLimitExecuteOptions } from './types';
