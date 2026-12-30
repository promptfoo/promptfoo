import { loadOptionalSdk } from './optionalSdk';

const name = '@langfuse/client';
const supportedVersions = '^5.11.1 || ^6.0.0';
const sdk = {
  name,
  supportedVersions,
  installVersion: '^6.0.0',
  requiredFor: 'Langfuse prompt management',
  requirement: `Langfuse prompt management requires ${name} ${supportedVersions}`,
};

/** Validate the opt-in SDK before loading it for Langfuse prompt management. */
export function loadLangfuseClient<T>(load: () => Promise<T>): Promise<T> {
  return loadOptionalSdk(sdk, load);
}
