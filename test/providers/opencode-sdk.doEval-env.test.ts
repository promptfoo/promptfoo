import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { doEval } from '../../src/node/doEval';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { interceptOpenCode } from './opencodeFixture';

const hasSdk = fs.existsSync(
  path.resolve(process.cwd(), 'node_modules/@opencode-ai/sdk/package.json'),
);

// Exercise the installed SDK clients and Promptfoo-owned child-process environment handling.
// Only process creation and HTTP are intercepted; no OpenCode executable or API key is needed.
describe.runIf(hasSdk)('OpenCode environment files through doEval', () => {
  let tempDir: string;
  let restoreEnv: () => void;
  let http: ReturnType<typeof interceptOpenCode>;

  function expectAuthorization(origin: string, credentials: string | null, requests = 5) {
    const header =
      credentials === null ? null : `Basic ${Buffer.from(credentials).toString('base64')}`;
    const matching = http.requests.filter(({ url }) => url.origin === origin);
    expect(matching.map(({ headers }) => headers.get('authorization'))).toEqual(
      Array(requests).fill(header),
    );
  }

  beforeEach(() => {
    tempDir = createTempDir();
    restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: 'host-key',
      OPENCODE_SERVER_PASSWORD: undefined,
      OPENCODE_SERVER_USERNAME: undefined,
      OPENCODE_TRACEPARENT: undefined,
      PROMPTFOO_OPENCODE_ENV_PROBE: 'host',
      PROMPTFOO_DISABLE_TELEMETRY: 'true',
    });
    http = interceptOpenCode();
    http.prompt.mockImplementation(({ url }) => {
      const server = http.servers.find((s) => s.origin === url.origin);
      return { parts: [{ type: 'text', text: server?.env.PROMPTFOO_OPENCODE_ENV_PROBE }] };
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    restoreEnv();
    removeTempDir(tempDir);
  });

  async function runEvaluation(
    value: string,
    providerEnv?: Record<string, string>,
    fileEnv: Record<string, string> = {},
    testCount = 1,
  ) {
    const envPath = path.join(tempDir, `${value}.env`);
    fs.writeFileSync(
      envPath,
      `OPENAI_API_KEY=${value}-key\nPROMPTFOO_OPENCODE_ENV_PROBE=${value}\n` +
        Object.entries(fileEnv)
          .map(([key, envValue]) => `${key}=${envValue}\n`)
          .join(''),
    );
    return evaluate('opencode:sdk', providerEnv, [envPath], testCount);
  }

  async function evaluate(
    id: string,
    env?: Record<string, string>,
    envPath?: string[],
    testCount = 1,
  ) {
    const evaluation = await doEval(
      { envPath, write: false, share: false, table: false, progressBar: false },
      {
        prompts: ['hello'],
        providers: [{ id, env }],
        tests: Array.from({ length: testCount }, () => ({ vars: {} })),
      },
      undefined,
      { eventSource: 'mcp', cache: false, maxConcurrency: 1 },
    );
    return evaluation.getResults();
  }

  it('isolates credentials across overlapping evaluations, including requests from a reused client', async () => {
    const [first, second] = await Promise.all([
      runEvaluation('first', undefined, { OPENCODE_SERVER_PASSWORD: 'password:π' }, 2),
      runEvaluation(
        'second',
        {
          OPENAI_API_KEY: 'override-key',
          OPENCODE_SERVER_USERNAME: 'override-user',
          OPENCODE_SERVER_PASSWORD: 'override-password',
        },
        { OPENCODE_SERVER_USERNAME: 'file-user', OPENCODE_SERVER_PASSWORD: 'file-password' },
      ),
    ]);
    expect(first).toMatchObject([
      { success: true, response: { output: 'first' } },
      { success: true, response: { output: 'first' } },
    ]);
    expect(second).toMatchObject([{ success: true, response: { output: 'second' } }]);
    expect(http.servers).toHaveLength(2);
    const scoped = http.servers.find((s) => s.env.PROMPTFOO_OPENCODE_ENV_PROBE === 'first')!;
    expect(scoped.env.OPENAI_API_KEY).toBe('first-key');
    expect(scoped.env.OPENCODE_SERVER_PASSWORD).toBe('password:π');
    expect(scoped.env.OPENCODE_SERVER_USERNAME).toBeUndefined();
    expectAuthorization(scoped.origin, 'opencode:password:π', 10);
    const overridden = http.servers.find((s) => s.env.PROMPTFOO_OPENCODE_ENV_PROBE === 'second')!;
    expect(overridden.env.OPENAI_API_KEY).toBe('override-key');
    expect(overridden.env.OPENCODE_SERVER_USERNAME).toBe('override-user');
    expect(overridden.env.OPENCODE_SERVER_PASSWORD).toBe('override-password');
    expectAuthorization(overridden.origin, 'override-user:override-password');
    expect(process.env.OPENAI_API_KEY).toBe('host-key');
    expect(process.env.PROMPTFOO_OPENCODE_ENV_PROBE).toBe('host');
    expect(process.env.OPENCODE_SERVER_PASSWORD).toBeUndefined();
    expect(process.env.OPENCODE_SERVER_USERNAME).toBeUndefined();
  });

  it('uses Windows credential aliases and preserves an explicitly empty username', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('win32');
    const [row] = await runEvaluation(
      'alias',
      {
        opencode_server_password: 'override-password',
        OpenCode_Server_Username: '',
      },
      { OPENCODE_SERVER_PASSWORD: 'file-password', OPENCODE_SERVER_USERNAME: 'file-user' },
    );
    expect(row.success).toBe(true);
    const { origin, env } = http.servers[0];
    expect(env.OPENCODE_SERVER_PASSWORD).toBe('override-password');
    expect(env.OPENCODE_SERVER_USERNAME).toBe('');
    expectAuthorization(origin, ':override-password');
  });

  it('disables authentication if a provider clears the server password', async () => {
    const [row] = await runEvaluation(
      'empty',
      { OPENCODE_SERVER_PASSWORD: '' },
      { OPENCODE_SERVER_PASSWORD: 'file-password' },
    );
    expect(row.success).toBe(true);
    expect(http.servers[0].env.OPENCODE_SERVER_PASSWORD).toBe('');
    expectAuthorization(http.servers[0].origin, null);
  });

  it('leaves requests unauthenticated for a differently cased password on POSIX', async () => {
    vi.spyOn(os, 'platform').mockReturnValue('linux');
    const [row] = await runEvaluation('posix', { opencode_server_password: 'lowercase' });
    expect(row.success).toBe(true);
    expectAuthorization(http.servers[0].origin, null);
  });

  it.each([
    ['OPENAI_API_KEY', 'openai_api_key', undefined, undefined],
    ['OPENAI_API_KEY', 'openai_api_key', 'OPENAI_API_KEY', undefined],
    ['openai_api_key', 'OPENAI_API_KEY', 'openai_api_key', 'host-key'],
    ['OpenAI_Api_Key', 'oPeNaI_aPi_KeY', 'oPeNaI_aPi_KeY', 'host-key'],
  ] as const)(
    'passes Windows credentials through preflight, templates, and SDK spawn for %s/%s/%s/%s',
    async (fileKey, overrideKey, templateKey, hostKey) => {
      vi.spyOn(os, 'platform').mockReturnValue('win32');
      mockProcessEnv({ OPENAI_API_KEY: hostKey, ANTHROPIC_API_KEY: undefined });
      const originalLowercaseKey = process.env.openai_api_key;
      const providerPath = path.join(tempDir, 'provider.json');
      fs.writeFileSync(
        providerPath,
        JSON.stringify({
          id: 'opencode:sdk',
          config: {
            provider_id: 'openai',
            apiKey: templateKey ? `{{ env.${templateKey} }}` : undefined,
          },
          env: { [fileKey]: 'provider-file-key' },
        }),
      );
      const [row] = await evaluate('file://' + providerPath, {
        [overrideKey]: 'provider-override-key',
        PROMPTFOO_OPENCODE_ENV_PROBE: 'windows-alias',
      });
      expect(row.success).toBe(true);
      expect(row.response?.output).toBe('windows-alias');
      const credentialEntries = Object.entries(http.servers[0].env).filter(
        ([key]) => key.toUpperCase() === 'OPENAI_API_KEY',
      );
      expect(credentialEntries).toHaveLength(1);
      expect(credentialEntries[0][1]).toBe('provider-override-key');
      if (templateKey) {
        const serverConfig = JSON.parse(http.servers[0].env.OPENCODE_CONFIG_CONTENT!);
        expect(serverConfig.provider.openai.options.apiKey).toBe('provider-override-key');
      }
      expect(process.env.OPENAI_API_KEY).toBe(hostKey);
      expect(process.env.openai_api_key).toBe(originalLowercaseKey);
    },
  );

  it('restores the host environment after actual SDK startup rejects', async () => {
    http.startup.mockRejectedValue(new Error('fixture startup failure'));
    const [row] = await runEvaluation('failed');
    expect(row.success).toBe(false);
    expect(row.error).toContain('fixture startup failure');
    expect(http.servers[0].env.OPENAI_API_KEY).toBe('failed-key');
    expect(process.env.OPENAI_API_KEY).toBe('host-key');
    expect(process.env.PROMPTFOO_OPENCODE_ENV_PROBE).toBe('host');
  });
});
