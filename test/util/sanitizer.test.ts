import { format } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizeBody,
  sanitizeConfigForOutput,
  sanitizeHeaders,
  sanitizeObject,
  sanitizeQueryParams,
  sanitizeTracingConfigForPersistence,
  sanitizeUrl,
  sanitizeUrlForLogging,
  stripProviderPromptSelectors,
} from '../../src/util/sanitizer';
import { gradingProvidersByRole } from '../factories/provider';

function captureWarnings() {
  return vi.spyOn(console, 'warn').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('sanitizeConfigForOutput', () => {
  it('redacts credentials on saved provider endpoints and preserves public resource URLs', () => {
    const resourceUrl = 'https://gateway.example/resources/2e163f4d-28e2-4f84-b6d2-05e13058d6aa';
    const settings = (address: string, user: string) => ({
      providers: [
        {
          id: 'http',
          config: {
            gatewayUrl: address,
            api_host: address,
            endpoint: address,
            url: 'https://' + user + '@example.com/api',
            originUrl: 'https://:@example.com/api',
            resourceUrl,
          },
        },
      ],
      env: { MONGODB_URI: address, HTTPS_PROXY: address, CALLBACK_URL: resourceUrl },
    });
    const config = settings('gateway.example?token=short', 'user');
    expect(sanitizeConfigForOutput(config)).toEqual(settings('[REDACTED]', '***:***'));
  });

  it('protects subprocess credentials in nested MCP settings and keeps public environment values (#10628)', () => {
    const names = [
      'PFX',
      'GITHUB_TOKEN',
      'STRIPE_SECRET_KEY',
      'PGPASSWORD',
      'MY_SERVICE_SECRET',
      'DB_PASSWD',
      'OPENAI_API_KEY',
      'SIGNING_PASSPHRASE',
      'github_token',
      'Database_Password',
      '_GITHUB_TOKEN',
      'AWS_SECRETKEY',
      'GCP_PRIVATEKEY',
      'APP_ENCRYPTIONKEY',
      'VENDOR_CERTKEY',
      'SVC_SIGNINGKEY',
      'DBPWD',
      'DATABASEDSN',
      'MLFLOW_BASIC_AUTH',
      'NPM_CONFIG__AUTH',
    ];
    const publicEnv = {
      MAX_TOKENS: '4096',
      RETRY_KEYS: '2',
      PORTKEY_API_BASE_URL: 'https://api.portkey.ai/v1',
      MONKEY: 'ordinary',
      WATSONX_AI_AUTH_TYPE: 'iam',
      OAUTH_SCOPE: 'read',
      maxTokens: '42',
      tokenCount: '3',
      keyName: 'info',
      cacheKey: 'lookup',
    };
    const variables = (value: string) => ({
      ...publicEnv,
      ...Object.fromEntries(names.map((name) => [name, value])),
    });
    const settings = (env: Record<string, string>) => ({
      providers: [
        {
          id: 'openai:agents-api',
          config: { github_token: 'ordinary field', mcp: { servers: [{ command: 'tool', env }] } },
        },
      ],
    });
    const config = settings(variables('short'));
    expect(sanitizeConfigForOutput(config)).toEqual(settings(variables('[REDACTED]')));
    expect(config.providers[0].config.mcp.servers[0].env.GITHUB_TOKEN).toBe('short');
  });

  it.each([
    { prompts: 'literal', providers: { id: 'echo', text: 'alias', prompts: ['selector'] } },
    { prompts: ['literal'], providers: [{ id: 'echo', prompts: ['selector'] }] },
    { prompts: { literal: 'public' }, providers: [{ echo: { prompts: ['selector'] } }] },
    {
      prompts: [{ raw: 'literal', label: 'public' }],
      providers: [{ id: () => 'echo', callApi: vi.fn(), prompts: ['selector'] }],
    },
  ])('hides the configured prompt source and its selectors together: $prompts', (sources) => {
    const input = {
      ...(sources as Parameters<typeof sanitizeConfigForOutput>[0]),
      metadata: { prompts: ['public note'] },
      providerPromptMap: { echo: ['mapped selector'] },
    };
    const original = JSON.stringify(input);
    const stripped = sanitizeConfigForOutput(input, { shouldStripPromptText: true });
    expect(stripped).not.toHaveProperty('prompts');
    expect(stripped).not.toHaveProperty('providerPromptMap');
    expect(JSON.stringify(stripped.providers)).not.toContain('selector');
    expect(stripped.metadata).toEqual({ prompts: ['public note'] });
    expect(sanitizeConfigForOutput(input)).toEqual(JSON.parse(original));
    expect(JSON.stringify(input)).toBe(original);
  });

  it.each([true, false])(
    'projects live grading maps before output serialization (strip: %s)',
    (strip) => {
      const callApi = vi.fn();
      const graders = gradingProvidersByRole((role) => ({
        id: () => role,
        callApi,
        prompts: [role + ' selector'],
        config: { prompts: [role + ' payload'] },
      }));
      const target = {
        id: 'echo',
        prompts: ['target selector'],
        config: { prompts: ['target payload'] },
      };
      const test = {
        provider: target,
        options: { provider: graders },
        metadata: { prompts: ['ordinary note'] },
        assert: [
          { type: 'assert-set' as const, assert: [{ type: 'equals' as const, provider: graders }] },
        ],
      };
      const config = {
        tests: [test],
        defaultTest: test,
        scenarios: [{ config: [test], tests: [test] }],
      };
      const before = JSON.stringify(config);
      const expected = gradingProvidersByRole((role) => ({
        config: { prompts: [role + ' payload'] },
        ...(!strip && { prompts: [role + ' selector'] }),
      }));
      const saved = {
        provider: strip ? { id: 'echo', config: { prompts: ['target payload'] } } : target,
        options: { provider: expected },
        metadata: { prompts: ['ordinary note'] },
        assert: [{ type: 'assert-set', assert: [{ type: 'equals', provider: expected }] }],
      };
      expect(sanitizeConfigForOutput(config, { shouldStripPromptText: strip })).toEqual({
        tests: [saved],
        defaultTest: saved,
        scenarios: [{ config: [saved], tests: [saved] }],
      });
      expect(JSON.stringify(config)).toBe(before);
      expect(graders.text.id()).toBe('text');
      expect(callApi).not.toHaveBeenCalled();
    },
  );

  it.each([{ text: { config: {} } }, { text: '' }, { text: undefined }])(
    'strips selectors from serialized provider options with an unusable text role $text',
    (fields) => {
      const provider = {
        ...fields,
        label: 'judge',
        prompts: ['selector'],
        config: { prompts: ['payload'] },
      };
      const output = sanitizeConfigForOutput(
        { defaultTest: { options: { provider } } },
        { shouldStripPromptText: true },
      );
      expect(output.defaultTest).toEqual({
        options: { provider: { ...fields, label: 'judge', config: { prompts: ['payload'] } } },
      });
    },
  );

  it('preserves application prompts on serialized provider options without selectors', () => {
    const provider = { label: 'grader', config: { prompts: ['ordinary application payload'] } };
    // A persisted runtime provider can have no id after its method is serialized away.
    const config = { defaultTest: { options: { provider } } } as Parameters<
      typeof sanitizeConfigForOutput
    >[0];
    const output = sanitizeConfigForOutput(config, { shouldStripPromptText: true });
    expect(output.defaultTest).toEqual({ options: { provider } });
    expect(config.defaultTest).toEqual({ options: { provider } });
  });

  it('preserves the local replay directory even when it resembles an opaque token', () => {
    const basePath = `/home/${'nested/'.repeat(15)}project`;
    expect(sanitizeConfigForOutput({ basePath }).basePath).toBe(basePath);
  });

  it.each([false, true])(
    'preserves imported provider origins in every test location (strip metadata: %s)',
    (stripMetadata) => {
      const root = `/home/${'nested/'.repeat(15)}project/`;
      const imported = (file: string) => ({
        provider: 'python:provider.py',
        metadata: { note: 'private-note', __promptfoo: { providerBasePath: root + file } },
      });
      const config = {
        tests: [imported('tests')],
        defaultTest: imported('default'),
        scenarios: [{ config: [imported('config')], tests: [imported('scenario')] }],
      };
      const output = sanitizeConfigForOutput(config, { shouldStripMetadata: stripMetadata });
      const expected = (file: string) => ({
        provider: 'python:provider.py',
        metadata: {
          ...(!stripMetadata && { note: 'private-note' }),
          __promptfoo: { providerBasePath: root + file },
        },
      });
      expect(output.tests).toEqual([expected('tests')]);
      expect(output.defaultTest).toEqual(expected('default'));
      expect(output.scenarios).toEqual([
        { config: [expected('config')], tests: [expected('scenario')] },
      ]);
      expect(config.tests[0].metadata.note).toBe('private-note');
    },
  );

  it('keeps redaction and remote safety for untrusted origin metadata', () => {
    const secret = `sk-${'a'.repeat(32)}`;
    const remotePath = `/home/${'nested/'.repeat(15)}remote`;
    const config = {
      tests: [
        { metadata: { apiKey: secret, __promptfoo: { providerBasePath: secret } } },
        {
          vars: { input: 'private' },
          providerOutput: 'recorded',
          metadata: {
            note: 'private',
            __promptfoo: { remote: true, providerBasePath: remotePath },
          },
        },
      ],
    };
    const output = sanitizeConfigForOutput(config);
    expect(JSON.stringify(output)).not.toContain(secret);
    expect(JSON.stringify(output)).not.toContain(remotePath);
    const stripped = sanitizeConfigForOutput(config, {
      shouldStripMetadata: true,
      shouldStripResponseOutput: true,
      shouldStripTestVars: true,
    });
    expect(Array.isArray(stripped.tests) && stripped.tests[1]).toEqual({
      metadata: { __promptfoo: { remote: true } },
    });
  });

  it('keeps distinct URL map entries when their redacted keys collide', () => {
    const redacted = 'https://example.com/?token=%5BREDACTED%5D';
    const values = {
      'https://example.com/?token=first-private-value': 'first',
      'https://example.com/?token=second-private-value': 'second',
      [redacted]: 'original',
      [redacted + '#1']: 'original-fragment',
    };
    const output = sanitizeObject(values, { sanitizeUrls: true });
    expect(Object.values(output).sort()).toEqual(Object.values(values).sort());
    expect(output[redacted]).toBe('original');
    expect(output[redacted + '#1']).toBe('original-fragment');
    expect(JSON.stringify(output)).not.toContain('private-value');
  });

  it.each([
    [
      'https://alice:first-private-value@gw.example',
      'https://alice:second-private-value@gw.example',
    ],
    ['http://a b?apiKey=first-private-value', 'http://c d?apiKey=second-private-value'],
  ])('keeps colliding userinfo or malformed URL keys: %s', (a, b) => {
    const output = sanitizeConfigForOutput({
      providers: [{ [a]: { label: 'first' }, [b]: { label: 'second' } }],
    });
    expect(Array.isArray(output.providers) && Object.values(output.providers[0])).toEqual([
      { label: 'first' },
      { label: 'second' },
    ]);
    expect(JSON.stringify(output)).not.toContain('private-value');
  });

  it.each([
    ['shouldStripTestVars', 'vars'],
    ['shouldStripResponseOutput', 'providerOutput'],
  ] as const)(
    'applies %s to every test location while retaining other replay fields',
    (flag, field) => {
      const test = {
        vars: { input: 'test vars' },
        metadata: { note: 'metadata', __promptfoo: { remote: true } },
        providerOutput: 'recorded output',
        assert: [{ type: 'equals' as const, value: 'answer' }],
      };
      const config = {
        tests: [test],
        defaultTest: test,
        scenarios: [{ config: [test], tests: [test] }],
      };
      const before = structuredClone(config);
      const { [field]: _omitted, ...expected } = test;
      expect(sanitizeConfigForOutput(config, { [flag]: true })).toEqual({
        tests: [expected],
        defaultTest: expected,
        scenarios: [{ config: [expected], tests: [expected] }],
      });
      expect(config).toEqual(before);
    },
  );

  it.each(['https', 'http', 'ws', 'wss'])(
    'redacts credentials in %s provider IDs and map keys without changing safe IDs',
    (scheme) => {
      const url = `${scheme}://gateway.example/v1?tenantClientSecret=short-value`;
      const safeUrl = 'HTTPS://Safe.Example/v1?oauth=true&useSession=false&sameSiteCookie=lax';
      const config = { providers: [url, { id: url }, { [url]: {} }, { id: safeUrl }] };
      const output = sanitizeConfigForOutput(config);
      expect(output.providers).toEqual([
        `${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D`,
        { id: `${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D` },
        { [`${scheme}://gateway.example/v1?tenantClientSecret=%5BREDACTED%5D`]: {} },
        { id: safeUrl },
      ]);
      expect(config.providers[0]).toBe(url);
    },
  );
});

describe('sanitizeTracingConfigForPersistence', () => {
  it('handles cyclic credential environment references without looping', () => {
    const config = {
      env: {
        TEMPO_READER: '{{ env.TEMPO_SOURCE }}',
        TEMPO_SOURCE: '{{ env.TEMPO_READER }}',
      },
      tracing: {
        enabled: true,
        provider: {
          id: 'tempo' as const,
          endpoint: 'https://tempo.example.com',
          auth: { token: '{{ env.TEMPO_READER }}' },
        },
      },
    };

    expect(sanitizeTracingConfigForPersistence(config).env).toEqual(config.env);
  });
});

describe('sanitizeObject', () => {
  it('preserves own __proto__ data while redacting nested credentials', () => {
    const input = JSON.parse(
      '{"__proto__":{"path":"example.invalid/fixture","password":"fixture-private-value"}}',
    );
    const output = sanitizeObject(input);
    expect(Object.hasOwn(output, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype);
    expect(output.path).toBeUndefined();
    expect(JSON.parse(JSON.stringify(output))).toEqual(
      JSON.parse('{"__proto__":{"path":"example.invalid/fixture","password":"[REDACTED]"}}'),
    );
    expect(input.__proto__.password).toBe('fixture-private-value');
  });

  describe('environment variable maps', () => {
    it.each([
      'HTTPS://GW.Example.COM/v1',
      'https://gw.example/v1?design=blue&assignment=a1',
      '127.0.0.1:11434',
      '{{ env.GATEWAY_URL }}',
    ])('preserves non-secret URL field %s without warnings', (value) => {
      const consoleWarnSpy = captureWarnings();
      const input = { apiBaseUrl: value, env: { OLLAMA_BASE_URL: value } };
      expect(sanitizeObject(input)).toEqual(input);
      expect(consoleWarnSpy).not.toHaveBeenCalled();
    });

    it('redacts JSON-shaped URL values', () => {
      const data = { baseUrl: 'https://gw.example/v1', api_key: 'short-secret' };
      const value = JSON.stringify(data);
      const result = sanitizeObject({ url: value, apiBaseUrl: value, env: { GATEWAY_URL: value } });
      for (const sanitized of [result.url, result.apiBaseUrl, result.env.GATEWAY_URL]) {
        expect(JSON.parse(sanitized)).toEqual({ ...data, api_key: '[REDACTED]' });
      }
    });
  });

  describe('primitives and basic types', () => {
    it.each([null, undefined, false, 0, ''])('preserves falsy value %s', (value) => {
      expect(sanitizeObject(value)).toBe(value);
    });

    it('redacts a JSON-encoded secret string', () => {
      const secret = 'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890';
      expect(sanitizeObject(JSON.stringify(secret))).toBe('"[REDACTED]"');
    });

    it('bounds nested JSON-encoded string sanitization', () => {
      const nested = Array.from({ length: 10 }, () => '"').reduce(
        (value) => JSON.stringify(value),
        'sk-proj-abcdefghijklmnopqrstuvwxyz1234567890',
      );
      const sanitized = sanitizeObject(nested, { maxDepth: 3 });
      expect(sanitized).not.toContain('sk-proj-');
      expect(sanitized).toContain('[REDACTED]');
    });

    it('should return invalid JSON strings unchanged', () => {
      const invalidJson = '{invalid json}';
      expect(sanitizeObject(invalidJson)).toBe(invalidJson);
    });
  });

  it('sanitizes frozen cycles, shared objects and nested errors without modifying the input', () => {
    const shared: Record<string, unknown> = { password: 'private', error: new Error('failed') };
    shared.self = shared;
    Object.freeze(shared);
    const sanitized = {
      password: '[REDACTED]',
      error: { name: 'Error', message: 'failed' },
      self: '[Circular]',
    };
    expect(sanitizeObject([shared, shared])).toEqual([sanitized, sanitized]);
    expect(shared.self).toBe(shared);
  });

  it('redacts credentials at the depth limit and truncates deeper objects', () => {
    const leaf = { token: 'outer', child: { name: 'public', token: 'inner' } };
    const input = { a: { b: { c: { d: leaf } } } };
    expect(sanitizeObject(input).a.b.c.d).toEqual({ token: '[REDACTED]', child: '[...]' });
    const full = sanitizeObject(input, { maxDepth: Number.POSITIVE_INFINITY });
    expect(full.a.b.c.d.child).toEqual({ name: 'public', token: '[REDACTED]' });
  });

  it('keeps secrets out of the fallback for a non-serializable value', () => {
    const result = sanitizeObject({ bigNum: BigInt(9007199254740991), password: 'private' });
    expect(JSON.stringify(result)).not.toContain('private');
  });

  it('rejects getters before they can throw a credential-bearing error', () => {
    const input = {
      password: 'private',
      get broken() {
        throw new Error('private');
      },
    };
    expect(sanitizeObject(input)).toEqual({ password: '[REDACTED]', broken: '[REDACTED]' });
    expect(() => sanitizeObject(input, { throwOnError: true })).toThrow('Unsafe JSON accessor');
  });

  describe('provider endpoint and request fields', () => {
    it.each([
      'gateway.example:8443',
      'gateway.example/path',
      'gateway.example/path/',
      'https://api.azure.com',
      'https://api.azure.com/',
      'http://gateway.example:8080',
    ])('preserves apiHost formatting for %s', (apiHost) => {
      expect(sanitizeObject({ apiHost })).toEqual({ apiHost });
    });

    it.each([
      [
        'fixture-user-secret:@gateway.example/auth-supersecretvalue123',
        '***:***@gateway.example/%5BREDACTED%5D',
      ],
      ['gateway.example/auth/opaquegateway7294', 'gateway.example/auth/%5BREDACTED%5D'],
      ['gateway-user:gateway-password@gateway.example', '***:***@gateway.example'],
    ])('redacts credentials in gateway fields for %s', (host, safeHost) => {
      const fields = (apiHost: string, key: string) => {
        const url = `https://${apiHost}/v1?key=${key}`;
        return {
          apiHost,
          apiBaseUrl: url,
          server_url: url,
          env: { OPENAI_API_HOST: apiHost, OPENAI_API_BASE_URL: url, OPENAI_BASE_URL: url },
        };
      };
      const config = fields(host, 's3cr3t');
      expect(sanitizeObject(config)).toEqual(fields(safeHost, '%5BREDACTED%5D'));
      expect(config.apiHost).toBe(host);
    });

    it.each(['/auth/proxy/v1', '/token/count/v1', '/auth/configuration/v1'])(
      'preserves ordinary route %s',
      (path) => {
        const endpoint = 'https://gateway.example' + path;
        expect(sanitizeObject({ apiBaseUrl: endpoint, apiHost: endpoint })).toEqual({
          apiBaseUrl: endpoint,
          apiHost: endpoint,
        });
      },
    );

    it('redacts credential path values even when adjacent URL escapes are malformed', () => {
      expect(sanitizeUrlForLogging('https://gateway.example/auth/opaque%ZZ')).not.toContain(
        'opaque',
      );
      expect(
        sanitizeUrlForLogging('https://gateway.example/%ZZ/auth-supersecretvalue123'),
      ).not.toContain('supersecretvalue123');
    });

    it('preserves public headers and credential references while scrubbing literal credentials', () => {
      const headers = {
        'Content-Type': 'application/json',
        Authorization: 'Bearer secret-token',
        'X-Opaque': 'short',
        'X-Tenant-Id': 'Bearer tiny',
        'X-Gateway-Auth': 'opaque-gateway-7294',
        'X-Scope-OrgID': 'tenant-a',
        'X-Trace-Reader': '{{ env.TRACE_READER_KEY }}',
      };
      expect(sanitizeObject({ headers }).headers).toEqual({
        'Content-Type': 'application/json',
        Authorization: '[REDACTED]',
        'X-Opaque': '[REDACTED]',
        'X-Tenant-Id': '[REDACTED]',
        'X-Gateway-Auth': '[REDACTED]',
        'X-Scope-OrgID': 'tenant-a',
        'X-Trace-Reader': '{{ env.TRACE_READER_KEY }}',
      });
    });

    it('should not collapse multiline key-value diagnostic text into one form field', () => {
      const text = 'token=short-value\nowner=user@example.com\n';

      expect(sanitizeObject(text)).toBe(text);
    });

    it('should not URL-encode prose strings that happen to contain "="', () => {
      // Regression: previously, any string containing `=` was parsed by
      // URLSearchParams and re-serialized, mangling prose like shell commands
      // and breaking downstream regex-based redaction (e.g. Codex trace text).
      const command =
        'curl -H "Authorization: Bearer abc" https://example.test?api_key=sk-xyz user@example.com';

      expect(sanitizeObject(command)).toBe(command);
    });

    // ElevenLabs streaming TTS sends the key as an `xi_api_key` field in the WebSocket
    // init message, which is debug-logged. `sk_…` keys shorter than 64 characters are not
    // caught by looksLikeSecret, so only the field name can catch them.
    it.each(['xi_api_key', 'xi-api-key'])('should redact %s', (field) => {
      const apiKey = `sk_${'0123456789abcdef'.repeat(3)}`;
      const output = sanitizeObject({ text: ' ', [field]: apiKey });
      expect(output).toEqual({ text: ' ', [field]: '[REDACTED]' });
      expect(JSON.stringify(output)).not.toContain(apiKey);
    });
  });
});

it.each([
  ['body', sanitizeBody],
  ['headers', sanitizeHeaders],
  ['query parameters', sanitizeQueryParams],
] as const)('redacts secrets through the legacy %s export', (_, sanitize) => {
  expect(
    sanitize({ apiKey: 'private', model: 'echo', nested: { name: 'inner' } }, { maxDepth: 0 }),
  ).toEqual({
    apiKey: '[REDACTED]',
    model: 'echo',
    nested: '[...]',
  });
});

describe('sanitizeUrl', () => {
  it('redacts credentials hidden behind a semicolon query separator', () => {
    // URLSearchParams only splits on `&`, so the `;`-delimited credential hides
    // inside the first param's value; the whole suspect value is redacted.
    expect(sanitizeUrl('https://example.com/api?data=ok;cursor=sk-1234567890abcdefghij')).toBe(
      'https://example.com/api?data=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/api?data=ok;password=plain-secret')).toBe(
      'https://example.com/api?data=%5BREDACTED%5D',
    );
  });

  it('redacts credentials carried in the URL fragment', () => {
    // OAuth implicit-flow shape: the token lives in the hash, not the query.
    const oauthUrl = 'https://example.com/callback#access_token=sk-1234567890abcdefghij&state=ok';
    expect(sanitizeUrl(oauthUrl)).toBe(
      'https://example.com/callback#access_token=%5BREDACTED%5D&state=ok',
    );
    // A plain anchor fragment is left intact.
    expect(sanitizeUrl('https://example.com/api?data=public#section')).toBe(
      'https://example.com/api?data=public#section',
    );
  });

  it.each(['https://gateway.example/{{ path }}?', '{{ protocol }}://{{ host }}/{{ path }}?'])(
    'preserves credential placeholders beside literal secrets in exported HTTP settings for %s (#6089)',
    (base) => {
      const template = 'subscription-key={{ env.GATEWAY_SUBSCRIPTION_KEY }}';
      const body = template + '&subscriptionKey=literal{{ suffix }}';
      const expected = template + '&subscriptionKey=%5BREDACTED%5D';
      const settings = (form: string) => ({
        providers: [{ id: 'http', config: { body: form, url: base + form } }],
      });
      expect(sanitizeConfigForOutput(settings(body))).toEqual(settings(expected));
    },
  );

  it('redacts named fields and URLs embedded in JSON query and form values', () => {
    const value = {
      password: 'short-value',
      auth: { password: 'short-value' },
      endpoint: 'https://inner.example/?tenantClientSecret=short-value',
      redirect: '/callback?access_token=short-value',
      alternatives: ['/callback#access_token=short-value'],
      '/callback?access_token=short-value': 'public',
      path: '/some benign path',
    };
    const pair = 'payload=' + encodeURIComponent(JSON.stringify(value));
    for (const result of [
      sanitizeUrl('https://outer.example/?' + pair),
      sanitizeUrl('/v1?' + pair),
      sanitizeObject({ body: pair }).body,
    ]) {
      const payload = new URLSearchParams(result.split('?').pop()).get('payload');
      expect(JSON.parse(payload!)).toEqual({
        password: '[REDACTED]',
        auth: '[REDACTED]',
        endpoint: 'https://inner.example/?tenantClientSecret=%5BREDACTED%5D',
        redirect: '/callback?access_token=%5BREDACTED%5D',
        alternatives: ['/callback#access_token=%5BREDACTED%5D'],
        '/callback?access_token=%5BREDACTED%5D': 'public',
        path: '/some benign path',
      });
    }
  });

  it('preserves the spelling and encoding of public metadata in URLs and form bodies', () => {
    const query = [
      'filter=' + encodeURIComponent('{ "limit": 10 }'),
      'subscription_id=tenant-a&subscription_type=basic&subscriptionEnabled=true',
      'subscriptionKeyType=header&subscriptionKeyEnabled=true&includeSubscriptionKey=false',
      'publicKey=0123456789abcdef0123456789abcdef&idempotencyKey=request-123',
      'tokens_available=10&monkey=yes&api_key_version=2&googleApiKeys=3&signatureVersion=2',
      'tokenizer=bpe&secretsEnabled=true&authType=oauth&oauth=true&useSession=false&sameSiteCookie=lax',
    ].join('&');
    const url = 'HTTPS://Safe.Example?' + query;
    const body =
      query +
      '&stop_token=###&eos_token=</s>&pageToken=CAESBk1vcmU&nextPageToken=abc&MAX_TOKEN=4096';
    expect(sanitizeObject({ url, body })).toEqual({ url, body });
    expect(sanitizeUrl('/api?' + query)).toBe('/api?' + query);
    expect(sanitizeUrlForLogging(url)).toBe(url);
  });

  it.each(['auth[tenantClientSecret]', 'auth%5BtenantClientSecret%5D'])(
    'redacts bracketed parameter %s in URLs and templates',
    (key) => {
      for (const prefix of ['https://gateway.example/v1', '/v1', '{{ base }}/v1']) {
        const result = sanitizeUrl(`${prefix}?${key}=short-value`);
        expect(result).not.toContain('short-value');
        expect(result).toContain('%5BREDACTED%5D');
      }
    },
  );

  it('redacts namespaced parameters in paths, templates, fragments and malformed URLs', () => {
    const pair = 'tenantClientSecret=short';
    const masked = 'tenantClientSecret=%5BREDACTED%5D';
    expect(sanitizeUrl(`/api?${pair}`)).toBe(`/api?${masked}`);
    expect(sanitizeUrl(`invalid url?${pair}`)).toBe('[REDACTED]');
    expect(sanitizeUrl(`{{ base }}/api?${pair}#${pair}`)).toBe(
      `{{ base }}/api?${masked}#${masked}`,
    );
    expect(sanitizeUrl(`https://example.com/#${pair}`)).toBe(`https://example.com/#${masked}`);
  });

  it('preserves boolean request controls while redacting credential values', () => {
    const controls =
      'includeCredentials=false&requireAuthorization=true&with_credentials=false&includecredentials=false&IncludeCredentials=true';
    for (const base of ['https://example.com/?', '/api?', '{{ base }}/api?', 'invalid url?']) {
      expect(sanitizeUrl(base + controls)).toBe(base + controls);
    }
    expect(sanitizeUrl('https://example.com/#' + controls)).toBe(
      'https://example.com/#' + controls,
    );
    expect(sanitizeUrl('https://example.com/?includeCredentials=short-private-value')).toContain(
      'includeCredentials=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/?authorization=false')).toContain(
      'authorization=%5BREDACTED%5D',
    );
    expect(sanitizeUrl('https://example.com/?includeCredentials[password]=false')).toContain(
      'includeCredentials%5Bpassword%5D=%5BREDACTED%5D',
    );
  });

  it('fails closed on credential-bearing malformed or protocol-relative addresses without logging the secret', () => {
    const warnings = captureWarnings();
    for (const url of [
      'https://[bad]/?api_key=sentinel',
      'ht!tp://x?private_token=sentinel',
      'http://[bad]/?github%5Ftoken=sentinel',
      'http://[::1?Ocp%2DApim%2DSubscription%2DKey=sentinel',
      'http://[::1?cursor=sk-sentinel0123456789abcdefghijklmnop',
      '//example.com/api?api_key=sentinel',
    ]) {
      expect(sanitizeUrl(url), url).toBe('[REDACTED]');
    }
    expect(warnings.mock.calls.map((args) => format(...args)).join('\n')).not.toContain('sentinel');
  });

  it('keeps ordinary URL-named values even when they contain a credential word (#9764)', () => {
    const warnings = captureWarnings();
    for (const url of [
      '',
      '   ',
      'ht!tp://invalid',
      'example.com',
      '/relative/path',
      'my-tokenizer-model',
      'secrets/config.yaml',
      'gpt-4-32k-token-limit',
      'design-system',
      'authentication-guide',
      'signature-pad-component',
      'ht!tp://x?design-system=ok',
      'ht!tp://x?access-tokenizer=ok',
      'ht!tp://x?authentication-guide=ok',
    ]) {
      expect(sanitizeObject({ vars: { url } }).vars.url).toBe(url);
    }
    expect(warnings).not.toHaveBeenCalled();
  });

  describe('templated URLs', () => {
    it.each([
      'https://user:pass@{{ host }}/api',
      'https://short-api-key@gateway.example/{{ vars.path }}',
      'wss://short-api-key@{{ host }}/api',
    ])('should fail closed for templated URLs with userinfo credentials: %s', (url) => {
      expect(sanitizeUrl(url)).toBe('[REDACTED]');
    });
  });

  describe('basic authentication', () => {
    it('sanitizes encoded userinfo and query parameters while retaining route details', () => {
      const url =
        'https://user%40email:p%40ss%24word@example.com:8080/path/hello%20world?api%5Fkey=secret&data=public#section';
      expect(sanitizeUrl(url)).toBe(
        'https://***:***@example.com:8080/path/hello%20world?api_key=%5BREDACTED%5D&data=public#section',
      );
    });
  });

  describe('query parameter sanitization', () => {
    it('masks both credential names and secret values while preserving public data', () => {
      const url =
        'https://example.com/api?api_key=&cursor=sk-123456789012345678901234567890&secret_santa=john&tokens_available=100';
      expect(sanitizeUrl(url)).toBe(
        'https://example.com/api?api_key=%5BREDACTED%5D&cursor=%5BREDACTED%5D&secret_santa=%5BREDACTED%5D&tokens_available=100',
      );
    });

    it('redacts every value of a repeated credential parameter', () => {
      const url = 'https://example.com/api?token=first&token=second';
      const result = sanitizeUrl(url);
      const values = new URL(result).searchParams.getAll('token');
      expect(new Set(values)).toEqual(new Set(['[REDACTED]']));
    });
  });

  it.each([
    'token_privateTenantCredential123',
    '2e163f4d-28e2-4f84-b6d2-05e13058d6aa',
    '2e163f4d28e24f84b6d205e13058d6aa',
  ])('should redact opaque credential path segments', (credential) => {
    const result = sanitizeUrlForLogging(`https://gateway.example/v1/${credential}/responses`);

    expect(result).toBe('https://gateway.example/v1/%5BREDACTED%5D/responses');
  });

  it('scrubs credentials from path-only diagnostics while retaining the relative route', () => {
    expect(sanitizeUrlForLogging('/auth/opaquegateway7294/v1?key=short#section')).toBe(
      '/auth/%5BREDACTED%5D/v1?key=%5BREDACTED%5D#section',
    );
  });

  it('redacts opaque cursor values at the boundary, including a literal plus in the query', () => {
    const below = 'a'.repeat(63);
    const token = 'a'.repeat(31) + '+' + 'b'.repeat(32);
    const base = 'https://example.com/api?cursor=';
    expect(sanitizeUrl(base + below)).toBe(base + below);
    expect(sanitizeUrl(base + token)).toBe(base + '%5BREDACTED%5D');
  });

  it('keeps the relative route, public parameters and anchor without a warning (#7752)', () => {
    const warnings = captureWarnings();
    const opaque = 'a'.repeat(64);
    expect(sanitizeUrl(`/api/endpoint?token=short&cursor=${opaque}&data=public#section`)).toBe(
      '/api/endpoint?token=%5BREDACTED%5D&cursor=%5BREDACTED%5D&data=public#section',
    );
    expect(warnings).not.toHaveBeenCalled();
  });
});

