import { randomUUID } from 'node:crypto';

import logger from '../../logger';
import { renderVarsInObject } from '../../util/render';
import { transform } from '../../util/transform';
import { AwsBedrockGenericProvider, type BedrockOptions } from './base';
import type { BedrockAgentCoreClient } from '@aws-sdk/client-bedrock-agentcore';

import type { EnvOverrides } from '../../contracts/env';
import type { ProviderResponse } from '../../contracts/providers';
import type { TransformFunction } from '../../contracts/transform';
import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
} from '../../types/providers';

const RUNTIME_ARN = /^arn:aws[a-z-]*:bedrock-agentcore:[a-z0-9-]+:\d{12}:runtime\/[\w-]+$/;

interface BedrockAgentCoreOptions extends BedrockOptions {
  /** Runtime endpoint name. AgentCore uses DEFAULT when omitted. */
  qualifier?: string;
  /** Request body; its strings are rendered with `prompt` and the test vars. Default: `{ prompt }`. */
  payload?: unknown;
  /** Runtime session ID (at least 33 characters). A `sessionId` test var takes precedence. */
  sessionId?: string;
  /** Selects the output from the parsed response body, e.g. `output.result`. */
  transformResponse?: string | TransformFunction;
}

/** Concatenate server-sent `data:` events, decoding JSON strings; parse other bodies as JSON when possible. */
function parseBody(text: string, contentType?: string): unknown {
  const parse = (value: string) => {
    try {
      return JSON.parse(value);
    } catch {
      return value;
    }
  };
  if (!contentType?.includes('text/event-stream')) {
    return parse(text);
  }
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('data:'))
    .map((line) => {
      const value = parse(line.slice(5).trim());
      return typeof value === 'string' ? value : JSON.stringify(value);
    })
    .join('');
}

/**
 * Invokes an agent hosted on Amazon Bedrock AgentCore Runtime with SigV4 (IAM) authentication.
 * @see https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeAgentRuntime.html
 */
export class AwsBedrockAgentCoreProvider extends AwsBedrockGenericProvider implements ApiProvider {
  declare config: BedrockAgentCoreOptions;
  private client?: BedrockAgentCoreClient;

  constructor(
    agentRuntimeArn: string,
    options: { config?: BedrockAgentCoreOptions; id?: string; env?: EnvOverrides } = {},
  ) {
    super(agentRuntimeArn, options);
    if (!RUNTIME_ARN.test(agentRuntimeArn)) {
      throw new Error(
        'Use bedrock-agentcore:<agent runtime ARN>, for example ' +
          'bedrock-agentcore:arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-abc123',
      );
    }
  }

  id(): string {
    return `bedrock-agentcore:${this.modelName}`;
  }

  toString(): string {
    return `[Amazon Bedrock AgentCore Provider ${this.modelName}]`;
  }

  /** A runtime is only reachable in the region of its ARN. */
  getRegion(): string {
    return this.modelName.split(':')[3];
  }

  async callApi(
    prompt: string,
    context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    const body =
      this.config.payload === undefined
        ? { prompt }
        : renderVarsInObject(this.config.payload, { ...context?.vars, prompt });
    const sessionVar = context?.vars?.sessionId;
    const runtimeSessionId =
      (typeof sessionVar === 'string' && sessionVar) || this.config.sessionId || randomUUID();
    try {
      if (!this.client || !this.isCurrentClient(this.client)) {
        this.client = await this.createAgentCoreClient();
      }
      const { InvokeAgentRuntimeCommand } = await import('@aws-sdk/client-bedrock-agentcore');
      logger.debug('[Bedrock AgentCore] Invoking runtime', {
        agentRuntimeArn: this.modelName,
        runtimeSessionId,
      });
      const response = await this.client.send(
        new InvokeAgentRuntimeCommand({
          agentRuntimeArn: this.modelName,
          qualifier: this.config.qualifier,
          runtimeSessionId,
          contentType: 'application/json',
          payload: typeof body === 'string' ? body : JSON.stringify(body),
        }),
        { abortSignal: options?.abortSignal },
      );
      const text = (await response.response?.transformToString()) ?? '';
      const parsed = parseBody(text, response.contentType);
      const output = this.config.transformResponse
        ? await transform(this.config.transformResponse, parsed as object, {
            vars: context?.vars,
            prompt: context?.prompt,
          })
        : typeof parsed === 'string'
          ? parsed
          : text;
      return { output, raw: text, sessionId: response.runtimeSessionId ?? runtimeSessionId };
    } catch (err) {
      if (options?.abortSignal?.aborted) {
        throw err;
      }
      const { name, message } = err as Error;
      logger.error('[Bedrock AgentCore] Invocation failed', { name, message });
      return { error: `Bedrock AgentCore invocation failed: ${name}: ${message}` };
    }
  }
}
