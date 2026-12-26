import confirm from '@inquirer/confirm';
import { z } from 'zod';
import { getEnvBool, getEnvString, isNonInteractive, parseEnvBool } from '../envars';
import { cloudConfig } from '../globalConfig/cloud';
import { readGlobalConfig } from '../globalConfig/globalConfig';
import { HOSTED_ORIGIN } from '../globalConfig/hosted';
import logger from '../logger';
import { fetchWithProxy } from '../util/fetch/index';

import type Eval from '../models/eval';

const PROJECT_MISMATCH =
  'The authorized project differs from the selected project. Check your project in Promptfoo and retry.';

export function boundShareTeam(evaluation?: Eval) {
  const metadata = evaluation?.config?.metadata;
  return metadata?.configId ? metadata.teamId : undefined;
}

// Neither a saved eval nor the current directory may silently redirect a hosted upload.
function hasCustomDestination(config?: Eval['config']): boolean {
  const sharing = config?.sharing;
  const env: Record<string, string | undefined> | undefined = config?.env;
  const destinations = [
    env?.PROMPTFOO_REMOTE_API_BASE_URL,
    env?.PROMPTFOO_REMOTE_APP_BASE_URL,
    env?.PROMPTFOO_SHARING_APP_BASE_URL,
    env?.PROMPTFOO_CLOUD_API_URL,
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

const hostedIdentity = z.object({
  app: z.object({ url: z.literal(HOSTED_ORIGIN) }),
  // The hosted actor can omit its email. The project is authoritative.
  user: z.object({ email: z.string().default('') }),
  organization: z.object({ id: z.string().min(1), name: z.string().nullish() }),
  tokenScope: z.object({
    type: z.literal('team-scoped'),
    teamId: z.string().regex(/^[\w-]+$/),
    teamName: z.string().nullish(),
  }),
});

function projectLabel({ user, organization, tokenScope }: z.infer<typeof hostedIdentity>) {
  // Treat display names as untrusted, including terminal escape and bidi characters.
  const label = [user.email, organization.name, tokenScope.teamName]
    .filter(Boolean)
    .join(' / ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .slice(0, 180);
  return `${label} (project ID ${tokenScope.teamId})`.trim();
}

async function checkLogin(token: string) {
  const response = await fetchWithProxy(`${HOSTED_ORIGIN}/api/v1/users/me`, {
    headers: { Authorization: `Bearer ${token}` },
    skipCloudAuthInjection: true,
    redirect: 'error',
    signal: AbortSignal.timeout(30_000),
  });
  if (response.status === 401) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Could not verify Promptfoo project access (HTTP ${response.status}).`);
  }
  const result = hostedIdentity.safeParse(await response.json().catch(() => null));
  if (!result.success) {
    throw new Error('Could not verify the project for this Promptfoo sign-in.');
  }
  return result.data;
}

async function verifyOrRenew(existing: string | undefined, canPrompt: boolean) {
  const current = existing ? await checkLogin(existing) : null;
  if (current) {
    return { identity: current };
  }
  if (!canPrompt) {
    throw new Error('Promptfoo login expired. Sign in again before sharing.');
  }
  const { requestShareLogin } = await import('./shareBrowser');
  const newToken = await requestShareLogin((message) => logger.info(message));
  const identity = await checkLogin(newToken);
  if (!identity) {
    throw new Error('The browser credential was rejected. Sign in again.');
  }
  return { identity, newToken };
}

/** Always verify the effective hosted credential. Only an interactive share may renew it. */
export async function ensureShareLogin(
  evaluation?: Eval,
  currentConfig?: Eval['config'],
  allowBrowser = false,
): Promise<string | undefined> {
  if (getEnvBool('PROMPTFOO_DISABLE_SHARING')) {
    throw new Error('Sharing is disabled by PROMPTFOO_DISABLE_SHARING.');
  }
  const existing = cloudConfig.getApiKey();
  const canPrompt =
    allowBrowser &&
    !isNonInteractive() &&
    !process.env.PROMPTFOO_API_KEY &&
    cloudConfig.getAuthHeaderName().toLowerCase() === 'authorization';
  if ((existing && !cloudConfig.hasHostedLogin()) || (!existing && !canPrompt)) {
    return;
  }

  if (process.env.PROMPTFOO_API_KEY && process.env.PROMPTFOO_API_KEY !== existing) {
    throw new Error(
      'PROMPTFOO_API_KEY conflicts with the saved Promptfoo login. Unset the key or run promptfoo auth logout.',
    );
  }
  const { cloud: saved, account } = readGlobalConfig();
  if (
    hasCustomDestination(evaluation?.config) ||
    (currentConfig && hasCustomDestination(currentConfig)) ||
    (saved?.apiHost && cloudConfig.getApiHost() !== HOSTED_ORIGIN) ||
    (saved?.appUrl && saved.appUrl.replace(/\/+$/, '') !== HOSTED_ORIGIN)
  ) {
    if (existing) {
      throw new Error(
        'The configured sharing destination conflicts with the saved Promptfoo login. Check your sharing settings or run promptfoo auth logout.',
      );
    }
    return;
  }

  const previousOrg = existing && cloudConfig.getCurrentOrganizationId();
  const previousTeam = existing && cloudConfig.getCurrentTeamId(previousOrg);
  const team = boundShareTeam(evaluation);
  if (team && previousTeam && team !== previousTeam) {
    throw new Error(PROJECT_MISMATCH);
  }

  const { identity, newToken } = await verifyOrRenew(existing, canPrompt);
  const { organization, tokenScope, user } = identity;
  if (
    (team && team !== tokenScope.teamId) ||
    (previousOrg && organization.id !== previousOrg) ||
    (previousTeam && tokenScope.teamId !== previousTeam)
  ) {
    throw new Error(PROJECT_MISMATCH);
  }

  const project = projectLabel(identity);
  if (!newToken) {
    return project;
  }
  // A local process can forge HTTP headers. Confirm each new destination in the terminal.
  if (!previousOrg || !previousTeam || account?.email !== user.email) {
    const approved = await confirm({
      message: `Save this login and share with ${project}? Confirm only if it matches your browser.`,
      default: false,
    });
    if (!approved) {
      throw new Error('Sharing cancelled. No login was saved.');
    }
  }
  cloudConfig.saveBrowserLogin(newToken, user.email, organization.id, tokenScope.teamId);
  logger.info('Promptfoo sign-in complete.');
  return project;
}
