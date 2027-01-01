import { loadOptionalSdk } from '../integrations/optionalSdk';

const name = '@slack/web-api';
const supportedVersions = '^8.1.1';
const sdk = {
  name,
  supportedVersions,
  installVersion: supportedVersions,
  requiredFor: 'the Slack provider',
  requirement: `The Slack provider requires ${name}@${supportedVersions}`,
};

/** Check the SDK before importing the Slack provider's static SDK imports. */
export function loadSlackProviderModule<T>(load: () => Promise<T>): Promise<T> {
  return loadOptionalSdk(sdk, load);
}
