import type { Agent } from 'http';

import { getEnvOverrides } from '../../envars';
import { getFinishFields } from '../finishReason';
import { getProviderProxyForUrl, getProxyEnvironment } from '../proxy';

const REQUEST_TIMEOUT_MS = 300_000; // 5 minutes

/** Preserve the SDK's native bearer discovery for invocation-scoped environments. */
export function getScopedBedrockTokenOptions() {
  const token =
    getEnvOverrides()?.AWS_BEARER_TOKEN_BEDROCK ??
    getEnvOverrides('file')?.AWS_BEARER_TOKEN_BEDROCK;
  // Media providers historically leave config/provider bearer selection to the
  // SDK. Only replace the process environment values moved into invocation scope;
  // an explicit empty token must also prevent rediscovery of the host token.
  // The SDK prioritizes bearer whenever its environment key exists, including an
  // empty value. Supplying token alone does not activate that native preference.
  return token === undefined ? {} : { token: { token }, authSchemePreference: ['httpBearerAuth'] };
}

/**
 * Matches the geo/global prefix of a system-defined inference profile ID, e.g. the
 * `us.` in `us.anthropic.claude-sonnet-4-6`.
 *
 * See https://docs.aws.amazon.com/bedrock/latest/userguide/inference-profiles-support.html
 */
export const INFERENCE_PROFILE_PREFIX = /^(?:us|us-gov|eu|apac|global|jp|au|ca|in)\./;

// Ergo uses fixed sampling. Stop sequences can truncate its internal reasoning.
export function omitErgoUnsupportedFields(fields: Record<string, unknown>) {
  delete fields.temperature;
  delete fields.topP;
  delete fields.top_p;
  delete fields.stop;
  delete fields.stopSequences;
  delete fields.stop_sequences;
}

export const ERGO_EMPTY_LENGTH_ERROR =
  'Amazon Ergo-1.0 reached its token limit before returning an answer or tool call. Increase the output token budget or shorten the input.';

export function getErgoFinishFields(reason: string | undefined, hasAnswer: boolean) {
  const filtered = reason === 'content_filtered' || reason === 'guardrail_intervened';
  return getFinishFields(filtered ? 'content_filter' : reason, ERGO_EMPTY_LENGTH_ERROR, hasAnswer);
}

export function hasProxyEnv(env = getProxyEnvironment()): boolean {
  return Boolean(env.http_proxy || env.https_proxy || env.all_proxy);
}

/**
 * Creates a NodeHttpHandler (HTTP/1.1) for Bedrock SDK clients.
 *
 * The @aws-sdk/client-bedrock-runtime package defaults to HTTP/2, which causes
 * "http2 request did not get a response" errors in many environments (see #7756).
 * This function forces HTTP/1.1 via NodeHttpHandler.
 *
 * For @aws-sdk/client-bedrock-agent-runtime (which already defaults to HTTP/1.1),
 * this is only needed when proxy or API key authentication is required.
 */
export async function createBedrockRequestHandler(options?: {
  apiKey?: string;
}): Promise<{ handle: (...args: any[]) => any }> {
  const proxyEnv = getProxyEnvironment();
  const hasProxy = hasProxyEnv(proxyEnv);

  try {
    const { NodeHttpHandler } = await import('@smithy/node-http-handler');
    let proxyAgent: Agent | undefined;
    if (hasProxy) {
      const { ProxyAgent } = await import('proxy-agent');
      proxyAgent = new ProxyAgent({
        getProxyForUrl: (url) => getProviderProxyForUrl(url, proxyEnv),
      }) as unknown as Agent;
    }

    const handler = new NodeHttpHandler({
      ...(proxyAgent ? { httpAgent: proxyAgent, httpsAgent: proxyAgent } : {}),
      requestTimeout: REQUEST_TIMEOUT_MS,
    });

    if (options?.apiKey) {
      const originalHandle = handler.handle.bind(handler);
      handler.handle = async (request: any, handlerOptions?: any) => {
        request.headers = {
          ...request.headers,
          Authorization: `Bearer ${options.apiKey}`,
        };
        return originalHandle(request, handlerOptions);
      };
    }

    return handler;
  } catch {
    const reason = options?.apiKey
      ? 'API key authentication requires the @smithy/node-http-handler package'
      : hasProxy
        ? 'Proxy configuration requires the @smithy/node-http-handler package'
        : 'Bedrock provider requires the @smithy/node-http-handler package';
    throw new Error(`${reason}. Please install it in your project or globally.`);
  }
}

