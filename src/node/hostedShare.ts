import confirm from '@inquirer/confirm';
import { z } from 'zod';
import { getEnvBool, getEnvString, isNonInteractive, parseEnvBool } from '../envars';
import { cloudConfig } from '../globalConfig/cloud';
import { readGlobalConfig } from '../globalConfig/globalConfig';
import { HOSTED_ORIGIN } from '../globalConfig/hosted';
import { fetchWithProxy } from '../util/fetch/index';

import type Eval from '../models/eval';

// Cloud normally wins over an eval's sharing configuration. A saved hosted
// login must never silently redirect a different project's upload.
function hasCustomDestination(evaluation?: Eval): boolean {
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
  if (cloudConfig.hasHostedLogin() && hasCustomDestination(evaluation)) {
    return 'The configured sharing destination conflicts with the saved Promptfoo login. Check your sharing settings or run promptfoo auth logout.';
  }
}

const hostedIdentity = z.object({
  app: z.object({ url: z.literal(HOSTED_ORIGIN) }),
  // The hosted actor can omit its email. The project is authoritative.
  user: z.object({ email: z.string() }),
  organization: z.object({ id: z.string().min(1), name: z.string().nullish() }),
  tokenScope: z.object({
    type: z.literal('team-scoped'),
    teamId: z.string().regex(/^[\w-]+$/),
    teamName: z.string().nullish(),
  }),
});

async function confirmDestination({
  user,
  organization,
  tokenScope,
}: z.infer<typeof hostedIdentity>) {
  // Treat display names as untrusted, including terminal escape and bidi characters.
  const label = [user.email, organization.name, tokenScope.teamName]
    .filter(Boolean)
    .join(' / ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    .slice(0, 180);
  const approved = await confirm({
    message: `Save this login and share with ${label} (project ID ${tokenScope.teamId})? Confirm only if it matches your browser.`,
    default: false,
  });
  if (!approved) {
    throw new Error('Sharing cancelled. No login was saved.');
  }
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

/** Only an explicit, interactive eval share may start a browser sign-in. */
export async function ensureShareLogin(
  evaluation: Eval,
  sharingEnabled: boolean,
  onStatus: (message: string) => void,
): Promise<boolean> {
  if (getEnvBool('PROMPTFOO_DISABLE_SHARING')) {
    throw new Error('Sharing is disabled by PROMPTFOO_DISABLE_SHARING.');
  }
  const conflict = hostedShareConflict(evaluation);
  if (conflict) {
    throw new Error(conflict);
  }
  if (
    isNonInteractive() ||
    process.env.PROMPTFOO_API_KEY ||
    cloudConfig.getAuthHeaderName().toLowerCase() !== 'authorization'
  ) {
    return sharingEnabled;
  }

  const { cloud: saved, account } = readGlobalConfig();
  const host = saved?.apiHost || process.env.PROMPTFOO_CLOUD_API_URL;
  if (host && host.replace(/\/+$/, '') !== HOSTED_ORIGIN) {
    return sharingEnabled;
  }
  if (saved?.apiKey) {
    if (!cloudConfig.hasHostedLogin()) {
      return sharingEnabled;
    }
  } else if (
    sharingEnabled ||
    hasCustomDestination(evaluation) ||
    (saved?.appUrl && saved.appUrl !== HOSTED_ORIGIN) ||
    (typeof evaluation.config.sharing === 'object' && evaluation.config.sharing?.appBaseUrl)
  ) {
    // A self-hosted or custom destination must never be redirected to hosted Cloud.
    return sharingEnabled;
  }

  let token = saved?.apiKey;
  let identity = token ? await checkLogin(token) : null;
  if (!identity) {
    const { requestShareLogin } = await import('./shareBrowser');
    token = await requestShareLogin(onStatus);
    identity = await checkLogin(token);
    if (!identity) {
      throw new Error('The browser credential was rejected. Sign in again.');
    }
  }

  const { organization, tokenScope, user } = identity;
  const previousOrg = saved?.currentOrganizationId;
  const previousTeam = cloudConfig.getCurrentTeamId(previousOrg);
  const metadata = evaluation.config.metadata;
  if (
    (metadata?.configId && metadata.teamId && metadata.teamId !== tokenScope.teamId) ||
    (saved?.apiKey &&
      ((previousOrg && organization.id !== previousOrg) ||
        (previousTeam && tokenScope.teamId !== previousTeam)))
  ) {
    throw new Error(
      'The authorized project differs from the selected project. Check your project in Promptfoo and retry.',
    );
  }

  if (token && token !== saved?.apiKey) {
    // A local process can forge HTTP headers. Confirm a new destination before
    // granting it access to eval data, even if the credential is valid.
    if (!saved?.apiKey || !previousOrg || !previousTeam || account?.email !== user.email) {
      await confirmDestination(identity);
    }
    cloudConfig.saveBrowserLogin(
      HOSTED_ORIGIN,
      token,
      user.email,
      organization.id,
      tokenScope.teamId,
    );
    onStatus('Promptfoo sign-in complete.');
  }
  return true;
}
