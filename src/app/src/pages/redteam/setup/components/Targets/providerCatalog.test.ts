import { describe, expect, it } from 'vitest';
import {
  allProviderOptions,
  createDefaultProvider,
  getProviderEditorType,
  isModelProviderId,
} from './providerCatalog';

// Defaults belong to each new target: editing one must not change the next target.
describe('provider catalog', () => {
  it.each(['exec:script.sh', 'file://provider.py', 'unknown:model', 'openai:'])(
    'excludes %s from model provider shorthands',
    (id) => expect(isModelProviderId(id)).toBe(false),
  );

  it('creates independent nested configurations for each target', () => {
    const http = createDefaultProvider('http', 'First');
    http.config.headers!['Content-Type'] = 'text/plain';
    http.config.stateful = false;
    expect(createDefaultProvider('http', 'Second')).toMatchObject({
      label: 'Second',
      config: { headers: { 'Content-Type': 'application/json' }, stateful: true },
    });
    const browser = createDefaultProvider('browser');
    browser.config.steps![0]!.args!.url = 'https://changed.example';
    expect(createDefaultProvider('browser').config.steps![0]!.args!.url).toBe(
      'https://example.com',
    );
  });

  it.each([
    [undefined, undefined],
    ['', undefined],
    ['constructor', 'custom'],
    ['__proto__', 'custom'],
    ['azure:deployment-name', 'azure'],
    ['mistral:model-id', 'mistral'],
    ['perplexity:sonar', 'perplexity'],
    ['openinterpreter:local', 'openinterpreter'],
    ['openai:chat:togetherai/private-model', 'openai'],
    ['openai:codex', 'codex-sdk'],
    ['openai:codex-sdk:gpt-6-sol', 'codex-sdk'],
    ['openai:codex:gpt-6-sol', 'codex-sdk'],
    ['openai:codex-app-server', 'openai'],
    ['openai:codex-security', 'codex-security'],
    ['openai:codex-security:gpt-6-sol', 'codex-security'],
    ['bedrock:responses:model', 'bedrock'],
    ['bedrock-agent:', 'bedrock-agent'],
    ['anthropic:claude-agent-sdk', 'claude-agent-sdk'],
    ['anthropic:claude-code:model', 'claude-agent-sdk'],
    ['anthropic:messages:my-model', 'anthropic', { type: 'llamafile' }],
    ['openai:responses:my-model', 'openai', { type: 'vllm' }],
    ['github:model', 'github'],
    ['https', 'http'],
    ['http://example.test/chat', 'http'],
    ['https://example.test/chat', 'http'],
    ['ws', 'websocket'],
    ['wss', 'websocket'],
    ['ws://example.test/chat', 'websocket'],
    ['wss://example.test/chat', 'websocket'],
    ['a2a:https://agent.example.test/a2a', 'a2a'],
    ['exec:./script.sh', 'exec'],
  ] as const)(
    'selects the editor for imported provider %s',
    (id, expected, config?: { type: string }) => {
      expect(getProviderEditorType(id, config)).toBe(expected);
    },
  );

  it.each([
    ['file:///customers/langchain_agent.py', 'python'],
    ['file:///customers/claude_agent.py:run', 'python'],
    ['file:///customers/openai_agents.ts:run', 'javascript'],
    ['file://script.js:call', 'javascript'],
    ['file://script.go', 'go'],
    ['file://providers.json', 'custom'],
    ['file://langchain.yaml', 'custom'],
    ['file://providers.yml', 'custom'],
    ['file://path/to/agent.txt', 'generic-agent'],
    ['file:///path/to/claude_agent.py', 'claude-agent-sdk'],
    ['file://path/langchain/agent', 'langchain'],
    ['file://path/autogen/agent', 'autogen'],
    ['file://path/crewai/agent', 'crewai'],
    ['file://path/llamaindex/agent', 'llamaindex'],
    ['file://path/langgraph/agent', 'langgraph'],
    ['file://path/openai_agents/agent', 'openai-agents-sdk'],
    ['file://path/openai-agents/agent', 'openai-agents-sdk'],
    ['file://path/pydantic_ai/agent', 'pydantic-ai'],
    ['file://path/pydantic-ai/agent', 'pydantic-ai'],
    ['file://path/google_adk/agent', 'google-adk'],
    ['file://path/google-adk/agent', 'google-adk'],
  ])('selects the editor for provider file %s', (id, expected) => {
    expect(getProviderEditorType(id)).toBe(expected);
  });

  const native = 'https://api.openai.com/v1';
  const privateUrl = 'https://private.example.test/tenant';
  it.each([
    [{ apiBaseUrl: ' ' }, 'openai'],
    [{ apiBaseUrl: native }, 'openai'],
    [{ apiBaseUrl: native + '/' }, 'openai'],
    [{ apiBaseUrl: 'http://localhost:8080/v1' }, 'custom'],
    [{ type: 'unknown', apiBaseUrl: '{{ env.LOCAL_BASE_URL }}' }, 'custom'],
    [{ apiHost: 'private.example.test', apiBaseUrl: native }, 'custom'],
    [{ apiHost: 'api.openai.com', apiBaseUrl: privateUrl }, 'openai'],
    [{ apiHost: 'api.openai.com/tenant' }, 'custom'],
    [{ apiHost: 'api.openai.com/v1' }, 'custom'],
    [{ apiHost: '', apiBaseUrl: privateUrl }, 'custom'],
  ] as const)('selects the editor for the effective OpenAI endpoint %j', (config, type) => {
    expect(getProviderEditorType('openai:chat:tenant/model.json-v2', config)).toBe(type);
  });

  it('preserves explicit empty labels and applies only the Codex default label', () => {
    expect(createDefaultProvider('codex-security').label).toBe('Codex Security SDK');
    expect(createDefaultProvider('codex-security', '').label).toBe('');
    expect(createDefaultProvider('http').label).toBeUndefined();
  });
});

