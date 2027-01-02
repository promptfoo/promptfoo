import search from '@inquirer/search';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { authCommand } from '../../src/commands/auth';
import * as envars from '../../src/envars';
import { getUserEmail, setUserEmail } from '../../src/globalConfig/accounts';
import { CloudConfig, cloudConfig } from '../../src/globalConfig/cloud';
import { readGlobalConfig } from '../../src/globalConfig/globalConfig';
import logger from '../../src/logger';
import { fetchWithProxy } from '../../src/util/fetch/index';
import { BrowserBehavior, openAuthBrowser } from '../../src/util/server';
import { stripAnsi } from '../util/utils';

vi.mock('@inquirer/search');
vi.mock('../../src/logger');
vi.mock('../../src/util/server');

const identity = {
  user: { id: 'user', name: 'Tester', email: 'user@example.com', createdAt: '2026-05-01' },
  organization: { id: 'org-1', name: 'Token Org' },
  app: { url: 'https://www.promptfoo.app' },
  hasActiveLicense: true,
};
const other = {
  id: 'team-3',
  name: 'Other',
  slug: 'remote',
  organizationId: 'org-2',
  createdAt: '2022-01-01',
};
const recent = {
  id: 'team-2',
  name: 'Research',
  slug: 'security',
  organizationId: 'org-1',
  createdAt: '2025-01-01',
};
const oldest = {
  id: 'team-1',
  name: 'Security',
  slug: 'blue-alpha',
  organizationId: 'org-1',
  createdAt: '2024-01-01',
};
let teams: (typeof oldest)[];

function auth(...args: string[]) {
  const program = new Command().exitOverride();
  authCommand(program);
  return program.parseAsync(['auth', ...args], { from: 'user' });
}

function login(...args: string[]) {
  return auth('login', '--api-key', 'candidate', ...args);
}

async function respond(url: string) {
  if (url.endsWith('/api/v1/users/me')) {
    return Response.json(identity);
  }
  if (url.endsWith('/api/v1/users/me/teams')) {
    return Response.json(teams);
  }
  throw new Error(`Unexpected request: ${url}`);
}

function observeLoginRequests() {
  const requests: { url: string; headers: Headers; storedKey?: string }[] = [];
  vi.mocked(fetch).mockImplementation((input, options) => {
    const { url, headers } = new Request(input, options);
    requests.push({ url, headers, storedKey: readGlobalConfig().cloud?.apiKey });
    return respond(url);
  });
  return requests;
}

function messages(level: 'info' | 'warn' | 'error' = 'info') {
  return stripAnsi(vi.mocked(logger[level]).mock.calls.flat().join('\n'));
}

function expectSelected(team: typeof oldest) {
  expect(process.exitCode).toBe(0);
  const saved = new CloudConfig();
  expect(saved.getCurrentOrganizationId()).toBe(team.organizationId);
  expect(saved.getCurrentTeamId(team.organizationId)).toBe(team.id);
}

const originalExitCode = process.exitCode;
beforeEach(() => {
  process.exitCode = 0;
  vi.stubEnv('API_HOST', undefined);
  cloudConfig.delete();
  setUserEmail('');
  vi.mocked(search).mockReset();
  vi.spyOn(envars, 'isNonInteractive').mockReturnValue(false);
  teams = [other, recent, oldest];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => respond(new Request(input).url));
});

