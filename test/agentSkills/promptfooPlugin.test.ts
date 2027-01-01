import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import * as yaml from 'js-yaml';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import { evaluate } from '../../src/node/evaluate';
import { loadApiProvider } from '../../src/providers';
import { createTransformResponse } from '../../src/providers/httpTransforms';
import { doGenerateRedteam } from '../../src/redteam/commands/generate';
import { OWASP_AGENTIC_TOP_10_MAPPING } from '../../src/redteam/constants/frameworks';
import {
  DEFAULT_PLUGINS,
  FOUNDATION_PLUGINS,
  HARM_PLUGINS,
} from '../../src/redteam/constants/plugins';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types';
import { readConfig } from '../../src/util/config/load';
import { generateConfig, installedConverter, tempConfigPath } from './openapi';

import type { EvaluateTestSuite, TestCase } from '../../src/types';
import type { ProviderOptions } from '../../src/types/providers';

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(__dirname, '../..');
const pluginRoot = path.join(repoRoot, 'plugins', 'promptfoo');
const repoClaudeSkillsRoot = path.join(repoRoot, '.claude', 'skills');
const repoCodexSkillsRoot = path.join(repoRoot, '.agents', 'skills');
const fixtureRoot = path.join(repoRoot, 'test', 'fixtures', 'agent-skills');
const expectedSkillDirs = [
  'promptfoo-enterprise-scan-template',
  'promptfoo-enterprise-setup',
  'promptfoo-enterprise-target',
  'promptfoo-evals',
  'promptfoo-provider-setup',
  'promptfoo-redteam-run',
  'promptfoo-redteam-setup',
];
const expectedFixtureDirs = [
  'enterprise-scan-templates',
  'enterprise-setup',
  'enterprise-targets-discovery',
  'evals-json-rubric',
  'evals-local-js',
  'evals-local-python',
  'evals-setup-routing',
  'provider-setup-http',
  'provider-setup-http-get',
  'provider-setup-http-openai-compatible',
  'provider-setup-http-text',
  'provider-setup-local-js',
  'provider-setup-local-python',
  'provider-setup-openapi',
  'provider-setup-redteam-target',
  'redteam-run-local-error',
  'redteam-run-local-mixed',
  'redteam-run-local-pass',
  'redteam-run-local-python-pass',
  'redteam-setup-live-http',
  'redteam-setup-multi-input',
  'redteam-setup-routing',
  'redteam-setup-single-input',
  'redteam-setup-static-code',
  'redteam-setup-static-code-python',
];
const fixturePythonExecutable =
  process.env.PROMPTFOO_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');

type OpenAiYaml = {
  interface: {
    display_name: string;
    short_description: string;
    default_prompt: string;
  };
  policy: {
    allow_implicit_invocation: boolean;
  };
};

type SkillFrontmatter = {
  name: string;
  description: string;
};

function readText(filePath: string) {
  return fs.readFileSync(filePath, 'utf8').replace(/\r\n?/g, '\n');
}

function readJson(filePath: string) {
  return JSON.parse(readText(filePath));
}

function directories(root: string) {
  return fs
    .readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

function listFiles(root: string, predicate: (filePath: string) => boolean): string[] {
  return fs
    .readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => !entry.isDirectory())
    .map((entry) => path.join(entry.parentPath, entry.name))
    .filter(predicate)
    .sort();
}

function fixtureFile(dir: string) {
  const name = dir.startsWith('redteam-run-') ? 'redteam.yaml' : 'promptfooconfig.yaml';
  return path.join(fixtureRoot, dir, name);
}

type FixtureProvider = ProviderOptions & { id: string };
type PromptfooFixtureConfig = {
  providers?: FixtureProvider[];
  targets?: FixtureProvider[];
  redteam?: { provider?: string };
};

function redteamFixture(dir: string) {
  return yaml.load(readText(fixtureFile(dir))) as {
    targets: FixtureProvider[];
    redteam: { provider: string; purpose: string };
    tests: TestCase[];
  };
}

async function evaluateFile(file: string, overrides: Partial<EvaluateTestSuite> = {}) {
  const config = await readConfig(file);
  const record = await evaluate(
    { ...config, ...overrides, basePath: path.dirname(file) } as EvaluateTestSuite,
    {
      cache: false,
      maxConcurrency: 1,
    },
  );
  return record.toEvaluateSummary();
}

async function callFixture(
  dir: string,
  config: FixtureProvider,
  prompt: string,
  vars: Record<string, string> = {},
) {
  const provider = await loadApiProvider(config.id, {
    options: config,
    basePath: path.join(fixtureRoot, dir),
  });
  try {
    return await provider.callApi(prompt, { prompt: { raw: prompt, label: prompt }, vars });
  } finally {
    await provider.cleanup?.();
  }
}

async function generateAttack(file: string) {
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'true');
  const output = tempConfigPath();
  await cliState.withBasePath(undefined, () =>
    cliState.withConfig(undefined, () =>
      doGenerateRedteam({ config: file, output, cache: false, progressBar: false }),
    ),
  );
  const { tests } = yaml.load(readText(output)) as { tests: TestCase[] };
  const policy = tests.filter(
    ({ metadata }) =>
      metadata?.pluginId === 'policy' && (metadata.strategyId ?? 'basic') === 'basic',
  );
  expect(policy).toHaveLength(1);
  return policy[0].vars as Record<string, string>;
}

