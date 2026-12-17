import type { CompletionTokenDetails, TokenUsage } from '../../src/contracts/shared';

export const createAccuracyFilter = () => ({
  logicOperator: 'and',
  type: 'metric',
  operator: 'equals',
  value: 'accuracy',
});

export const createMcpServerOptions = (command = 'npm', args = 'start') => ({
  enabled: true,
  server: createMcpServerConfig(command, args),
});

export const createChatCompletion = (
  content = 'Test output',
  total_tokens = 10,
  prompt_tokens = 5,
  completion_tokens = 5,
) => ({
  choices: [{ message: { content } }],
  usage: { total_tokens, prompt_tokens, completion_tokens },
});

export const createOtlpOptions = () => ({
  host: '127.0.0.1',
  port: 4318,
  acceptFormats: ['json' as const],
});

export const createAnthropicEnvOptions = () => ({ env: { ANTHROPIC_API_KEY: 'test-api-key' } });

export const createResponseMessage = (text: string) => ({
  type: 'message',
  role: 'assistant',
  content: [{ type: 'output_text', text }],
});

export const createCompletedResponse = (text: string, input_tokens = 5, output_tokens = 5) => ({
  status: 'completed',
  output: [createResponseMessage(text)],
  usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens },
});

export const createDebugContextFixture = (raw: string, label: string) => ({
  debug: true,
  prompt: { raw, label },
  vars: {},
});

export const createOAuthToken = (access_token: string) => ({ access_token, expires_in: 3600 });

export const createMcpServerConfig = (command = 'npm', arg = 'start') => ({ command, args: [arg] });

export const withReasoning = <T extends { prompt: number; completion: number }>(
  reasoning: number,
  counts: T,
) => ({ ...counts, completionDetails: { reasoning } });

export const configuredContext = <T>(raw: string, config: T, label = raw) => ({
  prompt: { raw, label, config },
  vars: {},
});

export const detailedUsage = <T extends TokenUsage, D extends CompletionTokenDetails>(
  counts: T,
  completionDetails: D,
) => ({ ...counts, completionDetails });

export const replyWithUsage = <T extends TokenUsage>(output: string, tokenUsage: T) => ({
  output,
  tokenUsage,
});

export const createGeminiUsage = () => ({
  promptTokenCount: 1000,
  candidatesTokenCount: 500,
  totalTokenCount: 1500,
});

export const createLongContextUsage = () => ({
  input_tokens: 300_000,
  output_tokens: 1000,
  input_tokens_details: { cached_tokens: 100_000, cache_write_tokens: 50_000 },
});

export const createRateLimitHttp = (seconds: string) => ({
  status: 429,
  statusText: 'Too Many Requests',
  headers: { 'retry-after': seconds },
});

export const createBackoffResponse = (retryAfterMs: string) => ({
  error: '429 rate limit',
  metadata: {
    http: {
      status: 429,
      statusText: 'Too Many Requests',
      headers: { 'retry-after-ms': retryAfterMs },
    },
  },
});

export const tempoTracing = (endpoint: string, token: string) => ({
  enabled: true,
  provider: { id: 'tempo' as const, endpoint, auth: { token } },
});

export const cachedOutput = (output: string) => ({ output, cached: true });
export const uncachedOutput = (output: string) => ({ output, cached: false });
