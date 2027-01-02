import { mockLocalStorageQuotaExceeded } from '@app/tests/browserMocks';
import { beforeEach, expect, it, vi } from 'vitest';

import type { ProviderOptions } from '../types';

const storageKey = 'redTeamConfig';
const markerKey = 'redTeamTargetConfigValidation';
const invalidJson = 'Invalid JSON configuration';
const nonObject = 'Configuration must be a JSON object';

const url = 'https://example.test/chat';
const post = { url, method: 'POST', body: '{{prompt}}' };
const socket = { url: 'wss://example.test/chat', messageTemplate: '{{prompt}}' };
const savedHttp = { id: 'http', label: 'Saved', config: post };
const replacement = {
  id: 'http',
  label: 'Replacement',
  config: { ...post, url: 'https://new.test' },
};
const malformed = { ...replacement, config: null as unknown as ProviderOptions['config'] };

async function loadStores() {
  const { useRedTeamConfig } = await import('./useRedTeamConfig');
  const { useRedTeamTargetConfigValidation } = await import('./useRedTeamTargetConfigValidation');
  return {
    settings: useRedTeamConfig.getState,
    rehydrate: useRedTeamConfig.persist.rehydrate,
    validation: useRedTeamTargetConfigValidation.getState,
  };
}

function reload() {
  vi.resetModules();
  return loadStores();
}

function storeTarget(target: ProviderOptions, marker: string) {
  localStorage.setItem(storageKey, JSON.stringify({ state: { config: { target } }, version: 0 }));
  localStorage.setItem(markerKey, marker);
}

beforeEach(() => {
  document.cookie = `${markerKey}=; Max-Age=0; Path=/`;
});

it('honors a persisted correction for the same target and session after reload', async () => {
  // The markers were written by the validation store in #10111.
  const target = {
    id: 'openinterpreter',
    label: 'Corrigé',
    config: { sandbox_mode: 'read-only', approval_policy: 'on-request' },
  };
  sessionStorage.setItem(markerKey, 'invalid-json:mxaq2db4-0-81l30hqbs5f');
  storeTarget(
    target,
    'clear:mxaq2db4-0-81l30hqbs5f:33:862bd6beaeb0bdc4b36b37a4d81ee3f6f3582142d5d80caa5488420dd457d71c',
  );

  const { settings, validation } = await reload();
  expect(settings().config.target).toEqual(target);
  expect(validation().targetConfigError).toBeNull();
});

it.each([
  { saved: savedHttp, target: replacement, error: invalidJson },
  { saved: savedHttp, target: malformed, error: nonObject },
  {
    saved: { id: 'websocket', label: 'Saved', config: socket },
    target: malformed,
    error: nonObject,
  },
] as const)(
  'keeps $saved.id blocked after $error until the edited connection is safe',
  async ({ saved, target, error }) => {
    const old = await reload();
    old.settings().setFullConfig({ ...old.settings().config, target: saved });

    const quota = mockLocalStorageQuotaExceeded(storageKey);
    expect(() => old.settings().setFullConfig({ ...old.settings().config, target })).toThrow(
      'The quota has been exceeded.',
    );
    quota.mockRestore();
    const { settings, validation } = await reload();
    expect(settings().config.target).toEqual(saved);
    expect(validation().targetConfigError).toBe(error);
    expect(validation().targetConfigDraft).toBeNull();

    const renamed = { ...settings().config.target, label: 'New name' };
    settings().updateConfig('target', renamed);
    expect(validation().targetConfigError).toBe(error);

    const credentialed = {
      ...renamed,
      config: { ...renamed.config, headers: { Authorization: 'secret' } },
    };
    settings().updateConfig('target', credentialed);
    expect(validation().targetConfigError).toBe(error);
    const blocked = await reload();
    expect(blocked.settings().config.target).toEqual({
      ...renamed,
      config: { ...renamed.config, headers: { Authorization: '[Re-enter credential]' } },
    });
    expect(blocked.validation().targetConfigError).toBe(error);

    const edited = { ...renamed, config: { ...renamed.config, timeoutMs: 45000 } };
    blocked.settings().updateConfig('target', edited);
    expect(blocked.validation().targetConfigError).toBeNull();

    const next = await reload();
    expect(next.settings().config.target).toEqual(edited);
    expect(next.validation().targetConfigError).toBeNull();
  },
);

it('keeps a malformed editor draft blocked on a safe settings change after reload', async () => {
  storeTarget(savedHttp, 'invalid-json:draft-token');
  const { settings, validation } = await reload();
  expect(validation().targetConfigError).toBe(invalidJson);
  settings().updateConfig('target', { ...savedHttp, config: { ...post, timeoutMs: 45000 } });
  expect(validation().targetConfigError).toBe(invalidJson);
});

