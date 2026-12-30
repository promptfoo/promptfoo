import Anthropic from '@anthropic-ai/sdk';
import logger from '../../logger';
import {
  buildChatSpanContext,
  extractProviderResponseAttributes,
  sanitizeBody,
  withGenAISpan,
} from '../../tracing/genaiTracer';
import { sleepWithAbort } from '../../util/time';
import { getCallerAbortError, isCallerAbortError } from '../shared';
import { getTargetResponseHandler } from '../targetResponse';
import { AnthropicGenericProvider } from './generic';
import type { AgentCreateParams } from '@anthropic-ai/sdk/resources/beta/agents/agents';
import type { EnvironmentCreateParams } from '@anthropic-ai/sdk/resources/beta/environments/environments';
import type { BetaManagedAgentsStreamSessionEvents as SessionEvent } from '@anthropic-ai/sdk/resources/beta/sessions/events';
import type {
  BetaManagedAgentsSessionUsage,
  SessionCreateParams,
} from '@anthropic-ai/sdk/resources/beta/sessions/sessions';

import type { EnvOverrides } from '../../contracts/env';
import type { ProviderResponse } from '../../contracts/providers';
import type { CallApiContextParams, CallApiOptionsParams } from '../../types/providers';
import type { AnthropicBaseOptions } from './types';

interface ManagedAgentsOptions extends AnthropicBaseOptions {
  agent_id?: string;
  agent_version?: number;
  agent?: Omit<AgentCreateParams, 'betas' | 'workspace_id'>;
  environment_id?: string;
  environment?: Omit<EnvironmentCreateParams, 'betas' | 'workspace_id'>;
  session?: Pick<SessionCreateParams, 'budget' | 'resources' | 'vault_ids' | 'metadata' | 'title'>;
  timeoutMs?: number;
  cleanupTimeoutMs?: number;
  retainSession?: boolean;
}

type WorkflowRun = {
  id: string;
  name?: string;
  status: string;
  result?: { type: string; error?: { type: string; message: string } };
};

type Resources = { agentId?: string; environmentId?: string; sessionId?: string };

type RequestOptions = {
  signal: AbortSignal;
  maxRetries: number;
  headers?: Record<string, string>;
};

const CREATE_TIMEOUT_MS = 60_000;
// Reconnects in a row that bring no new event before the session is given up on.
const MAX_IDLE_RECONNECTS = 3;
// A stream that stayed open this long was being served, as by a gateway that caps a
// response's duration, even if the session was quiet.
const STREAM_SERVED_MS = 5_000;

/** Tracks one session's events until it produces the final answer or fails. */
class SessionState {
  output?: string;
  failure?: string;
  completed = false;
  stopReason?: string;
  readonly runs = new Map<string, WorkflowRun>();
  readonly openRuns = new Set<string>();
  readonly toolCalls: { id: string; name: string; is_error?: boolean }[] = [];
  /** How many persisted events have been recorded. A reconnect can replay them. */
  recorded = 0;
  private refusedStart?: string;
  private sessionError?: string;
  private readonly seen = new Set<string>();

  constructor(private readonly redact: (text: string) => string) {}

  get done(): boolean {
    return this.completed || this.failure !== undefined;
  }

  /** Records an event, skipping one a reconnect delivers again. */
  record(event: SessionEvent): void {
    const id = 'id' in event ? event.id : undefined;
    if (id) {
      if (this.seen.has(id)) {
        return;
      }
      this.seen.add(id);
      this.recorded++;
    }
    switch (event.type) {
      case 'agent.message':
        this.output =
          event.content
            .filter((block) => block.type === 'text')
            .map((block) => block.text)
            .join('\n') || undefined;
        break;
      case 'agent.tool_use':
      case 'agent.mcp_tool_use':
      case 'agent.custom_tool_use':
        this.toolCalls.push({ id: event.id, name: event.name });
        if (event.type === 'agent.custom_tool_use' || event.evaluated_permission === 'ask') {
          this.failure = `Claude Managed Agents requires client action for tool ${event.name}; custom tools and permission confirmations are not supported`;
        }
        break;
      case 'agent.tool_result':
      case 'agent.mcp_tool_result': {
        const toolUseId =
          event.type === 'agent.tool_result' ? event.tool_use_id : event.mcp_tool_use_id;
        const call = this.toolCalls.find((tool) => tool.id === toolUseId);
        if (call) {
          call.is_error = event.is_error ?? false;
        }
        break;
      }
      case 'session.error':
        // A transient error can be followed by automatic rescheduling.
        this.sessionError = event.error.type;
        break;
      case 'session.status_idle':
        this.stopReason = event.stop_reason?.type;
        if (this.stopReason === 'end_turn') {
          this.completed = this.openRuns.size === 0;
        } else {
          this.failure = `Claude Managed Agents stopped: ${this.stopReason ?? 'unknown'}${this.sessionError ? ` (${this.sessionError})` : ''}`;
        }
        break;
      case 'session.status_terminated':
        this.failure = `Claude Managed Agents session terminated before completion${this.sessionError ? ` (${this.sessionError})` : ''}`;
        break;
      case 'workflow_run.created':
      case 'workflow_run.status_running':
      case 'workflow_run.status_idle':
      case 'workflow_run.status_ended':
        this.recordRun(event);
        break;
      case 'workflow_run.error':
        // An error without a run is a workflow start the server refused.
        if (!event.workflow_run_id && event.error) {
          this.refusedStart ??= this.redact(`${event.error.type}: ${event.error.message}`);
        }
        break;
    }
  }