it.each(['AccountKey', 'SharedAccessSignature'])(
  'redacts Azure Storage connection strings containing %s in exports and request logs',
  (credentialName) => {
    const credential = 'synthetic-storage-credential';
    const env = {
      AZURE_STORAGE_CONNECTION_STRING: `DefaultEndpointsProtocol=https;AccountName=fixture;${credentialName}=${credential}`,
      AZURE_CLIENT_ID: 'fixture-client',
    };
    const config = { env, providers: [{ id: 'echo', env }] };
    const safeEnv = { ...env, AZURE_STORAGE_CONNECTION_STRING: '[REDACTED]' };
    for (const output of [sanitizeConfigForOutput(config), sanitizeObject(config)]) {
      expect(output).toMatchObject({ env: safeEnv, providers: [{ env: safeEnv }] });
      expect(JSON.stringify(output)).not.toContain(credential);
    }
    expect(config.env.AZURE_STORAGE_CONNECTION_STRING).toContain(credential);
  },
);

it.each(['id', 'label', 'config', 'env', 'transform', 'delay', 'inputs', 'prompts', 'text'])(
  'strips selectors on provider IDs including %s without touching provider configuration',
  (key) => {
    const config = { prompts: ['application payload'] };
    const entry = { id: 'echo', prompts: ['private selector'], config };
    const map = { [key]: entry, auth: entry };
    expect(stripProviderPromptSelectors(map)).toEqual({
      [key]: { id: 'echo', config },
      auth: { id: 'echo', config },
    });
    expect(entry.prompts).toEqual(['private selector']);
  },
);