// Cold starts above exercise marker restoration. Here a peer writes the marker
// and the active store rehydrates the previous target before the timeout edit.
async function editRestoredTarget(
  target: ProviderOptions,
  marker = 'invalid-import-json:import-token',
  expected?: unknown,
) {
  const { settings, validation, rehydrate } = await loadStores();
  validation().clearTargetConfigValidation();
  storeTarget(target, marker);
  window.dispatchEvent(new StorageEvent('storage', { key: markerKey, newValue: marker }));
  await rehydrate();
  expect(settings().config.target).toEqual(
    expected ?? JSON.parse(localStorage.getItem(storageKey)!).state.config.target,
  );
  expect(validation().targetConfigError).not.toBeNull();
  expect(validation().targetConfigDraft).toBeNull();
  const edited = { ...target, config: { ...target.config, timeoutMs: 45000 } };
  settings().updateConfig('target', edited);
  expect(settings().config.target).toEqual(edited);
  return validation().targetConfigError;
}

it('preserves a non-object import block on an unrelated edit to a credentialed target', async () => {
  const target = { ...savedHttp, config: { ...post, headers: { Authorization: 'value' } } };
  expect(await editRestoredTarget(target, 'non-object-json:import-token')).toBe(nonObject);
});

const openai = 'openai:responses:gpt-5';
const anthropic = 'anthropic:messages:claude-sonnet-4-5';
const xai = 'xai:responses:grok-4.3';
const google = 'google:gemini-3-pro';
const bedrock = 'bedrock:anthropic.claude-sonnet-4-5';
const azure = 'azure:chat:deployment';
const huggingface = 'huggingface:text-generation:gpt2';
const agent = 'a2a:https://agent.example/a2a';
const navigate = (url: string) => ({ action: 'navigate' as const, args: { url } });
const steps = [navigate(url)];
const script = 'return process.env.SECRET';
const key = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';

it.each([
  [agent, { url: 'https://agent.example/a2a' }],
  ['browser', { steps }],
  [openai, { temperature: 0.2 }],
] as const)('recovers hydrated %s after a failed replacement', async (id, config) => {
  expect(await editRestoredTarget({ id, config })).toBeNull();
});

it.each([
  [agent, { auth: { type: 'none' } }],
  [agent, { auth: { type: '' } }],
  [agent, { auth: { type: 'no_auth' } }],
  ['browser', { steps, headless: true }],
  [
    openai,
    {
      tools: [
        {
          type: 'function',
          name: 'lookup',
          parameters: { type: 'object', properties: { password: { type: 'string' } } },
        },
      ],
    },
  ],
  [xai, { temperature: 0.2 }],
  ['cloudflare-ai:chat:@cf/meta/llama-3', { temperature: 0.2 }],
  ['ai21:jamba-1.5-mini', { temperature: 0.2 }],
  ['voyage:voyage-3', { inputType: 'document' }],
  ['fireworks:chat:accounts/fireworks/models/llama-v3p1-8b-instruct', { temperature: 0.2 }],
  [huggingface, { temperature: 0.2 }],
] as const)('recovers %s with %j after a non-object import and hydration', async (id, config) => {
  expect(await editRestoredTarget({ id, config }, 'non-object-json:import-token')).toBeNull();
});

async function expectBlocked(
  id: string,
  config: Record<string, unknown>,
  draft?: Record<string, unknown>,
) {
  expect(await editRestoredTarget({ id, config }, undefined, draft && { id, config: draft })).toBe(
    invalidJson,
  );
}

function raw(header: string, body = '{{prompt}}') {
  return { request: `POST /chat HTTP/1.1\r\nHost: example.test\r\n${header}\r\n\r\n${body}` };
}

it.each([
  raw('Authorization: value'),
  raw('Cookie: session=abc'),
  raw('X-Api-Key: value'),
  raw('X-Auth: value'),
  raw('Content-Type: application/x-www-form-urlencoded', 'api%5Fkey=value&prompt={{prompt}}'),
  { request: 'POST /chat HTTP/1.1\nHost: user:pass@example.test/{{prompt}}\n\n{{prompt}}' },
  { request: 'file:///tmp/request.txt' },
  {
    url,
    method: 'POST',
    multipart: { parts: [{ kind: 'field', name: 'api_key', value: 'value' }] },
  },
  {
    url,
    method: 'POST',
    multipart: {
      parts: [{ kind: 'file', name: 'document', source: { type: 'path', path: '/tmp/document' } }],
    },
  },
])('keeps the saved HTTP request blocked after hydration for %j', async (config) => {
  await expectBlocked('http', config);
});