function localOption(label: string, type: string, model: string, port: number) {
  return [
    label,
    type,
    'openai:chat:' + model,
    {
      type,
      apiBaseUrl: 'http://localhost:' + port + '/v1',
      apiKeyRequired: false,
      useDefaultApiKey: false,
    },
  ] as const;
}

it.each([
  ['Fireworks AI', 'fireworks', 'fireworks:accounts/fireworks/models/deepseek-v4p1-flash-1214', {}],
  ['Together AI', 'together', 'togetherai:Qwen/Qwen3.5-9B', {}],
  ['Hugging Face', 'huggingface', 'huggingface:chat:meta-llama/Llama-3.3-70B-Instruct', {}],
  [
    'AWS Bedrock Agents',
    'bedrock-agent',
    'bedrock-agent:your-agent-id',
    { agentAliasId: 'your-agent-alias-id' },
  ],
  ['fal.ai', 'fal', 'fal:image:fal-ai/flux/dev', {}],
  [
    'Cloudflare AI',
    'cloudflare-ai',
    'cloudflare-ai:chat:@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    {},
  ],
  ['llama.cpp', 'llama.cpp', 'llama:local-model', { n_predict: 1024 }],
  localOption('Llamafile', 'llamafile', 'local-model', 8080),
  localOption('vLLM', 'vllm', 'your-served-model-name', 8000),
  localOption('Text Generation WebUI', 'text-generation-webui', 'your-served-model-name', 5000),
  ['Ollama', 'ollama', 'ollama:llama3.2:3b', {}],
  ['Databricks', 'databricks', 'databricks:databricks-meta-llama-3-3-70b-instruct', {}],
  ['Anthropic', 'anthropic', 'anthropic:messages:claude-sonnet-5', {}],
  ['X.AI (Grok)', 'xai', 'xai:grok-4.7', {}],
  ['DeepSeek', 'deepseek', 'deepseek:deepseek-flash', {}],
  ['Groq', 'groq', 'groq:openai/gpt-oss-120b', {}],
  ['Cerebras', 'cerebras', 'cerebras:gpt-oss-120b', {}],
  ['OpenRouter', 'openrouter', 'openrouter:openai/gpt-6-sol', {}],
  ['AWS Bedrock', 'bedrock', 'bedrock:responses:openai.gpt-5.6-sol', {}],
  ['Amazon SageMaker', 'sagemaker', 'sagemaker:custom:your-endpoint-name', {}],
  ['Google AI Studio', 'google', 'google:gemini-3.8-flash', {}],
  ['Google Vertex AI', 'vertex', 'vertex:gemini-3.8-flash', { region: 'global' }],
  ['Go', 'go', 'file:///path/to/your/script.go', {}],
  ['Python', 'python', 'file:///path/to/custom_provider.py', {}],
  ['Open Interpreter', 'openinterpreter', 'openinterpreter', {}],
  ['LangChain', 'langchain', 'file:///path/to/langchain_agent.py', {}],
  ['OpenAI Agents SDK', 'openai-agents-sdk', 'file:///path/to/openai_agents.py', {}],
  [
    'Browser Automation',
    'browser',
    'browser',
    { steps: [{ action: 'navigate', args: { url: 'https://example.com' } }] },
  ],
  ['MCP Server', 'mcp', 'mcp', { enabled: true, verbose: false }],
  ['A2A Agent', 'a2a', 'a2a', { url: '' }],
  [
    'HTTP/HTTPS Endpoint',
    'http',
    'http',
    {
      url: '',
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"message":"{{prompt}}"}',
      stateful: true,
    },
  ],
  [
    'WebSocket',
    'websocket',
    'websocket',
    {
      type: 'websocket',
      url: 'wss://example.com/ws',
      messageTemplate: '{"message": {{prompt | dump}}}',
      transformResponse: 'data.message',
      timeoutMs: 300000,
      stateful: true,
    },
  ],
] as const)('maps the %s option to its runtime target', (label, type, id, config) => {
  expect(allProviderOptions.find((option) => option.label === label)?.value).toBe(type);
  expect(getProviderEditorType(id, config)).toBe(type);
  expect(createDefaultProvider(type, 'My app')).toEqual({ id, config, label: 'My app' });
});
