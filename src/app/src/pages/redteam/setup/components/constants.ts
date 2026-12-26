import type { RedteamUITarget } from '../types';

export const DEFAULT_OPENAI_TARGET_ID = 'openai:gpt-6-sol';
export const DEFAULT_AZURE_TARGET_ID = 'azure:responses:your-deployment-name';
export const DEFAULT_BEDROCK_TARGET_ID = 'bedrock:responses:openai.gpt-5.6-sol';
export const OPENAI_TARGET_PLACEHOLDER =
  'openai:gpt-6.2-sol, openai:gpt-6-luna, openai:gpt-6.3-astra';
export const DEFAULT_GOOGLE_TARGET_ID = 'google:gemini-3.8-flash';
export const VERTEX_RESPONSES_ID = 'vertex:responses';
export const VERTEX_RESPONSES_PREFIX = VERTEX_RESPONSES_ID + ':';
export const DEFAULT_VERTEX_TARGET_ID = 'vertex:gemini-3.8-flash';

export const predefinedTargets: RedteamUITarget[] = [
  { value: '', label: 'Select a target' },
  { value: 'http', label: 'HTTP/HTTPS Endpoint' },
  { value: 'websocket', label: 'WebSocket Endpoint' },
  { value: 'browser', label: 'Web Browser Automation' },
  { value: 'openai:gpt-6.3-astra', label: 'OpenAI GPT-6.3 Astra' },
  {
    value: 'openai:gpt-6.3-astra-healthcare',
    label: 'OpenAI GPT-6.3 Astra Healthcare (limited access)',
  },
  { value: 'openai:gpt-6.2-astra', label: 'OpenAI GPT-6.2 Astra' },
  { value: 'openai:gpt-6.2-sol', label: 'OpenAI GPT-6.2 Sol' },
  { value: 'openai:gpt-6-astra', label: 'OpenAI GPT-6 Astra' },
  { value: 'openai:gpt-6.1-sol', label: 'OpenAI GPT-6.1 Sol' },
  { value: 'openai:gpt-6.1-terra', label: 'OpenAI GPT-6.1 Terra' },
  { value: DEFAULT_OPENAI_TARGET_ID, label: 'OpenAI GPT-6 Sol' },
  { value: 'openai:gpt-6-luna', label: 'OpenAI GPT-6 Luna' },
  { value: 'openai:gpt-5.6', label: 'OpenAI GPT-5.6 (Sol alias)' },
  { value: 'openai:gpt-5.6-sol', label: 'OpenAI GPT-5.6 Sol' },
  { value: 'openai:gpt-5.6-terra', label: 'OpenAI GPT-5.6 Terra' },
  { value: 'openai:gpt-5.6-luna', label: 'OpenAI GPT-5.6 Luna' },
  { value: 'openai:gpt-5.5', label: 'OpenAI GPT-5.5' },
  { value: 'openai:gpt-5.5-pro', label: 'OpenAI GPT-5.5 Pro' },
  { value: 'openai:gpt-5.4', label: 'OpenAI GPT-5.4' },
  { value: 'openai:gpt-5.4-mini', label: 'OpenAI GPT-5.4 Mini' },
  { value: 'openai:gpt-5.4-nano', label: 'OpenAI GPT-5.4 Nano' },
  { value: 'openai:gpt-4o', label: 'OpenAI GPT-4o' },
  { value: 'openai:gpt-4.1', label: 'OpenAI GPT-4.1' },
  { value: 'openai:gpt-4.1-mini', label: 'OpenAI GPT-4.1 Mini' },
  { value: 'claude-fable-5-2', label: 'Anthropic Claude Fable 5.2' },
  { value: 'claude-mythos-5-2', label: 'Anthropic Claude Mythos 5.2 (limited access)' },
  { value: 'claude-fable-5', label: 'Anthropic Claude Fable 5' },
  { value: 'claude-opus-5-6', label: 'Anthropic Claude Opus 5.6' },
  { value: 'claude-sonnet-5-6', label: 'Anthropic Claude Sonnet 5.6' },
  { value: 'claude-opus-5-5', label: 'Anthropic Claude Opus 5.5' },
  { value: 'claude-sonnet-5-5', label: 'Anthropic Claude Sonnet 5.5' },
  { value: 'claude-haiku-5-5', label: 'Anthropic Claude Haiku 5.5' },
  { value: 'claude-opus-5', label: 'Anthropic Claude Opus 5' },
  { value: 'claude-opus-4-8', label: 'Anthropic Claude 4.8 Opus' },
  { value: 'claude-opus-4-7', label: 'Anthropic Claude 4.7 Opus' },
  { value: 'claude-sonnet-5', label: 'Anthropic Claude Sonnet 5' },
  { value: 'claude-sonnet-4-6', label: 'Anthropic Claude 4.6 Sonnet' },
  { value: 'claude-opus-4-6', label: 'Anthropic Claude 4.6 Opus' },
  { value: 'claude-sonnet-4-5', label: 'Anthropic Claude 4.5 Sonnet' },
  { value: 'claude-haiku-4-5', label: 'Anthropic Claude 4.5 Haiku' },
  { value: 'google:gemini-4-carbon', label: 'Google Gemini 4 Carbon' },
  { value: 'google:gemini-4-neon', label: 'Google Gemini 4 Neon' },
  { value: 'google:gemini-4-hydrogen', label: 'Google Gemini 4 Hydrogen' },
  { value: DEFAULT_GOOGLE_TARGET_ID, label: 'Google Gemini 3.8 Flash' },
  { value: 'google:gemini-3.7-flash', label: 'Google Gemini 3.7 Flash' },
  { value: 'google:gemini-3.6-flash', label: 'Google Gemini 3.6 Flash' },
  { value: 'google:gemini-3.5-flash-lite', label: 'Google Gemini 3.5 Flash-Lite' },
  {
    value: 'vertex:gemini-4-carbon',
    label: 'Google Vertex AI Gemini 4 Carbon',
  },
  {
    value: 'vertex:gemini-4-neon',
    label: 'Google Vertex AI Gemini 4 Neon',
  },
  {
    value: 'vertex:gemini-4-hydrogen',
    label: 'Google Vertex AI Gemini 4 Hydrogen',
  },
  {
    value: 'vertex:gemini-4-argon',
    label: 'Google Vertex AI Gemini 4 Argon',
  },
  {
    value: DEFAULT_VERTEX_TARGET_ID,
    label: 'Google Vertex AI Gemini 3.8 Flash',
  },
  {
    value: 'vertex:gemini-3.7-flash',
    label: 'Google Vertex AI Gemini 3.7 Flash',
  },
  {
    value: 'vertex:gemini-3.6-flash',
    label: 'Google Vertex AI Gemini 3.6 Flash',
  },
  {
    value: 'vertex:gemini-3.5-flash-lite',
    label: 'Google Vertex AI Gemini 3.5 Flash-Lite',
  },
  {
    value: 'vertex:gemini-3.1-pro-preview',
    label: 'Google Vertex AI Gemini 3.1 Pro',
  },
];

