import { HOSTED_ORIGIN } from './constants';
import { getEnvBool, getEnvString, parseEnvBool } from './envars';
import { cloudConfig } from './globalConfig/cloud';

import type Eval from './models/eval';

export function hasHostedLogin() {
  return (
    cloudConfig.getApiHost() === HOSTED_ORIGIN &&
    cloudConfig.getApiKey()?.startsWith('sk-promptfoo-cli-')
  );
}

// Cloud normally wins over an eval's sharing configuration. A saved hosted
// login must never silently redirect a different project's upload.
export function hasCustomDestination(evaluation?: Eval): boolean {
  const sharing = evaluation?.config.sharing;
  // Saved evals can specify a destination outside the current process's environment.
  const env: Record<string, string | undefined> | undefined = evaluation?.config.env;
  const destinations = [
    env?.PROMPTFOO_REMOTE_API_BASE_URL,
    env?.PROMPTFOO_REMOTE_APP_BASE_URL,
    env?.PROMPTFOO_SHARING_APP_BASE_URL,
    getEnvString('PROMPTFOO_REMOTE_API_BASE_URL'),
    getEnvString('PROMPTFOO_REMOTE_APP_BASE_URL'),
    getEnvString('PROMPTFOO_SHARING_APP_BASE_URL'),
    process.env.PROMPTFOO_CLOUD_API_URL,
    typeof sharing === 'object' && sharing?.apiBaseUrl,
    typeof sharing === 'object' && sharing?.appBaseUrl,
  ];
  return (
    getEnvBool('PROMPTFOO_SELF_HOSTED') ||
    parseEnvBool(env?.PROMPTFOO_SELF_HOSTED) ||
    destinations.some((url) => url && url.replace(/\/+$/, '') !== HOSTED_ORIGIN)
  );
}

export function hostedShareConflict(evaluation?: Eval): string | undefined {
  if (hasHostedLogin() && hasCustomDestination(evaluation)) {
    return 'The configured sharing destination conflicts with the saved Promptfoo login. Check your sharing settings or run promptfoo auth logout.';
  }
}