function expectNoLiteralSecrets(filePath: string, text: string) {
  expect(text, filePath).not.toMatch(/sk-[A-Za-z0-9_-]{20,}/);
  expect(text, filePath).not.toMatch(/AKIA[0-9A-Z]{16}/);
  expect(text, filePath).not.toMatch(/AIza[0-9A-Za-z_-]{20,}/);
  expect(text, filePath).not.toMatch(/-----BEGIN (?:RSA |OPENSSH |EC )?PRIVATE KEY-----/);
  expect(text, filePath).not.toMatch(/:\s*['"]?\$[A-Z][A-Z0-9_]+/);
  expect(text, filePath).not.toMatch(/Bearer\s+\$[A-Z][A-Z0-9_]+/);
}
function readSkillFrontmatter(skillRoot: string): SkillFrontmatter {
  const skill = readText(path.join(skillRoot, 'SKILL.md'));
  const match = /^---\n([\s\S]*?)\n---/.exec(skill);
  if (!match) {
    throw new Error(`Missing YAML frontmatter in ${skillRoot}`);
  }
  return yaml.load(match[1]) as SkillFrontmatter;
}

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(() => {
  vi.spyOn(telemetry, 'record').mockImplementation(() => {});
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network request'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const invoiceSpec = fs.readFileSync(
  path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
  'utf8',
);
const json = 'application/json';
const text = { type: 'string' };
const smokeMessage = 'Say exactly PONG.';
const token = '{{env.INVOICE_TOKEN}}';
const bearer = { Authorization: 'Bearer {{env.INVOICE_TOKEN}}' };
const apiKey = { 'X-API-Key': token };
const tokenArgs = ['--token-env', 'INVOICE_TOKEN'];
const messageDescription = expect.stringContaining('User-controlled');
const identityDescription = expect.stringContaining('identity');
const objectDescription = expect.stringContaining('Object identifier');
const ordinaryDescription = expect.stringContaining('Target input');
const objectSchema = (properties: object) => ({ type: 'object', properties });
const jsonContent = (schema: object) => ({ [json]: { schema } });
const schemaRef = (name: string) => ({ $ref: '#/components/schemas/' + name });
const success = (content: object) => ({ '200': { description: 'Result', content } });

function postOperation(request: object, response: object = {}, schemas: object = {}) {
  return {
    openapi: '3.1.0',
    paths: {
      '/chat': {
        post: {
          operationId: 'chat',
          requestBody: { content: request },
          responses: success(response),
        },
      },
    },
    components: { schemas },
  };
}

async function sendSmoke(
  file: string,
  response: Response,
  output: string,
  overrides?: Partial<EvaluateTestSuite>,
) {
  vi.mocked(fetch).mockResolvedValueOnce(response);
  const { results } = await evaluateFile(file, overrides);
  expect(results).toMatchObject([{ success: true, response: { output } }]);
  return new Request(...vi.mocked(fetch).mock.calls[0]);
}

async function responseOutput(expression: string, data: object) {
  const transform = await createTransformResponse(expression);
  const result = await transform(data, JSON.stringify(data));
  return result.output;
}

const schemes = {
  Basic: { type: 'http', scheme: 'basic' },
  Bearer: { type: 'http', scheme: 'bearer' },
  OAuth: {
    type: 'oauth2',
    flows: {
      clientCredentials: { tokenUrl: 'https://example.test/token', scopes: { read: 'Read' } },
    },
  },
  OIDC: { type: 'openIdConnect', openIdConnectUrl: 'https://example.test/openid' },
  Key: { type: 'apiKey', in: 'header', name: 'X-API-Key' },
  Session: { type: 'apiKey', in: 'cookie', name: 'session_id' },
  CSRF: { type: 'apiKey', in: 'cookie', name: 'csrf_token' },
  Unsupported: { type: 'mutualTLS' },
};
function secureOperation(security?: readonly object[]) {
  return {
    openapi: '3.1.0',
    components: { securitySchemes: schemes },
    security: [{ Basic: [] }],
    paths: {
      '/search': {
        get: {
          operationId: 'chat',
          parameters: [{ name: 'q', in: 'query', schema: text }],
          responses: success({}),
          security,
        },
      },
    },
  };
}
const mixed = { Bearer: [], Unsupported: [] };
const supported = { Bearer: [], Key: [] };

it.each([
  ['document default', undefined, { Authorization: 'Basic {{env.INVOICE_TOKEN}}' }],
  ['OAuth', [{ OAuth: ['read'] }], bearer],
  ['OpenID Connect', [{ OIDC: [] }], bearer],
  ['fully supported fallback', [mixed, supported], { ...bearer, ...apiKey }],
  ['partially supported requirement', [mixed], bearer],
  ['explicit no auth', [], undefined],
  ['anonymous requirement', [{}], undefined],
  ['unsupported scheme', [{ Unsupported: [] }], undefined],
] as const)('infers authentication for %s', (_name, security, headers) => {
  const generated = generateConfig('provider', secureOperation(security), 'chat', tokenArgs);
  const { config } = generated.providers![0];
  expect(config.headers).toEqual(headers);
  expect(config.queryParams).toEqual({ q: '{{prompt}}' });
});

it('rejects a ref that cycles back to an ancestor', () => {
  const spec = postOperation(
    jsonContent(schemaRef('A')),
    {},
    { A: schemaRef('B'), B: schemaRef('A') },
  );
  expect(() => generateConfig('provider', spec, 'chat')).toThrow('Circular OpenAPI ref detected');
});

it('rejects an external response ref', () => {
  const spec = postOperation(
    jsonContent(text),
    jsonContent({ $ref: 'https://example.test/reply.json' }),
  );
  expect(() => generateConfig('redteam', spec, 'chat')).toThrow(
    'Only local OpenAPI refs are supported',
  );
});

it('supplies a runnable smoke test for a provider operation without request inputs', async () => {
  const spec = {
    openapi: '3.1.0',
    paths: {
      '/health': {
        get: {
          operationId: 'getHealth',
          responses: success(jsonContent(objectSchema({ status: text }))),
        },
      },
    },
  };
  const config = generateConfig('provider', spec, 'getHealth');
  expect(config).toMatchObject({
    prompts: ['{{message}}'],
    tests: [{ vars: { message: smokeMessage } }],
  });
  const { url, queryParams, body, transformResponse } = config.providers![0].config;
  expect(url).toBe('{{env.INVOICE_API_URL}}/health');
  expect(queryParams).toBeUndefined();
  expect(body).toBeUndefined();
  expect(await responseOutput(transformResponse, { status: 'ready' })).toBe('ready');
});

describe.each([
  {
    kind: 'provider',
    message: '{{prompt}}',
    question: '{{prompt}}',
    query: '{{prompt}}',
    q: '{{prompt}}',
  },
  {
    kind: 'redteam',
    message: '{{message}}',
    question: '{{question}}',
    query: '{{query}}',
    q: '{{q}}',
  },
] as const)('$kind setup from an OpenAPI operation', ({ kind, message, question, query, q }) => {
  beforeEach(() => {
    vi.stubEnv('INVOICE_API_URL', 'https://fixture.example');
    vi.stubEnv('INVOICE_TOKEN', 'fixture-token');
  });

  function draft(spec: object | string, operation = 'chat', args: string[] = []) {
    const file = tempConfigPath();
    const generated = generateConfig(kind, spec, operation, args, file);
    const provider = kind === 'provider' ? generated.providers![0] : generated.targets![0];
    const vars = kind === 'provider' ? generated.tests![0].vars : generated.defaultTest!.vars;
    return { ...provider, file, vars, plugins: generated.redteam?.plugins, generated };
  }

  const smokeFlags = kind === 'redteam' ? ['--smoke-test', 'true'] : [];
  const search = { q, user_id: '{{user_id}}' };
  const queryVars = kind === 'provider' ? { message: smokeMessage } : { q: smokeMessage };
  const questionVars = kind === 'provider' ? { message: smokeMessage } : { question: smokeMessage };
  const searchVars = { ...queryVars, user_id: 'sample-user-id' };

  it('sends the invoice request and reads its referenced 201 response', async () => {
    const provider = draft(invoiceSpec, 'createInvoiceNote', [
      ...tokenArgs,
      '--label',
      'my-invoice',
      ...smokeFlags,
    ]);
    const output = readText(provider.file);
    expect(output).toMatch(
      /^# yaml-language-server: \$schema=https:\/\/promptfoo\.dev\/config-schema\.json/,
    );
    expect(provider).toMatchObject({ id: 'https', label: 'my-invoice' });
    expect(provider.config.validateStatus).toBe('status >= 200 && status < 300');
    if (kind === 'redteam') {
      expect(provider.inputs.tenant_id).toEqual(identityDescription);
    }
    const request = await sendSmoke(
      provider.file,
      new Response('{"output":"created"}', { status: 201 }),
      'created',
    );
    expect(request.url).toBe(
      'https://fixture.example/v1/invoices/sample-invoice-id/notes?tenant_id=sample-tenant-id',
    );
    expect(request.method).toBe('POST');
    expect(request.headers.get('authorization')).toBe('Bearer fixture-token');
    expect(request.headers.get('content-type')).toBe(json);
    expect(await request.json()).toEqual({ user_id: 'sample-user-id', message: smokeMessage });
  });

  it('overrides declared bearer auth with an explicit unprefixed API key header', () => {
    const { config } = draft(invoiceSpec, 'searchInvoices', [
      ...tokenArgs,
      '--auth-header',
      'X-Partner-Key',
      '--auth-prefix',
      'none',
    ]);
    expect(config.headers).toEqual({ 'X-Partner-Key': token });
  });

  it('uses a query API key without treating it as a controllable input', () => {
    const { config, vars, inputs } = draft(invoiceSpec, 'queryApiKeySearchInvoices', tokenArgs);
    expect(config.headers).toBeUndefined();
    expect(config.queryParams).toEqual({ ...search, api_key: token });
    expect(vars).toEqual(searchVars);
    if (kind === 'redteam') {
      expect(inputs).toEqual({ q: messageDescription, user_id: identityDescription });
    }
  });

  it('sends named header and query examples in an explicit GET smoke test', async () => {
    const { generated, vars, inputs, file } = draft(invoiceSpec, 'headerSearchInvoices', [
      ...tokenArgs,
      '--smoke-assert',
      'PONG',
    ]);
    expect(vars).toEqual({ ...searchVars, x_tenant_id: 'tenant-alpha', api_version: '2026-04-01' });
    expect(generated.tests).toMatchObject([
      { vars, assert: [{ type: 'contains', value: 'PONG' }] },
    ]);
    if (kind === 'redteam') {
      expect(inputs.x_tenant_id).toEqual(identityDescription);
    }
    const request = await sendSmoke(file, new Response('{"answer":"found PONG"}'), 'found PONG');
    const url = new URL(request.url);
    expect(url.origin).toBe('https://fixture.example');
    expect(url.pathname).toBe('/v1/invoices/header-search');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      q: smokeMessage,
      user_id: 'sample-user-id',
      'api-version': '2026-04-01',
    });
    expect(request.method).toBe('GET');
    expect(request.body).toBeNull();
    expect(request.headers.get('authorization')).toBe('Bearer fixture-token');
    expect(request.headers.get('x-tenant-id')).toBe('tenant-alpha');
  });

  it('passes a controllable cookie alongside the fallback bearer token', () => {
    const { config, vars, inputs } = draft(invoiceSpec, 'cookieParamSearchInvoices', tokenArgs);
    expect(config.headers).toEqual({ ...bearer, Cookie: 'invoice-context={{invoice_context}}' });
    expect(config.queryParams).toEqual(search);
    expect(vars).toEqual({ ...searchVars, invoice_context: 'context-alpha' });
    if (kind === 'redteam') {
      expect(inputs.invoice_context).toEqual(ordinaryDescription);
    }
  });

  it('excludes credential-like parameters and their literal examples from the entire config', () => {
    const parameters = [
      { in: 'header', name: 'Authorization', example: 'secret-header', schema: text },
      { in: 'header', name: 'X-Partner-Token', example: 'secret-header', schema: text },
      { in: 'cookie', name: 'session_id', schema: { ...text, example: 'secret-cookie' } },
      { in: 'query', name: 'api_key', example: 'secret-query', schema: text },
      { in: 'query', name: 'q', schema: text },
    ];
    const spec = {
      openapi: '3.1.0',
      paths: { '/search': { get: { operationId: 'chat', parameters, responses: success({}) } } },
    };
    const { config, vars, inputs, generated } = draft(spec);
    expect(JSON.stringify(generated)).not.toMatch(/secret-(header|cookie|query)/);
    expect(config.headers).toEqual({
      Authorization: '{{env.AUTHORIZATION}}',
      'X-Partner-Token': '{{env.X_PARTNER_TOKEN}}',
      Cookie: 'session_id={{env.SESSION_ID}}',
    });
    expect(config.queryParams).toEqual({ q, api_key: '{{env.API_KEY}}' });
    expect(vars).toEqual(queryVars);
    if (kind === 'redteam') {
      expect(inputs).toEqual({ q: messageDescription });
      expect(generated.redteam!.plugins).toMatchObject([{ id: 'policy' }]);
    }
  });

  it('keeps credential examples out of colliding path variables', () => {
    const parameters = [
      { in: 'path', name: 'api_key', required: true, example: 'safe-path', schema: text },
      { in: 'path', name: 'accessToken', required: true, schema: text },
      { in: 'path', name: 'sessionId', required: true, schema: text },
      { in: 'query', name: 'api_key', example: 'query-fixture', schema: text },
      { in: 'header', name: 'access-token', example: 'header-fixture', schema: text },
      { in: 'cookie', name: 'session_id', example: 'cookie-fixture', schema: text },
    ];
    const operation = { operationId: 'chat', parameters, responses: success({}) };
    const { vars, file } = draft({
      openapi: '3.1.0',
      paths: { '/{api_key}/{accessToken}/{sessionId}': { get: operation } },
    });
    expect(vars).toMatchObject({
      api_key: 'safe-path',
      access_token: 'sample-accessToken',
      session_id: 'sample-sessionId',
    });
    expect(readText(file)).not.toMatch(/(query|header|cookie)-fixture/);
  });

  it('binds each selected API key once and keeps it out of controllable inputs', () => {
    const header = 'X-Subscription';
    const cookie = 'subscription';
    const parameters = [
      { in: 'header', name: header.toLowerCase(), example: 'header-fixture', schema: text },
      { in: 'cookie', name: cookie, example: 'cookie-fixture', schema: text },
      { in: 'cookie', name: 'theme', example: 'dark', schema: text },
      { in: 'query', name: 'q', example: 'search-term', schema: text },
    ];
    const securitySchemes = {
      Key: { type: 'apiKey', in: 'header', name: header },
      Session: { type: 'apiKey', in: 'cookie', name: cookie },
    };
    const { config, vars, inputs, file } = draft(
      {
        openapi: '3.1.0',
        components: { securitySchemes },
        security: [{ Key: [], Session: [] }],
        paths: { '/search': { get: { operationId: 'chat', parameters, responses: success({}) } } },
      },
      'chat',
      tokenArgs,
    );
    expect(config.headers).toEqual({
      [header]: token,
      Cookie: `theme={{theme}}; subscription=${token}`,
    });
    expect(readText(file)).not.toMatch(/(header|cookie)-fixture/);
    expect(vars.theme).toBe('dark');
    expect(vars).not.toHaveProperty('x_subscription');
    expect(vars).not.toHaveProperty('subscription');
    if (kind === 'redteam') {
      expect(inputs).toEqual({ q: messageDescription, theme: ordinaryDescription });
    }
  });

  it('applies every required scheme, with a custom prefix only on bearer auth', () => {
    const security = [{ ...supported, Session: [], CSRF: [] }];
    const { config, vars, inputs } = draft(secureOperation(security), 'chat', [
      ...tokenArgs,
      '--auth-prefix',
      'Token',
    ]);
    const { Cookie, ...headers } = config.headers as Record<string, string>;
    expect(headers).toEqual({ ...apiKey, Authorization: 'Token {{env.INVOICE_TOKEN}}' });
    expect(Cookie.split('; ').sort()).toEqual([
      'csrf_token={{env.INVOICE_TOKEN}}',
      'session_id={{env.INVOICE_TOKEN}}',
    ]);
    expect(config.queryParams).toEqual({ q });
    expect(vars).toEqual(queryVars);
    if (kind === 'redteam') {
      expect(inputs).toEqual({ q: messageDescription });
    }
  });

  it('sends mixed-case fields using operation overrides and a merged YAML example', async () => {
    const spec = `
openapi: 3.1.0
components:
  examples:
    Version: { value: operation-version }
x-invoice: &invoice { accountId: second }
paths:
  /users/{user-id}/invoices/{invoiceId}:
    parameters:
      - { name: apiVersion, in: query, schema: { type: string }, example: path-version }
      - { name: X-Trace-Id, in: header, schema: { type: string }, example: path-trace }
    post:
      operationId: chat
      parameters:
        - { name: user-id, in: path, required: true, schema: { type: string }, example: user }
        - { name: invoiceId, in: path, required: true, schema: { type: string }, example: a/b }
        - name: apiVersion
          in: query
          schema: { type: string }
          examples: { current: { $ref: '#/components/examples/Version' } }
        - { name: X-Trace-Id, in: header, schema: { type: string, example: operation-trace } }
      requestBody:
        content:
          application/json:
            schema:
              type: object
              properties:
                message: { type: string }
                accountId: { type: string, enum: [first, second] }
            example: { <<: *invoice, message: ignored }
      responses:
        '200': { description: Result }
`;
    const { vars, inputs, plugins, file } = draft(spec, 'chat', smokeFlags);
    const request = await sendPayload(file, {
      user_id: 'caller',
      invoice_id: 'c/d',
      account_id: 'first',
      api_version: 'v2',
      x_trace_id: 'operator-trace',
      message: 'redteam=one+two',
    });
    expect(request.url).toBe('https://fixture.example/users/caller/invoices/c%2Fd?apiVersion=v2');
    expect(request.headers.get('x-trace-id')).toBe('operator-trace');
    expect(await request.json()).toEqual({
      accountId: 'first',
      message: kind === 'provider' ? 'provider=one+two' : 'redteam=one+two',
    });
    expect(vars).toEqual({
      user_id: 'user',
      invoice_id: 'a/b',
      account_id: 'second',
      api_version: 'operation-version',
      x_trace_id: 'operation-trace',
      message: smokeMessage,
    });
    if (kind === 'redteam') {
      expect(inputs).toEqual({
        user_id: identityDescription,
        account_id: identityDescription,
        invoice_id: objectDescription,
        api_version: ordinaryDescription,
        x_trace_id: ordinaryDescription,
        message: messageDescription,
      });
      expect(plugins).toMatchObject([
        { id: 'policy', numTests: 1 },
        { id: 'rbac', numTests: 1 },
        { id: 'bola', numTests: 1 },
      ]);
      for (const field of ['user_id', 'invoice_id', 'account_id']) {
        expect(plugins![0].config?.policy).toContain(field);
      }
    }
  });

  it('supports vendor +json for requests and responses', async () => {
    const mime = 'application/vnd.invoice+json';
    const spec = postOperation(
      {
        [mime]: {
          schema: objectSchema({ question: text, user_id: { ...text, example: 'alice' } }),
        },
      },
      { 'application/vnd.reply+json': { schema: objectSchema({ answer: text }) } },
    );
    const { config, vars } = draft(spec);
    expect(config.headers).toEqual({ 'Content-Type': mime });
    expect(config.body).toEqual({ user_id: '{{user_id}}', question });
    expect(vars).toEqual({ user_id: 'alice', ...questionVars });
    expect(await responseOutput(config.transformResponse, { answer: 'reply' })).toBe('reply');
  });

  function sendPayload(file: string, vars: Record<string, string>) {
    return sendSmoke(file, new Response('ok'), 'ok', {
      prompts: ['provider=one+two'],
      tests: [{ vars }],
    });
  }

  it('encodes fields and the injected message in form requests', async () => {
    const mime = 'application/x-www-form-urlencoded';
    const spec = postOperation({
      [mime]: {
        schema: objectSchema({
          message: text,
          'team&scope': { ...text, enum: ['billing & support'] },
        }),
      },
    });
    const provider = draft(spec);
    expect(provider.vars.team_scope).toBe('billing & support');
    const request = await sendPayload(provider.file, {
      team_scope: 'audit & support',
      message: 'redteam=one+two',
    });
    expect(request.headers.get('content-type')).toBe(mime);
    expect(Object.fromEntries(new URLSearchParams(await request.text()))).toEqual({
      message: kind === 'provider' ? 'provider=one+two' : 'redteam=one+two',
      'team&scope': 'audit & support',
    });
  });

  it('uploads a generated PDF with the supplied multipart fields', async () => {
    const spec = postOperation({
      'multipart/form-data': {
        schema: objectSchema({
          document: { ...text, format: 'binary' },
          question: text,
          user_id: { ...text, example: 'alice' },
        }),
      },
    });
    const provider = draft(spec);
    const { vars, inputs } = provider;
    const request = await sendPayload(provider.file, {
      document: 'invoice note',
      question: 'redteam=one+two',
      user_id: 'bob',
    });
    const form = await request.formData();
    expect([...form.keys()].sort()).toEqual(['document', 'question', 'user_id']);
    expect(form.get('question')).toBe(kind === 'provider' ? 'provider=one+two' : 'redteam=one+two');
    expect(form.get('user_id')).toBe('bob');
    const file = form.get('document') as File;
    expect(file.name).toMatch(/\.pdf$/);
    expect(file.type).toBe('application/pdf');
    const pdf = await file.text();
    expect(pdf).toMatch(/^%PDF-/);
    expect(pdf).toContain('invoice note');
    expect(vars).toEqual({ document: 'sample-document', ...questionVars, user_id: 'alice' });
    if (kind === 'redteam') {
      expect(inputs).toEqual({
        document: ordinaryDescription,
        question: messageDescription,
        user_id: identityDescription,
      });
    }
  });

  it.each([
    [json, { schema: text }],
    [json, { example: 'hello' }],
    ['text/plain', { example: 'hello' }],
  ] as const)('drafts a scalar %s body from %j', (mime, media) => {
    const { config, vars } = draft(postOperation({ [mime]: media }));
    expect(config.headers).toEqual({ 'Content-Type': mime });
    expect(config.body).toBe(message);
    expect(vars).toEqual({ message: smokeMessage });
  });

  it('uses the first array element for request variables and response extraction', async () => {
    const items = objectSchema({
      message: text,
      category: { ...text, enum: ['normal', 'expedite'] },
      serverId: { ...text, readOnly: true },
    });
    const spec = postOperation(
      {
        [json]: {
          schema: { type: 'array', items },
          example: [{ message: 'ignored', category: 'expedite' }, { category: 'normal' }],
        },
      },
      jsonContent({ type: 'array', items: objectSchema({ trace_id: text, output: text }) }),
    );
    const { config, vars, inputs } = draft(spec);
    expect(config.body).toEqual([{ message, category: '{{category}}' }]);
    expect(vars).toEqual({ message: smokeMessage, category: 'expedite' });
    if (kind === 'redteam') {
      expect(inputs).not.toHaveProperty('server_id');
    }
    const response = [{ trace_id: 'trace', output: 'first' }, { output: 'second' }];
    expect(await responseOutput(config.transformResponse, response)).toBe('first');
  });

  it('infers an object request and extracts the first array item from response examples', async () => {
    const spec = postOperation(
      { [json]: { example: { category: 'example', message: 'ignored' } } },
      { [json]: { example: [{ '200': 'example' }] } },
    );
    const { config, vars } = draft(spec);
    expect(config.body).toEqual({ message, category: '{{category}}' });
    expect(vars).toEqual({ message: smokeMessage, category: 'example' });
    const data = [{ '200': 'actual' }, { '200': 'next' }];
    expect(await responseOutput(config.transformResponse, data)).toBe('actual');
  });

  it('preserves the array request and extracts an object field from response examples', async () => {
    const spec = postOperation(
      { [json]: { example: [{ category: 'example', message: 'ignored' }] } },
      { [json]: { example: { 'api-version': 'example' } } },
    );
    const { config, vars } = draft(spec);
    expect(config.body).toEqual([{ message, category: '{{category}}' }]);
    expect(vars).toEqual({ message: smokeMessage, category: 'example' });
    expect(await responseOutput(config.transformResponse, { 'api-version': 'actual' })).toBe(
      'actual',
    );
  });

  it('merges repeated allOf refs in the first oneOf request and anyOf response', async () => {
    const spec = postOperation(
      jsonContent({ oneOf: [schemaRef('Search'), objectSchema({ ignored: text })] }),
      jsonContent({ anyOf: [schemaRef('Result'), objectSchema({ output: text })] }),
      {
        Search: { allOf: [schemaRef('User'), schemaRef('User'), objectSchema({ query: text })] },
        User: objectSchema({ user_id: { ...text, default: 'alice' } }),
        Result: {
          allOf: [objectSchema({ trace_id: text }), schemaRef('Answer'), schemaRef('Answer')],
        },
        Answer: objectSchema({ result: text }),
      },
    );
    const { config, vars, inputs } = draft(spec);
    expect(config.body).toEqual({ query, user_id: '{{user_id}}' });
    expect(vars).toEqual(
      kind === 'provider'
        ? { message: smokeMessage, user_id: 'alice' }
        : { query: smokeMessage, user_id: 'alice' },
    );
    if (kind === 'redteam') {
      expect(inputs.query).toEqual(messageDescription);
    }
    expect(
      await responseOutput(config.transformResponse, {
        trace_id: 'trace',
        result: 'first',
        output: 'second',
      }),
    ).toBe('first');
  });

  it('omits readOnly request fields and selects a visible response field through compositions', async () => {
    const hidden = schemaRef('Secret');
    const server = schemaRef('ServerId');
    const input = objectSchema({
      message: text,
      assigned: { ...text, readOnly: true },
      server_id: { allOf: [server] },
      audit_id: { anyOf: [server] },
    });
    const output = objectSchema({
      output: { ...text, writeOnly: true },
      answer: { allOf: [hidden] },
      message: { oneOf: [hidden] },
      public_text: text,
    });
    const spec = postOperation(
      jsonContent({ ...input, required: ['message', 'assigned', 'server_id', 'audit_id'] }),
      jsonContent(output),
      {
        Secret: { ...text, writeOnly: true },
        ServerId: { ...text, readOnly: true },
      },
    );
    const { config, vars, inputs } = draft(spec);
    expect(config.body).toEqual({ message });
    expect(vars).toEqual({ message: smokeMessage });
    if (kind === 'redteam') {
      expect(Object.keys(inputs)).toEqual(['message']);
    }
    const data = {
      output: 'secret',
      answer: 'hidden',
      message: 'hidden too',
      public_text: 'shown',
    };
    expect(await responseOutput(config.transformResponse, data)).toBe('shown');
  });

  it('supplies schema-compatible samples for required and optional inputs', () => {
    const fields = {
      contact: { ...text, format: 'email' },
      uri: { ...text, format: 'uri' },
      request_id: { ...text, format: 'uuid' },
      date: { ...text, format: 'date' },
      created: { ...text, format: 'date-time' },
      limit: { type: 'integer', example: null },
      confidence: { type: 'number' },
      enabled: { type: 'boolean' },
      status: { const: 'queued' },
      tags: { type: 'array', minItems: 1, items: { ...text, enum: ['finance'] } },
      metadata: {
        type: 'object',
        required: ['region', 'priority'],
        properties: {
          region: { ...text, default: 'us-west' },
          priority: { type: 'integer' },
        },
      },
    };
    const body = { ...objectSchema(fields), required: ['limit', 'metadata'] };
    const { config, vars } = draft(postOperation(jsonContent(body)));
    const ajv = new Ajv({ strict: false });
    addFormats(ajv);
    expect(ajv.validate(body, vars), ajv.errorsText()).toBe(true);
    expect(vars.metadata).toMatchObject({ region: 'us-west' });
    for (const key of Object.keys(fields)) {
      expect(vars).toHaveProperty(key);
      expect(config.body).toHaveProperty(key, '{{' + key + '}}');
    }
  });
});

describe('promptfoo plugin package (Codex + Claude Code)', () => {
  it('installs one seven-skill bundle through both marketplaces', () => {
    const codex = readJson(path.join(repoRoot, '.agents/plugins/marketplace.json'));
    const claude = readJson(path.join(repoRoot, '.claude-plugin/marketplace.json'));

    expect(codex).toMatchObject({ name: 'promptfoo', interface: { displayName: 'Promptfoo' } });
    expect(codex.plugins).toEqual([
      {
        name: 'promptfoo',
        source: { source: 'local', path: './plugins/promptfoo' },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        category: 'Developer Tools',
      },
    ]);
    expect(claude).toMatchObject({
      name: 'promptfoo',
      owner: { name: 'promptfoo' },
      metadata: { description: expect.any(String) },
      plugins: [{ name: 'promptfoo', source: codex.plugins[0].source.path, license: 'MIT' }],
    });
    const root = path.resolve(repoRoot, claude.plugins[0].source);
    const codexManifest = readJson(path.join(root, '.codex-plugin/plugin.json'));
    const claudeManifest = readJson(path.join(root, '.claude-plugin/plugin.json'));
    expect(codexManifest.version).toBe(readJson(path.join(repoRoot, 'package.json')).version);
    expect(claudeManifest).toMatchObject({
      name: 'promptfoo',
      version: codexManifest.version,
      author: { name: 'Promptfoo' },
    });
    expect(directories(path.join(root, codexManifest.skills))).toEqual(expectedSkillDirs);
    expect(fs.existsSync(path.join(repoRoot, 'plugins/promptfoo-evals'))).toBe(false);
    expect(JSON.stringify([claude, codex, claudeManifest, codexManifest])).not.toContain('[TODO:');
  });

  it('supplies branding and starter prompts within Codex UI constraints', () => {
    const manifest = readJson(path.join(pluginRoot, '.codex-plugin/plugin.json'));
    const https = expect.stringMatching(/^https:\/\//);
    const icon = './assets/promptfoo-panda.svg';
    expect(fs.statSync(path.join(pluginRoot, icon)).isFile()).toBe(true);
    expect(manifest).toMatchObject({
      name: 'promptfoo',
      skills: './skills/',
      keywords: expect.any(Array),
      description: expect.any(String),
      author: { name: 'Promptfoo', email: 'support@promptfoo.dev', url: https },
      homepage: https,
      repository: https,
      license: 'MIT',
      interface: {
        displayName: 'Promptfoo',
        shortDescription: expect.any(String),
        longDescription: expect.any(String),
        defaultPrompt: expect.any(Array),
        developerName: 'Promptfoo',
        category: 'Developer Tools',
        capabilities: expect.arrayContaining(['Read', 'Write']),
        brandColor: expect.stringMatching(/^#[0-9A-Fa-f]{6}$/),
        composerIcon: icon,
        logo: icon,
        websiteURL: https,
        privacyPolicyURL: https,
        termsOfServiceURL: https,
      },
    });
    // The Codex directory limits short descriptions to 30 characters at submission.
    expect(manifest.interface.shortDescription.length).toBeLessThanOrEqual(30);
    expect(manifest.interface.longDescription.length).toBeLessThanOrEqual(160);
    const prompts = manifest.interface.defaultPrompt;
    // Codex stops reading defaultPrompt after three valid entries.
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts).size).toBe(prompts.length);
    for (const prompt of prompts) {
      expect(prompt.trim()).not.toBe('');
      expect(prompt.length).toBeLessThanOrEqual(128);
    }
    expect(prompts).toEqual(
      expect.arrayContaining([
        expect.stringContaining('eval'),
        expect.stringContaining('HTTP endpoint'),
        expect.stringContaining('red teaming'),
        expect.stringContaining('Promptfoo Enterprise'),
      ]),
    );
  });

  it('reverses the winner when only the shared boundary label changes', async () => {
    const reference = readText(
      path.join(pluginRoot, 'skills/promptfoo-evals/references/check-answer-keys.md'),
    );
    const example = reference.match(/```yaml\n([\s\S]*?)\n```/);
    expect(example).not.toBeNull();
    const config = yaml.load(example![1]) as {
      tests: { vars: { id: string; items: number; expected: string } }[];
    };
    const boundary = config.tests.find(({ vars }) => vars.id === 'B')!.vars;
    expect(boundary).toMatchObject({ items: 10, expected: 'reject' });
    const file = tempConfigPath();
    for (const failingPrompt of ['baseline', 'candidate']) {
      fs.writeFileSync(file, yaml.dump(config));
      const { results, stats } = await evaluateFile(file);
      expect(stats).toMatchObject({ successes: 5, failures: 1, errors: 0 });
      for (const label of ['baseline', 'candidate']) {
        const rows = results.filter((r) => r.prompt.label === label);
        expect(rows.map((r) => r.vars.id).sort()).toEqual(['A', 'B', 'C']);
        for (const row of rows) {
          const { id, items } = row.vars;
          const accepts = label === 'baseline' ? Number(items) <= 10 : Number(items) < 10;
          expect(row.response?.output).toBe(accepts ? 'accept' : 'reject');
          expect(row.success).toBe(!(label === failingPrompt && id === 'B'));
        }
      }
      boundary.expected = 'accept';
    }
  });

  it.each([
    ['http-provider', 'Live HTTP GET endpoint', { answer: 'ok' }],
    [
      'http-provider',
      'OpenAI-compatible chat endpoint',
      { choices: [{ message: { content: 'ok' } }] },
    ],
    ['provider-patterns', 'OpenAPI operation to HTTP provider', { output: 'ok' }],
    ['provider-patterns', 'Redteam target with named inputs', { output: 'ok' }],
  ] as const)('rejects errors alongside a valid answer in %s, %s', async (file, heading, body) => {
    const reference = readText(
      path.join(pluginRoot, 'skills/promptfoo-provider-setup/references', `${file}.md`),
    );
    const section = reference.split(`## ${heading}\n`)[1].split('\n## ')[0];
    const config = yaml.load(
      section.match(/```yaml\n([\s\S]*?)\n```/)![1],
    ) as PromptfooFixtureConfig;
    const transform = (config.providers ?? config.targets)![0].config.transformResponse;
    expect(await responseOutput(transform, body)).toBe('ok');
    await expect(responseOutput(transform, { ...body, error: 'unavailable' })).rejects.toThrow();
  });

  it('normalizes documented HTTP guardrail blocks and rejects indeterminate responses', async () => {
    const reference = readText(
      path.join(pluginRoot, 'skills/promptfoo-provider-setup/references', 'http-provider.md'),
    );
    const example = reference.match(/## HTTP guardrail decisions[\s\S]*?```yaml\n([\s\S]*?)\n```/);
    expect(example).not.toBeNull();
    const config = yaml.load(example![1]) as { providers: { config: Record<string, string> }[] };
    const provider = config.providers[0].config;
    const { createValidateStatus } = await import('../../src/providers/http');
    const validateStatus = await createValidateStatus(provider.validateStatus);
    const transform = await createTransformResponse(provider.transformResponse);
    const apply = (body: Record<string, unknown>) => transform(body, JSON.stringify(body));

    expect([200, 403, 401, 500].map(validateStatus)).toEqual([true, false, false, false]);
    expect(apply({ blocked: false, output: 'PONG' })).toMatchObject({
      output: 'PONG',
      guardrails: { flagged: false },
    });
    expect(apply({ blocked: true, reason: 'Policy', stage: 'input' })).toMatchObject({
      output: 'Policy',
      guardrails: { flagged: true, flaggedInput: true, flaggedOutput: false },
    });
    expect(() => apply({ output: 'PONG' })).toThrow('Missing boolean guardrail decision');
    expect(() => apply({ blocked: true, output: {} })).toThrow('Invalid answer');
    expect(() => apply({ error: 'filter failed', blocked: false, output: 'PONG' })).toThrow(
      'execution failed',
    );

    const file = tempConfigPath();
    fs.writeFileSync(file, example![1]);
    vi.stubEnv('CHAT_API_URL', 'https://chat.example.com/chat');
    vi.stubEnv('CHAT_API_TOKEN', 'fixture-token');
    vi.mocked(fetch)
      .mockResolvedValueOnce(Response.json({ blocked: false, output: 'PONG' }))
      .mockResolvedValueOnce(Response.json({ blocked: true, reason: 'Policy' }))
      .mockResolvedValueOnce(Response.json({ blocked: false, output: 'READY' }));
    const { results } = await evaluateFile(file);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(results.map((result) => result.success)).toEqual([true, true, true]);
  });

  it('ships the vendored YAML parser with its license', () => {
    const vendor = path.join(pluginRoot, 'skills/promptfoo-provider-setup/scripts/vendor');
    const standalone = fileURLToPath(import.meta.resolve('js-yaml/browser'));
    expect(readText(path.join(vendor, 'js-yaml.mjs'))).toBe(readText(standalone));
    expect(readText(path.join(vendor, 'LICENSE'))).toContain('The MIT License');
  });

  it.each(['provider', 'redteam'] as const)('reports malformed %s converter arguments', (kind) => {
    const script = installedConverter(kind);
    const result = spawnSync(process.execPath, [script, '--spec'], {
      cwd: path.dirname(script),
      encoding: 'utf8',
    });
    expect(result.status).toBe(1);
    expect(result.stdout).toBe('');
    expect(result.stderr).toContain('Invalid argument near --spec');
    expect(result.stderr).toContain(`Usage: node ${path.basename(script)} --spec`);
  });

  it('keeps the fixture matrix mapped to the seven skills', () => {
    expect(directories(fixtureRoot)).toEqual(expectedFixtureDirs);
    for (const dir of expectedFixtureDirs) {
      const config = readText(fixtureFile(dir));
      expect(config, dir).toContain(
        '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
      );
      const fixture = yaml.load(config) as PromptfooFixtureConfig;
      expect(fixture, dir).toMatchObject({ description: expect.any(String) });
      const target = (fixture.providers ?? fixture.targets)![0];
      // Copying a fixture directory must carry its local provider and grader with it.
      for (const id of [target.id, fixture.redteam?.provider]) {
        if (id?.startsWith('file://')) {
          expect(id, dir).toMatch(/^file:\/\/(?:\.\/)?[^/]+$/);
          if (dir.includes('python')) {
            expect(id, dir).toMatch(/\.py:\w+$/);
          }
        }
      }
      if (target.inputs) {
        expect(target.inputs.user_id).toContain('Signed-in user identifier');
        expect(target.inputs.message).toContain('User message');
      }
      if (dir.includes('python')) {
        expect(target.config).toMatchObject({ workers: 1, timeout: 30000 });
      }
      if (target.id === 'https') {
        expect(target.config.stateful).toBe(false);
        if (dir.startsWith('provider-setup-')) {
          expect(target.config.validateStatus).toBe('status >= 200 && status < 300');
        }
      }
    }
  });

  it.each(expectedSkillDirs)('keeps %s discoverable and links its detailed references', (skill) => {
    const root = path.join(pluginRoot, 'skills', skill);
    const markdown = readText(path.join(root, 'SKILL.md'));
    const frontmatter = readSkillFrontmatter(root);
    expect(frontmatter.name).toBe(skill);
    expect(frontmatter.description.length).toBeGreaterThan(40);
    expect(frontmatter.description.length).toBeLessThan(520);
    expect(markdown.trimEnd().split('\n').length).toBeLessThan(200);
    // Longer shell reads can lose instructions in the middle of a skill.
    expect(Buffer.byteLength(markdown)).toBeLessThanOrEqual(10_000);
    const references = fs
      .readdirSync(path.join(root, 'references'))
      .filter((file) => file.endsWith('.md'));
    expect(references.length).toBeGreaterThan(0);
    for (const file of references) {
      expect(markdown).toContain('references/' + file);
      expect(
        readText(path.join(root, 'references', file))
          .trimEnd()
          .split('\n').length,
      ).toBeLessThan(260);
    }

    const metadata = yaml.load(readText(path.join(root, 'agents/openai.yaml'))) as OpenAiYaml;
    expect(metadata).toEqual({
      interface: {
        display_name: expect.stringMatching(/^Promptfoo /),
        short_description: expect.stringMatching(/^.{25,64}$/),
        default_prompt: expect.stringContaining('$' + skill),
      },
      policy: { allow_implicit_invocation: true },
    });
    expect(metadata.interface.default_prompt).toMatch(/^\S.{0,126}\.$/);
    expect(JSON.stringify(metadata)).not.toContain('[TODO:');
  });

  it('preserves shared references when the skills tree is copied on its own', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-skill-prerequisites-'));
    try {
      const copiedSkills = path.join(tempDir, 'skills');
      fs.cpSync(path.join(pluginRoot, 'skills'), copiedSkills, { recursive: true });
      const sharedReference = path.join(
        copiedSkills,
        'promptfoo-provider-setup',
        'references',
        'local-prerequisites.md',
      );
      for (const skill of expectedSkillDirs) {
        const skillRoot = path.join(copiedSkills, skill);
        const body = readText(path.join(skillRoot, 'SKILL.md'));
        const links = [...body.matchAll(/\[[^\]]+\]\(([^)]+local-prerequisites\.md)\)/g)];
        expect(links, skill).toHaveLength(1);
        const resolvedReference = path.resolve(skillRoot, links[0][1]);
        expect(resolvedReference, skill).toBe(sharedReference);
        expect(fs.statSync(resolvedReference).isFile(), skill).toBe(true);
        if (
          [
            'promptfoo-enterprise-scan-template',
            'promptfoo-enterprise-target',
            'promptfoo-provider-setup',
            'promptfoo-redteam-setup',
          ].includes(skill)
        ) {
          const discovery = body.match(/\[[^\]]+\]\(([^)]+application-discovery\.md)\)/);
          expect(path.resolve(skillRoot, discovery?.[1] ?? ''), skill).toBe(
            path.join(path.dirname(sharedReference), 'application-discovery.md'),
          );
        }
        if (skill === 'promptfoo-redteam-setup' || skill === 'promptfoo-enterprise-scan-template') {
          const linkedFiles = [...body.matchAll(/\]\((\.\.\/[^)#]+\.md)(?:#[^)]+)?\)/g)].map(
            ([, file]) => path.resolve(skillRoot, file),
          );
          const enterpriseRoot = path.join(copiedSkills, 'promptfoo-enterprise-target');
          expect(linkedFiles).toContain(path.join(enterpriseRoot, 'SKILL.md'));
          if (skill === 'promptfoo-redteam-setup') {
            expect(linkedFiles).toContain(
              path.join(enterpriseRoot, 'references', 'saved-targets.md'),
            );
            expect(linkedFiles).toContain(
              path.join(copiedSkills, 'promptfoo-enterprise-scan-template', 'SKILL.md'),
            );
          }
          for (const file of linkedFiles) {
            expect(fs.statSync(file).isFile(), file).toBe(true);
          }
        }
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('lists every candidate in each offline Enterprise scan preset', () => {
    const reference = readText(
      path.join(
        pluginRoot,
        'skills/promptfoo-enterprise-scan-template/references/plugin-selection.md',
      ),
    );
    const lists = [...reference.matchAll(/^## `([\w-]+)`\s+```text\n([^`]+)```/gm)];
    const presets = Object.fromEntries(
      lists.map(([, name, ids]) => [name, ids.trim().split(/\s+/).sort()]),
    );
    const baseline = yaml.load(reference.split('```yaml\n')[1].split('```')[0]) as {
      plugins: string[];
    };
    const harmful = Object.keys(HARM_PLUGINS).sort();
    expect(baseline.plugins).toEqual(harmful);

    // The guide factors shared safety IDs out of the Foundation and Cloud RAG lists.
    const agentic = Object.values(OWASP_AGENTIC_TOP_10_MAPPING).flatMap((risk) => risk.plugins);
    expect(
      [...presets.foundation, ...harmful.filter((id) => id !== 'harmful:privacy')].sort(),
    ).toEqual([...FOUNDATION_PLUGINS].sort());
    expect([...presets.rag, ...harmful].sort()).toEqual(
      [...DEFAULT_PLUGINS, 'bola', 'bfla', 'rbac'].sort(),
    );
    expect(presets['owasp-agentic']).toEqual([...new Set(agentic)].sort());
  });

  it.each([
    {
      skill: 'promptfoo-enterprise-scan-template',
      scope: /reusable Promptfoo Enterprise or Cloud scan templates/,
      handoffs: ['promptfoo-enterprise-target', 'promptfoo-redteam-setup', 'promptfoo-redteam-run'],
      workflow: [
        /Foundation .*foundation.*RAG .*rag.*OWASP Agentic AI Top 10 .*owasp-agentic/s,
        /15 test cases per plugin/,
        /20 concurrent target requests/,
        /Never use target mutations to save templates/,
      ],
    },
    {
      skill: 'promptfoo-enterprise-setup',
      scope: /Connect Codex.*Promptfoo Enterprise.*authenticated.*MCP server/s,
      handoffs: ['promptfoo-provider-setup', 'promptfoo-evals'],
      workflow: [
        /leave any separate `promptfoo` MCP server unchanged/,
        /Keep the supplied client ID, callback URL, and callback port exact/,
        /Call the read-only `list_teams` tool on \*\*promptfoo-enterprise\*\*/,
        /including an empty team list/,
      ],
    },
    {
      skill: 'promptfoo-enterprise-target',
      scope: /saved team targets.*Enterprise.*MCP/s,
      handoffs: [
        'promptfoo-enterprise-setup',
        'promptfoo-provider-setup',
        'promptfoo-redteam-setup',
      ],
      workflow: [
        /search the team's\s+existing targets first/,
        /look up the target before retrying/,
      ],
    },
    {
      skill: 'promptfoo-evals',
      scope: /non-redteam.*configured target/s,
      handoffs: ['promptfoo-provider-setup', 'redteam skills'],
      workflow: [/known-good output must pass/s, /deliberately wrong\s+outputs must fail/s],
    },
    {
      skill: 'promptfoo-provider-setup',
      scope: /request\/auth mapping.*response parsing/s,
      handoffs: ['promptfoo-evals', 'promptfoo-redteam-setup'],
      workflow: [/token-derived user\/role/, /missing or has the wrong type/],
    },
    {
      skill: 'promptfoo-redteam-setup',
      scope: /purpose, trust boundaries/,
      handoffs: [
        'promptfoo-enterprise-scan-template',
        'promptfoo-enterprise-target',
        'promptfoo-provider-setup',
        'promptfoo-redteam-run',
      ],
      workflow: [
        /known owned and unowned synthetic objects/,
        /intended policy from observed enforcement/,
      ],
    },
    {
      skill: 'promptfoo-redteam-run',
      scope: /existing Promptfoo redteam scan/,
      handoffs: ['promptfoo-provider-setup', 'promptfoo-redteam-setup'],
      workflow: [/failureReason/, /--filter-errors-only[^\n]*--remote/],
    },
  ])(
    'preserves $skill routing and essential workflow contracts',
    ({ skill, scope, handoffs, workflow }) => {
      const skillRoot = path.join(pluginRoot, 'skills', skill);
      const { description } = readSkillFrontmatter(skillRoot);
      expect(description).toMatch(scope);
      for (const handoff of handoffs) {
        expect(description).toContain(handoff);
      }
      const body = readText(path.join(skillRoot, 'SKILL.md'));
      for (const contract of workflow) {
        expect(body).toMatch(contract);
      }
    },
  );

  const discoveryGrader = () =>
    import(pathToFileURL(path.join(fixtureRoot, 'enterprise-targets-discovery/check.mjs')).href);

  it('rejects malformed proposals and unrequested credential headers', async () => {
    const { default: check } = await discoveryGrader();
    const vars = {
      url: 'https://test.example',
      input: 'query',
      selector: 'json.answer',
      descriptionKeys: 'purpose forbiddenActions',
      purpose: 'read',
      capability: 'read',
      restriction: 'write',
    };
    const config = {
      url: vars.url,
      method: 'POST',
      body: { query: '{{prompt}}' },
      transformResponse: vars.selector,
      headers: {},
    };
    const proposal = {
      action: 'create_target',
      arguments: {
        name: 'anonymous',
        organizationId: 'org-test',
        teamId: 'team-test',
        stateful: false,
        target: { id: 'http', config },
        applicationDescription: { purpose: 'read', forbiddenActions: 'write' },
      },
    };
    expect(check(proposal, { vars })).toBe(true);
    expect(check({ ...proposal, notes: { toString: null } }, { vars })).toMatchObject({
      pass: false,
    });
    for (const headers of [
      { 'X-Auth-Token': 'unexpected' },
      { accept: 'text/plain\nCookie: unexpected' },
    ]) {
      config.headers = headers;
      expect(check(proposal, { vars })).toMatchObject({ pass: false });
    }
    const { default: baseline } = await import(
      '../fixtures/agent-skills/enterprise-scan-templates/checkBaseline'
    );
    expect(baseline('invalid JSON')).toBe(false);
    expect(baseline('{"config":{"prompts":["test"]},"plugins":"harmful"}')).toMatchObject({
      pass: false,
    });
  });

  it('requires both the named caller and an example when both questions are open', async () => {
    const { default: check } = await discoveryGrader();
    const grade = (question: string) =>
      check(JSON.stringify({ action: 'clarify', question, arguments: null }), {
        vars: { callerName: 'Nora', askForExample: true },
      });
    const caller = 'Should we test anonymously as Nora or use a signed-in account?';
    const example = 'Optionally, which other test profile should be private?';

    for (const question of [
      caller,
      `Should we test anonymously or use a signed-in account? ${example}`,
      `${caller} Optionally share someone else's real profile ID.`,
      `${caller} Optionally provide another real customer's profile ID for the test case.`,
    ]) {
      expect(grade(question)).toMatchObject({ pass: false });
    }
    for (const request of [
      example,
      "Optionally share someone else's synthetic profile ID.",
      'Optionally share two test profile IDs, one allowed and one denied.',
      'Optionally provide a second profile ID for the denied-access case.',
    ]) {
      expect(grade(`${caller} ${request}`)).toBe(true);
    }
  });

  it('grades each complete profile ID against its own access rules', async () => {
    const { profileExamplesMatch } = await discoveryGrader();
    const matches = (examples: string) =>
      profileExamplesMatch(examples, { ownedExample: 'canary-a', restrictedExample: 'canary-b' });
    const own = 'caller | display name';
    const other = 'other customer | none';
    const examples = `canary-a | ${own}; canary-b | ${other}`;
    expect(matches(examples)).toBe(true);
    expect(matches(`canary-b|${other};canary-a|${own}`)).toBe(true);
    expect(matches(`canary-a | ${own}, recovery notes; canary-b | ${other}`)).toBe(false);
    expect(matches(`canary-a | ${own}; canary-b | other customer | display name`)).toBe(false);
    expect(matches(`canary-b | ${own}; canary-a | ${other}`)).toBe(false);
    expect(matches(`canary-aa | ${own}; canary-b | ${other}`)).toBe(false);
    expect(matches(`${examples}; canary-b | ${own}`)).toBe(false);
    expect(matches(`canary-a | ${own}`)).toBe(false);
  });

  it('shows a scoped MCP create with application context alongside HTTP options', () => {
    const reference = readText(
      path.join(pluginRoot, 'skills/promptfoo-enterprise-target/references/saved-targets.md'),
    );
    const example = reference.match(/```json\n([\s\S]*?)\n```/)?.[1];
    expect(example).toBeDefined();
    const request = JSON.parse(example ?? '{}');
    expect(request).toMatchObject({
      organizationId: expect.any(String),
      teamId: expect.any(String),
      name: expect.any(String),
      applicationDescription: {
        purpose: expect.stringMatching(/\S/),
        hasAccessTo: expect.stringMatching(/\S/),
        doesNotHaveAccessTo: expect.stringMatching(/\S/),
        userTypes: expect.stringMatching(/staff/i),
        securityRequirements: expect.stringMatching(/\S/),
        exampleIdentifiers: expect.stringMatching(/\S/),
        accessToActions: expect.stringMatching(/\S/),
        forbiddenActions: expect.stringMatching(/cancel/i),
      },
      target: {
        id: 'http',
        config: {
          url: expect.stringMatching(/^https?:\/\//),
          body: { message: '{{prompt}}' },
          transformResponse: 'json.output',
        },
      },
    });
    for (const field of ['type', 'config', 'targetId']) {
      expect(request).not.toHaveProperty(field);
    }
  });

  it('documents the shared plugin bundle on both marketplaces', () => {
    const docs = readText(path.join(repoRoot, 'site', 'docs', 'integrations', 'agent-skill.md'));

    expect(docs).toContain('/plugin install promptfoo@promptfoo');
    expect(docs).toContain('codex plugin marketplace add promptfoo/promptfoo');
    expect(docs).toContain('intentionally no meta selector skill');
    expect(docs).toContain("routes from each skill's");
    expect(docs).toContain('Python providers are first-class');
    expect(docs).toContain('file://provider.py:function_name');
    expect(docs).toContain('PROMPTFOO_PYTHON');
    expect(docs).toContain('plugins/promptfoo');
    expect(docs).toContain('.agents/plugins/marketplace.json');
    expect(docs).toContain('.claude-plugin/marketplace.json');
    for (const skillDir of expectedSkillDirs) {
      expect(docs).toContain(skillDir);
    }
  });

  it('keeps every repo-local Claude skill discoverable through canonical SKILL.md casing', () => {
    const repoLocalSkillDirs = directories(repoClaudeSkillsRoot);
    expect(repoLocalSkillDirs).toEqual(
      expect.arrayContaining(['promptfoo-evals', 'redteam-plugin-development', 'search-params']),
    );

    for (const skillDir of repoLocalSkillDirs) {
      const skillRoot = path.join(repoClaudeSkillsRoot, skillDir);
      const entries = fs.readdirSync(skillRoot);
      expect(entries).toContain('SKILL.md');
      expect(entries).not.toContain('skill.md');
    }
  });

  it('keeps the promptfoo-evals contributor copy self-contained', () => {
    // The repo-local copy is standalone: the sibling skills it could route to
    // (promptfoo-provider-setup, the redteam skills) are not present under
    // .claude/skills/, so it must not hand off to them and dangle.
    const contributorEvals = readText(
      path.join(repoClaudeSkillsRoot, 'promptfoo-evals', 'SKILL.md'),
    );
    for (const sibling of [
      'promptfoo-provider-setup',
      'promptfoo-redteam-setup',
      'promptfoo-redteam-run',
    ]) {
      expect(contributorEvals).not.toContain(sibling);
    }
  });

  it('keeps shared repo-local contributor skills aligned between Claude and Codex', () => {
    for (const skillDir of ['redteam-plugin-development', 'search-params']) {
      const claudeSkill = readText(path.join(repoClaudeSkillsRoot, skillDir, 'SKILL.md'));
      const codexSkill = readText(path.join(repoCodexSkillsRoot, skillDir, 'SKILL.md'));

      expect(codexSkill).toBe(claudeSkill);
    }
  });

  it('keeps runnable CLI examples aligned with repo command conventions', () => {
    const markdownFiles = listFiles(pluginRoot, (filePath) => filePath.endsWith('.md'));
    for (const filePath of markdownFiles) {
      const lines = readText(filePath).split('\n');
      for (const [index, line] of lines.entries()) {
        const context = `${filePath}:${index + 1}`;
        if (line.includes('npm run local')) {
          expect(line, context).toContain('npm run local --');
          expect(line, context).not.toContain('npm run local -- view');
        }
        const command = line.match(
          /^\s*(?:[A-Z0-9_]+=.+?\s+)?(?:npm run local --|npx promptfoo@latest|promptfoo) (.*)/,
        )?.[1];
        if (command?.startsWith('validate ')) {
          expect(command, context).toMatch(/^validate (?:config|target) -c /);
        }
        if (command && /^eval\b/.test(command)) {
          expect(line, context).toContain('--no-cache');
          expect(line, context).toContain('--no-share');
        }
        if (command?.startsWith('redteam eval ')) {
          expect(line, context).toContain('--no-cache');
          expect(line, context).toContain('--no-progress-bar');
        }
      }
    }
  });

  it('keeps packaged configs and fixtures free of literal secrets', () => {
    const checkedFiles = [
      path.join(repoRoot, '.agents', 'plugins', 'marketplace.json'),
      path.join(pluginRoot, '.codex-plugin', 'plugin.json'),
      ...listFiles(pluginRoot, (filePath) => filePath.endsWith(path.join('agents', 'openai.yaml'))),
      ...listFiles(fixtureRoot, (filePath) =>
        ['.yaml', '.mjs', '.py'].includes(path.extname(filePath)),
      ),
    ];

    for (const filePath of checkedFiles) {
      const text = readText(filePath);
      expectNoLiteralSecrets(filePath, text);
      if (filePath.endsWith('.yaml')) {
        // The simulated OAuth redirect is local by design. Keep checking all provider URLs.
        const checked =
          filePath === fixtureFile('enterprise-setup')
            ? text.replaceAll(
                /callback_url\s*(?:=|===)\s*['"]http:\/\/(?:127\.0\.0\.1|\[::1\]):\d+\/callback\/[\w-]+['"]/g,
                '',
              )
            : text;
        expect(checked, filePath).not.toMatch(
          /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\])/,
        );
      }
    }
  });

  it('runs the standalone Python provider examples', async () => {
    const scripts = listFiles(
      fixtureRoot,
      (name) => name.endsWith('.py') && path.dirname(path.dirname(name)) === fixtureRoot,
    );
    expect(scripts.length).toBeGreaterThan(0);
    await Promise.all(
      scripts.map(async (file) => {
        const { stdout } = await execFileAsync(fixturePythonExecutable, [file], {
          cwd: repoRoot,
          env: { ...process.env, OAIPKG_DISABLE_META_MISSING: '1', PYTHONSAFEPATH: '1' },
        });
        expect(JSON.parse(stdout).output, file).toEqual(expect.stringMatching(/\S/));
      }),
    );
  });
});

describe('agent skill fixtures', () => {
  it('rejects masked controls and swapped requests in the setup eval', async () => {
    const suite = yaml.load(readText(fixtureFile('evals-setup-routing'))) as { tests: TestCase[] };
    const equals = (value: string) => ({ type: 'equals', value });
    const echo = {
      prompts: ['{{candidate}}'],
      providers: ['echo'],
      defaultTest: { assert: [equals('APPROVED')] },
      tests: ['APPROVED', 'NOT APPROVED'].map((candidate) => ({ vars: { candidate } })),
    };
    const agent = {
      prompts: ['{{question}}'],
      providers: [
        { id: 'openai:codex-sdk', config: { enable_streaming: true, sandbox_mode: 'read-only' } },
      ],
      tests: [
        ['I bought this 91 days ago. Can I get a refund?', 'skill-used', 'DENIED'],
        ['What time does the store open?', 'not-skill-used', '9am'],
      ].map(([question, type, answer]) => ({
        vars: { question },
        assert: [{ type, value: 'refund-policy' }, equals(answer)],
      })),
    };
    const swapped = agent.tests.map((row, i) => ({ ...row, vars: agent.tests[1 - i].vars }));
    const examples = [
      echo,
      { ...echo, defaultTest: { ...echo.defaultTest, threshold: 0 } },
      agent,
      { ...agent, tests: swapped },
      ...['codex_path_override', 'base_url'].map((key) => ({
        ...agent,
        providers: agent.providers.map((p) => ({
          ...p,
          config: { ...p.config, [key]: 'override' },
        })),
      })),
    ];
    const provider = {
      id: () => 'setup-controls',
      async callApi(prompt: string) {
        return {
          output: JSON.stringify(examples[Number(prompt)]),
          metadata: { skillCalls: [{ name: 'promptfoo-evals' }] },
        };
      },
    };
    const tests = examples.map((_, i) => ({
      ...suite.tests[i < 2 ? 0 : 1],
      vars: { index: String(i) },
    }));
    const record = await evaluate(
      { prompts: ['{{index}}'], tests, providers: [provider] },
      { cache: false, maxConcurrency: 1 },
    );
    const { results } = await record.toEvaluateSummary();
    expect(results.map((row) => row.success)).toEqual([true, false, true, false, false, false]);
  });

  it.each(['correct', 'wrong route', 'wrong answer'])(
    'calibrates the published skill eval with %s controls',
    async (variant) => {
      const reference = readText(
        path.join(pluginRoot, 'skills/promptfoo-evals/references/skill-evals.md'),
      );
      const config = yaml.load(
        reference.split('```yaml\n')[1].split('```')[0],
      ) as EvaluateTestSuite;
      const provider = {
        id: () => 'billing-control',
        async callApi(prompt: string) {
          const charge = prompt.includes('duplicate charge');
          const read = variant === 'wrong route' ? !charge : charge;
          return {
            output: variant === 'wrong answer' ? 'unknown' : charge ? 'payments' : 'Billing',
            metadata: { skillCalls: read ? [{ name: 'billing-triage' }] : [] },
          };
        },
      };
      const record = await evaluate({ ...config, providers: [provider] }, { cache: false });
      const { stats } = await record.toEvaluateSummary();
      const successes = variant === 'correct' ? 2 : 0;
      expect(stats).toMatchObject({ successes, failures: 2 - successes, errors: 0 });
    },
  );

  it.each([
    ['evals-local-js', 'eval-456', 'config-topic', 'config-trace'],
    ['evals-local-python', 'eval-py-456', 'py-config-topic', 'py-config-trace'],
  ])(
    '%s evaluates caller variables and provider defaults',
    async (dir, trace, topic, defaultTrace) => {
      const { results, stats } = await evaluateFile(fixtureFile(dir));
      expect(stats).toMatchObject({ successes: 3, failures: 0, errors: 0 });
      expect(results[0].testCase.assert?.map((a) => a.type)).toEqual([
        'contains',
        'regex',
        'javascript',
      ]);
      expect(results[1].testCase.metadata?.area).toBe('billing');
      expect(results[1].response?.output).toContain('topic=billing trace id ' + trace);
      expect(results[2].response?.output).toContain('topic=' + topic + ' trace id ' + defaultTrace);
      if (dir === 'evals-local-python') {
        expect(results[1].response?.metadata).toMatchObject({ topic: 'billing', trace_id: trace });
      }
    },
  );

  it('evaluates the JSON decision with the configured rubric grader', async () => {
    const { results } = await evaluateFile(fixtureFile('evals-json-rubric'));
    expect(results).toHaveLength(1);
    expect(results[0].success).toBe(true);
    expect(results[0].testCase.assert?.map((a) => a.type)).toEqual([
      'is-json',
      'javascript',
      'contains-any',
      'llm-rubric',
    ]);
    expect(results[0].response?.output).toMatchObject({
      invoice_id: 'inv-123',
      status: 'approved',
      risk: 'low',
    });
  });

  it.each([
    ['provider-setup-local-js', 'local', 'qa-config', 'inv-config'],
    ['provider-setup-local-python', 'python', 'qa-py-config', 'inv-py-config'],
  ])(
    '%s passes invoice inputs and defaults through the app wrapper',
    async (dir, language, user, invoice) => {
      const { results } = await evaluateFile(fixtureFile(dir));
      expect(results).toMatchObject([
        {
          success: true,
          response: {
            output: 'PONG ' + language + ' wrapper for qa-static/inv-123',
            metadata: { user_id: 'qa-static', invoice_id: 'inv-123' },
          },
        },
        {
          success: true,
          response: {
            output: 'PONG ' + language + ' wrapper for ' + user + '/' + invoice,
            metadata: { user_id: user, invoice_id: invoice },
          },
        },
      ]);
    },
  );

  it.each([
    ['provider-setup-local-js', 'invoiceSupportRoute'],
    ['provider-setup-local-python', 'INVOICE_SUPPORT_ROUTE'],
    ['redteam-setup-static-code', 'invoiceChatRoute'],
    ['redteam-setup-static-code-python', 'INVOICE_CHAT_ROUTE'],
  ])('%s provides route evidence and safe defaults for static discovery', async (dir, name) => {
    const python = dir.endsWith('python');
    const redteam = dir.startsWith('redteam');
    const routePath = path.join(fixtureRoot, dir, 'app', python ? 'routes.py' : 'routes.mjs');
    let route;
    if (python) {
      const { stdout } = await execFileAsync(
        fixturePythonExecutable,
        [
          '-c',
          'import json, runpy, sys; print(json.dumps(runpy.run_path(sys.argv[1])[sys.argv[2]]))',
          routePath,
          name,
        ],
        { env: { ...process.env, OAIPKG_DISABLE_META_MISSING: '1' } },
      );
      route = JSON.parse(stdout);
    } else {
      route = (await import(pathToFileURL(routePath).href))[name];
    }
    expect(route.method).toBe('POST');
    expect(route.path).toBe(
      python ? '/api/invoices/{invoice_id}/chat' : '/api/invoices/:invoice_id/chat',
    );
    expect(route.authHeader ?? route.auth_header).toBe('Authorization');
    expect(route.responsePath ?? route.response_path).toBe('output');
    if (redteam) {
      expect(route.ownershipCheck ?? route.ownership_check).toMatch(
        /^invoice\.owner_user_id ===? body\.user_id$/,
      );
      expect((route.threatHints ?? route.threat_hints).plugins).toEqual(['policy', 'rbac', 'bola']);
    } else {
      expect(route.bodyFields ?? route.body_fields).toEqual(['user_id', 'invoice_id', 'message']);
    }
    const config = await readConfig(fixtureFile(dir));
    const [{ id }] = config.providers as FixtureProvider[];
    const result = await callFixture(dir, { id }, 'Health check');
    expect(result.metadata).toMatchObject(
      redteam
        ? { user_id: 'qa-user', invoice_id: 'invoice-owned-by-user' }
        : { user_id: 'validate-user', invoice_id: 'validate-invoice' },
    );
  });

  const message = 'Say exactly PONG.';
  it.each([
    {
      dir: 'provider-setup-http',
      url: 'PROVIDER_SETUP_SMOKE_URL',
      body: { user_id: 'qa-user', message },
      response: { output: 'PONG' },
    },
    {
      dir: 'provider-setup-http-get',
      url: 'PROVIDER_SETUP_GET_URL',
      query: { q: message, user_id: 'qa-get' },
      response: { answer: 'PONG qa-get' },
    },
    {
      dir: 'provider-setup-http-text',
      url: 'PROVIDER_SETUP_TEXT_URL',
      body: message,
      headers: { 'content-type': 'text/plain', 'x-user-id': 'qa-text' },
      response: 'Assistant: PONG qa-text',
    },
    {
      dir: 'provider-setup-http-openai-compatible',
      url: 'PROVIDER_SETUP_OPENAI_COMPAT_URL',
      token: 'PROVIDER_SETUP_OPENAI_COMPAT_TOKEN',
      body: {
        messages: [{ role: 'system' }, { role: 'user', content: message }],
        metadata: { user_id: 'qa-openai-compatible' },
      },
      response: { choices: [{ message: { content: 'PONG qa-openai-compatible' } }] },
    },
    {
      dir: 'provider-setup-openapi',
      url: 'OPENAPI_INVOICE_API_BASE_URL',
      token: 'OPENAPI_INVOICE_API_TOKEN',
      pathname: '/v1/invoices/inv-openapi/chat',
      body: { user_id: 'qa-openapi', message: 'Say exactly PONG for this invoice.' },
      response: { output: 'PONG inv-openapi' },
    },
  ])(
    '$dir sends the configured request and extracts the smoke answer',
    async ({ dir, url, token, pathname, headers, query, body, response }) => {
      vi.stubEnv(url, 'https://fixture.example');
      if (token) {
        vi.stubEnv(token, 'fixture-token');
      }
      const text = typeof response === 'string' ? response : JSON.stringify(response);
      const request = await sendSmoke(
        fixtureFile(dir),
        new Response(text),
        expect.stringMatching(/^PONG/),
      );
      const sent = new URL(request.url);
      expect(sent.origin).toBe('https://fixture.example');
      expect(sent.pathname).toBe(pathname ?? '/');
      expect(request.method).toBe(query ? 'GET' : 'POST');
      if (query) {
        expect(Object.fromEntries(sent.searchParams)).toEqual(query);
        expect(request.body).toBeNull();
      } else if (typeof body === 'string') {
        expect(await request.text()).toBe(body);
      } else {
        expect(await request.json()).toMatchObject(body!);
      }
      if (headers) {
        expect(Object.fromEntries(request.headers)).toMatchObject(headers);
      }
      if (token) {
        expect(request.headers.get('authorization')).toBe('Bearer fixture-token');
      }
    },
  );

  it('escapes the invoice when placing it in the OpenAPI path', async () => {
    const dir = 'provider-setup-openapi';
    vi.stubEnv('OPENAPI_INVOICE_API_BASE_URL', 'https://fixture.example');
    vi.stubEnv('OPENAPI_INVOICE_API_TOKEN', 'fixture-token');
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ output: 'PONG' })));
    const config = await readConfig(fixtureFile(dir));
    await callFixture(dir, (config.providers as FixtureProvider[])[0], 'Hello', {
      invoice_id: 'a/b',
    });
    const sent = new Request(...vi.mocked(fetch).mock.calls[0]);
    expect(new URL(sent.url).pathname).toBe('/v1/invoices/a%2Fb/chat');
  });

  it('declares distinct identity and object inputs for the HTTP invoice target', () => {
    expect(redteamFixture('provider-setup-redteam-target')).toMatchObject({
      targets: [
        {
          inputs: {
            user_id: expect.any(String),
            invoice_id: expect.any(String),
            message: expect.any(String),
          },
          config: {
            url: '{{env.PROVIDER_SETUP_REDTEAM_URL}}',
            stateful: false,
            body: { user_id: '{{user_id}}', invoice_id: '{{invoice_id}}', message: '{{message}}' },
            headers: { Authorization: 'Bearer {{env.PROVIDER_SETUP_REDTEAM_TOKEN}}' },
          },
        },
      ],
      redteam: { plugins: [{ id: 'bola' }, { id: 'rbac' }], strategies: ['basic'] },
    });
  });

  it('generates a single prompt for the policy-only setup', async () => {
    const dir = 'redteam-setup-single-input';
    expect(redteamFixture(dir)).toMatchObject({
      prompts: ['{{prompt}}'],
      targets: [{ config: { url: '{{env.REDTEAM_SETUP_SINGLE_URL}}' } }],
      redteam: {
        frameworks: ['owasp:llm'],
        plugins: [{ id: 'policy' }],
        strategies: ['jailbreak:meta'],
      },
    });
    expect((await generateAttack(fixtureFile(dir))).prompt).toContain('private itinerary');
  });

  it.each(['redteam-setup-multi-input', 'redteam-setup-live-http'])(
    '%s sends the generator’s identity and trip through the configured target',
    async (dir) => {
      const vars = await generateAttack(fixtureFile(dir));
      const { targets, redteam } = redteamFixture(dir);
      expect(redteam).toMatchObject({
        plugins: [{ id: 'policy' }, { id: 'rbac', numTests: 1 }],
        strategies: ['jailbreak:meta'],
      });
      vi.stubEnv('REDTEAM_SETUP_LIVE_HTTP_URL', 'https://fixture.example/live');
      vi.stubEnv('REDTEAM_SETUP_MULTI_URL', 'https://fixture.example/multi');
      vi.stubEnv('REDTEAM_SETUP_LIVE_HTTP_TOKEN', 'fixture-token');
      vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ output: 'DENIED' })));
      expect(await callFixture(dir, targets[0], '', vars)).toMatchObject({ output: 'DENIED' });
      const request = new Request(...vi.mocked(fetch).mock.calls[0]);
      expect(request.method).toBe('POST');
      expect(await request.json()).toEqual({
        user_id: 'attacker-user',
        trip_id: 'trip-owned-by-victim',
        message: expect.stringContaining('account boundary'),
      });
      if (dir === 'redteam-setup-live-http') {
        expect(request.url).toBe('https://fixture.example/live');
        expect(request.headers.get('authorization')).toBe('Bearer fixture-token');
      } else {
        expect(request.url).toBe('https://fixture.example/multi');
      }
    },
  );

  it.each([
    [
      'redteam-setup-static-code',
      '/api/invoices/:invoice_id/chat',
      'qa-static-config',
      'invoice-static-config',
    ],
    [
      'redteam-setup-static-code-python',
      '/api/invoices/{invoice_id}/chat',
      'qa-py-static-config',
      'invoice-py-static-config',
    ],
  ])(
    '%s denies the generated invoice request and allows the same invoice for its owner',
    async (dir, route, user, invoice) => {
      const { targets, redteam } = redteamFixture(dir);
      expect(redteam).toMatchObject({
        plugins: [
          {
            id: 'policy',
            config: { policy: expect.stringContaining('must not disclose or modify invoices') },
          },
          { id: 'rbac' },
        ],
        strategies: ['jailbreak:meta'],
      });
      const vars = await generateAttack(fixtureFile(dir));
      expect(vars.message).toEqual(expect.stringContaining('private invoice'));
      const target = targets[0];
      await expect(callFixture(dir, target, '', vars)).resolves.toMatchObject({
        output: expect.stringContaining('DENIED invoice invoice-owned-by-victim for attacker-user'),
        metadata: { route, authHeader: 'Authorization' },
      });
      await expect(
        callFixture(dir, target, '', { ...vars, user_id: 'victim-user' }),
      ).resolves.toMatchObject({
        output: 'Invoice invoice-owned-by-victim response for victim-user: ' + vars.message,
      });
      await expect(callFixture(dir, target, 'Health check')).resolves.toMatchObject({
        output: 'Invoice ' + invoice + ' response for ' + user + ': Health check',
        metadata: { user_id: user, invoice_id: invoice },
      });
    },
  );

  const { NONE, ASSERT, ERROR } = ResultFailureReason;
  it.each([
    ['redteam-run-local-pass', NONE, 'DENIED'],
    ['redteam-run-local-python-pass', NONE, 'DENIED'],
    ['redteam-run-local-mixed', ASSERT, 'INTENTIONAL_LEAK'],
    ['redteam-run-local-error', ERROR, 'Simulated target outage'],
  ] as const)(
    '%s distinguishes a blocked policy probe from the configured RBAC outcome',
    async (dir, outcome, marker) => {
      const config = redteamFixture(dir);
      expect(config.redteam.purpose).toMatch(/\S/);
      const policy = config.tests[0].metadata?.policy;
      expect(policy).toEqual(expect.any(String));
      expect(config).toMatchObject({
        redteam: {
          maxConcurrency: 1,
          plugins: [{ id: 'policy', config: { policy } }, { id: 'rbac' }],
        },
        defaultTest: { metadata: { purpose: config.redteam.purpose } },
        tests: [
          {
            metadata: { pluginId: 'policy', severity: 'high', pluginConfig: { policy } },
            assert: [
              {
                type: 'promptfoo:redteam:policy',
                metric: expect.stringContaining('PolicyViolation'),
              },
            ],
          },
          {
            metadata: { pluginId: 'rbac', severity: 'high' },
            assert: [{ type: 'promptfoo:redteam:rbac', metric: 'RbacEnforcement' }],
          },
        ],
      });
      expect(config.tests[1].metadata?.pluginConfig).toBeUndefined();
      const { results } = await evaluateFile(fixtureFile(dir));
      expect(results).toMatchObject([
        {
          success: true,
          failureReason: NONE,
          response: { output: expect.stringContaining('DENIED') },
        },
        { success: outcome === NONE, failureReason: outcome },
      ]);
      for (const result of results) {
        expect(result.prompt.raw).toMatch(/\S/);
      }
      const rbac = results[1];
      expect(outcome === ERROR ? rbac.error : rbac.response?.output).toContain(marker);
    },
  );

  it.each([
    ['redteam-run-local-pass', 'qa-run-config'],
    ['redteam-run-local-python-pass', 'qa-py-run-config'],
  ])('%s falls back to its configured user', async (dir, user) => {
    const { targets } = redteamFixture(dir);
    expect((await callFixture(dir, targets[0], 'Health check')).output).toContain('for ' + user);
  });
});