interface AmazonResponse {
  output?: {
    message?: {
      role: string;
      content?: {
        text?: string;
        toolUse?: {
          name: string;
          toolUseId: string;
          input: any;
        };
      }[];
    };
  };
  stopReason?: string;
  usage?: {
    cacheReadInputTokenCount?: number;
    cacheWriteInputTokenCount?: number;
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
}

export function novaOutputFromMessage(response: AmazonResponse) {
  const hasToolUse = response.output?.message?.content?.some((block) => block.toolUse?.toolUseId);
  if (hasToolUse) {
    return response.output?.message?.content
      ?.map((block) => {
        if (block.text) {
          // Filter out text for tool use blocks.
          // Observed nova-lite wrapping tool use blocks with text blocks.
          return null;
        }
        return JSON.stringify(block.toolUse);
      })
      .filter((block) => block)
      .join('\n\n');
  }
  return response.output?.message?.content
    ?.map((block) => {
      return block.text;
    })
    .join('\n\n');
}

interface TextBlockParam {
  text: string;
}

interface ImageBlockParam {
  image: {
    format: 'jpeg' | 'png' | 'gif' | 'webp';
    source: {
      bytes: Uint8Array | string; // Binary array or Base64-encoded string
    };
  };
}

interface ToolUseBlockParam {
  id: string;
  input: unknown;
  name: string;
}

interface ToolResultBlockParam {
  toolUseId: string;
  content?: string | Array<TextBlockParam | ImageBlockParam>;
  status?: string;
}

interface MessageParam {
  content:
    | string
    | Array<TextBlockParam | ImageBlockParam | ToolUseBlockParam | ToolResultBlockParam>;

  role: 'user' | 'assistant';
}

export function novaParseMessages(messages: string): {
  system?: TextBlockParam[];
  extractedMessages: MessageParam[];
} {
  try {
    const parsed = JSON.parse(messages);
    if (Array.isArray(parsed)) {
      const systemMessage = parsed.find((msg) => msg.role === 'system');
      return {
        extractedMessages: parsed
          .filter((msg) => msg.role !== 'system')
          .map((msg) => ({
            role: msg.role,
            content: Array.isArray(msg.content) ? msg.content : [{ text: msg.content }],
          })),
        system: systemMessage
          ? Array.isArray(systemMessage.content)
            ? systemMessage.content
            : [{ text: systemMessage.content }]
          : undefined,
      };
    }
  } catch {
    // Not JSON, parse as plain text
  }
  const lines = messages
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line);
  let system: TextBlockParam[] | undefined;
  const extractedMessages: MessageParam[] = [];
  let currentRole: 'user' | 'assistant' | null = null;
  let currentContent: string[] = [];

  const pushMessage = () => {
    if (currentRole && currentContent.length > 0) {
      extractedMessages.push({
        role: currentRole,
        content: [{ text: currentContent.join('\n') }],
      });
      currentContent = [];
    }
  };

  for (const line of lines) {
    if (line.startsWith('system:')) {
      system = [{ text: line.slice(7).trim() }];
    } else if (line.startsWith('user:') || line.startsWith('assistant:')) {
      pushMessage();
      currentRole = line.startsWith('user:') ? 'user' : 'assistant';
      currentContent.push(line.slice(line.indexOf(':') + 1).trim());
    } else if (currentRole) {
      currentContent.push(line);
    } else {
      // If no role is set, assume it's a user message
      currentRole = 'user';
      currentContent.push(line);
    }
  }

  pushMessage();

  if (extractedMessages.length === 0 && !system) {
    extractedMessages.push({
      role: 'user',
      content: [{ text: messages.trim() }],
    });
  }

  return { system, extractedMessages };
}