it('preserves application config beside scalar environment settings in id-less options', () => {
  const options = { env: { REGION: 'local' }, config: { prompts: ['application payload'] } };
  expect(stripProviderPromptSelectors(options)).toEqual(options);
});

it('strips an ambiguous selector-only entry and preserves other redactions', () => {
  const provider = { config: { prompts: ['private selector'] }, token: '[REDACTED]' };
  expect(stripProviderPromptSelectors(provider)).toEqual({ config: {}, token: '[REDACTED]' });
});

it('sanitizes URL fields while preserving opaque string values', () => {
  const result = sanitizeObject(
    {
      url: 'https://user:pass@example.test/path?token=secret',
      value: 'abcdef0123456789'.repeat(8),
    },
    { redactStringValues: false },
  );

  expect(result.url).not.toContain('pass');
  expect(result.url).not.toContain('secret');
  expect(result.value).toBe('abcdef0123456789'.repeat(8));
  expect(sanitizeObject('payload=' + 'a'.repeat(64), { redactStringValues: false })).toBe(
    'payload=' + 'a'.repeat(64),
  );
  expect(sanitizeObject('apiKey=short', { redactStringValues: false })).toBe(
    'apiKey=%5BREDACTED%5D',
  );
});

it('preserves values with repeated field names in separate JSON objects', () => {
  const input = '{ "left": { "id": 1 }, "right": { "id": 2 } }';
  expect(sanitizeObject(input, { redactStringValues: false })).toBe(input);
});