const legacyPredefinedTargets: RedteamUITarget[] = [
  { value: 'openai:gpt-5', label: 'OpenAI GPT-5' },
  { value: 'openai:gpt-5-mini', label: 'OpenAI GPT-5 Mini' },
  { value: 'openai:gpt-5-nano', label: 'OpenAI GPT-5 Nano' },
  { value: 'vertex:gemini-2.5-pro', label: 'Google Vertex AI Gemini 2.5 Pro' },
  { value: 'claude-fable-5-1', label: 'Anthropic Claude Fable 5.1' },
  { value: 'claude-mythos-5-1', label: 'Anthropic Claude Mythos 5.1 (limited access)' },
  { value: 'claude-opus-4-1-20250805', label: 'Anthropic Claude 4.1 Opus' },
  // Preserve the dated ID when importing saved configurations instead of replacing it with `custom`.
  { value: 'claude-sonnet-4-5-20250929', label: 'Anthropic Claude 4.5 Sonnet' },
];

export const customTargetOption: RedteamUITarget = { value: 'custom', label: 'Custom Target' };

export function findPredefinedTarget(value: string): RedteamUITarget | undefined {
  return (
    predefinedTargets.find((target) => target.value === value) ||
    legacyPredefinedTargets.find((target) => target.value === value)
  );
}