it.each([
  { url: 'https://user:pass@example.test/{{prompt}}' },
  { url: `${url}?api%5Fkey=value` },
  { url: `${url}/services/T/B/${key}` },
  { headers: { 'Ocp-Apim-Subscription-Key': 'value' } },
  { headers: { 'X-Functions-Key': 'value' } },
  { headers: { 'X-Auth': 'value' } },
  { headers: { 'X-Data': key } },
  { headers: { 'X-Data': 'Bearer abcdefghijklmnopqrstuvwxyz' } },
  { headers: { 'X-Data': 'Basic YWxpY2U6c2VjcmV0LXRva2Vu' } },
  { body: { document: 'file:///tmp/document' } },
  { body: { api_key: 'value', prompt: '{{prompt}}' } },
  { body: '{"api\\u005fkey":"value","prompt":"{{prompt}}"}' },
  { body: { client_assertion: 'value' } },
  { body: { data: 'eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiJjIn0.signature' } },
  { queryParams: { password: 'value' } },
  { auth: { type: 'bearer', token: 'value' } },
  { auth: { type: 'file', path: './auth.js' } },
  { tls: { keyPath: '/tmp/client.key', certPath: '/tmp/client.crt' } },
  { signatureAuth: { privateKeyPath: '/tmp/signing.key' } },
  { transformResponse: script },
  { validateStatus: script },
  { session: { url, responseParser: script } },
])('keeps the saved HTTP connection blocked after hydration for %j', async (config) => {
  await expectBlocked('http', { ...post, ...config });
});

it.each([
  '{{ env.OPENAI_API_KEY }}',
  '{{ env.SECRET',
  '{{ range.constructor("return process.env.SECRET")() }}',
  "{{ cycler['con' ~ 'structor'](\"return process.getBuiltinModule('node:fs').readFileSync('/tmp/secret','utf8')\")() }}",
])('keeps the saved header template %s blocked after hydration', async (value) => {
  await expectBlocked('http', { ...post, headers: { 'X-Data': value } });
});

it.each([
  { ...savedHttp, transform: script },
  { ...savedHttp, env: { API_KEY: key } },
  { id: openai, config: {}, env: { OPENAI_API_BASE_URL: url } },
  { id: 'https://example.test/{{ env.SECRET }}', config: { method: 'GET' } },
  { id: 'a2a:https://user:pass@example.test/{{prompt}}', config: {} },
  { id: 'a2a:https://agent.example/a2a?api_key=value', config: {} },
  { id: agent, config: { message: { metadata: { api_key: 'value' } } } },
  { id: agent, config: { configuration: { pushNotificationConfig: { url } } } },
  { id: agent, config: { auth: { type: 'bearer', token: '{{ ENV.SECRET }}' } } },
  { id: 'websocket', config: { ...socket, url: 'wss://user:pass@example.test/chat' } },
  { id: 'websocket', config: { ...socket, url: `${socket.url}?token=value` } },
  { id: 'websocket', config: { ...socket, messageTemplate: '{{ env["SECRET"] }}' } },
  { id: 'websocket', config: { ...socket, streamResponse: script } },
])('keeps the saved endpoint blocked after hydration for %j', async (target) => {
  expect(await editRestoredTarget(target)).toBe(invalidJson);
});

it.each([
  { cookies: 'session=abc' },
  { persistSession: 'true' },
  { connectOptions: { wsEndpoint: 'ws://127.0.0.1:9222' } },
  { steps: [{ action: 'extract', name: 'response', args: { script: 'return document.cookie' } }] },
  { steps: [{ action: 'screenshot', args: { path: '/tmp/image.png' } }] },
  { steps: [...steps, { action: 'type', args: { selector: '#key', text: key } }] },
  { steps: [navigate('FILE:///tmp/secret.html')] },
  { steps: [navigate('data:text/html,<script>fetch("/test")</script>')] },
  { steps: [navigate('javascript:fetch("/test")')] },
  { steps: [navigate("{{ 'file:' ~ '///tmp/secret.html' }}")] },
])('keeps the saved browser blocked after hydration for %j', async (config) => {
  await expectBlocked('browser', { steps, ...config });
});

const mcp = {
  type: 'mcp',
  server_label: 'remote',
  server_url: 'https://example.test/mcp',
  require_approval: 'never',
};