  private recordRun(
    event: Extract<
      SessionEvent,
      {
        type:
          | 'workflow_run.created'
          | 'workflow_run.status_running'
          | 'workflow_run.status_idle'
          | 'workflow_run.status_ended';
      }
    >,
  ): void {
    const id = event.workflow_run_id;
    const run = this.runs.get(id) ?? { id, status: 'created' };
    this.runs.set(id, run);
    if (event.type === 'workflow_run.created') {
      run.name = event.name;
    }
    if (event.type !== 'workflow_run.status_ended') {
      this.openRuns.add(id);
      run.status = event.type.replace(/^workflow_run\.(status_)?/, '');
      return;
    }
    this.openRuns.delete(id);
    run.status = 'ended';
    const { result } = event;
    if (result) {
      const error = result.type === 'error' ? result.error : undefined;
      run.result = {
        type: result.type,
        ...(error && { error: { type: error.type, message: this.redact(error.message) } }),
      };
    }
    // The answer is what the agent says once it has been told how the run ended.
    this.output = undefined;
  }

  /** The final answer, or an error that says why there is none. */
  result(): string {
    if (this.failure) {
      throw new Error(this.failure);
    }
    if (!this.completed) {
      throw new Error('Claude Managed Agents event stream ended before the session completed');
    }
    // A failed run or a refused start explains a missing answer, so it is reported first.
    const failedRun = [...this.runs.values()].find((run) => run.result?.type !== 'completed');
    if (failedRun) {
      const cause = failedRun.result?.error;
      throw new Error(
        `Claude Managed Agents workflow ${failedRun.id} ended with ${failedRun.result?.type ?? 'unknown result'}${cause ? ` (${cause.type}: ${cause.message})` : ''}`,
      );
    }
    if (this.refusedStart) {
      throw new Error(`Claude Managed Agents could not start a workflow (${this.refusedStart})`);
    }
    if (this.output === undefined) {
      throw new Error('Claude Managed Agents completed without a text response');
    }
    return this.output;
  }
}

/** Records events until the session is done. Returns whether it is. */
async function recordUntilDone(
  state: SessionState,
  events: AsyncIterable<SessionEvent>,
): Promise<boolean> {
  for await (const event of events) {
    state.record(event);
    if (state.done) {
      return true;
    }
  }
  return false;
}

/**
 * Reports Anthropic's own reason for a failed request. A transport error can quote
 * request header values, so only its kind is reported.
 */
function describeError(error: unknown): string {
  if (!(error instanceof Anthropic.APIError)) {
    return error instanceof Error ? error.message : String(error);
  }
  if (error.status === undefined) {
    return error instanceof Anthropic.APIConnectionTimeoutError
      ? 'Claude Managed Agents API request timed out'
      : 'Claude Managed Agents API connection error';
  }
  return `Claude Managed Agents API error (HTTP ${error.status})${error.apiMessage ? `: ${error.type}: ${error.apiMessage}` : ''}`;
}