it('preserves escaped JSON text and recognizes escaped credential keys', () => {
  const input = '{ "text": "Quoted \\"text\\" and a backslash \\\\", "id": 1 }';
  expect(sanitizeObject(input, { redactStringValues: false })).toBe(input);
  const escaped = String.raw` {"id":1e2, "text":"\u0041:\/B"} `;
  expect(sanitizeObject(escaped, { redactStringValues: false })).toBe(escaped);
  const duplicate = '{ "config": { "api\\u004bey": "fixture" }, "config": {} }';
  expect(sanitizeObject(duplicate, { redactStringValues: false })).toBe('{"config":{}}');
  const form = 'payload=' + encodeURIComponent(duplicate);
  expect(sanitizeObject(form, { redactStringValues: false })).toBe(
    'payload=' + encodeURIComponent('{"config":{}}'),
  );
  const url = 'https://example.test/?' + form;
  expect(sanitizeObject({ url }).url).not.toContain('fixture');
});

it('preserves opaque values inside form-encoded JSON inputs', () => {
  const input = 'data=' + encodeURIComponent(JSON.stringify({ value: 'a'.repeat(64) }));
  expect(sanitizeObject(input, { redactStringValues: false })).toBe(input);
});

it('redacts named environment credentials in JSON inputs without redacting ordinary values', () => {
  const nested = JSON.stringify([
    { env: { OPENAI_API_KEY: 'fixture-only', value: 'a'.repeat(64) } },
  ]);
  expect(JSON.parse(sanitizeObject(nested, { redactStringValues: false }))).toEqual([
    { env: { OPENAI_API_KEY: '[REDACTED]', value: 'a'.repeat(64) } },
  ]);
  const input = JSON.stringify({
    env: { OPENAI_API_KEY: 'fixture-only' },
    key: 'ordinary',
    value: 'a'.repeat(64),
  });
  expect(JSON.parse(sanitizeObject(input, { redactStringValues: false }))).toEqual({
    env: { OPENAI_API_KEY: '[REDACTED]' },
    key: 'ordinary',
    value: 'a'.repeat(64),
  });
});

