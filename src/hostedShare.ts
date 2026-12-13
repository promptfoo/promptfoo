import { getEnvBool, getEnvString } from './envars';
import { cloudConfig } from './globalConfig/cloud';

import type Eval from './models/eval';

export const HOSTED_ORIGIN = 'https://promptfoo.openai.com';

export function hasHostedLogin() {
  return (
    cloudConfig.getApiHost() === HOSTED_ORIGIN &&
    cloudConfig.getApiKey()?.startsWith('sk-promptfoo-cli-')
  );
}

// Cloud normally wins over an eval's sharing configuration. A saved hosted
// login must never silently redirect a different project's upload.
export function checkShareDestination(evaluation: Eval) {
  const sharing = evaluation.config.sharing;
  const destinations = [
    getEnvString('PROMPTFOO_REMOTE_API_BASE_URL'),
    getEnvString('PROMPTFOO_REMOTE_APP_BASE_URL'),
    getEnvString('PROMPTFOO_SHARING_APP_BASE_URL'),
    process.env.PROMPTFOO_CLOUD_API_URL,
    typeof sharing === 'object' && sharing?.apiBaseUrl,
    typeof sharing === 'object' && sharing?.appBaseUrl,
  ];
  if (
    getEnvBool('PROMPTFOO_SELF_HOSTED') ||
    destinations.some((url) => url && url.replace(/\/+$/, '') !== HOSTED_ORIGIN)
  ) {
    throw new Error(
      'The configured sharing destination conflicts with the saved Promptfoo login. Check your sharing settings or run promptfoo auth logout.',
    );
  }
}