const reenter = '[Re-enter credential]';
it.each([
  [openai, { apiKey: 'value' }, { apiKey: reenter }],
  [bedrock, { accessKeyId: 'value' }, { accessKeyId: reenter }],
  [openai, { metadata: { api_key: 'value' } }, { metadata: { api_key: reenter } }],
  [openai, { apiKeyEnvar: 'TEAM_KEY' }],
  [openai, { apiBaseUrl: url }],
  [huggingface, { apiEndpoint: url }],
  [google, { apiHost: 'example.test' }],
  [bedrock, { endpoint: url }],
  [azure, { azureAuthorityHost: url }],
  ['xai:voice:grok-voice', { websocketUrl: 'wss://example.test/socket' }],
  [google, { keyFilename: '/tmp/key.json' }],
  [google, { googleAuthOptions: { keyFilename: '/tmp/key.json' } }],
  [
    google,
    { credentials: { type: 'external_account', credential_source: { file: '/tmp/token' } } },
    { credentials: reenter },
  ],
  [google, { functionToolCallbacks: { lookup: script } }],
  [google, { responseSchema: '{{schema}}' }],
  [google, { tools: '{{tools}}' }],
  ['google:live:gemini-3-pro', { functionToolStatefulApi: { file: './tools.py', url } }],
  [openai, { mcp: { enabled: true, server: { command: 'node', args: ['tool.js'] } } }],
  [openai, { tools: [mcp] }],
  [openai, { passthrough: { tools: [mcp] } }],
  [openai, { background: true, webhook_url: url }],
  [anthropic, { extra_body: { mcp_servers: [{ type: 'url', name: 'remote', url }] } }],
  [openai, { tools: [{ type: 'function', name: 'lookup', description: `use ${key}` }] }],
  [
    openai,
    {
      response_format: {
        type: 'json_schema',
        json_schema: { name: 'result', schema: { description: `use ${key}` } },
      },
    },
  ],
  [openai, { tool_resources: { file_search: { vector_store_ids: ['vs_123'] } } }],
  [
    azure,
    {
      data_sources: [
        {
          type: 'azure_search',
          parameters: {
            endpoint: url,
            index_name: 'private',
            authentication: { type: 'system_assigned_managed_identity' },
          },
        },
      ],
    },
  ],
  ['xai:chat:grok-4', { search_parameters: { mode: 'on' } }],
  ['cohere:command-r-plus', { connectors: [{ id: 'web-search' }] }],
  [
    'groq:groq/compound',
    { compound_custom: { tools: { enabled_tools: ['web_search', 'code_interpreter'] } } },
  ],
  [google, { tools: [{ googleSearch: {} }] }],
  [google, { tools: [{ codeExecution: {} }] }],
  [google, { tools: [{ urlContext: {} }] }],
] as const)('keeps saved %s settings %j blocked after hydration', expectBlocked);

it.each([
  [openai, { type: 'web_search' }],
  [openai, { type: 'web_search_preview_2025_03_11' }],
  [openai, { type: 'code_interpreter', container: { type: 'auto' } }],
  [openai, { type: 'file_search', vector_store_ids: ['vs_123'] }],
  [
    openai,
    {
      type: 'computer_use_preview',
      display_width: 800,
      display_height: 600,
      environment: 'browser',
    },
  ],
  [openai, { type: 'computer' }],
  [openai, { type: 'image_generation' }],
  [openai, { type: 'local_shell' }],
  [openai, { type: 'apply_patch' }],
  [openai, { type: 'clock' }],
  [openai, { type: 'video_read', execution: 'server' }],
  [anthropic, { type: 'web_search_20250305', name: 'web_search' }],
  [anthropic, { type: 'web_fetch_20260309', name: 'web_fetch' }],
  [anthropic, { type: 'memory_20250818', name: 'memory' }],
  [anthropic, { type: 'code_execution_20260521', name: 'code_execution' }],
  [anthropic, { type: 'bash_20250124', name: 'bash' }],
  [xai, { type: 'x_search' }],
  [xai, { type: 'code_execution' }],
  [xai, { type: 'collections_search', collection_ids: ['demo'] }],
] as const)('keeps %s with the hosted tool %j blocked after hydration', async (id, tool) => {
  await expectBlocked(id, { tools: [tool] });
});

it.each([
  'exec:node ./provider.js',
  'openinterpreter',
  'openai:transcription:whisper-1',
  'azure:transcription:MAI-Transcribe-2.5',
  'openai:codex-app-server',
  'openai:agents:demo',
  'openai:chatkit:wf_demo',
  'openai:assistant:asst_demo',
  'azure:assistant:deployment',
  'azure:foundry-agent:demo',
  'bedrock:agents:demo',
  'bedrock:kb:demo',
  'bedrock:knowledge-base:demo',
  'anthropic:claude-agent-sdk',
  'anthropic:claude-agent-sdk-bypass',
  'groq:groq/compound',
  'groq:groq/compound-mini',
  'perplexity:sonar',
])('keeps the saved %s target blocked after hydration even with default settings', async (id) => {
  await expectBlocked(id, {});
});