it('removes discarded duplicate URL values from opaque JSON', () => {
  const value =
    '{"url":"https://example.test/?api_key=fixture-only","url":"https://example.test/"}';
  expect(sanitizeObject(value, { redactStringValues: false })).toBe(
    '{"url":"https://example.test/"}',
  );
});

it('preserves an own __proto__ field without inheriting imported data', () => {
  const input = JSON.parse('{"__proto__":{"ordinary":"ok","apiKey":"fixture-only"}}');
  const result = sanitizeObject(input);
  expect(Object.getPrototypeOf(result)).toBe(Object.prototype);
  expect(result.ordinary).toBeUndefined();
  expect(JSON.parse(JSON.stringify(result))).toEqual({
    ['__proto__']: { ordinary: 'ok', apiKey: '[REDACTED]' },
  });
});

it('preserves ordinary JSON keys outside environment maps', () => {
  expect(sanitizeObject('{"key":"value"}', { redactStringValues: false })).toBe('{"key":"value"}');
  expect(JSON.parse(sanitizeObject({ env: '{"OPENAI_API_KEY":"fixture-only"}' }).env)).toEqual({
    OPENAI_API_KEY: '[REDACTED]',
  });
});

it('does not invoke custom Error serializers with default options', () => {
  const serialize = vi.fn(() => ({ message: 'fixture-only' }));
  const error = Object.assign(new Error('ordinary error'), { toJSON: serialize });
  expect(sanitizeObject({ error }).error).toEqual({
    name: '[REDACTED]',
    message: '[REDACTED]',
  });
  expect(serialize).not.toHaveBeenCalled();
});

