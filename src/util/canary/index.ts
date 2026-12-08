import { resolveConfigs } from '../config/load';
import { fetchWithProxy, getRequestTimeoutSignal } from '../fetch/index';
import { setupEnv } from '../index';
import { safeJsonStringify } from '../json';

export { generateShortProviderHash, getProviderId } from './providerHash';

export function setupCanaryEnv(envPath?: string) {
  if (envPath) {
    setupEnv(envPath);
  }
}

export async function loadCanaryProviders(
  configPath: string | undefined,
  defaultConfigPath: string | undefined,
  defaultConfig: Parameters<typeof resolveConfigs>[1],
) {
  const path = configPath || defaultConfigPath;
  const { testSuite } = await resolveConfigs({ config: path ? [path] : undefined }, defaultConfig);
  return testSuite.providers;
}

export interface CanaryTask {
  task: 'generate-canary' | 'generate-canary-probes';
  hash: string;
}

export async function postCanaryTask<T>(url: string, payload: CanaryTask): Promise<T> {
  const response = await fetchWithProxy(
    url,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ task: payload.task, hash: payload.hash }),
    },
    getRequestTimeoutSignal(),
  );

  if (!response.ok) {
    const errorMessage = await response.text();
    throw new Error(
      `Remote canary task failed with status ${response.status}: ${response.statusText} ${errorMessage}`,
    );
  }

  return (await response.json()) as T;
}

function responseValueToString(value: unknown): string {
  if (value == null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  return safeJsonStringify(value) ?? '';
}

export function extractResponseContent(result: unknown): string {
  if (typeof result === 'string') {
    return result;
  }

  if (!result || typeof result !== 'object') {
    return '';
  }

  const response = result as {
    output?: unknown;
    choices?: { message?: { content?: unknown }; text?: unknown }[];
    content?: unknown;
    message?: unknown;
  };

  if (response.output != null) {
    return responseValueToString(response.output);
  }
  if (response.message != null) {
    return responseValueToString(response.message);
  }
  if (response.content != null) {
    return responseValueToString(response.content);
  }
  if (Array.isArray(response.choices) && response.choices.length > 0) {
    const [choice] = response.choices;
    return responseValueToString(choice.message?.content ?? choice.text);
  }

  return '';
}