function applyUsage(response: ProviderResponse, usage: BetaManagedAgentsSessionUsage): void {
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheWrite =
    (usage.cache_creation?.ephemeral_5m_input_tokens ?? 0) +
    (usage.cache_creation?.ephemeral_1h_input_tokens ?? 0);
  const prompt = (usage.input_tokens ?? 0) + cacheRead + cacheWrite;
  const completion = usage.output_tokens ?? 0;
  response.tokenUsage = {
    prompt,
    completion,
    total: prompt + completion,
    // `cached` is reserved for responses replayed from Promptfoo's own cache.
    completionDetails: { cacheReadInputTokens: cacheRead, cacheCreationInputTokens: cacheWrite },
  };
  // The session's list cost, in whole cents, includes hosted runtime.
  const cents = Number(usage.list_cost?.amount);
  if (usage.list_cost?.currency === 'USD' && Number.isFinite(cents)) {
    response.cost = cents / 100;
  }
}

/** Every call runs in a fresh hosted session; responses are deliberately not cached. */
export class AnthropicManagedAgentsProvider extends AnthropicGenericProvider {
  declare config: ManagedAgentsOptions;
  /** Configured headers. Each Managed Agents method sets its own `anthropic-beta`. */
  private readonly headers: Record<string, string>;

  constructor(
    options: {
      config?: ManagedAgentsOptions;
      id?: string;
      label?: string;
      env?: EnvOverrides;
    } = {},
  ) {
    super('managed-agents', options);
    const { config } = this;
    if (Boolean(config.agent_id) === Boolean(config.agent)) {
      throw new Error('Claude Managed Agents requires exactly one of agent_id or agent');
    }
    if (Boolean(config.environment_id) === Boolean(config.environment)) {
      throw new Error(
        'Claude Managed Agents requires exactly one of environment_id or environment',
      );
    }
    if (config.agent_version !== undefined && !config.agent_id) {
      throw new Error('Claude Managed Agents agent_version requires agent_id');
    }
    this.headers = Object.fromEntries(
      Object.entries(config.headers ?? {}).filter(
        ([name]) => name.toLowerCase() !== 'anthropic-beta',
      ),
    );
  }

  id(): string {
    return `anthropic:managed-agents${this.config.agent_id ? `:${this.config.agent_id}` : ''}`;
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    return withGenAISpan(
      buildChatSpanContext({
        system: 'anthropic',
        model: this.modelName,
        providerId: this.id(),
        prompt,
        context,
      }),
      () => this.runSession(prompt, options?.abortSignal),
      extractProviderResponseAttributes,
    );
  }

  private redact = (text: string): string =>
    sanitizeBody(this.apiKey ? text.split(this.apiKey).join('[REDACTED]') : text);