it('uses ordinary field semantics inside JSON environment values', () => {
  const config = JSON.stringify({ nextToken: 'page-2', apiKey: 'fixture-only' });
  const result = sanitizeObject({ env: { CONFIG: config, OPENAI_API_KEY: 'fixture-only' } });
  expect(JSON.parse(result.env.CONFIG)).toEqual({ nextToken: 'page-2', apiKey: '[REDACTED]' });
  expect(result.env.OPENAI_API_KEY).toBe('[REDACTED]');
});

it('does not preserve hidden duplicate credential JSON keys', () => {
  expect(sanitizeObject('{"apiKey":"sk-hidden-secret","apiKey":"[REDACTED]"}')).toBe(
    '{"apiKey":"[REDACTED]"}',
  );
  expect(sanitizeObject('{"config":{"apiKey":"sk-hidden-secret"},"config":{}}')).toBe(
    '{"config":{}}',
  );
  expect(sanitizeObject('{"api\\u004bey":"sk-hidden-secret","apiKey":"[REDACTED]"}')).toBe(
    '{"apiKey":"[REDACTED]"}',
  );
});

it('canonicalizes duplicate JSON keys even when the final value is benign', () => {
  expect(sanitizeObject('{"message":"sk-hidden-secret","message":"safe"}')).toBe(
    '{"message":"safe"}',
  );
  expect(sanitizeObject('{"mess\\u0061ge":"sk-hidden-secret","message":"safe"}')).toBe(
    '{"message":"safe"}',
  );
});

