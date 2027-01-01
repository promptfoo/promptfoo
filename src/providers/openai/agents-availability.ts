import { loadOptionalSdk } from '../../integrations/optionalSdk';

const name = '@openai/agents';
const supportedVersions = '^0.14.1 || >=0.21.0 <0.26.0';
const sdk = {
  name,
  supportedVersions,
  // SDKs 0.22–0.25 pin an older tar. Consumers do not inherit our overrides.
  installVersion: '^0.21.0',
  requiredFor: 'OpenAI Agents providers',
  requirement: `OpenAI Agents providers require ${name} ${supportedVersions}`,
};

/** Check Promptfoo's SDK before loading either the provider or its redteam tool loader. */
export function loadOpenAiAgentsModule<T>(load: () => Promise<T>): Promise<T> {
  return loadOptionalSdk(sdk, load);
}