  private async runSession(prompt: string, callerSignal?: AbortSignal): Promise<ProviderResponse> {
    const { config } = this;
    const { beta } = this.anthropic;
    const onCompletedTarget = getTargetResponseHandler(this);
    const timeoutMs = config.timeoutMs ?? 600_000;
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = callerSignal
      ? AbortSignal.any([deadline.signal, callerSignal])
      : deadline.signal;
    // Closes every event stream the call opened once it is finished.
    const streams = new AbortController();
    const streamSignal = AbortSignal.any([signal, streams.signal]);
    const state = new SessionState(this.redact);
    const metadata: Record<string, unknown> = {};
    const response: ProviderResponse = { metadata, cached: false };
    const resources: Resources = {
      agentId: config.agent_id,
      environmentId: config.environment_id,
    };
    // Abandoning a create in flight would lose the id of a resource the server still
    // makes, leaving nothing to archive. Creates are bounded by their own timeout, and
    // the call's deadline or cancellation is honoured once they return.
    const { headers } = this;
    const createOptions = { maxRetries: 0, timeout: CREATE_TIMEOUT_MS, headers };
    let promptSent = false;
    let cancelledBeforePrompt = false;
    let completed = false;
    let published = false;
    const completionScope = {};
    const preserveCompleted = () => {
      if (
        onCompletedTarget &&
        completed &&
        !published &&
        callerSignal?.aborted &&
        signal.reason === callerSignal.reason
      ) {
        published = true;
        // Cleanup can outlive the caller. Later usage and archival updates must
        // not mutate the completed response already retained by the evaluator.
        onCompletedTarget(prompt, structuredClone(response), { scopes: [completionScope] });
      }
    };

    try {
      signal.throwIfAborted();
      if (config.agent) {
        resources.agentId = (await beta.agents.create(config.agent, createOptions)).id;
        signal.throwIfAborted();
      }
      if (config.environment) {
        resources.environmentId = (
          await beta.environments.create(config.environment, createOptions)
        ).id;
        signal.throwIfAborted();
      }
      const agentId = resources.agentId!;
      const session = await beta.sessions.create(
        {
          ...config.session,
          agent: config.agent_version
            ? { type: 'agent', id: agentId, version: config.agent_version }
            : agentId,
          environment_id: resources.environmentId!,
        },
        createOptions,
      );
      resources.sessionId = session.id;
      signal.throwIfAborted();

      // A stream does not replay earlier events, so subscribe before sending the prompt.
      const stream = await beta.sessions.events.stream(
        session.id,
        {},
        { signal: streamSignal, headers },
      );
      promptSent = true;
      await beta.sessions.events
        .send(
          session.id,
          { events: [{ type: 'user.message', content: [{ type: 'text', text: prompt }] }] },
          { signal, maxRetries: 0, headers },
        )
        .catch((error: unknown) => {
          // A 429 refused the message, so nothing ran and the call can be retried.
          if (error instanceof Anthropic.APIError && error.status === 429) {
            promptSent = false;
          }
          throw error;
        });
      await this.followSession(session.id, stream, state, signal, streamSignal);
      response.output = state.result();
      completed = true;
    } catch (error) {
      cancelledBeforePrompt = Boolean(
        onCompletedTarget &&
          !promptSent &&
          callerSignal?.aborted &&
          signal.reason === callerSignal.reason &&
          (isCallerAbortError(error, callerSignal, { requireReasonMatch: true }) ||
            error instanceof Anthropic.APIUserAbortError),
      );
      // Once the prompt may have reached the session, retrying the call could repeat
      // paid hosted work and tool side effects.
      if (promptSent) {
        metadata.rateLimitRetryable = false;
      }
      if (error instanceof Anthropic.APIError && error.status !== undefined) {
        metadata.http = { status: error.status, statusText: error.type ?? '' };
      }
      response.error = this.redact(
        signal.aborted
          ? callerSignal?.aborted
            ? 'Claude Managed Agents call was cancelled'
            : `Claude Managed Agents timed out after ${timeoutMs}ms`
          : describeError(error),
      );
      // A 401, 403, or 404 aborts the eval before its result rows are shown.
      if (metadata.http) {
        logger.error(`[anthropic:managed-agents] ${response.error}`);
      }
    } finally {
      clearTimeout(timer);
      streams.abort();
      Object.assign(metadata, resources, {
        workflowRuns: [...state.runs.values()],
        toolCalls: state.toolCalls,
        stopReason: state.stopReason,
      });
      if (onCompletedTarget && completed) {
        callerSignal?.addEventListener('abort', preserveCompleted, { once: true });
        preserveCompleted();
      }
      try {
        await this.archiveResources(resources, response);
        // Replace the provisional snapshot only while the evaluator is still collecting.
        // A late cleanup must never mutate a row that has already been persisted.
        if (published && response.tokenUsage) {
          onCompletedTarget?.(prompt, structuredClone(response), {
            scopes: [completionScope],
            replaces: completionScope,
          });
        }
      } finally {
        callerSignal?.removeEventListener('abort', preserveCompleted);
      }
    }
    if (callerSignal && (cancelledBeforePrompt || published)) {
      throw getCallerAbortError(callerSignal);
    }
    return response;
  }

  /**
   * Records events until the session finishes. A stream does not replay what it missed,
   * so after a drop a new stream is opened first and the gap is read from the history.
   */
  private async followSession(
    sessionId: string,
    first: AsyncIterable<SessionEvent>,
    state: SessionState,
    signal: AbortSignal,
    streamSignal: AbortSignal,
  ): Promise<void> {
    const { events } = this.anthropic.beta.sessions;
    const { headers } = this;
    let stream: AsyncIterable<SessionEvent> | undefined = first;
    let lastError: unknown;
    for (let idleReconnects = 0; ; ) {
      const recorded = state.recorded;
      let servedSince: number | undefined;
      try {
        if (!stream) {
          stream = await events.stream(sessionId, {}, { signal: streamSignal, headers });
          if (await recordUntilDone(state, events.list(sessionId, {}, { signal, headers }))) {
            return;
          }
        }
        servedSince = Date.now();
        if (await recordUntilDone(state, stream)) {
          return;
        }
      } catch (error) {
        if (signal.aborted) {
          throw error;
        }
        lastError = error;
        logger.debug(`[anthropic:managed-agents] Event stream dropped: ${describeError(error)}`);
      }
      signal.throwIfAborted();
      stream = undefined;
      const served = servedSince !== undefined && Date.now() - servedSince >= STREAM_SERVED_MS;
      idleReconnects = state.recorded > recorded || served ? 0 : idleReconnects + 1;
      if (idleReconnects >= MAX_IDLE_RECONNECTS) {
        // An HTTP refusal, such as a revoked key, explains the failure better than the drop.
        throw lastError instanceof Anthropic.APIError && lastError.status !== undefined
          ? lastError
          : new Error('Claude Managed Agents event stream ended before the session completed');
      }
      await sleepWithAbort(100 * 2 ** idleReconnects, signal);
    }
  }