it('fails closed when sanitizing parsed JSON exceeds the call stack', () => {
  let nested = '{"apiKey":"sk-hidden-secret"}';
  for (let index = 0; index < 10000; index++) {
    nested = `{"value":${nested}}`;
  }

  expect(sanitizeObject(nested, { maxDepth: Number.POSITIVE_INFINITY })).toBe('[REDACTED]');
  const form = 'payload=' + encodeURIComponent(nested);
  expect(sanitizeObject(form)).toBe('payload=%5BREDACTED%5D');
});

it('preserves trailing sparse array slots', () => {
  expect(sanitizeObject(Array(2))).toEqual([null, null]);
});
it('preserves URL and Buffer JSON representations', () => {
  expect(
    sanitizeObject({
      endpoint: new URL('https://user:pass@example.com/path?token=fixture'),
      bytes: Buffer.from('ok'),
    }),
  ).toEqual({
    endpoint: 'https://***:***@example.com/path?token=%5BREDACTED%5D',
    bytes: { type: 'Buffer', data: [111, 107] },
  });
});

it('fails closed for custom JSON projections', () => {
  class Credential {
    #token = 'fixture-private-token';
    toJSON() {
      return { message: this.#token };
    }
  }

  expect(sanitizeObject({ credential: new Credential() })).toEqual({
    credential: '[REDACTED]',
  });

  let reads = 0;
  const accessorCredential = {
    get toJSON() {
      reads++;
      return reads === 1 ? () => ({ message: 'fixture-accessor-token' }) : undefined;
    },
  };
  expect(sanitizeObject({ credential: accessorCredential })).toEqual({
    credential: '[REDACTED]',
  });
});

it('does not trust a custom Buffer serializer that renames credentials', () => {
  const bytes = Object.assign(Buffer.from('ok'), {
    apiKey: 'short-buffer-fixture',
    toJSON() {
      return { message: this.apiKey };
    },
  });

  expect(JSON.stringify(sanitizeObject({ bytes }))).not.toContain('short-buffer-fixture');
});

it('does not let custom JSON rename nested credentials', () => {
  const input = {
    connection: {
      credentials: { password: 'short-fixture' },
      toJSON() {
        return { message: this.credentials.password };
      },
    },
  };

  expect(JSON.stringify(sanitizeObject(input))).not.toContain('short-fixture');
});

it('does not trust a self-returning custom JSON serializer', () => {
  const credential = {
    apiKey: 'short-fixture',
    toJSON() {
      this.message = this.apiKey;
      delete this.apiKey;
      return this;
    },
  } as { apiKey?: string; message?: string; toJSON(): unknown };

  expect(sanitizeObject({ credential })).toEqual({ credential: '[REDACTED]' });
});

it('does not let custom JSON rename inherited credentials', () => {
  class Connection {
    get apiKey() {
      return 'short-inherited-fixture';
    }
    toJSON() {
      return { message: `Invalid key ${this.apiKey}` };
    }
  }

  expect(JSON.stringify(sanitizeObject({ connection: new Connection() }))).not.toContain(
    'short-inherited-fixture',
  );
});

it('redacts Dates with overridden ISO serialization', () => {
  const date = new Date();
  date.toISOString = () => 'Invalid key sk-date-fixture-should-not-persist';
  expect(JSON.stringify(sanitizeObject({ date }))).not.toContain('sk-date-fixture');
});

it('should redact Error messages when requested', () => {
  const error = new Error('Invalid API key sk-error-message-should-not-persist');
  error.name = 'Authentication failed for sk-error-name-should-not-persist';
  const result = sanitizeObject({ error }, { redactErrorMessages: true });

  expect(result.error).toEqual({
    name: '[REDACTED]',
    message: '[REDACTED]',
  });
  expect(JSON.stringify(result)).not.toContain('sk-error-message-should-not-persist');
  expect(JSON.stringify(result)).not.toContain('sk-error-name-should-not-persist');
});

it('should redact Error messages before custom toJSON serialization', () => {
  const secret = 'sk-error-to-json-should-not-persist';
  const error = Object.assign(new Error(`Invalid API key ${secret}`), {
    toJSON() {
      return { message: `Invalid API key ${secret}` };
    },
  });

  const result = sanitizeObject({ error }, { redactErrorMessages: true });

  expect(result.error).toEqual({
    name: '[REDACTED]',
    message: '[REDACTED]',
  });
  expect(JSON.stringify(result)).not.toContain(secret);
});

it('omits accessor values without reading them or exposing other secrets', () => {
  let reads = 0;
  const input = {
    apiKey: 'fixture-key',
    get lastError() {
      reads++;
      if (reads > 1) {
        throw new Error('Unexpected repeated accessor read: fixture-marker');
      }
      return new Error('A local error: fixture-marker');
    },
  };

  expect(sanitizeObject(input)).toEqual({ apiKey: '[REDACTED]', lastError: '[REDACTED]' });
  expect(reads).toBe(0);
});

it('redacts an accessor even when it removes itself during serialization', () => {
  const input: Record<string, unknown> = {};
  Object.defineProperty(input, 'credential', {
    enumerable: true,
    configurable: true,
    get() {
      delete input.credential;
      return 'sk-accessor-fixture-should-not-persist';
    },
  });

  const result = sanitizeObject(input);

  expect(result).toEqual({ credential: '[REDACTED]' });
  expect(JSON.stringify(result)).not.toContain('sk-accessor-fixture');
});

it('fails closed for a revoked proxy', () => {
  const { proxy, revoke } = Proxy.revocable({ apiKey: 'fixture' }, {});
  revoke();
  expect(sanitizeObject(proxy)).toBe('[REDACTED]');
});

it('should sanitize temporary AWS credentials and snake_case env-var forms', () => {
  const awsConfig = {
    region: 'us-west-2',
    // Temporary STS access key starts with ASIA (not AKIA), so value-shape
    // detection misses it — the field name must redact it.
    accessKeyId: 'ASIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    aws_secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    aws_session_token: 'short-session-token',
  };
  const result = sanitizeObject(awsConfig);
  expect(result.region).toBe('us-west-2');
  expect(result.accessKeyId).toBe('[REDACTED]');
  expect(result.secretAccessKey).toBe('[REDACTED]');
  expect(result.aws_secret_access_key).toBe('[REDACTED]');
  expect(result.aws_session_token).toBe('[REDACTED]');
});

it('should sanitize Azure client secret and SAS token by field name', () => {
  const azureConfig = {
    region: 'eastus',
    clientId: 'my-app-client-id-1234',
    tenantId: 'my-tenant-id-1234',
    // Azure client secrets contain `~` and `.`, which fall outside the base64
    // `looksLikeSecret` charset, so they must be caught by field name.
    azureClientSecret: 'abc8Q~someSecretValue.With-Tilde_and.Dots123',
    sasToken: '?sv=2021-08-06&sig=abc123def456',
  };
  const result = sanitizeObject(azureConfig);
  expect(result.region).toBe('eastus');
  expect(result.clientId).toBe('my-app-client-id-1234');
  expect(result.tenantId).toBe('my-tenant-id-1234');
  expect(result.azureClientSecret).toBe('[REDACTED]');
  expect(result.sasToken).toBe('[REDACTED]');
});
