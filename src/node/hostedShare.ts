import { isDeepStrictEqual } from 'node:util';

import confirm from '@inquirer/confirm';
import chalk from 'chalk';
import { z } from 'zod';
import { getEnvBool, getEnvString, isNonInteractive, parseEnvBool } from '../envars';
import { cloudConfig } from '../globalConfig/cloud';
import { readGlobalConfig } from '../globalConfig/globalConfig';
import { HOSTED_ORIGIN, isHostedOrigin } from '../globalConfig/hosted';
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
function shareRoutes(config?: Eval['config']) {
  const sharing = typeof config?.sharing === 'object' ? config.sharing : undefined;
  const env: Record<string, string | undefined> | undefined = config?.env;
  return {
    selfHosted: parseEnvBool(env?.PROMPTFOO_SELF_HOSTED),
    urls: [
      env?.PROMPTFOO_REMOTE_API_BASE_URL,
      env?.PROMPTFOO_REMOTE_APP_BASE_URL,
      env?.PROMPTFOO_SHARING_APP_BASE_URL,
      env?.PROMPTFOO_CLOUD_API_URL,
      sharing?.apiBaseUrl,
      sharing?.appBaseUrl,
    ],
  };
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
  const routes = [evaluation?.config, currentConfig].map(shareRoutes);
  const destinations = [
    ...routes.flatMap((route) => route.urls),
    getEnvString('PROMPTFOO_REMOTE_API_BASE_URL'),
    getEnvString('PROMPTFOO_REMOTE_APP_BASE_URL'),
    getEnvString('PROMPTFOO_SHARING_APP_BASE_URL'),
    process.env.PROMPTFOO_CLOUD_API_URL,
  ];
  const conflict =
    'The configured sharing destination conflicts with the saved Promptfoo login. Check your sharing settings or run promptfoo auth logout.';
  if (existing && !cloudConfig.hasHostedLogin()) {
    if (
      !isHostedOrigin(cloudConfig.getApiHost()) &&
      destinations.some((url) => url && isHostedOrigin(url))
    ) {
      throw new Error(conflict);
    }
    return;
  }
  if (!existing && !canPrompt) {
    return;
  }

  if (process.env.PROMPTFOO_API_KEY && process.env.PROMPTFOO_API_KEY !== existing) {
    throw new Error(
      'PROMPTFOO_API_KEY conflicts with the saved Promptfoo login. Unset the key or run promptfoo auth logout.',
    );
  }
  const { cloud: saved, account } = readGlobalConfig();
  destinations.push(saved?.apiHost, saved?.appUrl);
  if (
    getEnvBool('PROMPTFOO_SELF_HOSTED') ||
    routes.some((route) => route.selfHosted) ||
    destinations.some((url) => url && URL.parse(url)?.href.replace(/\/+$/, '') !== HOSTED_ORIGIN)
  ) {
    if (existing) {
      throw new Error(conflict);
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
  // A local process can forge HTTP headers. Confirm each new destination in the terminal.
  if (newToken && (!previousOrg || !previousTeam || account?.email !== user.email)) {
    const approved = await confirm({
      message: `Save this login and share with ${project}? Confirm only if it matches your browser.`,
      default: false,
    });
    if (!approved) {
      throw new Error('Sharing cancelled. No login was saved.');
    }
  }
  const current = readGlobalConfig();
  if (
    existing !== (current.cloud?.apiKey || process.env.PROMPTFOO_API_KEY) ||
    !isDeepStrictEqual(saved, current.cloud) ||
    account?.email !== current.account?.email
  ) {
    throw new Error('Promptfoo login changed during verification. Retry sharing.');
  }
  if (newToken) {
    cloudConfig.saveBrowserLogin(newToken, user.email, organization.id, tokenScope.teamId);
    logger.info('Promptfoo sign-in complete.');
  }
  return project;
}

export async function confirmOverwrite(url: string) {
  const existing = `Already shared at ${chalk.cyan(url)}`;
  if (isNonInteractive()) {
    logger.info(existing);
    return false;
  }
  return confirm({
    message: `${existing}\nRe-share and overwrite existing data?`,
    default: false,
  });
}
