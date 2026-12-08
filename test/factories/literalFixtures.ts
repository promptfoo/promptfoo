export const createConfigItem = (id: string) => ({
  id,
  config: {},
});

export const createPassFailOptions = (numResults: number) => ({
  numResults,
  resultTypes: ['success' as const, 'failure' as const],
});

export const createMixedResultOptions = (numResults: number) => ({
  numResults,
  resultTypes: ['success' as const, 'error' as const, 'failure' as const],
});

export const createAccuracyFilter = () => ({
  logicOperator: 'and',
  type: 'metric',
  operator: 'equals',
  value: 'accuracy',
});

export const createApiKeyOptions = (apiKey = 'test-key') => ({
  config: { apiKey },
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
  usage: {
    total_tokens,
    prompt_tokens,
    completion_tokens,
  },
});

export const createHttpResponse = (data = 'response', status = 200, statusText = 'OK') => ({
  data,
  status,
  statusText,
  cached: false,
});

export const createOtlpOptions = () => ({
  host: '127.0.0.1',
  port: 4318,
  acceptFormats: ['json' as const],
});

export const createGetOptions = () => ({
  config: {
    method: 'GET',
  },
});

export const createAnthropicEnvOptions = () => ({
  env: { ANTHROPIC_API_KEY: 'test-api-key' },
});

export const createTestOutput = (output = 'Test output') => ({
  output,
});

export const createResponseMessage = (text: string) => ({
  type: 'message',
  role: 'assistant',
  content: [
    {
      type: 'output_text',
      text,
    },
  ],
});

export const createDebugContextFixture = (raw: string, label: string) => ({
  debug: true,
  prompt: { raw, label },
  vars: {},
});

export const createOAuthToken = (access_token: string) => ({
  access_token,
  expires_in: 3600,
});

export const createTextParts = (text: string, role: string) => ({
  parts: [{ text }],
  role,
});

export const createMcpServerConfig = (command = 'npm', arg = 'start') => ({
  command,
  args: [arg],
});

export const createEnabledSetting = () => ({
  enabled: true,
});