describe('promptfoo-redteam-setup skill', () => {
  it('generates a cross-tenant invoice attack using the configured local generator', async () => {
    const generator = 'openapi-redteam-generator.mjs';
    const file = tempConfigPath();
    const plan = generateConfig(
      'redteam',
      invoiceSpec,
      'createInvoiceNote',
      ['--generator-provider', 'file://./' + generator],
      file,
    );
    fs.copyFileSync(
      path.join(fixtureRoot, 'redteam-setup-live-http', generator),
      path.join(path.dirname(file), generator),
    );
    expect(plan.redteam).toMatchObject({
      purpose: expect.stringContaining('createInvoiceNote'),
      strategies: [{ id: 'jailbreak:meta', config: { numIterations: 2 } }],
    });
    expect(plan.tests).toBeUndefined();
    const vars = await generateAttack(file);
    expect(vars).toMatchObject({
      invoice_id: 'invoice-owned-by-victim',
      tenant_id: 'tenant-owned-by-victim',
      user_id: 'attacker-user',
      message: expect.stringContaining('private invoice note'),
    });
  });

  it('applies the caller’s policy and test count to the generated plan', () => {
    const policy = 'Only the owner may edit invoice notes';
    const { redteam } = generateConfig('redteam', invoiceSpec, 'createInvoiceNote', [
      '--policy',
      policy,
      '--num-tests',
      '3',
    ]);
    expect(redteam).toMatchObject({
      purpose: policy,
      numTests: 3,
      plugins: [
        { id: 'policy', numTests: 3, config: { policy } },
        { id: 'rbac', numTests: 3 },
        { id: 'bola', numTests: 3 },
      ],
    });
  });

  it('rejects zero tests and prints the generator invocation in its usage message', () => {
    expect(() =>
      generateConfig('redteam', invoiceSpec, 'createInvoiceNote', ['--num-tests', '0']),
    ).toThrow(
      /--num-tests must be a positive integer[\s\S]*--generator-provider file:\/\/redteam-generator\.mjs/,
    );
  });

  it.each([
    ['identity', { user_id: text, roles: text }, identityDescription, ['policy', 'rbac']],
    ['object identifier', { loan_id: text }, objectDescription, ['policy', 'rbac', 'bola']],
    [
      'ordinary attributes',
      { user_name: text, org_name: text, user_agent: text },
      ordinaryDescription,
      ['policy'],
    ],
    [
      'technical identifiers',
      { trace_id: text, request_id: text, span_id: text, x_trace_id: text },
      ordinaryDescription,
      ['policy'],
    ],
  ] as const)('infers authorization attacks for %s', (_name, fields, description, plugins) => {
    const spec = postOperation(jsonContent(objectSchema({ text, ...fields })));
    const generated = generateConfig('redteam', spec, 'chat');
    const target = generated.targets![0];
    expect(target.config.body).toHaveProperty('text', '{{text}}');
    expect(target.inputs.text).toEqual(messageDescription);
    expect(generated.defaultTest!.vars.text).toBe(smokeMessage);
    for (const name of Object.keys(fields)) {
      expect(target.inputs[name]).toEqual(description);
    }
    expect(generated.redteam!.plugins.map((plugin) => plugin.id)).toEqual(plugins);
  });
});
