import { beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import cliState from '../../../src/cliState';
import { CreateJobRequestSchema } from '../../../src/types/api/eval';
import { getProxyEnvironment, getProxyForUrl } from '../../../src/util/fetch/proxy';
import { ProviderOptionsSchema } from '../../../src/validators/providers';
import { mockProcessEnv, PROXY_ENV_KEYS } from '../utils';

beforeEach(() => {
  const keys = [...PROXY_ENV_KEYS, 'WSS_PROXY', 'wss_proxy'];
  onTestFinished(mockProcessEnv(Object.fromEntries(keys.map((key) => [key, undefined]))));
});

describe('effective proxy environment', () => {
  it('normalizes raw primitive config values to environment strings', () => {
    const env = JSON.parse('{"HTTPS_PROXY":8080,"NO_PROXY":false}');
    cliState.withEnv(env, () => {
      expect(getProxyEnvironment()).toMatchObject({ https_proxy: '8080', no_proxy: 'false' });
      expect(getProxyForUrl('https://fixture.example')).toBe('http://8080');
    });
  });

  it('keeps transport settings out of the per-provider configuration contract', () => {
    const provider = ProviderOptionsSchema.parse({
      id: 'http',
      env: { HTTP_PROXY: 'http://proxy.example:8080', OPENAI_API_KEY: 'provider-key' },
    });
    expect(provider.env).toEqual({ OPENAI_API_KEY: 'provider-key' });
  });

  it.each(['upper', 'lower'])('keeps %s proxy settings through API validation', (casing) => {
    const values = {
      HTTP_PROXY: 'http://http-proxy.example:8080',
      HTTPS_PROXY: 'http://https-proxy.example:8080',
      ALL_PROXY: 'http://fallback-proxy.example:8080',
      NO_PROXY: 'internal.example',
    };
    const env = Object.fromEntries(
      Object.entries(values).map(([key, value]) => [
        casing === 'lower' ? key.toLowerCase() : key,
        value,
      ]),
    );
    const job = CreateJobRequestSchema.parse({ providers: ['echo'], prompts: ['fixture'], env });
    cliState.withEnv(job.env, () => {
      expect(getProxyForUrl('http://external.example')).toBe(values.HTTP_PROXY);
      expect(getProxyForUrl('https://external.example')).toBe(values.HTTPS_PROXY);
      expect(getProxyForUrl('wss://external.example')).toBe(values.ALL_PROXY);
      expect(getProxyForUrl('https://internal.example')).toBe('');
    });
  });

  it.each([
    'FTP_PROXY',
    'ftp_proxy',
    'GOPHER_PROXY',
    'gopher_proxy',
    'WS_PROXY',
    'ws_proxy',
    'WSS_PROXY',
    'wss_proxy',
  ])('keeps generic %s overrides without exposing them in provider env', (name) => {
    const protocol = name.toLowerCase().replace('_proxy', '');
    onTestFinished(mockProcessEnv({ [`${protocol}_proxy`]: 'http://host-proxy.example:8080' }));
    for (const selected of ['http://selected-proxy.example:8080', '']) {
      const env = { [name]: selected, ALL_PROXY: '', NO_PROXY: '' };
      const job = CreateJobRequestSchema.parse({
        providers: ['echo'],
        prompts: ['fixture'],
        env,
      });
      expect(job.env).toEqual(env);
      expect(ProviderOptionsSchema.parse({ id: 'http', env }).env).toEqual({});
      cliState.withEnv(job.env, () => {
        expect(getProxyForUrl(`${protocol}://external.example`)).toBe(selected);
      });
    }
  });

  it('resolves suite > file > shell across uppercase and lowercase aliases', () => {
    mockProcessEnv({ https_proxy: 'http://shell.example:8080' });
    cliState.withEnvFileOverrides({ HTTPS_PROXY: 'http://file.example:8080' }, () => {
      expect(getProxyForUrl('https://example.com')).toBe('http://file.example:8080');
      cliState.withEnv({ HTTPS_PROXY: 'http://suite.example:8080' }, () => {
        expect(getProxyForUrl('https://example.com')).toBe('http://suite.example:8080');
      });
      expect(getProxyForUrl('https://example.com')).toBe('http://file.example:8080');
    });
    expect(getProxyForUrl('https://example.com')).toBe('http://shell.example:8080');
  });

  it('preserves lowercase precedence within a layer and supports explicit empty overrides', () => {
    mockProcessEnv({ HTTPS_PROXY: 'http://shell.example:8080' });
    cliState.withEnv(
      { https_proxy: 'http://lower.example', HTTPS_PROXY: 'http://upper.example' },
      () => {
        expect(getProxyForUrl('https://example.com')).toBe('http://lower.example');
      },
    );
    cliState.withEnv({ HTTPS_PROXY: '' }, () => {
      expect(getProxyForUrl('https://example.com')).toBe('');
    });
  });

  it.each(['suite', 'file', 'shell'])(
    'preserves empty lowercase aliases alongside uppercase values in the %s layer',
    (layer) => {
      const resolve = (env: Record<string, string>) => {
        const read = () => getProxyForUrl('https://example.com');
        if (layer === 'suite') {
          return cliState.withEnv(env, read);
        }
        if (layer === 'file') {
          return cliState.withEnvFileOverrides(env, read);
        }
        const restoreShell = mockProcessEnv(env);
        try {
          return read();
        } finally {
          restoreShell();
        }
      };

      // Windows shell keys are case-insensitive, so assign the lowercase override last.
      expect(resolve({ HTTPS_PROXY: 'http://proxy.example:8080', https_proxy: '' })).toBe('');
      expect(
        resolve({ HTTPS_PROXY: 'http://proxy.example:8080', NO_PROXY: '*', no_proxy: '' }),
      ).toBe('http://proxy.example:8080');
    },
  );

  it('keeps captured SDK proxy settings stable after leaving their scope', () => {
    const env = cliState.withEnvFileOverrides(
      { ALL_PROXY: 'http://file.example:8080', NO_PROXY: 'internal.example' },
      getProxyEnvironment,
    );
    cliState.withEnv({ HTTPS_PROXY: 'http://other.example:8080' }, () => {
      expect(getProxyForUrl('https://example.com', env)).toBe('http://file.example:8080');
      expect(getProxyForUrl('https://internal.example', env)).toBe('');
    });
  });

  it('isolates simultaneous invocations without modifying the host proxy', async () => {
    mockProcessEnv({ HTTPS_PROXY: 'http://shell.example:8080' });
    const values = await Promise.all(
      ['one', 'two'].map((id) =>
        cliState.withEnvFileOverrides({ HTTPS_PROXY: `http://${id}.example:8080` }, async () => {
          await Promise.resolve();
          return getProxyForUrl('https://example.com');
        }),
      ),
    );
    expect(values).toEqual(['http://one.example:8080', 'http://two.example:8080']);
    expect(getProxyForUrl('https://example.com')).toBe('http://shell.example:8080');
  });
});

describe('proxy routing compatibility', () => {
  it.each([
    ['example.com', 'https://example.com', false],
    ['example.com', 'https://other.example.com', true],
    ['.example.com', 'https://other.example.com', false],
    ['.example.com', 'https://example.com', true],
    ['*.example.com', 'https://other.example.com', false],
    ['*', 'https://other.example.com', false],
    ['example.com:443', 'https://example.com', false],
    ['example.com:80', 'https://example.com', true],
    ['localhost, EXAMPLE.COM internal.test', 'https://example.com', false],
    ['[::1]:443', 'https://[::1]', false],
    ['[::1]:80', 'https://[::1]', true],
    ['[::1]', 'https://[::1]:8443', false],
    ['::1', 'https://[::1]:8443', false],
    ['example.com:0', 'https://example.com', true],
    ['example.com:443', 'https://example.com:0', true],
  ])('resolves NO_PROXY=%s for %s', (no_proxy, url, proxied) => {
    expect(getProxyForUrl(url, { https_proxy: 'http://proxy.example', no_proxy })).toBe(
      proxied ? 'http://proxy.example' : '',
    );
  });

  it.each([
    'unknown://user:private@host.example',
    'http://user:private@bad host',
    'pac+https://proxy.example/private',
  ])('rejects unsafe routes without exposing credentials', (https_proxy) => {
    expect(
      getProxyForUrl('https://internal.example', { https_proxy, no_proxy: 'internal.example' }),
    ).toBe('');
    expect(() => getProxyForUrl('https://fixture.example', { https_proxy })).toThrow(
      /^Invalid or unsupported proxy URL\.$/,
    );
  });

  it('uses protocol settings before ALL_PROXY and supplies a missing scheme', () => {
    const env = {
      http_proxy: 'http-proxy.example:8080',
      all_proxy: 'socks://fallback.example:1080',
    };
    expect(getProxyForUrl('http://example.com', env)).toBe('http://http-proxy.example:8080');
    expect(getProxyForUrl('https://example.com', env)).toBe('socks://fallback.example:1080');
    expect(getProxyForUrl('not a url', env)).toBe('');
    expect(getProxyForUrl('file://server.example/share', env)).toBe('');
    expect(getProxyForUrl('custom://example.com', env)).toBe('');
  });

  it.each(['https_proxy', 'all_proxy'])('defaults a bare %s to a plaintext proxy', (key) => {
    expect(getProxyForUrl('https://example.com', { [key]: 'proxy.example:8080' })).toBe(
      'http://proxy.example:8080',
    );
  });
});