  /**
   * Archives the session, then any agent or environment the call created. Cleanup has its
   * own deadline, so it still runs after a timeout or cancellation.
   */
  private async archiveResources(resources: Resources, response: ProviderResponse): Promise<void> {
    const { config } = this;
    const { beta } = this.anthropic;
    const metadata = response.metadata!;
    const cleanupTimeoutMs = config.cleanupTimeoutMs ?? 10_000;
    // Archiving an archived resource succeeds, so archival and reads can be retried.
    const options = {
      signal: AbortSignal.timeout(cleanupTimeoutMs),
      maxRetries: 2,
      headers: this.headers,
    };
    const errors: string[] = [];
    const attempt = async (label: string, run: () => Promise<unknown>): Promise<boolean> => {
      try {
        await run();
        return true;
      } catch (error) {
        errors.push(
          this.redact(
            `${label}: ${options.signal.aborted ? `not archived within the ${cleanupTimeoutMs}ms cleanup deadline` : describeError(error)}`,
          ),
        );
        return false;
      }
    };
    const { agentId, environmentId, sessionId } = resources;
    if (sessionId) {
      metadata.sessionArchived =
        config.retainSession && !response.error
          ? false
          : await attempt(`session ${sessionId}`, () =>
              this.archiveSession(sessionId, Boolean(response.error), options),
            );
    }
    // Definitions are kept while their session is, so it can still be inspected.
    if (metadata.sessionArchived !== false) {
      if (config.agent && agentId) {
        await attempt(`agent ${agentId}`, () => beta.agents.archive(agentId, {}, options));
      }
      if (config.environment && environmentId) {
        await attempt(`environment ${environmentId}`, () =>
          beta.environments.archive(environmentId, {}, options),
        );
      }
    }
    // Totals read after the session stopped include what it used while being interrupted.
    // The read comes last, so a slow one cannot use up the deadline archival needs.
    if (sessionId) {
      try {
        applyUsage(response, (await beta.sessions.retrieve(sessionId, {}, options)).usage);
      } catch (error) {
        metadata.usageError = this.redact(describeError(error));
      }
    }
    if (errors.length > 0) {
      metadata.cleanupErrors = errors;
      metadata.rateLimitRetryable = false;
      response.error = [
        response.error,
        `Claude Managed Agents cleanup failed: ${errors.join('; ')}`,
      ]
        .filter(Boolean)
        .join('. ');
    }
  }

  /**
   * Anthropic refuses to archive a running session. An interrupt takes effect only at the
   * session's next safe point, which can be the end of a running tool call, and the stored
   * status can trail the stream's idle event, so a refusal is retried while it runs.
   */
  private async archiveSession(
    sessionId: string,
    interrupt: boolean,
    options: RequestOptions,
  ): Promise<void> {
    const { sessions } = this.anthropic.beta;
    if (interrupt) {
      await sessions.events
        .send(sessionId, { events: [{ type: 'user.interrupt' }] }, options)
        .catch((error: unknown) => {
          // Archival still decides whether cleanup worked.
          logger.debug(`[anthropic:managed-agents] Interrupt failed: ${describeError(error)}`);
        });
    }
    let refusedWhileSettled = false;
    for (let delayMs = 250; ; delayMs = Math.min(delayMs * 2, 2_000)) {
      try {
        await sessions.archive(sessionId, {}, options);
        return;
      } catch (error) {
        if (!(error instanceof Anthropic.APIError && error.status === 400)) {
          throw error;
        }
        const { status } = await sessions.retrieve(sessionId, {}, options);
        if (status !== 'running' && status !== 'rescheduling') {
          // The session may have stopped since the refusal, so it gets one more attempt.
          // A second refusal has another cause, such as a workflow run that an interrupt
          // does not end.
          if (refusedWhileSettled) {
            throw error;
          }
          refusedWhileSettled = true;
          continue;
        }
      }
      await sleepWithAbort(delayMs, options.signal);
    }
  }
}