afterEach(() => {
  process.exitCode = originalExitCode;
  vi.resetAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('auth login', () => {
  it.each([
    [[], 'https://saved.example/'],
    [['--host', 'https://custom.example'], 'https://custom.example/'],
  ] as const)('asks before opening the browser for %j', async (flags, app) => {
    cloudConfig.setAppUrl('https://saved.example');
    await auth('login', ...flags);
    expect(openAuthBrowser).toHaveBeenCalledWith(app, app + 'welcome', BrowserBehavior.ASK);
  });

  it('prints manual login instructions in a non-interactive terminal', async () => {
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    await auth('login');
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain('PROMPTFOO_API_KEY');
    expect(messages()).toContain('Manual login URL: https://www.promptfoo.app/');
    expect(messages()).toContain('https://www.promptfoo.app/welcome');
    expect(openAuthBrowser).not.toHaveBeenCalled();
  });

  it.each([
    '',
    'https://api.example.com/tenant?copied=true',
    'https://api.example.com/tenant#settings',
    'https://api.example.com/tenant?',
    'https://api.example.com/tenant#',
    'https://fixture-user:fixture-password@api.example.com',
    'file:///tmp/api',
    'api.example.com',
  ])('rejects invalid API base %s before validating or saving credentials', async (host) => {
    cloudConfig.setApiKey('previous');
    const saved = readGlobalConfig();
    await login('--host', host);
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain(
      'Authentication failed: --host must be an HTTP(S) base URL without credentials, a query, or a fragment.',
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(readGlobalConfig()).toEqual(saved);
  });

  const publicHost = 'https://api.promptfoo.app/tenant';
  const localHost = 'http://127.0.0.1:15500/tenant';
  const origin = 'https://reports.example/api';
  const explicit = ['--auth-header-name', 'X-Key'];
  const remote = ['--host', publicHost + '///', ...explicit];
  it.each([
    { host: origin, savedHeader: 'X-Saved', flags: explicit, expected: 'X-Key' },
    { host: publicHost, savedHeader: 'Authorization', flags: remote, expected: 'X-Key' },
    {
      host: localHost,
      savedHeader: undefined,
      flags: ['--host', localHost + '///', '--auth-header-name', 'X-Promptfoo-Api-Key'],
      expected: 'X-Promptfoo-Api-Key',
    },
    { host: origin, savedHeader: 'X-Saved', flags: [], expected: 'X-Saved' },
    { host: origin, savedHeader: undefined, flags: [], expected: 'X-Env' },
  ])(
    'rotates to $host with candidate header $expected after validating the user and team',
    async ({ host, savedHeader, flags, expected }) => {
      vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', 'X-Env');
      cloudConfig.setApiHost(origin + '///');
      cloudConfig.setApiKey('previous');
      if (savedHeader) {
        cloudConfig.setAuthHeaderName(savedHeader);
      }
      cloudConfig.setAppUrl('https://old.example');
      cloudConfig.setSharing(false);
      setUserEmail('previous@example.com');
      expect(readGlobalConfig().cloud?.apiHost).toBe(origin);
      const requests = observeLoginRequests();
      await fetchWithProxy(origin + '/api/v1/users/me');
      expect(requests[0].headers.get(savedHeader ?? 'X-Env')).toBe('Bearer previous');
      requests.length = 0;

      await login('--team', 'remote', ...flags);
      vi.stubEnv('PROMPTFOO_CLOUD_AUTH_HEADER', undefined);
      const saved = new CloudConfig();
      expect(saved.getApiHost()).toBe(host);
      expect(saved.getAuthHeaders()).toEqual({ [expected]: 'Bearer candidate' });
      expect(saved.getAppUrl()).toBe(identity.app.url);
      expect(saved.getSharing()).toBe(true);
      expect(getUserEmail()).toBe(identity.user.email);
      expectSelected(other);
      expect(messages()).toContain('Updating local email configuration');
      expect(messages()).toContain('Organization: org-2');
      expect(messages()).toContain('Team: Other');
      expect(messages().match(/Successfully logged in/g)).toHaveLength(1);

      await auth('teams', 'list');
      const userUrl = host + '/api/v1/users/me';
      const teamsUrl = userUrl + '/teams';
      expect(requests.map(({ url, storedKey }) => [url, storedKey])).toEqual(
        expect.arrayContaining([
          [userUrl, 'previous'],
          [teamsUrl, 'previous'],
          [teamsUrl, 'candidate'],
        ]),
      );
      for (const { url, headers } of requests) {
        expect(url.startsWith(host + '/')).toBe(true);
        expect(headers.get(expected)).toBe('Bearer candidate');
        expect(headers.has('Authorization')).toBe(false);
        if (expected !== 'X-Saved') {
          expect(headers.has('X-Saved')).toBe(false);
        }
      }
    },
  );

  it('requires lookup for an explicit team and warns on unavailable optional selection', async () => {
    cloudConfig.setApiKey('previous');
    const saved = readGlobalConfig();
    vi.mocked(fetch).mockImplementation(async (url) => {
      if (String(url).endsWith('/teams')) {
        return new Response(null, { status: 500, statusText: 'Internal Server Error' });
      }
      return Response.json(identity);
    });

    await login('--team', oldest.id);
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain('Internal Server Error');
    expect(readGlobalConfig()).toEqual(saved);

    process.exitCode = 0;
    await login();
    expect(process.exitCode).toBe(0);
    expect(messages('warn')).toContain('Internal Server Error');
    expect(new CloudConfig().getApiKey()).toBe('candidate');
    expect(new CloudConfig().getCurrentOrganizationId()).toBe(identity.organization.id);
  });

  it.each(['identity unavailable', 'Failed to validate API token: Unauthorized'])(
    'reports %s and preserves the previous login',
    async (reason) => {
      cloudConfig.setApiKey('previous');
      setUserEmail('previous@example.com');
      const saved = readGlobalConfig();
      if (reason === 'identity unavailable') {
        vi.mocked(fetch).mockRejectedValue(reason);
      } else {
        vi.mocked(fetch).mockResolvedValue(
          new Response('rejected', { status: 401, statusText: 'Unauthorized' }),
        );
      }
      await login();
      expect(messages('error')).toContain('Authentication failed: ' + reason);
      expect(cloudConfig.getApiKey()).toBe('previous');
      expect(process.exitCode).toBe(1);
      expect(readGlobalConfig()).toEqual(saved);
    },
  );

  it.each([
    { flags: ['--org', 'missing'], list: [other], error: 'Available organizations: org-1, org-2' },
    { flags: ['--org', 'missing'], list: [], error: 'Available organizations: org-1' },
    {
      flags: ['--org', 'org-2', '--team', 'Security'],
      list: [other, oldest],
      error: "Team 'Security' not found in organization 'org-2'",
    },
  ])('rejects inaccessible $flags before updating credentials', async ({ flags, list, error }) => {
    teams = list;
    cloudConfig.setApiKey('previous');
    setUserEmail('previous@example.com');
    const saved = readGlobalConfig();
    await login(...flags);
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain(error);
    expect(readGlobalConfig()).toEqual(saved);
  });
});

describe('login team selection', () => {
  it.each([
    { flags: ['--org', 'org-2'], selected: other },
    { flags: ['--org', 'org-1', '--team', 'security'], selected: oldest },
    { flags: ['--team', 'security'], selected: oldest },
    { flags: ['--team', other.id], selected: other },
  ])(
    'resolves $flags by organization and by ID before name before slug',
    async ({ flags, selected }) => {
      teams = [
        { ...other, name: oldest.name },
        recent,
        oldest,
        { ...recent, id: 'local-collision', name: other.id, slug: other.id },
      ];
      cloudConfig.setCurrentTeamId(recent.id, 'org-1');
      cloudConfig.setCurrentOrganization('org-2');
      await login(...flags);
      expectSelected(selected);
      expect(search).not.toHaveBeenCalled();
    },
  );

  it.each([{ flags: [] }, { flags: ['--org', 'org-1'] }])(
    'stays in the empty token organization for $flags',
    async ({ flags }) => {
      teams = [other];
      cloudConfig.setCurrentOrganization('org-2');
      cloudConfig.setCurrentTeamId(recent.id, 'org-1');
      cloudConfig.setCurrentTeamId(other.id, 'org-2');
      await login(...flags);
      const saved = new CloudConfig();
      expect(saved.getCurrentOrganizationId()).toBe('org-1');
      expect(saved.getCurrentTeamId('org-1')).toBe(recent.id);
      expect(saved.getCurrentTeamId('org-2')).toBe(other.id);
      expect(search).not.toHaveBeenCalled();
      expect(messages()).toContain('Organization: Token Org');
      expect(messages()).toContain('Successfully logged in');
      if (flags.length === 0) {
        expect(messages('warn')).toContain('promptfoo auth login --api-key <apiKey>');
      } else {
        expect(messages('warn')).toBe('');
      }
    },
  );

  it.each([{ flags: ['--org', 'org-2'] }, { flags: ['--team', 'remote'] }])(
    'uses $flags to switch away from the empty token organization',
    async ({ flags }) => {
      teams = [other];
      await login(...flags);
      expectSelected(other);
      expect(messages()).toContain('Organization: org-2');
      expect(messages('warn')).toBe('');
    },
  );

  it('selects the only team in the token organization automatically', async () => {
    teams = [other, recent];
    await login();
    expectSelected(recent);
    expect(messages()).toContain('Team: Research');
    expect(search).not.toHaveBeenCalled();
  });

  it.each([
    [recent.id, recent, [oldest, recent]],
    ['removed', oldest, [recent, oldest]],
  ] as const)(
    'restores saved team %s or takes the oldest if removed',
    async (saved, expected, available) => {
      cloudConfig.setCurrentOrganization('org-2');
      cloudConfig.setCurrentTeamId(saved, 'org-1');
      teams = [other, ...available];
      await login();
      expectSelected(expected);
      expect(messages()).toContain('Team: ' + expected.name);
      expect(search).not.toHaveBeenCalled();
      expect(messages('warn')).toBe('');
    },
  );

  it('searches the organization by name and slug and saves the chosen team', async () => {
    teams = [other, oldest, recent];
    vi.mocked(search).mockResolvedValue(recent.id);
    await login();
    expectSelected(recent);
    const { source } = vi.mocked(search).mock.calls[0][0];
    const context = { signal: new AbortController().signal };
    const research = expect.objectContaining({
      value: recent.id,
      name: recent.name,
      description: recent.slug,
    });
    const security = expect.objectContaining({
      value: oldest.id,
      name: oldest.name,
      description: oldest.slug,
    });
    expect(await source(undefined, context)).toEqual(expect.arrayContaining([research, security]));
    expect(await source(other.name, context)).toEqual([]);
    expect(await source(' SEARCH ', context)).toEqual([research]);
    expect(await source('ALPHA', context)).toEqual([security]);
  });

  it('warns about the oldest team selected without a terminal', async () => {
    vi.mocked(envars.isNonInteractive).mockReturnValue(true);
    await login();
    expectSelected(oldest);
    expect(search).not.toHaveBeenCalled();
    expect(messages('warn')).toContain("2 teams. Using 'Security'");
    expect(messages()).toContain('promptfoo auth teams set <team>');
  });

  it('selects the oldest team when the user cancels', async () => {
    vi.mocked(search).mockRejectedValue(new Error('cancelled'));
    await login();
    expectSelected(oldest);
    expect(messages()).toContain('Security (default)');
  });
});

describe('auth teams', () => {
  beforeEach(() => {
    cloudConfig.setApiKey('key');
    cloudConfig.setCurrentOrganization('org-1');
  });

  it('replaces a stale selection with the oldest accessible team in the same organization', async () => {
    cloudConfig.setCurrentTeamId(other.id, 'org-1');
    await auth('teams', 'current');
    expectSelected(oldest);
    expect(messages()).toContain('Current team: Security');
  });

  it('keeps the selected team when lookup fails', async () => {
    cloudConfig.setCurrentTeamId(recent.id, 'org-1');
    const saved = readGlobalConfig();
    vi.mocked(fetch).mockResolvedValue(
      new Response(null, { status: 500, statusText: 'Internal Server Error' }),
    );
    await auth('teams', 'current');
    expect(process.exitCode).toBe(1);
    expect(messages('error')).toContain('Internal Server Error');
    expect(readGlobalConfig()).toEqual(saved);
  });

  it('skips lookup without a selected team', async () => {
    await auth('teams', 'current');
    expect(messages()).toContain('No team currently selected');
    expect(fetch).not.toHaveBeenCalled();
  });

  it('switches organizations when needed and keeps each selected team', async () => {
    await auth('teams', 'set', 'Research');
    expectSelected(recent);
    expect(messages()).toBe('Switched to team: Research');
    await auth('teams', 'set', 'remote');
    expectSelected(other);
    expect(new CloudConfig().getCurrentTeamId('org-1')).toBe(recent.id);
    expect(messages()).toContain('Switched to team: Other (organization org-2)');
  });
});

it('auth logout clears the credentials and email, then reports an absent session', async () => {
  cloudConfig.setApiKey('key');
  setUserEmail(identity.user.email);
  await auth('logout');
  expect(new CloudConfig().isEnabled()).toBe(false);
  expect(getUserEmail()).toBeNull();
  expect(messages()).toContain('Successfully logged out');
  const saved = readGlobalConfig();
  await auth('logout');
  expect(messages()).toContain('already logged out');
  expect(readGlobalConfig()).toEqual(saved);
});

describe('auth whoami', () => {
  it('recognizes a signed hosted user without an email', async () => {
    cloudConfig.saveBrowserLogin('sk-promptfoo-cli-synthetic', '', 'org', 'team');
    vi.mocked(fetch).mockResolvedValueOnce(
      Response.json({
        ...identity,
        user: { ...identity.user, id: 'signed-user', email: '' },
      }),
    );
    await auth('whoami');
    expect(messages()).toContain('User: signed-user');
    expect(messages()).not.toContain('Not logged in');
  });

  it('displays the live user with the selected organization even if its team becomes unavailable', async () => {
    setUserEmail('stale@example.com');
    cloudConfig.setApiKey('key');
    cloudConfig.setAuthHeaderName('X-Key');
    cloudConfig.setCurrentOrganization('org-2');
    await auth('whoami');
    expect(messages()).toContain('API URL: https://api.promptfoo.app');
    expect(messages()).toContain('Auth header: X-Key');
    expect(messages()).toContain('User: user@example.com');
    expect(messages()).toContain('Organization: org-2');
    expect(messages()).not.toContain('Token Org');
    expect(messages()).toContain('Current Team: Other');
    teams = [oldest];
    vi.mocked(logger.info).mockClear();
    await auth('whoami');
    expect(messages()).toContain('Organization: org-2');
    expect(messages()).not.toContain('Token Org');
    expect(messages('warn')).toContain('Could not determine current team');
    expect(messages('warn')).toContain("No accessible teams in organization 'org-2'");
    expect(process.exitCode).toBe(0);
  });

  it.each([
    { email: 'user@example.com', key: 'key-canary', path: '01234567-89ab-4cde-8fab-0123456789ab' },
    { email: '', key: 'key-canary', path: '%74oken_privateTenantCredential123' },
    { email: 'previous@example.com', key: undefined, path: '%74oken_privateTenantCredential123' },
  ])(
    'prints safe auth settings with email "$email" and key "$key"',
    async ({ email, key, path }) => {
      setUserEmail(email);
      vi.stubEnv('PROMPTFOO_API_KEY', key);
      cloudConfig.setApiHost(
        `https://user-canary:pass-canary@api.example.com/v1/${path}?token=query-canary`,
      );
      cloudConfig.setAuthHeaderName('X-Key');
      vi.mocked(fetch).mockResolvedValue(
        new Response(null, { status: 401, statusText: 'Unauthorized' }),
      );
      await auth('whoami');
      expect(messages()).toContain('api.example.com/v1/%5BREDACTED%5D');
      expect(messages()).toContain('Auth header: X-Key');
      expect(messages() + messages('error') + messages('warn')).not.toMatch(
        /canary|privateTenantCredential123|01234567/,
      );
      if (email && key) {
        expect(process.exitCode).toBe(1);
        expect(messages('error')).toContain('Unauthorized');
      } else {
        expect(messages()).toContain('Not logged in. Run promptfoo auth login');
        expect(fetch).not.toHaveBeenCalled();
      }
    },
  );

  it('reports non-Error transport failures', async () => {
    setUserEmail(identity.user.email);
    cloudConfig.setApiKey('key');
    vi.mocked(fetch).mockRejectedValue('lookup unavailable');
    await auth('whoami');
    expect(messages('error')).toContain('Failed to get user info: lookup unavailable');
    expect(process.exitCode).toBe(1);
  });
});
