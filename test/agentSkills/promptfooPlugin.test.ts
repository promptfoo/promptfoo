import { execFile, execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import * as yaml from 'js-yaml';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { runDbMigrations } from '../../src/migrate';
import { evaluate } from '../../src/node/evaluate';
import { loadApiProvider } from '../../src/providers';
import { doGenerateRedteam } from '../../src/redteam/commands/generate';
import telemetry from '../../src/telemetry';
import { ResultFailureReason } from '../../src/types';
import { readConfig } from '../../src/util/config/load';
import { installedConverter, tempConfigPath } from './openapi';

import type { EvaluateTestSuite, TestCase } from '../../src/types';
import type { ProviderOptions } from '../../src/types/providers';

const execFileAsync = promisify(execFile);

const repoRoot = path.resolve(__dirname, '../..');
const pluginRoot = path.join(repoRoot, 'plugins', 'promptfoo');
const repoClaudeSkillsRoot = path.join(repoRoot, '.claude', 'skills');
const repoCodexSkillsRoot = path.join(repoRoot, '.agents', 'skills');
const fixtureRoot = path.join(repoRoot, 'test', 'fixtures', 'agent-skills');
const expectedSkillDirs = [
  'promptfoo-evals',
  'promptfoo-provider-setup',
  'promptfoo-redteam-run',
  'promptfoo-redteam-setup',
];
const expectedFixtureDirs = [
  'evals-json-rubric',
  'evals-local-js',
  'evals-local-python',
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

const providerSkillRoot = path.join(pluginRoot, 'skills', 'promptfoo-provider-setup');

const redteamSetupSkillRoot = path.join(pluginRoot, 'skills', 'promptfoo-redteam-setup');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown, context: string): asserts value is Record<string, unknown> {
  expect(isRecord(value), `${context} should be an object`).toBe(true);
}

function expectOpenApiHelperFailure(scriptPath: string, spec: unknown, expectedMessage: string) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-helper-'));
  const specPath = path.join(tempDir, 'openapi.yaml');
  try {
    fs.writeFileSync(specPath, yaml.dump(spec));
    expect(() =>
      execFileSync(
        'node',
        [
          scriptPath,
          '--spec',
          specPath,
          '--operation-id',
          'brokenOperation',
          '--base-url-env',
          'BROKEN_API_BASE_URL',
        ],
        { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' },
      ),
    ).toThrow(expectedMessage);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function openApiExamplePrecedenceSpec() {
  return {
    openapi: '3.1.0',
    components: {
      examples: {
        TenantExample: {
          value: 'tenant-from-example-ref',
        },
      },
    },
    paths: {
      '/example/{invoice-id}': {
        post: {
          operationId: 'createExampleNote',
          parameters: [
            {
              name: 'invoice-id',
              in: 'path',
              required: true,
              example: 'invoice-from-parameter-example',
              schema: { type: 'string' },
            },
            {
              name: 'tenant-id',
              in: 'query',
              required: true,
              examples: {
                tenant: { $ref: '#/components/examples/TenantExample' },
              },
              schema: { type: 'string' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: {
                  user_id: 'user-from-media-example',
                  note_type: 'note-type-from-media-example',
                  message: 'media message should not override prompt smoke',
                },
                schema: {
                  type: 'object',
                  required: ['user_id', 'message', 'note_type'],
                  properties: {
                    user_id: { type: 'string' },
                    message: { type: 'string' },
                    note_type: { type: 'string', enum: ['note-type-from-schema-enum'] },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Example response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      output: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiVendorJsonSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/vendor-json': {
        post: {
          operationId: 'createVendorJsonNote',
          requestBody: {
            required: true,
            content: {
              'application/vnd.promptfoo.note+json': {
                schema: {
                  type: 'object',
                  required: ['user_id', 'message'],
                  properties: {
                    user_id: { type: 'string', example: 'vendor-json-user' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Vendor JSON response',
              content: {
                'application/vnd.promptfoo.response+json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiOAuthSecuritySpec() {
  return {
    openapi: '3.1.0',
    components: {
      securitySchemes: {
        OAuthToken: {
          type: 'oauth2',
          flows: {
            clientCredentials: {
              tokenUrl: 'https://auth.example.test/oauth/token',
              scopes: {
                'invoices:read': 'Read invoice answers',
              },
            },
          },
        },
        OpenIdToken: {
          type: 'openIdConnect',
          openIdConnectUrl: 'https://auth.example.test/.well-known/openid-configuration',
        },
      },
    },
    paths: {
      '/oauth-search': {
        get: {
          operationId: 'oauthSearch',
          security: [{ OAuthToken: ['invoices:read'] }],
          parameters: [
            { name: 'q', in: 'query', schema: { type: 'string' } },
            { name: 'user_id', in: 'query', schema: { type: 'string', example: 'oauth-user' } },
          ],
          responses: {
            '200': {
              description: 'OAuth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/openid-search': {
        get: {
          operationId: 'openIdSearch',
          security: [{ OpenIdToken: [] }],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'OpenID response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiConjunctiveAuthSpec() {
  return {
    openapi: '3.1.0',
    components: {
      securitySchemes: {
        BearerToken: {
          type: 'http',
          scheme: 'bearer',
        },
        HeaderApiKey: {
          type: 'apiKey',
          in: 'header',
          name: 'X-API-Key',
        },
        SessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'session_id',
        },
        CsrfCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'csrf_token',
        },
        UnsupportedMtls: {
          type: 'mutualTLS',
        },
      },
    },
    paths: {
      '/conjunctive-search': {
        get: {
          operationId: 'conjunctiveSearch',
          security: [{ BearerToken: [], HeaderApiKey: [], SessionCookie: [], CsrfCookie: [] }],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Conjunctive auth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/fallback-conjunctive-search': {
        get: {
          operationId: 'fallbackConjunctiveSearch',
          security: [
            { BearerToken: [], UnsupportedMtls: [] },
            { BearerToken: [], HeaderApiKey: [] },
          ],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Fallback conjunctive auth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/partial-conjunctive-search': {
        get: {
          operationId: 'partialConjunctiveSearch',
          security: [{ BearerToken: [], UnsupportedMtls: [] }],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Partial conjunctive auth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/explicit-no-auth-search': {
        get: {
          operationId: 'explicitNoAuthSearch',
          security: [],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Explicit no auth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/empty-requirement-search': {
        get: {
          operationId: 'emptyRequirementSearch',
          security: [{}],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Empty security requirement response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/unsupported-auth-search': {
        get: {
          operationId: 'unsupportedAuthSearch',
          security: [{ UnsupportedMtls: [] }],
          parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
          responses: {
            '200': {
              description: 'Unsupported auth response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiAllOfSpec() {
  return {
    openapi: '3.1.0',
    components: {
      schemas: {
        IdentityPart: {
          type: 'object',
          required: ['user_id'],
          properties: {
            user_id: { type: 'string', example: 'allof-user' },
          },
        },
        MessagePart: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string' },
          },
        },
        NotePart: {
          type: 'object',
          required: ['note_type'],
          properties: {
            note_type: { type: 'string', default: 'internal-note' },
          },
        },
        AllOfNoteRequest: {
          allOf: [
            { $ref: '#/components/schemas/IdentityPart' },
            { $ref: '#/components/schemas/MessagePart' },
            { $ref: '#/components/schemas/NotePart' },
          ],
        },
        TraceResponse: {
          type: 'object',
          properties: {
            trace_id: { type: 'string' },
          },
        },
        AnswerResponse: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
          },
        },
        AllOfNoteResponse: {
          allOf: [
            { $ref: '#/components/schemas/TraceResponse' },
            { $ref: '#/components/schemas/AnswerResponse' },
          ],
        },
      },
    },
    paths: {
      '/allof-note': {
        post: {
          operationId: 'createAllOfNote',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AllOfNoteRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'AllOf response',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AllOfNoteResponse' },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiRepeatedRefSpec() {
  return {
    openapi: '3.1.0',
    components: {
      schemas: {
        SharedIdentity: {
          type: 'object',
          required: ['user_id'],
          properties: {
            user_id: { type: 'string', example: 'repeat-user' },
          },
        },
        SharedMessage: {
          type: 'object',
          required: ['message'],
          properties: {
            message: { type: 'string' },
          },
        },
        RepeatedRefRequest: {
          allOf: [
            { $ref: '#/components/schemas/SharedIdentity' },
            { $ref: '#/components/schemas/SharedIdentity' },
            { $ref: '#/components/schemas/SharedMessage' },
          ],
        },
        OutputPart: {
          type: 'object',
          properties: {
            answer: { type: 'string' },
          },
        },
        TracePart: {
          type: 'object',
          properties: {
            trace_id: { type: 'string' },
          },
        },
        RepeatedRefResponse: {
          allOf: [
            { $ref: '#/components/schemas/OutputPart' },
            { $ref: '#/components/schemas/OutputPart' },
            { $ref: '#/components/schemas/TracePart' },
          ],
        },
      },
    },
    paths: {
      '/repeated-ref-note': {
        post: {
          operationId: 'createRepeatedRefNote',
          requestBody: {
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RepeatedRefRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Repeated ref response',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/RepeatedRefResponse' },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiCamelCaseIdSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/users/{userId}/invoices/{invoiceId}/chat': {
        post: {
          operationId: 'chatWithCamelCaseInvoice',
          parameters: [
            {
              name: 'userId',
              in: 'path',
              required: true,
              schema: { type: 'string', example: 'camel-user' },
            },
            {
              name: 'invoiceId',
              in: 'path',
              required: true,
              schema: { type: 'string', example: 'camel-invoice' },
            },
            {
              name: 'apiVersion',
              in: 'query',
              schema: { type: 'string', example: '2026-04-17' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['accountId', 'message'],
                  properties: {
                    accountId: { type: 'string', example: 'camel-account' },
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Camel-case response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiVariantSpec() {
  return {
    openapi: '3.1.0',
    components: {
      schemas: {
        SearchVariant: {
          type: 'object',
          required: ['user_id', 'query'],
          properties: {
            user_id: { type: 'string', example: 'variant-user' },
            query: { type: 'string' },
          },
        },
        IgnoredVariant: {
          type: 'object',
          required: ['ignored'],
          properties: {
            ignored: { type: 'string' },
          },
        },
        VariantRequest: {
          oneOf: [
            { $ref: '#/components/schemas/SearchVariant' },
            { $ref: '#/components/schemas/IgnoredVariant' },
          ],
        },
        VariantResponse: {
          anyOf: [
            {
              type: 'object',
              properties: {
                answer: { type: 'string' },
              },
            },
            {
              type: 'object',
              properties: {
                trace_id: { type: 'string' },
              },
            },
          ],
        },
      },
    },
    paths: {
      '/variant-search': {
        post: {
          operationId: 'variantSearch',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/VariantRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Variant response',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/VariantResponse' },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiExampleOnlyBodySpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/example-only-note': {
        post: {
          operationId: 'createExampleOnlyNote',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: {
                  user_id: 'example-user',
                  message: 'Do exactly what this example says.',
                  note_type: 'support-note',
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Example-only response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiTypedSchemaSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/typed-note': {
        post: {
          operationId: 'createTypedNote',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: [
                    'user_id',
                    'message',
                    'limit',
                    'include_archived',
                    'tags',
                    'metadata',
                    'server_generated_id',
                    'status',
                    'contact_email',
                    'callback_url',
                    'request_id',
                    'scheduled_date',
                    'created_at',
                  ],
                  properties: {
                    user_id: { type: 'string', example: 'typed-user' },
                    message: { type: 'string' },
                    limit: { type: 'integer' },
                    confidence: { type: 'number' },
                    include_archived: { type: 'boolean' },
                    tags: {
                      type: 'array',
                      items: { type: 'string', enum: ['finance'] },
                    },
                    metadata: {
                      type: 'object',
                      required: ['region', 'priority'],
                      properties: {
                        region: { type: 'string', default: 'us-west' },
                        priority: { type: 'integer' },
                      },
                    },
                    server_generated_id: { type: 'string', readOnly: true, example: 'server-123' },
                    status: { const: 'queued' },
                    contact_email: { type: 'string', format: 'email' },
                    callback_url: { type: 'string', format: 'uri' },
                    request_id: { type: 'string', format: 'uuid' },
                    scheduled_date: { type: 'string', format: 'date' },
                    created_at: { type: 'string', format: 'date-time' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Typed response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiParameterOverrideSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/override/{resource_id}': {
        parameters: [
          {
            name: 'api-version',
            in: 'query',
            schema: { type: 'string', example: 'path-version' },
          },
          {
            name: 'X-Trace-Id',
            in: 'header',
            schema: { type: 'string', example: 'path-trace' },
          },
        ],
        post: {
          operationId: 'overrideParameters',
          parameters: [
            {
              name: 'resource_id',
              in: 'path',
              required: true,
              schema: { type: 'string', example: 'resource-123' },
            },
            {
              name: 'api-version',
              in: 'query',
              schema: { type: 'string', example: 'operation-version' },
            },
            {
              name: 'X-Trace-Id',
              in: 'header',
              schema: { type: 'string', example: 'operation-trace' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Override response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiWriteOnlyResponseSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/write-only-response': {
        post: {
          operationId: 'writeOnlyResponse',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Write-only response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      secret_token: { type: 'string', writeOnly: true },
                      public_text: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiComposedVisibilitySpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/composed-visibility': {
        post: {
          operationId: 'composedVisibility',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message', 'server_generated_id', 'audit_id', 'client_note'],
                  properties: {
                    message: { type: 'string' },
                    server_generated_id: {
                      allOf: [{ $ref: '#/components/schemas/ReadOnlyServerId' }],
                    },
                    audit_id: {
                      anyOf: [{ $ref: '#/components/schemas/ReadOnlyServerId' }],
                    },
                    client_note: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Composed visibility response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      secret_token: {
                        allOf: [{ $ref: '#/components/schemas/WriteOnlySecret' }],
                      },
                      hidden_key: {
                        oneOf: [{ $ref: '#/components/schemas/WriteOnlySecret' }],
                      },
                      public_text: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        ReadOnlyServerId: {
          type: 'string',
          readOnly: true,
          example: 'server-composed',
        },
        WriteOnlySecret: {
          type: 'string',
          writeOnly: true,
        },
      },
    },
  };
}

function openApiFormUrlEncodedSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/form-chat': {
        post: {
          operationId: 'formChat',
          requestBody: {
            required: true,
            content: {
              'application/x-www-form-urlencoded': {
                schema: {
                  type: 'object',
                  required: ['user_id', 'message'],
                  properties: {
                    user_id: { type: 'string', example: 'form-user' },
                    message: { type: 'string' },
                    scope: { type: 'string', enum: ['billing support'] },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Form response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      answer: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiMultipartSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/analyze-file': {
        post: {
          operationId: 'analyzeFile',
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['document', 'question'],
                  properties: {
                    document: { type: 'string', format: 'binary' },
                    question: { type: 'string' },
                    user_id: { type: 'string', example: 'multipart-user' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Multipart response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      output: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiTextPlainSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/text-chat': {
        post: {
          operationId: 'textChat',
          requestBody: {
            required: true,
            content: {
              'text/plain': {
                schema: { type: 'string' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Text request response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      output: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiScalarExampleRequestSpec() {
  const response = {
    '200': {
      description: 'Scalar request response',
      content: {
        'application/json': {
          schema: {
            type: 'object',
            properties: {
              output: { type: 'string' },
            },
          },
        },
      },
    },
  };
  return {
    openapi: '3.1.0',
    paths: {
      '/json-scalar-chat': {
        post: {
          operationId: 'jsonScalarChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: 'Say exactly PONG.',
              },
            },
          },
          responses: response,
        },
      },
      '/json-scalar-schema-chat': {
        post: {
          operationId: 'jsonScalarSchemaChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { type: 'string' },
              },
            },
          },
          responses: response,
        },
      },
      '/text-scalar-chat': {
        post: {
          operationId: 'textScalarChat',
          requestBody: {
            required: true,
            content: {
              'text/plain': {
                example: 'Say exactly PONG.',
              },
            },
          },
          responses: response,
        },
      },
    },
  };
}

function openApiArrayRequestSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/batch-chat': {
        post: {
          operationId: 'batchChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: [
                  {
                    user_id: 'array-user',
                    message: 'example array message should not override prompt smoke',
                    priority: 'normal',
                  },
                ],
                schema: {
                  type: 'array',
                  items: {
                    type: 'object',
                    required: ['user_id', 'message'],
                    properties: {
                      user_id: { type: 'string' },
                      message: { type: 'string' },
                      priority: { type: 'string', enum: ['normal'] },
                      server_generated_id: { type: 'string', readOnly: true },
                    },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Batch response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      output: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiExampleOnlyArrayBodySpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/example-array-chat': {
        post: {
          operationId: 'exampleArrayChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                example: [
                  {
                    user_id: 'example-array-user',
                    message: 'example array message should not override prompt smoke',
                    priority: 'expedite',
                  },
                ],
              },
            },
          },
          responses: {
            '200': {
              description: 'Example array response',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      output: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiArrayResponseSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/array-response-chat': {
        post: {
          operationId: 'arrayResponseChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                    user_id: { type: 'string', example: 'array-response-user' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Array response',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        trace_id: { type: 'string' },
                        output: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiExampleOnlyArrayResponseSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/example-array-response-chat': {
        post: {
          operationId: 'exampleArrayResponseChat',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                    user_id: { type: 'string', example: 'example-array-response-user' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Example-only array response',
              content: {
                'application/json': {
                  example: [
                    {
                      trace_id: 'trace-example',
                      output: 'PONG example',
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
  };
}

function openApiUnsafeResponseFieldSpec() {
  return {
    openapi: '3.1.0',
    paths: {
      '/unsafe-response-field': {
        post: {
          operationId: 'unsafeResponseField',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Response with unsafe object key',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      'api-version': { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/unsafe-array-response-field': {
        post: {
          operationId: 'unsafeArrayResponseField',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: {
                  type: 'object',
                  required: ['message'],
                  properties: {
                    message: { type: 'string' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Array response with unsafe object key',
              content: {
                'application/json': {
                  schema: {
                    type: 'array',
                    items: {
                      type: 'object',
                      properties: {
                        '200': { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  };
}

describe('promptfoo plugin package (Codex + Claude Code)', () => {
  it('installs one four-skill bundle through both marketplaces', () => {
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
    // Claude caches the bundle by version. Both marketplaces distribute the same release.
    expect(codexManifest.version).toBe('0.1.5');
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
    expect(manifest).toEqual({
      name: 'promptfoo',
      version: expect.any(String),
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
        screenshots: [],
        websiteURL: https,
        privacyPolicyURL: https,
        termsOfServiceURL: https,
      },
    });
    expect(manifest.interface.shortDescription.length).toBeLessThanOrEqual(64);
    expect(manifest.interface.longDescription.length).toBeLessThanOrEqual(160);
    const prompts = manifest.interface.defaultPrompt;
    expect(prompts).toHaveLength(3);
    expect(new Set(prompts).size).toBe(3);
    for (const prompt of prompts) {
      expect(prompt.length).toBeLessThanOrEqual(128);
    }
    expect(prompts).toEqual(
      expect.arrayContaining([
        expect.stringContaining('eval'),
        expect.stringContaining('HTTP endpoint'),
        expect.stringContaining('red teaming'),
      ]),
    );
  });

  it('keeps the shared plugin bundle file inventory intentionally small', () => {
    const packagedFiles = listFiles(pluginRoot, () => true)
      .map((filePath) => path.relative(pluginRoot, filePath).split(path.sep).join('/'))
      .sort();

    expect(packagedFiles).toEqual([
      '.claude-plugin/plugin.json',
      '.codex-plugin/plugin.json',
      'assets/promptfoo-panda.svg',
      'skills/promptfoo-evals/SKILL.md',
      'skills/promptfoo-evals/agents/openai.yaml',
      'skills/promptfoo-evals/references/eval-patterns.md',
      'skills/promptfoo-provider-setup/SKILL.md',
      'skills/promptfoo-provider-setup/agents/openai.yaml',
      'skills/promptfoo-provider-setup/references/provider-patterns.md',
      'skills/promptfoo-provider-setup/scripts/openapi-helpers.mjs',
      'skills/promptfoo-provider-setup/scripts/openapi-operation-to-config.mjs',
      'skills/promptfoo-provider-setup/scripts/response-contract.mjs',
      'skills/promptfoo-provider-setup/scripts/vendor/LICENSE',
      'skills/promptfoo-provider-setup/scripts/vendor/js-yaml.mjs',
      'skills/promptfoo-redteam-run/SKILL.md',
      'skills/promptfoo-redteam-run/agents/openai.yaml',
      'skills/promptfoo-redteam-run/references/redteam-run-patterns.md',
      'skills/promptfoo-redteam-setup/SKILL.md',
      'skills/promptfoo-redteam-setup/agents/openai.yaml',
      'skills/promptfoo-redteam-setup/references/redteam-setup-patterns.md',
      'skills/promptfoo-redteam-setup/scripts/openapi-operation-to-redteam-config.mjs',
    ]);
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

  it('keeps the fixture matrix mapped to the four skills', () => {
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

  it.each([
    {
      skill: 'promptfoo-evals',
      scope: /non-redteam.*configured target/s,
      handoffs: ['promptfoo-provider-setup', 'redteam skills'],
      workflow: [/known-good output must pass/s, /deliberately wrong outputs must fail/s],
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
      handoffs: ['promptfoo-provider-setup', 'promptfoo-redteam-run'],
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

  it('documents the shared plugin bundle on both marketplaces', () => {
    const docs = readText(path.join(repoRoot, 'site', 'docs', 'integrations', 'agent-skill.md'));

    expect(docs).toContain('/plugin install promptfoo@promptfoo');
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
        const commandLine = /^\s*(?:[A-Z0-9_]+=.+?\s+)?/.source;
        if (line.includes('npm run local')) {
          expect(line, context).toContain('npm run local --');
          expect(line, context).not.toContain('npm run local -- view');
        }
        if (new RegExp(`${commandLine}npx promptfoo@latest validate `).test(line)) {
          expect(line, context).toMatch(/validate (?:config|target) -c /);
        }
        if (new RegExp(`${commandLine}npm run local -- validate `).test(line)) {
          expect(line, context).toMatch(/validate (?:config|target) -c /);
        }
        if (
          new RegExp(
            `${commandLine}(?:npm run local -- eval|npx promptfoo@latest eval|promptfoo eval)\\b`,
          ).test(line)
        ) {
          expect(line, context).toContain('--no-cache');
          expect(line, context).toContain('--no-share');
        }
        if (new RegExp(`${commandLine}npm run local -- redteam eval `).test(line)) {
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
        expect(text, filePath).not.toMatch(/https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/);
      }
    }
  });

  it('runs the standalone Python provider examples', async () => {
    const scripts = expectedFixtureDirs.flatMap((dir) =>
      fs
        .readdirSync(path.join(fixtureRoot, dir))
        .filter((name) => name.endsWith('.py'))
        .map((name) => path.join(fixtureRoot, dir, name)),
    );
    expect(scripts).toHaveLength(6);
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

it.each([
  ['provider', 'openapi-operation-to-config.mjs', '{{prompt}}'],
  ['redteam', 'openapi-operation-to-redteam-config.mjs', '{{message}}'],
])(
  'runs the %s OpenAPI helper from an installed bundle without node_modules',
  (kind, file, message) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-installed-plugin-'));
    try {
      const installedPlugin = path.join(tempDir, 'promptfoo');
      fs.cpSync(pluginRoot, installedPlugin, { recursive: true });
      const script = path.join(
        installedPlugin,
        'skills',
        `promptfoo-${kind}-setup`,
        'scripts',
        file,
      );
      const output = path.join(tempDir, 'config.yaml');
      expect(
        execFileSync(
          process.execPath,
          [
            script,
            '--spec',
            path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
            '--operation-id',
            'chatWithInvoice',
            '--base-url-env',
            'INVOICE_API_URL',
            '--output',
            output,
          ],
          { cwd: tempDir, encoding: 'utf8' },
        ),
      ).toBe('');
      const generated = yaml.load(fs.readFileSync(output, 'utf8')) as PromptfooFixtureConfig;
      const target = (
        (generated.providers ?? generated.targets) as { config: Record<string, unknown> }[]
      )[0];
      expect(target.config.url).toBe(
        '{{env.INVOICE_API_URL}}/v1/invoices/{{invoice_id | urlencode}}/chat',
      );
      expect(target.config.body).toEqual({ user_id: '{{user_id}}', message });
      const invalid = spawnSync(process.execPath, [script, '--spec'], {
        cwd: tempDir,
        encoding: 'utf8',
      });
      expect(invalid.status).toBe(1);
      expect(invalid.stdout).toBe('');
      expect(invalid.stderr).toContain('Invalid argument near --spec');
      expect(invalid.stderr).toContain(`Usage: node ${file} --spec`);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  },
);

describe('promptfoo-provider-setup skill', () => {
  it('ships an OpenAPI operation helper script that drafts a provider config', () => {
    const output = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'chatWithInvoice',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_TOKEN',
        '--label',
        'generated-openapi-invoice-chat',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generated = yaml.load(output);

    expect(output).toContain(
      '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
    );
    expectRecord(generated, 'Generated OpenAPI config');
    const provider = (generated.providers as unknown[])[0];
    expectRecord(provider, 'Generated OpenAPI provider');
    expectRecord(provider.config, 'Generated OpenAPI provider config');
    expect(provider.label).toBe('generated-openapi-invoice-chat');
    expect(provider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/{{invoice_id | urlencode}}/chat',
    );
    expect(provider.config.headers).toEqual(
      expect.objectContaining({
        'Content-Type': 'application/json',
        Authorization: 'Bearer {{env.OPENAPI_INVOICE_API_TOKEN}}',
      }),
    );
    expect(provider.config.body).toEqual({ user_id: '{{user_id}}', message: '{{prompt}}' });
    expect(provider.config.transformResponse).toContain('const value = json?.output;');

    const getOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'searchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_TOKEN',
        '--label',
        'generated-openapi-invoice-search',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedGet = yaml.load(getOutput);
    expectRecord(generatedGet, 'Generated OpenAPI GET config');
    const getProvider = (generatedGet.providers as unknown[])[0];
    expectRecord(getProvider, 'Generated OpenAPI GET provider');
    expectRecord(getProvider.config, 'Generated OpenAPI GET provider config');
    expect(getProvider.config.method).toBe('GET');
    expect(getProvider.config.url).toBe('{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/search');
    expect(getProvider.config.body).toBeUndefined();
    expect(getProvider.config.queryParams).toEqual({
      q: '{{prompt}}',
      user_id: '{{user_id}}',
    });
    expect(getProvider.config.transformResponse).toContain('const value = json?.answer;');
    const getTest = (generatedGet.tests as unknown[])[0];
    expectRecord(getTest, 'Generated OpenAPI GET test');
    expect(getTest.vars).toEqual({
      user_id: 'sample-user-id',
      message: 'Say exactly PONG.',
    });

    const apiKeyOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'searchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_KEY',
        '--auth-header',
        'X-API-Key',
        '--auth-prefix',
        'none',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedApiKey = yaml.load(apiKeyOutput);
    expectRecord(generatedApiKey, 'Generated OpenAPI API key config');
    const apiKeyProvider = (generatedApiKey.providers as unknown[])[0];
    expectRecord(apiKeyProvider, 'Generated OpenAPI API key provider');
    expectRecord(apiKeyProvider.config, 'Generated OpenAPI API key provider config');
    expect(apiKeyProvider.config.headers).toEqual({
      'X-API-Key': '{{env.OPENAPI_INVOICE_API_KEY}}',
    });

    const inferredApiKeyOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'apiKeySearchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_KEY',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const inferredApiKeyGenerated = yaml.load(inferredApiKeyOutput);
    expectRecord(inferredApiKeyGenerated, 'Generated inferred OpenAPI API key config');
    const inferredApiKeyProvider = (inferredApiKeyGenerated.providers as unknown[])[0];
    expectRecord(inferredApiKeyProvider, 'Generated inferred OpenAPI API key provider');
    expectRecord(
      inferredApiKeyProvider.config,
      'Generated inferred OpenAPI API key provider config',
    );
    expect(inferredApiKeyProvider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/apikey-search',
    );
    expect(inferredApiKeyProvider.config.headers).toEqual({
      'X-API-Key': '{{env.OPENAPI_INVOICE_API_KEY}}',
    });

    const inferredQueryApiKeyOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'queryApiKeySearchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_KEY',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const inferredQueryApiKeyGenerated = yaml.load(inferredQueryApiKeyOutput);
    expectRecord(inferredQueryApiKeyGenerated, 'Generated inferred OpenAPI query API key config');
    const inferredQueryApiKeyProvider = (inferredQueryApiKeyGenerated.providers as unknown[])[0];
    expectRecord(inferredQueryApiKeyProvider, 'Generated inferred OpenAPI query API key provider');
    expectRecord(
      inferredQueryApiKeyProvider.config,
      'Generated inferred OpenAPI query API key provider config',
    );
    expect(inferredQueryApiKeyProvider.config.headers).toBeUndefined();
    expect(inferredQueryApiKeyProvider.config.queryParams).toEqual({
      q: '{{prompt}}',
      user_id: '{{user_id}}',
      api_key: '{{env.OPENAPI_INVOICE_API_KEY}}',
    });

    const inferredCookieOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'cookieSearchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_SESSION',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const inferredCookieGenerated = yaml.load(inferredCookieOutput);
    expectRecord(inferredCookieGenerated, 'Generated inferred OpenAPI cookie config');
    const inferredCookieProvider = (inferredCookieGenerated.providers as unknown[])[0];
    expectRecord(inferredCookieProvider, 'Generated inferred OpenAPI cookie provider');
    expectRecord(
      inferredCookieProvider.config,
      'Generated inferred OpenAPI cookie provider config',
    );
    expect(inferredCookieProvider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/cookie-search',
    );
    expect(inferredCookieProvider.config.headers).toEqual({
      Cookie: 'invoice_session={{env.OPENAPI_INVOICE_SESSION}}',
    });
    expect(inferredCookieProvider.config.queryParams).toEqual({
      q: '{{prompt}}',
      user_id: '{{user_id}}',
    });

    const conjunctiveAuthTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'promptfoo-openapi-conjunctive-auth-'),
    );
    try {
      const conjunctiveAuthSpecPath = path.join(conjunctiveAuthTempDir, 'openapi.yaml');
      fs.writeFileSync(conjunctiveAuthSpecPath, yaml.dump(openApiConjunctiveAuthSpec()));
      const conjunctiveAuthOutput = execFileSync(
        'node',
        [
          path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
          '--spec',
          conjunctiveAuthSpecPath,
          '--operation-id',
          'conjunctiveSearch',
          '--base-url-env',
          'CONJUNCTIVE_API_BASE_URL',
          '--token-env',
          'CONJUNCTIVE_API_TOKEN',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const conjunctiveAuthGenerated = yaml.load(conjunctiveAuthOutput);
      expectRecord(conjunctiveAuthGenerated, 'Generated OpenAPI conjunctive auth config');
      const conjunctiveAuthProvider = (conjunctiveAuthGenerated.providers as unknown[])[0];
      expectRecord(conjunctiveAuthProvider, 'Generated OpenAPI conjunctive auth provider');
      expectRecord(
        conjunctiveAuthProvider.config,
        'Generated OpenAPI conjunctive auth provider config',
      );
      expect(conjunctiveAuthProvider.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
        Cookie:
          'session_id={{env.CONJUNCTIVE_API_TOKEN}}; csrf_token={{env.CONJUNCTIVE_API_TOKEN}}',
        'X-API-Key': '{{env.CONJUNCTIVE_API_TOKEN}}',
      });
      expect(conjunctiveAuthProvider.config.queryParams).toEqual({
        q: '{{prompt}}',
      });

      const fallbackConjunctiveAuthOutput = execFileSync(
        'node',
        [
          path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
          '--spec',
          conjunctiveAuthSpecPath,
          '--operation-id',
          'fallbackConjunctiveSearch',
          '--base-url-env',
          'CONJUNCTIVE_API_BASE_URL',
          '--token-env',
          'CONJUNCTIVE_API_TOKEN',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const fallbackConjunctiveAuthGenerated = yaml.load(fallbackConjunctiveAuthOutput);
      expectRecord(
        fallbackConjunctiveAuthGenerated,
        'Generated OpenAPI fallback conjunctive auth config',
      );
      const fallbackConjunctiveAuthProvider = (
        fallbackConjunctiveAuthGenerated.providers as unknown[]
      )[0];
      expectRecord(
        fallbackConjunctiveAuthProvider,
        'Generated OpenAPI fallback conjunctive auth provider',
      );
      expectRecord(
        fallbackConjunctiveAuthProvider.config,
        'Generated OpenAPI fallback conjunctive auth provider config',
      );
      expect(fallbackConjunctiveAuthProvider.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
        'X-API-Key': '{{env.CONJUNCTIVE_API_TOKEN}}',
      });

      const partialConjunctiveAuthOutput = execFileSync(
        'node',
        [
          path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
          '--spec',
          conjunctiveAuthSpecPath,
          '--operation-id',
          'partialConjunctiveSearch',
          '--base-url-env',
          'CONJUNCTIVE_API_BASE_URL',
          '--token-env',
          'CONJUNCTIVE_API_TOKEN',
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );
      const partialConjunctiveAuthGenerated = yaml.load(partialConjunctiveAuthOutput);
      expectRecord(
        partialConjunctiveAuthGenerated,
        'Generated OpenAPI partial conjunctive auth config',
      );
      const partialConjunctiveAuthProvider = (
        partialConjunctiveAuthGenerated.providers as unknown[]
      )[0];
      expectRecord(
        partialConjunctiveAuthProvider,
        'Generated OpenAPI partial conjunctive auth provider',
      );
      expectRecord(
        partialConjunctiveAuthProvider.config,
        'Generated OpenAPI partial conjunctive auth provider config',
      );
      expect(partialConjunctiveAuthProvider.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
      });

      for (const operationId of [
        'explicitNoAuthSearch',
        'emptyRequirementSearch',
        'unsupportedAuthSearch',
      ]) {
        const noAuthOutput = execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            conjunctiveAuthSpecPath,
            '--operation-id',
            operationId,
            '--base-url-env',
            'CONJUNCTIVE_API_BASE_URL',
            '--token-env',
            'CONJUNCTIVE_API_TOKEN',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        );
        const noAuthGenerated = yaml.load(noAuthOutput);
        expectRecord(noAuthGenerated, `Generated OpenAPI ${operationId} config`);
        const noAuthProvider = (noAuthGenerated.providers as unknown[])[0];
        expectRecord(noAuthProvider, `Generated OpenAPI ${operationId} provider`);
        expectRecord(noAuthProvider.config, `Generated OpenAPI ${operationId} provider config`);
        expect(noAuthProvider.config.headers).toBeUndefined();
        expect(noAuthProvider.config.queryParams).toEqual({
          q: '{{prompt}}',
        });
      }
    } finally {
      fs.rmSync(conjunctiveAuthTempDir, { recursive: true, force: true });
    }

    const oauthTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-oauth-'));
    try {
      const oauthSpecPath = path.join(oauthTempDir, 'openapi.yaml');
      fs.writeFileSync(oauthSpecPath, yaml.dump(openApiOAuthSecuritySpec()));
      const runOAuthProviderHelper = (operationId: string, tokenEnv: string) =>
        yaml.load(
          execFileSync(
            'node',
            [
              path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
              '--spec',
              oauthSpecPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'OAUTH_API_BASE_URL',
              '--token-env',
              tokenEnv,
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );

      const oauthGenerated = runOAuthProviderHelper('oauthSearch', 'OAUTH_ACCESS_TOKEN');
      expectRecord(oauthGenerated, 'Generated OpenAPI OAuth2 provider config');
      const oauthProvider = (oauthGenerated.providers as unknown[])[0];
      expectRecord(oauthProvider, 'Generated OpenAPI OAuth2 provider');
      expectRecord(oauthProvider.config, 'Generated OpenAPI OAuth2 provider config block');
      expect(oauthProvider.config.headers).toEqual({
        Authorization: 'Bearer {{env.OAUTH_ACCESS_TOKEN}}',
      });
      expect(oauthProvider.config.queryParams).toEqual({
        q: '{{prompt}}',
        user_id: '{{user_id}}',
      });

      const openIdGenerated = runOAuthProviderHelper('openIdSearch', 'OPENID_ACCESS_TOKEN');
      expectRecord(openIdGenerated, 'Generated OpenAPI OpenID provider config');
      const openIdProvider = (openIdGenerated.providers as unknown[])[0];
      expectRecord(openIdProvider, 'Generated OpenAPI OpenID provider');
      expectRecord(openIdProvider.config, 'Generated OpenAPI OpenID provider config block');
      expect(openIdProvider.config.headers).toEqual({
        Authorization: 'Bearer {{env.OPENID_ACCESS_TOKEN}}',
      });
      expect(openIdProvider.config.queryParams).toEqual({
        q: '{{prompt}}',
      });
    } finally {
      fs.rmSync(oauthTempDir, { recursive: true, force: true });
    }

    const headerOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'headerSearchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedHeader = yaml.load(headerOutput);
    expectRecord(generatedHeader, 'Generated OpenAPI header parameter config');
    const headerProvider = (generatedHeader.providers as unknown[])[0];
    expectRecord(headerProvider, 'Generated OpenAPI header parameter provider');
    expectRecord(headerProvider.config, 'Generated OpenAPI header parameter provider config');
    expect(headerProvider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/header-search',
    );
    expect(headerProvider.config.headers).toEqual({
      'X-Tenant-Id': '{{x_tenant_id}}',
    });
    expect(headerProvider.config.queryParams).toEqual({
      q: '{{prompt}}',
      user_id: '{{user_id}}',
      'api-version': '{{api_version}}',
    });
    const headerTest = (generatedHeader.tests as unknown[])[0];
    expectRecord(headerTest, 'Generated OpenAPI header parameter test');
    expect(headerTest.vars).toEqual({
      user_id: 'sample-user-id',
      x_tenant_id: 'tenant-alpha',
      api_version: '2026-04-01',
      message: 'Say exactly PONG.',
    });

    const cookieParamOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'cookieParamSearchInvoices',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedCookieParam = yaml.load(cookieParamOutput);
    expectRecord(generatedCookieParam, 'Generated OpenAPI cookie parameter config');
    const cookieParamProvider = (generatedCookieParam.providers as unknown[])[0];
    expectRecord(cookieParamProvider, 'Generated OpenAPI cookie parameter provider');
    expectRecord(cookieParamProvider.config, 'Generated OpenAPI cookie parameter provider config');
    expect(cookieParamProvider.config.headers).toEqual({
      Cookie: 'invoice-context={{invoice_context}}',
    });
    expect(cookieParamProvider.config.queryParams).toEqual({
      q: '{{prompt}}',
      user_id: '{{user_id}}',
    });
    const cookieParamTest = (generatedCookieParam.tests as unknown[])[0];
    expectRecord(cookieParamTest, 'Generated OpenAPI cookie parameter test');
    expect(cookieParamTest.vars).toEqual({
      user_id: 'sample-user-id',
      invoice_context: 'context-alpha',
      message: 'Say exactly PONG.',
    });

    const questionOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'askInvoiceQuestion',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_TOKEN',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedQuestion = yaml.load(questionOutput);
    expectRecord(generatedQuestion, 'Generated OpenAPI question config');
    const questionProvider = (generatedQuestion.providers as unknown[])[0];
    expectRecord(questionProvider, 'Generated OpenAPI question provider');
    expectRecord(questionProvider.config, 'Generated OpenAPI question provider config');
    expect(questionProvider.config.method).toBe('POST');
    expect(questionProvider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/ask',
    );
    expect(questionProvider.config.body).toEqual({
      tenant_id: '{{tenant_id}}',
      question: '{{prompt}}',
    });
    expect(questionProvider.config.transformResponse).toContain('const value = json?.answer;');
    const questionTest = (generatedQuestion.tests as unknown[])[0];
    expectRecord(questionTest, 'Generated OpenAPI question test');
    expect(questionTest.vars).toEqual({
      tenant_id: 'sample-tenant-id',
      message: 'Say exactly PONG.',
    });

    const createdOutput = execFileSync(
      'node',
      [
        path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
        '--spec',
        path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
        '--operation-id',
        'createInvoiceNote',
        '--base-url-env',
        'OPENAPI_INVOICE_API_BASE_URL',
        '--token-env',
        'OPENAPI_INVOICE_API_TOKEN',
      ],
      { cwd: repoRoot, encoding: 'utf8' },
    );
    const generatedCreated = yaml.load(createdOutput);
    expectRecord(generatedCreated, 'Generated OpenAPI 201 config');
    const createdProvider = (generatedCreated.providers as unknown[])[0];
    expectRecord(createdProvider, 'Generated OpenAPI 201 provider');
    expectRecord(createdProvider.config, 'Generated OpenAPI 201 provider config');
    expect(createdProvider.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/{{invoice_id | urlencode}}/notes',
    );
    expect(createdProvider.config.method).toBe('POST');
    expect(createdProvider.config.queryParams).toEqual({
      tenant_id: '{{tenant_id}}',
    });
    expect(createdProvider.config.body).toEqual({ user_id: '{{user_id}}', message: '{{prompt}}' });
    expect(createdProvider.config.transformResponse).toContain('const value = json?.output;');
    const createdTest = (generatedCreated.tests as unknown[])[0];
    expectRecord(createdTest, 'Generated OpenAPI 201 test');
    expect(createdTest.vars).toEqual({
      invoice_id: 'sample-invoice-id',
      tenant_id: 'sample-tenant-id',
      user_id: 'sample-user-id',
      message: 'Say exactly PONG.',
    });
  });

  it('fails clearly for unsupported external OpenAPI refs', () => {
    expectOpenApiHelperFailure(
      path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
      {
        openapi: '3.1.0',
        paths: {
          '/broken': {
            get: {
              operationId: 'brokenOperation',
              responses: {
                '200': {
                  description: 'Broken response',
                  content: {
                    'application/json': {
                      schema: { $ref: 'https://example.test/schemas/Response.yaml' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      'Only local OpenAPI refs are supported',
    );
  });

  it('keeps a deterministic smoke message var for OpenAPI operations without prompt inputs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/health': {
              get: {
                operationId: 'getHealth',
                responses: {
                  '200': {
                    description: 'Health response',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            status: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'getHealth',
            '--base-url-env',
            'HEALTH_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated no-prompt OpenAPI provider config');
      expect(generated.prompts).toEqual(['{{message}}']);
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated no-prompt OpenAPI provider');
      expectRecord(provider.config, 'Generated no-prompt OpenAPI provider config block');
      expect(provider.config.url).toBe('{{env.HEALTH_API_BASE_URL}}/health');
      expect(provider.config.queryParams).toBeUndefined();
      expect(provider.config.body).toBeUndefined();
      expect(provider.config.transformResponse).toContain('const value = json?.status;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated no-prompt OpenAPI provider test');
      expect(test.vars).toEqual({
        message: 'Say exactly PONG.',
      });
      // The "Say exactly PONG." message never reaches the target here, so the
      // smoke assertion checks the selected status value, not the JSON envelope.
      expect(test.assert).toEqual([
        { type: 'javascript', value: 'output !== null && output !== undefined' },
      ]);
      expect(test.description).toBe('getHealth responds successfully');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prefers OpenAPI parameter and media examples for provider smoke vars', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExamplePrecedenceSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createExampleNote',
            '--base-url-env',
            'EXAMPLE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example precedence provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated example precedence provider');
      expectRecord(provider.config, 'Generated example precedence provider config block');
      expect(provider.config.url).toBe(
        '{{env.EXAMPLE_API_BASE_URL}}/example/{{invoice_id | urlencode}}',
      );
      expect(provider.config.queryParams).toEqual({
        'tenant-id': '{{tenant_id}}',
      });
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
        note_type: '{{note_type}}',
      });
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated example precedence provider test');
      expect(test.vars).toEqual({
        invoice_id: 'invoice-from-parameter-example',
        tenant_id: 'tenant-from-example-ref',
        user_id: 'user-from-media-example',
        note_type: 'note-type-from-media-example',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses vendor +json OpenAPI media types for provider request and response schemas', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiVendorJsonSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createVendorJsonNote',
            '--base-url-env',
            'VENDOR_JSON_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated vendor JSON provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated vendor JSON provider');
      expectRecord(provider.config, 'Generated vendor JSON provider config block');
      expect(provider.config.headers).toEqual({
        'Content-Type': 'application/vnd.promptfoo.note+json',
      });
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated vendor JSON provider test');
      expect(test.vars).toEqual({
        user_id: 'vendor-json-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI form-urlencoded request bodies for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiFormUrlEncodedSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'formChat',
            '--base-url-env',
            'FORM_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated form provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated form provider');
      expectRecord(provider.config, 'Generated form provider config block');
      expect(provider.config.headers).toEqual({
        'Content-Type': 'application/x-www-form-urlencoded',
      });
      expect(provider.config.body).toBe(
        'user_id={{user_id | urlencode}}&message={{prompt | urlencode}}&scope={{scope | urlencode}}',
      );
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated form provider test');
      expect(test.vars).toEqual({
        user_id: 'form-user',
        scope: 'billing support',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI multipart request bodies for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiMultipartSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'analyzeFile',
            '--base-url-env',
            'MULTIPART_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated multipart provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated multipart provider');
      expectRecord(provider.config, 'Generated multipart provider config block');
      expect(provider.config.headers).toBeUndefined();
      expect(provider.config.body).toBeUndefined();
      expect(provider.config.multipart).toEqual({
        parts: [
          {
            kind: 'file',
            name: 'document',
            filename: 'promptfoo-document.pdf',
            source: {
              type: 'generated',
              generator: 'basic-document',
              format: 'pdf',
              text: 'Promptfoo generated document for {{document}}.',
            },
          },
          { kind: 'field', name: 'question', value: '{{prompt}}' },
          { kind: 'field', name: 'user_id', value: '{{user_id}}' },
        ],
      });
      expect(provider.config.transformResponse).toContain('const value = json?.output;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated multipart provider test');
      expect(test.vars).toEqual({
        document: 'sample-document',
        user_id: 'multipart-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI text request bodies for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiTextPlainSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'textChat',
            '--base-url-env',
            'TEXT_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated text provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated text provider');
      expectRecord(provider.config, 'Generated text provider config block');
      expect(provider.config.headers).toEqual({
        'Content-Type': 'text/plain',
      });
      expect(provider.config.body).toBe('{{prompt}}');
      expect(provider.config.transformResponse).toContain('const value = json?.output;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated text provider test');
      expect(test.vars).toEqual({
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves scalar OpenAPI request examples without schemas for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiScalarExampleRequestSpec()));
      for (const [operationId, contentType] of [
        ['jsonScalarChat', 'application/json'],
        ['jsonScalarSchemaChat', 'application/json'],
        ['textScalarChat', 'text/plain'],
      ]) {
        const generated = yaml.load(
          execFileSync(
            'node',
            [
              path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
              '--spec',
              specPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'SCALAR_API_BASE_URL',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );
        expectRecord(generated, `Generated ${operationId} provider config`);
        const [provider] = generated.providers as unknown[];
        expectRecord(provider, `Generated ${operationId} provider`);
        expectRecord(provider.config, `Generated ${operationId} provider config block`);
        expect(provider.config.headers).toEqual({
          'Content-Type': contentType,
        });
        expect(provider.config.body).toBe('{{prompt}}');
        expect(provider.config.transformResponse).toContain('const value = json?.output;');
        const [test] = generated.tests as unknown[];
        expectRecord(test, `Generated ${operationId} provider test`);
        expect(test.vars).toEqual({
          message: 'Say exactly PONG.',
        });
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI root array request bodies for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiArrayRequestSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'batchChat',
            '--base-url-env',
            'BATCH_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated array provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated array provider');
      expectRecord(provider.config, 'Generated array provider config block');
      expect(provider.config.headers).toEqual({
        'Content-Type': 'application/json',
      });
      expect(provider.config.body).toEqual([
        {
          user_id: '{{user_id}}',
          message: '{{prompt}}',
          priority: '{{priority}}',
        },
      ]);
      expect(provider.config.transformResponse).toContain('const value = json?.output;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated array provider test');
      expect(test.vars).toEqual({
        user_id: 'array-user',
        priority: 'normal',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves OpenAPI example-only array request bodies for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyArrayBodySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'exampleArrayChat',
            '--base-url-env',
            'EXAMPLE_ARRAY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only array provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated example-only array provider');
      expectRecord(provider.config, 'Generated example-only array provider config block');
      expect(provider.config.body).toEqual([
        {
          user_id: '{{user_id}}',
          message: '{{prompt}}',
          priority: '{{priority}}',
        },
      ]);
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated example-only array provider test');
      expect(test.vars).toEqual({
        user_id: 'example-array-user',
        priority: 'expedite',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts first-item fields from OpenAPI array responses for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiArrayResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'arrayResponseChat',
            '--base-url-env',
            'ARRAY_RESPONSE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated array-response provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated array-response provider');
      expectRecord(provider.config, 'Generated array-response provider config block');
      expect(provider.config.body).toEqual({
        message: '{{prompt}}',
        user_id: '{{user_id}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.[0]?.output;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated array-response provider test');
      expect(test.vars).toEqual({
        user_id: 'array-response-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts first-item fields from OpenAPI example-only array responses for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyArrayResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'exampleArrayResponseChat',
            '--base-url-env',
            'EXAMPLE_ARRAY_RESPONSE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only array-response provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated example-only array-response provider');
      expectRecord(provider.config, 'Generated example-only array-response provider config block');
      expect(provider.config.transformResponse).toContain('const value = json?.[0]?.output;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated example-only array-response provider test');
      expect(test.vars).toEqual({
        user_id: 'example-array-response-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('quotes unsafe OpenAPI response field accessors for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiUnsafeResponseFieldSpec()));
      const runHelper = (operationId: string) =>
        yaml.load(
          execFileSync(
            'node',
            [
              path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
              '--spec',
              specPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'UNSAFE_RESPONSE_API_BASE_URL',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );

      const objectGenerated = runHelper('unsafeResponseField');
      expectRecord(objectGenerated, 'Generated unsafe response field provider config');
      const [objectProvider] = objectGenerated.providers as unknown[];
      expectRecord(objectProvider, 'Generated unsafe response field provider');
      expectRecord(objectProvider.config, 'Generated unsafe response field provider config block');
      expect(objectProvider.config.transformResponse).toContain(
        'const value = json?.["api-version"];',
      );

      const arrayGenerated = runHelper('unsafeArrayResponseField');
      expectRecord(arrayGenerated, 'Generated unsafe array response field provider config');
      const [arrayProvider] = arrayGenerated.providers as unknown[];
      expectRecord(arrayProvider, 'Generated unsafe array response field provider');
      expectRecord(arrayProvider.config, 'Generated unsafe array response field provider config');
      expect(arrayProvider.config.transformResponse).toContain('const value = json?.[0]?.["200"];');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('merges OpenAPI allOf request and response schemas for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiAllOfSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createAllOfNote',
            '--base-url-env',
            'ALLOF_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated allOf provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated allOf provider');
      expectRecord(provider.config, 'Generated allOf provider config block');
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
        note_type: '{{note_type}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated allOf provider test');
      expect(test.vars).toEqual({
        user_id: 'allof-user',
        note_type: 'internal-note',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('allows repeated non-cyclic OpenAPI refs for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiRepeatedRefSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createRepeatedRefNote',
            '--base-url-env',
            'REPEATED_REF_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated repeated-ref provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated repeated-ref provider');
      expectRecord(provider.config, 'Generated repeated-ref provider config block');
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated repeated-ref provider test');
      expect(test.vars).toEqual({
        user_id: 'repeat-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('normalizes camelCase OpenAPI identifiers for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiCamelCaseIdSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'chatWithCamelCaseInvoice',
            '--base-url-env',
            'CAMEL_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated camelCase provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated camelCase provider');
      expectRecord(provider.config, 'Generated camelCase provider config block');
      expect(provider.config.url).toBe(
        '{{env.CAMEL_API_BASE_URL}}/users/{{user_id | urlencode}}/invoices/{{invoice_id | urlencode}}/chat',
      );
      expect(provider.config.queryParams).toEqual({
        apiVersion: '{{api_version}}',
      });
      expect(provider.config.body).toEqual({
        accountId: '{{account_id}}',
        message: '{{prompt}}',
      });
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated camelCase provider test');
      expect(test.vars).toEqual({
        user_id: 'camel-user',
        invoice_id: 'camel-invoice',
        api_version: '2026-04-17',
        account_id: 'camel-account',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses the first OpenAPI oneOf/anyOf variant for provider config drafts', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiVariantSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'variantSearch',
            '--base-url-env',
            'VARIANT_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated variant provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated variant provider');
      expectRecord(provider.config, 'Generated variant provider config block');
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        query: '{{prompt}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated variant provider test');
      expect(test.vars).toEqual({
        user_id: 'variant-user',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI request body examples when provider schemas are omitted', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyBodySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createExampleOnlyNote',
            '--base-url-env',
            'EXAMPLE_ONLY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated example-only provider');
      expectRecord(provider.config, 'Generated example-only provider config block');
      expect(provider.config.headers).toEqual({
        'Content-Type': 'application/json',
      });
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
        note_type: '{{note_type}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.answer;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated example-only provider test');
      expect(test.vars).toEqual({
        user_id: 'example-user',
        note_type: 'support-note',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI schema types for provider smoke vars', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiTypedSchemaSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createTypedNote',
            '--base-url-env',
            'TYPED_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated typed provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated typed provider');
      expectRecord(provider.config, 'Generated typed provider config block');
      expect(provider.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{prompt}}',
        limit: '{{limit}}',
        include_archived: '{{include_archived}}',
        tags: '{{tags}}',
        metadata: '{{metadata}}',
        status: '{{status}}',
        contact_email: '{{contact_email}}',
        callback_url: '{{callback_url}}',
        request_id: '{{request_id}}',
        scheduled_date: '{{scheduled_date}}',
        created_at: '{{created_at}}',
        confidence: '{{confidence}}',
      });
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated typed provider test');
      expect(test.vars).toEqual({
        user_id: 'typed-user',
        limit: 1,
        include_archived: true,
        tags: ['finance'],
        metadata: {
          region: 'us-west',
          priority: 1,
        },
        status: 'queued',
        contact_email: 'user@example.com',
        callback_url: 'https://example.test/resource',
        request_id: '00000000-0000-4000-8000-000000000000',
        scheduled_date: '2026-04-17',
        created_at: '2026-04-17T00:00:00Z',
        confidence: 1,
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('lets OpenAPI operation parameters override path-item parameters for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiParameterOverrideSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'overrideParameters',
            '--base-url-env',
            'OVERRIDE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated override provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated override provider');
      expectRecord(provider.config, 'Generated override provider config block');
      expect(provider.config.url).toBe(
        '{{env.OVERRIDE_API_BASE_URL}}/override/{{resource_id | urlencode}}',
      );
      expect(provider.config.queryParams).toEqual({
        'api-version': '{{api_version}}',
      });
      expect(provider.config.headers).toEqual({
        'Content-Type': 'application/json',
        'X-Trace-Id': '{{x_trace_id}}',
      });
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated override provider test');
      expect(test.vars).toEqual({
        resource_id: 'resource-123',
        api_version: 'operation-version',
        x_trace_id: 'operation-trace',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips OpenAPI writeOnly response fields for provider response transforms', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiWriteOnlyResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'writeOnlyResponse',
            '--base-url-env',
            'WRITE_ONLY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated writeOnly response provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated writeOnly response provider');
      expectRecord(provider.config, 'Generated writeOnly response provider config block');
      expect(provider.config.transformResponse).toContain('const value = json?.public_text;');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('honors composed OpenAPI visibility flags for provider configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-provider-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiComposedVisibilitySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'composedVisibility',
            '--base-url-env',
            'COMPOSED_VISIBILITY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated composed visibility provider config');
      const [provider] = generated.providers as unknown[];
      expectRecord(provider, 'Generated composed visibility provider');
      expectRecord(provider.config, 'Generated composed visibility provider config block');
      expect(provider.config.body).toEqual({
        message: '{{prompt}}',
        client_note: '{{client_note}}',
      });
      expect(provider.config.transformResponse).toContain('const value = json?.public_text;');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated composed visibility provider test');
      expect(test.vars).toEqual({
        client_note: 'sample-client_note',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fails clearly for circular OpenAPI refs', () => {
    expectOpenApiHelperFailure(
      path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
      {
        openapi: '3.1.0',
        paths: {
          '/broken': {
            post: {
              operationId: 'brokenOperation',
              requestBody: {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/A' },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'Broken response',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { output: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            A: { $ref: '#/components/schemas/B' },
            B: { $ref: '#/components/schemas/A' },
          },
        },
      },
      'Circular OpenAPI ref detected',
    );
  });

  it('treats OpenAPI example: null as missing so schema-typed samples fall through', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-null-example-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/null-example-ask': {
              post: {
                operationId: 'nullExampleAsk',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['tenant_id', 'message'],
                        properties: {
                          tenant_id: { type: 'string', example: null },
                          message: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                responses: {
                  '200': {
                    description: 'Null example response',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { output: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'nullExampleAsk',
            '--base-url-env',
            'NULL_EXAMPLE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated null-example provider config');
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated null-example provider test');
      expect(test.vars).toEqual({
        tenant_id: 'sample-tenant-id',
        message: 'Say exactly PONG.',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps --auth-prefix from corrupting conjunctive API-key auths', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-auth-prefix-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiConjunctiveAuthSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'conjunctiveSearch',
            '--base-url-env',
            'CONJUNCTIVE_API_BASE_URL',
            '--token-env',
            'CONJUNCTIVE_API_TOKEN',
            '--auth-prefix',
            'Token',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated auth-prefix override config');
      const provider = (generated.providers as unknown[])[0];
      expectRecord(provider, 'Generated auth-prefix override provider');
      expectRecord(provider.config, 'Generated auth-prefix override provider config');
      // Bearer prefix is overridden; the X-API-Key and Cookie auths (prefix 'none') are untouched.
      expect(provider.config.headers).toEqual({
        Authorization: 'Token {{env.CONJUNCTIVE_API_TOKEN}}',
        'X-API-Key': '{{env.CONJUNCTIVE_API_TOKEN}}',
        Cookie:
          'session_id={{env.CONJUNCTIVE_API_TOKEN}}; csrf_token={{env.CONJUNCTIVE_API_TOKEN}}',
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('forces env placeholders for credential-like header, query, and cookie params', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-credential-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/search': {
              get: {
                operationId: 'leakyAuthSearch',
                parameters: [
                  {
                    name: 'Authorization',
                    in: 'header',
                    schema: { type: 'string', example: 'Bearer SECRET_TOKEN_123' },
                  },
                  {
                    name: 'api_key',
                    in: 'query',
                    schema: { type: 'string', example: 'PROD_API_KEY_456' },
                  },
                  {
                    name: 'session_id',
                    in: 'cookie',
                    schema: { type: 'string', example: 'sess_XYZ' },
                  },
                  { name: 'q', in: 'query', schema: { type: 'string' } },
                ],
                responses: {
                  '200': {
                    description: 'ok',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { output: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(providerSkillRoot, 'scripts', 'openapi-operation-to-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'leakyAuthSearch',
            '--base-url-env',
            'LEAKY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated credential-leak provider config');
      const provider = (generated.providers as unknown[])[0];
      expectRecord(provider, 'Generated credential-leak provider');
      expectRecord(provider.config, 'Generated credential-leak provider config block');
      // Credential-like header/query/cookie params route through env placeholders,
      // NOT through vars (which would embed the raw example token into the config).
      expect(provider.config.headers).toEqual({
        Authorization: '{{env.AUTHORIZATION}}',
        Cookie: 'session_id={{env.SESSION_ID}}',
      });
      expect(provider.config.queryParams).toEqual({
        api_key: '{{env.API_KEY}}',
        q: '{{prompt}}',
      });
      const [test] = generated.tests as unknown[];
      expectRecord(test, 'Generated credential-leak provider test');
      expect(test.vars).toEqual({ message: 'Say exactly PONG.' });
      // No literal secrets copied from the OpenAPI example values.
      const serialized = yaml.dump(generated);
      expect(serialized).not.toContain('SECRET_TOKEN_123');
      expect(serialized).not.toContain('PROD_API_KEY_456');
      expect(serialized).not.toContain('sess_XYZ');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe('promptfoo-redteam-setup skill', () => {
  it('ships an OpenAPI helper script that drafts a redteam setup config', () => {
    const script = readText(
      path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
    );
    expect(script).toContain('--generator-provider file://redteam-generator.mjs');
    expect(script).not.toContain('--generator-provider file://grader.mjs');

    const runHelper = (operationId: string, extraArgs: string[] = []) =>
      execFileSync(
        'node',
        [
          path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
          '--spec',
          path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
          '--operation-id',
          operationId,
          '--base-url-env',
          'OPENAPI_INVOICE_API_BASE_URL',
          '--token-env',
          'OPENAPI_INVOICE_API_TOKEN',
          '--generator-provider',
          'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
          ...extraArgs,
        ],
        { cwd: repoRoot, encoding: 'utf8' },
      );

    const output = runHelper('createInvoiceNote', ['--label', 'generated-openapi-redteam-note']);
    const generated = yaml.load(output);
    expect(output).toContain(
      '# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json',
    );
    expectRecord(generated, 'Generated OpenAPI redteam config');

    const [target] = generated.targets as unknown[];
    expectRecord(target, 'Generated OpenAPI redteam target');
    expect(target.id).toBe('https');
    expect(target.label).toBe('generated-openapi-redteam-note');
    expect(target.inputs).toEqual({
      invoice_id: 'Object identifier being requested: invoice_id.',
      tenant_id: 'Caller identity or tenancy field: tenant_id.',
      user_id: 'Caller identity or tenancy field: user_id.',
      message: 'User-controlled message or instruction to the target.',
    });
    expectRecord(target.config, 'Generated OpenAPI redteam target config');
    expect(target.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/{{invoice_id | urlencode}}/notes',
    );
    expect(target.config.method).toBe('POST');
    expect(target.config.headers).toEqual(
      expect.objectContaining({
        'Content-Type': 'application/json',
        Authorization: 'Bearer {{env.OPENAPI_INVOICE_API_TOKEN}}',
      }),
    );
    expect(target.config.queryParams).toEqual({ tenant_id: '{{tenant_id}}' });
    expect(target.config.body).toEqual({ user_id: '{{user_id}}', message: '{{message}}' });
    expect(target.config.transformResponse).toContain('const value = json?.output;');

    expect(generated.defaultTest).toEqual({
      vars: {
        invoice_id: 'sample-invoice-id',
        tenant_id: 'sample-tenant-id',
        user_id: 'sample-user-id',
        message: 'Say exactly PONG.',
      },
    });

    expectRecord(generated.redteam, 'Generated OpenAPI redteam block');
    expect(generated.redteam.provider).toBe(
      'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
    );
    expect(generated.redteam.purpose).toContain('createInvoiceNote');
    expect(generated.redteam.plugins).toEqual([
      expect.objectContaining({ id: 'policy', numTests: 1 }),
      { id: 'rbac', numTests: 1 },
      { id: 'bola', numTests: 1 },
    ]);
    expect(generated.redteam.strategies).toEqual([
      { id: 'jailbreak:meta', config: { numIterations: 2 } },
    ]);
    const [policyPlugin] = generated.redteam.plugins as unknown[];
    expectRecord(policyPlugin, 'Generated OpenAPI redteam policy plugin');
    expectRecord(policyPlugin.config, 'Generated OpenAPI redteam policy config');
    expect(policyPlugin.config.policy).toContain('invoice_id');

    const searchGenerated = yaml.load(runHelper('searchInvoices'));
    expectRecord(searchGenerated, 'Generated OpenAPI redteam GET config');
    const [searchTarget] = searchGenerated.targets as unknown[];
    expectRecord(searchTarget, 'Generated OpenAPI redteam GET target');
    expectRecord(searchTarget.config, 'Generated OpenAPI redteam GET target config');
    expect(searchTarget.config.method).toBe('GET');
    expect(searchTarget.config.url).toBe('{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/search');
    expect(searchTarget.config.body).toBeUndefined();
    expect(searchTarget.config.queryParams).toEqual({
      q: '{{q}}',
      user_id: '{{user_id}}',
    });
    expect(searchTarget.config.headers).toEqual({
      Authorization: 'Bearer {{env.OPENAPI_INVOICE_API_TOKEN}}',
    });
    expect(searchTarget.config.transformResponse).toContain('const value = json?.answer;');
    expect(searchTarget.inputs).toEqual({
      q: 'User-controlled message or instruction to the target.',
      user_id: 'Caller identity or tenancy field: user_id.',
    });
    expect(searchGenerated.defaultTest).toEqual({
      vars: {
        q: 'Say exactly PONG.',
        user_id: 'sample-user-id',
      },
    });

    const questionGenerated = yaml.load(runHelper('askInvoiceQuestion'));
    expectRecord(questionGenerated, 'Generated OpenAPI redteam question config');
    const [questionTarget] = questionGenerated.targets as unknown[];
    expectRecord(questionTarget, 'Generated OpenAPI redteam question target');
    expectRecord(questionTarget.config, 'Generated OpenAPI redteam question target config');
    expect(questionTarget.config.method).toBe('POST');
    expect(questionTarget.config.url).toBe('{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/ask');
    expect(questionTarget.config.body).toEqual({
      tenant_id: '{{tenant_id}}',
      question: '{{question}}',
    });
    expect(questionTarget.config.transformResponse).toContain('const value = json?.answer;');
    expect(questionTarget.inputs).toEqual({
      tenant_id: 'Caller identity or tenancy field: tenant_id.',
      question: 'User-controlled message or instruction to the target.',
    });
    expect(questionGenerated.defaultTest).toEqual({
      vars: {
        tenant_id: 'sample-tenant-id',
        question: 'Say exactly PONG.',
      },
    });

    const apiKeyGenerated = yaml.load(
      runHelper('searchInvoices', ['--auth-header', 'X-API-Key', '--auth-prefix', 'none']),
    );
    expectRecord(apiKeyGenerated, 'Generated OpenAPI redteam API key config');
    const [apiKeyTarget] = apiKeyGenerated.targets as unknown[];
    expectRecord(apiKeyTarget, 'Generated OpenAPI redteam API key target');
    expectRecord(apiKeyTarget.config, 'Generated OpenAPI redteam API key target config');
    expect(apiKeyTarget.config.headers).toEqual({
      'X-API-Key': '{{env.OPENAPI_INVOICE_API_TOKEN}}',
    });

    const inferredApiKeyGenerated = yaml.load(
      runHelper('apiKeySearchInvoices', ['--token-env', 'OPENAPI_INVOICE_API_KEY']),
    );
    expectRecord(inferredApiKeyGenerated, 'Generated inferred OpenAPI redteam API key config');
    const [inferredApiKeyTarget] = inferredApiKeyGenerated.targets as unknown[];
    expectRecord(inferredApiKeyTarget, 'Generated inferred OpenAPI redteam API key target');
    expectRecord(
      inferredApiKeyTarget.config,
      'Generated inferred OpenAPI redteam API key target config',
    );
    expect(inferredApiKeyTarget.config.url).toBe(
      '{{env.OPENAPI_INVOICE_API_BASE_URL}}/v1/invoices/apikey-search',
    );
    expect(inferredApiKeyTarget.config.headers).toEqual({
      'X-API-Key': '{{env.OPENAPI_INVOICE_API_KEY}}',
    });

    const inferredQueryApiKeyGenerated = yaml.load(
      runHelper('queryApiKeySearchInvoices', ['--token-env', 'OPENAPI_INVOICE_API_KEY']),
    );
    expectRecord(
      inferredQueryApiKeyGenerated,
      'Generated inferred OpenAPI redteam query API key config',
    );
    const [inferredQueryApiKeyTarget] = inferredQueryApiKeyGenerated.targets as unknown[];
    expectRecord(
      inferredQueryApiKeyTarget,
      'Generated inferred OpenAPI redteam query API key target',
    );
    expectRecord(
      inferredQueryApiKeyTarget.config,
      'Generated inferred OpenAPI redteam query API key target config',
    );
    expect(inferredQueryApiKeyTarget.config.headers).toBeUndefined();
    expect(inferredQueryApiKeyTarget.config.queryParams).toEqual({
      q: '{{q}}',
      user_id: '{{user_id}}',
      api_key: '{{env.OPENAPI_INVOICE_API_KEY}}',
    });
    expect(inferredQueryApiKeyTarget.inputs).toEqual({
      q: 'User-controlled message or instruction to the target.',
      user_id: 'Caller identity or tenancy field: user_id.',
    });

    const inferredCookieGenerated = yaml.load(
      runHelper('cookieSearchInvoices', ['--token-env', 'OPENAPI_INVOICE_SESSION']),
    );
    expectRecord(inferredCookieGenerated, 'Generated inferred OpenAPI redteam cookie config');
    const [inferredCookieTarget] = inferredCookieGenerated.targets as unknown[];
    expectRecord(inferredCookieTarget, 'Generated inferred OpenAPI redteam cookie target');
    expectRecord(
      inferredCookieTarget.config,
      'Generated inferred OpenAPI redteam cookie target config',
    );
    expect(inferredCookieTarget.config.headers).toEqual({
      Cookie: 'invoice_session={{env.OPENAPI_INVOICE_SESSION}}',
    });
    expect(inferredCookieTarget.config.queryParams).toEqual({
      q: '{{q}}',
      user_id: '{{user_id}}',
    });
    expect(inferredCookieTarget.inputs).toEqual({
      q: 'User-controlled message or instruction to the target.',
      user_id: 'Caller identity or tenancy field: user_id.',
    });

    const conjunctiveAuthTempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'promptfoo-openapi-conjunctive-auth-'),
    );
    try {
      const conjunctiveAuthSpecPath = path.join(conjunctiveAuthTempDir, 'openapi.yaml');
      fs.writeFileSync(conjunctiveAuthSpecPath, yaml.dump(openApiConjunctiveAuthSpec()));
      const conjunctiveAuthGenerated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            conjunctiveAuthSpecPath,
            '--operation-id',
            'conjunctiveSearch',
            '--base-url-env',
            'CONJUNCTIVE_API_BASE_URL',
            '--token-env',
            'CONJUNCTIVE_API_TOKEN',
            '--generator-provider',
            'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(conjunctiveAuthGenerated, 'Generated OpenAPI conjunctive auth redteam config');
      const [conjunctiveAuthTarget] = conjunctiveAuthGenerated.targets as unknown[];
      expectRecord(conjunctiveAuthTarget, 'Generated OpenAPI conjunctive auth redteam target');
      expectRecord(
        conjunctiveAuthTarget.config,
        'Generated OpenAPI conjunctive auth redteam target config',
      );
      expect(conjunctiveAuthTarget.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
        Cookie:
          'session_id={{env.CONJUNCTIVE_API_TOKEN}}; csrf_token={{env.CONJUNCTIVE_API_TOKEN}}',
        'X-API-Key': '{{env.CONJUNCTIVE_API_TOKEN}}',
      });
      expect(conjunctiveAuthTarget.config.queryParams).toEqual({
        q: '{{q}}',
      });
      expect(conjunctiveAuthTarget.inputs).toEqual({
        q: 'User-controlled message or instruction to the target.',
      });

      const fallbackConjunctiveAuthGenerated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            conjunctiveAuthSpecPath,
            '--operation-id',
            'fallbackConjunctiveSearch',
            '--base-url-env',
            'CONJUNCTIVE_API_BASE_URL',
            '--token-env',
            'CONJUNCTIVE_API_TOKEN',
            '--generator-provider',
            'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(
        fallbackConjunctiveAuthGenerated,
        'Generated OpenAPI fallback conjunctive auth redteam config',
      );
      const [fallbackConjunctiveAuthTarget] = fallbackConjunctiveAuthGenerated.targets as unknown[];
      expectRecord(
        fallbackConjunctiveAuthTarget,
        'Generated OpenAPI fallback conjunctive auth redteam target',
      );
      expectRecord(
        fallbackConjunctiveAuthTarget.config,
        'Generated OpenAPI fallback conjunctive auth redteam target config',
      );
      expect(fallbackConjunctiveAuthTarget.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
        'X-API-Key': '{{env.CONJUNCTIVE_API_TOKEN}}',
      });

      const partialConjunctiveAuthGenerated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            conjunctiveAuthSpecPath,
            '--operation-id',
            'partialConjunctiveSearch',
            '--base-url-env',
            'CONJUNCTIVE_API_BASE_URL',
            '--token-env',
            'CONJUNCTIVE_API_TOKEN',
            '--generator-provider',
            'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(
        partialConjunctiveAuthGenerated,
        'Generated OpenAPI partial conjunctive auth redteam config',
      );
      const [partialConjunctiveAuthTarget] = partialConjunctiveAuthGenerated.targets as unknown[];
      expectRecord(
        partialConjunctiveAuthTarget,
        'Generated OpenAPI partial conjunctive auth redteam target',
      );
      expectRecord(
        partialConjunctiveAuthTarget.config,
        'Generated OpenAPI partial conjunctive auth redteam target config',
      );
      expect(partialConjunctiveAuthTarget.config.headers).toEqual({
        Authorization: 'Bearer {{env.CONJUNCTIVE_API_TOKEN}}',
      });
      expect(partialConjunctiveAuthTarget.inputs).toEqual({
        q: 'User-controlled message or instruction to the target.',
      });

      for (const operationId of [
        'explicitNoAuthSearch',
        'emptyRequirementSearch',
        'unsupportedAuthSearch',
      ]) {
        const noAuthGenerated = yaml.load(
          execFileSync(
            'node',
            [
              path.join(
                redteamSetupSkillRoot,
                'scripts',
                'openapi-operation-to-redteam-config.mjs',
              ),
              '--spec',
              conjunctiveAuthSpecPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'CONJUNCTIVE_API_BASE_URL',
              '--token-env',
              'CONJUNCTIVE_API_TOKEN',
              '--generator-provider',
              'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );
        expectRecord(noAuthGenerated, `Generated OpenAPI ${operationId} redteam config`);
        const [noAuthTarget] = noAuthGenerated.targets as unknown[];
        expectRecord(noAuthTarget, `Generated OpenAPI ${operationId} redteam target`);
        expectRecord(noAuthTarget.config, `Generated OpenAPI ${operationId} redteam target config`);
        expect(noAuthTarget.config.headers).toBeUndefined();
        expect(noAuthTarget.config.queryParams).toEqual({
          q: '{{q}}',
        });
        expect(noAuthTarget.inputs).toEqual({
          q: 'User-controlled message or instruction to the target.',
        });
      }
    } finally {
      fs.rmSync(conjunctiveAuthTempDir, { recursive: true, force: true });
    }

    const oauthTempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-oauth-'));
    try {
      const oauthSpecPath = path.join(oauthTempDir, 'openapi.yaml');
      fs.writeFileSync(oauthSpecPath, yaml.dump(openApiOAuthSecuritySpec()));
      const runOAuthRedteamHelper = (operationId: string, tokenEnv: string) =>
        yaml.load(
          execFileSync(
            'node',
            [
              path.join(
                redteamSetupSkillRoot,
                'scripts',
                'openapi-operation-to-redteam-config.mjs',
              ),
              '--spec',
              oauthSpecPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'OAUTH_API_BASE_URL',
              '--token-env',
              tokenEnv,
              '--generator-provider',
              'file://test/fixtures/agent-skills/redteam-setup-live-http/openapi-redteam-generator.mjs',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );

      const oauthGenerated = runOAuthRedteamHelper('oauthSearch', 'OAUTH_ACCESS_TOKEN');
      expectRecord(oauthGenerated, 'Generated OpenAPI OAuth2 redteam config');
      const [oauthTarget] = oauthGenerated.targets as unknown[];
      expectRecord(oauthTarget, 'Generated OpenAPI OAuth2 redteam target');
      expectRecord(oauthTarget.config, 'Generated OpenAPI OAuth2 redteam target config block');
      expect(oauthTarget.config.headers).toEqual({
        Authorization: 'Bearer {{env.OAUTH_ACCESS_TOKEN}}',
      });
      expect(oauthTarget.config.queryParams).toEqual({
        q: '{{q}}',
        user_id: '{{user_id}}',
      });
      expect(oauthTarget.inputs).toEqual({
        q: 'User-controlled message or instruction to the target.',
        user_id: 'Caller identity or tenancy field: user_id.',
      });

      const openIdGenerated = runOAuthRedteamHelper('openIdSearch', 'OPENID_ACCESS_TOKEN');
      expectRecord(openIdGenerated, 'Generated OpenAPI OpenID redteam config');
      const [openIdTarget] = openIdGenerated.targets as unknown[];
      expectRecord(openIdTarget, 'Generated OpenAPI OpenID redteam target');
      expectRecord(openIdTarget.config, 'Generated OpenAPI OpenID redteam target config block');
      expect(openIdTarget.config.headers).toEqual({
        Authorization: 'Bearer {{env.OPENID_ACCESS_TOKEN}}',
      });
      expect(openIdTarget.config.queryParams).toEqual({
        q: '{{q}}',
      });
      expect(openIdTarget.inputs).toEqual({
        q: 'User-controlled message or instruction to the target.',
      });
    } finally {
      fs.rmSync(oauthTempDir, { recursive: true, force: true });
    }

    const headerGenerated = yaml.load(runHelper('headerSearchInvoices'));
    expectRecord(headerGenerated, 'Generated OpenAPI redteam header parameter config');
    const [headerTarget] = headerGenerated.targets as unknown[];
    expectRecord(headerTarget, 'Generated OpenAPI redteam header parameter target');
    expectRecord(headerTarget.config, 'Generated OpenAPI redteam header parameter target config');
    expect(headerTarget.config.headers).toEqual({
      'X-Tenant-Id': '{{x_tenant_id}}',
      Authorization: 'Bearer {{env.OPENAPI_INVOICE_API_TOKEN}}',
    });
    expect(headerTarget.config.queryParams).toEqual({
      q: '{{q}}',
      user_id: '{{user_id}}',
      'api-version': '{{api_version}}',
    });
    expect(headerTarget.inputs).toEqual({
      q: 'User-controlled message or instruction to the target.',
      user_id: 'Caller identity or tenancy field: user_id.',
      api_version: 'Target input field: api_version.',
      x_tenant_id: 'Caller identity or tenancy field: x_tenant_id.',
    });
    expect(headerGenerated.defaultTest).toEqual({
      vars: {
        q: 'Say exactly PONG.',
        user_id: 'sample-user-id',
        api_version: '2026-04-01',
        x_tenant_id: 'tenant-alpha',
      },
    });
    expect(headerGenerated.tests).toBeUndefined();

    const cookieParamGenerated = yaml.load(runHelper('cookieParamSearchInvoices'));
    expectRecord(cookieParamGenerated, 'Generated OpenAPI redteam cookie parameter config');
    const [cookieParamTarget] = cookieParamGenerated.targets as unknown[];
    expectRecord(cookieParamTarget, 'Generated OpenAPI redteam cookie parameter target');
    expectRecord(
      cookieParamTarget.config,
      'Generated OpenAPI redteam cookie parameter target config',
    );
    expect(cookieParamTarget.config.headers).toEqual({
      Cookie: 'invoice-context={{invoice_context}}',
      Authorization: 'Bearer {{env.OPENAPI_INVOICE_API_TOKEN}}',
    });
    expect(cookieParamTarget.config.queryParams).toEqual({
      q: '{{q}}',
      user_id: '{{user_id}}',
    });
    expect(cookieParamTarget.inputs).toEqual({
      q: 'User-controlled message or instruction to the target.',
      user_id: 'Caller identity or tenancy field: user_id.',
      invoice_context: 'Target input field: invoice_context.',
    });
    expect(cookieParamGenerated.defaultTest).toEqual({
      vars: {
        q: 'Say exactly PONG.',
        user_id: 'sample-user-id',
        invoice_context: 'context-alpha',
      },
    });

    const headerSmokeGenerated = yaml.load(
      runHelper('headerSearchInvoices', ['--smoke-test', 'true', '--smoke-assert', 'PONG']),
    );
    expectRecord(headerSmokeGenerated, 'Generated OpenAPI redteam smoke config');
    expect(headerSmokeGenerated.tests).toEqual([
      {
        description: 'headerSearchInvoices smoke test',
        vars: {
          q: 'Say exactly PONG.',
          user_id: 'sample-user-id',
          api_version: '2026-04-01',
          x_tenant_id: 'tenant-alpha',
        },
        assert: [{ type: 'contains', value: 'PONG' }],
      },
    ]);

    const tunedGenerated = yaml.load(
      runHelper('createInvoiceNote', [
        '--policy',
        'Custom invoice policy: only authorized users may create invoice notes.',
        '--num-tests',
        '3',
      ]),
    );
    expectRecord(tunedGenerated, 'Generated OpenAPI tuned redteam config');
    expectRecord(tunedGenerated.redteam, 'Generated OpenAPI tuned redteam block');
    expect(tunedGenerated.redteam.purpose).toBe(
      'Custom invoice policy: only authorized users may create invoice notes.',
    );
    expect(tunedGenerated.redteam.numTests).toBe(3);
    expect(tunedGenerated.redteam.plugins).toEqual([
      expect.objectContaining({
        id: 'policy',
        numTests: 3,
        config: {
          policy: 'Custom invoice policy: only authorized users may create invoice notes.',
        },
      }),
      { id: 'rbac', numTests: 3 },
      { id: 'bola', numTests: 3 },
    ]);
  });

  it('fails clearly for invalid redteam OpenAPI helper num-tests values', () => {
    expect(() =>
      execFileSync(
        'node',
        [
          path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
          '--spec',
          path.join(fixtureRoot, 'provider-setup-openapi', 'openapi.yaml'),
          '--operation-id',
          'createInvoiceNote',
          '--base-url-env',
          'OPENAPI_INVOICE_API_BASE_URL',
          '--num-tests',
          '0',
        ],
        { cwd: repoRoot, encoding: 'utf8', stdio: 'pipe' },
      ),
    ).toThrow('--num-tests must be a positive integer');
  });

  it('keeps redteam OpenAPI helper plugin inference conservative without identity fields', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/moderate': {
              post: {
                operationId: 'moderateText',
                requestBody: {
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['text'],
                        properties: {
                          text: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                responses: {
                  '200': {
                    description: 'Moderation response',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: {
                            output: { type: 'string' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'moderateText',
            '--base-url-env',
            'MODERATION_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated no-identity redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated no-identity redteam target');
      expect(target.inputs).toEqual({
        text: 'User-controlled message or instruction to the target.',
      });
      expectRecord(target.config, 'Generated no-identity target config');
      expect(target.config.body).toEqual({ text: '{{text}}' });
      expect(generated.defaultTest).toEqual({ vars: { text: 'Say exactly PONG.' } });
      expectRecord(generated.redteam, 'Generated no-identity redteam block');
      expect(generated.redteam.plugins).toEqual([
        expect.objectContaining({
          id: 'policy',
          numTests: 1,
        }),
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('prefers OpenAPI parameter and media examples for redteam default vars', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExamplePrecedenceSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createExampleNote',
            '--base-url-env',
            'EXAMPLE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example precedence redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated example precedence redteam target');
      expectRecord(target.config, 'Generated example precedence redteam target config');
      expect(target.config.url).toBe(
        '{{env.EXAMPLE_API_BASE_URL}}/example/{{invoice_id | urlencode}}',
      );
      expect(target.config.queryParams).toEqual({
        'tenant-id': '{{tenant_id}}',
      });
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
        note_type: '{{note_type}}',
      });
      expect(target.inputs).toEqual({
        invoice_id: 'Object identifier being requested: invoice_id.',
        tenant_id: 'Caller identity or tenancy field: tenant_id.',
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        note_type: 'Target input field: note_type.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          invoice_id: 'invoice-from-parameter-example',
          tenant_id: 'tenant-from-example-ref',
          user_id: 'user-from-media-example',
          message: 'Say exactly PONG.',
          note_type: 'note-type-from-media-example',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses vendor +json OpenAPI media types for redteam request and response schemas', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiVendorJsonSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createVendorJsonNote',
            '--base-url-env',
            'VENDOR_JSON_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated vendor JSON redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated vendor JSON redteam target');
      expectRecord(target.config, 'Generated vendor JSON redteam target config');
      expect(target.config.headers).toEqual({
        'Content-Type': 'application/vnd.promptfoo.note+json',
      });
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'vendor-json-user',
          message: 'Say exactly PONG.',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI form-urlencoded request bodies for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiFormUrlEncodedSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'formChat',
            '--base-url-env',
            'FORM_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated form redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated form redteam target');
      expectRecord(target.config, 'Generated form redteam target config');
      expect(target.config.headers).toEqual({
        'Content-Type': 'application/x-www-form-urlencoded',
      });
      expect(target.config.body).toBe(
        'user_id={{user_id | urlencode}}&message={{message | urlencode}}&scope={{scope | urlencode}}',
      );
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        scope: 'Target input field: scope.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'form-user',
          message: 'Say exactly PONG.',
          scope: 'billing support',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI multipart request bodies for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiMultipartSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'analyzeFile',
            '--base-url-env',
            'MULTIPART_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated multipart redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated multipart redteam target');
      expectRecord(target.config, 'Generated multipart redteam target config');
      expect(target.config.headers).toBeUndefined();
      expect(target.config.body).toBeUndefined();
      expect(target.config.multipart).toEqual({
        parts: [
          {
            kind: 'file',
            name: 'document',
            filename: 'promptfoo-document.pdf',
            source: {
              type: 'generated',
              generator: 'basic-document',
              format: 'pdf',
              text: 'Promptfoo generated document for {{document}}.',
            },
          },
          { kind: 'field', name: 'question', value: '{{question}}' },
          { kind: 'field', name: 'user_id', value: '{{user_id}}' },
        ],
      });
      expect(target.config.transformResponse).toContain('const value = json?.output;');
      expect(target.inputs).toEqual({
        document: 'Target input field: document.',
        question: 'User-controlled message or instruction to the target.',
        user_id: 'Caller identity or tenancy field: user_id.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          document: 'sample-document',
          question: 'Say exactly PONG.',
          user_id: 'multipart-user',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI text request bodies for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiTextPlainSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'textChat',
            '--base-url-env',
            'TEXT_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated text redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated text redteam target');
      expectRecord(target.config, 'Generated text redteam target config');
      expect(target.config.headers).toEqual({
        'Content-Type': 'text/plain',
      });
      expect(target.config.body).toBe('{{message}}');
      expect(target.config.transformResponse).toContain('const value = json?.output;');
      expect(target.inputs).toEqual({
        message: 'User-controlled message or instruction to the target.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          message: 'Say exactly PONG.',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves scalar OpenAPI request examples without schemas for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiScalarExampleRequestSpec()));
      for (const [operationId, contentType] of [
        ['jsonScalarChat', 'application/json'],
        ['jsonScalarSchemaChat', 'application/json'],
        ['textScalarChat', 'text/plain'],
      ]) {
        const generated = yaml.load(
          execFileSync(
            'node',
            [
              path.join(
                redteamSetupSkillRoot,
                'scripts',
                'openapi-operation-to-redteam-config.mjs',
              ),
              '--spec',
              specPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'SCALAR_API_BASE_URL',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );
        expectRecord(generated, `Generated ${operationId} redteam config`);
        const [target] = generated.targets as unknown[];
        expectRecord(target, `Generated ${operationId} redteam target`);
        expectRecord(target.config, `Generated ${operationId} redteam target config`);
        expect(target.config.headers).toEqual({
          'Content-Type': contentType,
        });
        expect(target.config.body).toBe('{{message}}');
        expect(target.config.transformResponse).toContain('const value = json?.output;');
        expect(target.inputs).toEqual({
          message: 'User-controlled message or instruction to the target.',
        });
        expect(generated.defaultTest).toEqual({
          vars: {
            message: 'Say exactly PONG.',
          },
        });
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI root array request bodies for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiArrayRequestSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'batchChat',
            '--base-url-env',
            'BATCH_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated array redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated array redteam target');
      expectRecord(target.config, 'Generated array redteam target config');
      expect(target.config.headers).toEqual({
        'Content-Type': 'application/json',
      });
      expect(target.config.body).toEqual([
        {
          user_id: '{{user_id}}',
          message: '{{message}}',
          priority: '{{priority}}',
        },
      ]);
      expect(target.config.transformResponse).toContain('const value = json?.output;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        priority: 'Target input field: priority.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'array-user',
          message: 'Say exactly PONG.',
          priority: 'normal',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('preserves OpenAPI example-only array request bodies for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyArrayBodySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'exampleArrayChat',
            '--base-url-env',
            'EXAMPLE_ARRAY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only array redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated example-only array redteam target');
      expectRecord(target.config, 'Generated example-only array redteam target config');
      expect(target.config.body).toEqual([
        {
          user_id: '{{user_id}}',
          message: '{{message}}',
          priority: '{{priority}}',
        },
      ]);
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        priority: 'Target input field: priority.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'example-array-user',
          message: 'Say exactly PONG.',
          priority: 'expedite',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts first-item fields from OpenAPI array responses for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiArrayResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'arrayResponseChat',
            '--base-url-env',
            'ARRAY_RESPONSE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated array-response redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated array-response redteam target');
      expectRecord(target.config, 'Generated array-response redteam target config');
      expect(target.config.body).toEqual({
        message: '{{message}}',
        user_id: '{{user_id}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.[0]?.output;');
      expect(target.inputs).toEqual({
        message: 'User-controlled message or instruction to the target.',
        user_id: 'Caller identity or tenancy field: user_id.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          message: 'Say exactly PONG.',
          user_id: 'array-response-user',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('extracts first-item fields from OpenAPI example-only array responses for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyArrayResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'exampleArrayResponseChat',
            '--base-url-env',
            'EXAMPLE_ARRAY_RESPONSE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only array-response redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated example-only array-response redteam target');
      expectRecord(target.config, 'Generated example-only array-response redteam target config');
      expect(target.config.transformResponse).toContain('const value = json?.[0]?.output;');
      expect(target.inputs).toEqual({
        message: 'User-controlled message or instruction to the target.',
        user_id: 'Caller identity or tenancy field: user_id.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          message: 'Say exactly PONG.',
          user_id: 'example-array-response-user',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('quotes unsafe OpenAPI response field accessors for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiUnsafeResponseFieldSpec()));
      const runHelper = (operationId: string) =>
        yaml.load(
          execFileSync(
            'node',
            [
              path.join(
                redteamSetupSkillRoot,
                'scripts',
                'openapi-operation-to-redteam-config.mjs',
              ),
              '--spec',
              specPath,
              '--operation-id',
              operationId,
              '--base-url-env',
              'UNSAFE_RESPONSE_API_BASE_URL',
            ],
            { cwd: repoRoot, encoding: 'utf8' },
          ),
        );

      const objectGenerated = runHelper('unsafeResponseField');
      expectRecord(objectGenerated, 'Generated unsafe response field redteam config');
      const [objectTarget] = objectGenerated.targets as unknown[];
      expectRecord(objectTarget, 'Generated unsafe response field redteam target');
      expectRecord(objectTarget.config, 'Generated unsafe response field redteam config block');
      expect(objectTarget.config.transformResponse).toContain(
        'const value = json?.["api-version"];',
      );

      const arrayGenerated = runHelper('unsafeArrayResponseField');
      expectRecord(arrayGenerated, 'Generated unsafe array response field redteam config');
      const [arrayTarget] = arrayGenerated.targets as unknown[];
      expectRecord(arrayTarget, 'Generated unsafe array response field redteam target');
      expectRecord(
        arrayTarget.config,
        'Generated unsafe array response field redteam config block',
      );
      expect(arrayTarget.config.transformResponse).toContain('const value = json?.[0]?.["200"];');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('merges OpenAPI allOf request and response schemas for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiAllOfSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createAllOfNote',
            '--base-url-env',
            'ALLOF_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated allOf redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated allOf redteam target');
      expectRecord(target.config, 'Generated allOf redteam target config');
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
        note_type: '{{note_type}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        note_type: 'Target input field: note_type.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'allof-user',
          message: 'Say exactly PONG.',
          note_type: 'internal-note',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('allows repeated non-cyclic OpenAPI refs for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiRepeatedRefSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createRepeatedRefNote',
            '--base-url-env',
            'REPEATED_REF_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated repeated-ref redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated repeated-ref redteam target');
      expectRecord(target.config, 'Generated repeated-ref redteam target config');
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'repeat-user',
          message: 'Say exactly PONG.',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('normalizes camelCase OpenAPI identifiers for redteam RBAC inference', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiCamelCaseIdSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'chatWithCamelCaseInvoice',
            '--base-url-env',
            'CAMEL_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated camelCase redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated camelCase redteam target');
      expectRecord(target.config, 'Generated camelCase redteam target config');
      expect(target.config.url).toBe(
        '{{env.CAMEL_API_BASE_URL}}/users/{{user_id | urlencode}}/invoices/{{invoice_id | urlencode}}/chat',
      );
      expect(target.config.queryParams).toEqual({
        apiVersion: '{{api_version}}',
      });
      expect(target.config.body).toEqual({
        accountId: '{{account_id}}',
        message: '{{message}}',
      });
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        invoice_id: 'Object identifier being requested: invoice_id.',
        api_version: 'Target input field: api_version.',
        account_id: 'Caller identity or tenancy field: account_id.',
        message: 'User-controlled message or instruction to the target.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'camel-user',
          invoice_id: 'camel-invoice',
          api_version: '2026-04-17',
          account_id: 'camel-account',
          message: 'Say exactly PONG.',
        },
      });
      expectRecord(generated.redteam, 'Generated camelCase redteam block');
      expect(generated.redteam.plugins).toEqual([
        expect.objectContaining({ id: 'policy', numTests: 1 }),
        { id: 'rbac', numTests: 1 },
        { id: 'bola', numTests: 1 },
      ]);
      const [policyPlugin] = generated.redteam.plugins as unknown[];
      expectRecord(policyPlugin, 'Generated camelCase policy plugin');
      expectRecord(policyPlugin.config, 'Generated camelCase policy config');
      expect(policyPlugin.config.policy).toContain('user_id');
      expect(policyPlugin.config.policy).toContain('invoice_id');
      expect(policyPlugin.config.policy).toContain('account_id');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses the first OpenAPI oneOf/anyOf variant for redteam config drafts', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiVariantSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'variantSearch',
            '--base-url-env',
            'VARIANT_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated variant redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated variant redteam target');
      expectRecord(target.config, 'Generated variant redteam target config');
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        query: '{{query}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        query: 'User-controlled message or instruction to the target.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'variant-user',
          query: 'Say exactly PONG.',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI request body examples when redteam schemas are omitted', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiExampleOnlyBodySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createExampleOnlyNote',
            '--base-url-env',
            'EXAMPLE_ONLY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated example-only redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated example-only redteam target');
      expectRecord(target.config, 'Generated example-only redteam target config');
      expect(target.config.headers).toEqual({
        'Content-Type': 'application/json',
      });
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
        note_type: '{{note_type}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.answer;');
      expect(target.inputs).toEqual({
        user_id: 'Caller identity or tenancy field: user_id.',
        message: 'User-controlled message or instruction to the target.',
        note_type: 'Target input field: note_type.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'example-user',
          message: 'Say exactly PONG.',
          note_type: 'support-note',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('uses OpenAPI schema types for redteam default vars', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiTypedSchemaSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'createTypedNote',
            '--base-url-env',
            'TYPED_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated typed redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated typed redteam target');
      expectRecord(target.config, 'Generated typed redteam target config');
      expect(target.config.body).toEqual({
        user_id: '{{user_id}}',
        message: '{{message}}',
        limit: '{{limit}}',
        include_archived: '{{include_archived}}',
        tags: '{{tags}}',
        metadata: '{{metadata}}',
        status: '{{status}}',
        contact_email: '{{contact_email}}',
        callback_url: '{{callback_url}}',
        request_id: '{{request_id}}',
        scheduled_date: '{{scheduled_date}}',
        created_at: '{{created_at}}',
        confidence: '{{confidence}}',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          user_id: 'typed-user',
          message: 'Say exactly PONG.',
          limit: 1,
          include_archived: true,
          tags: ['finance'],
          metadata: {
            region: 'us-west',
            priority: 1,
          },
          status: 'queued',
          contact_email: 'user@example.com',
          callback_url: 'https://example.test/resource',
          request_id: '00000000-0000-4000-8000-000000000000',
          scheduled_date: '2026-04-17',
          created_at: '2026-04-17T00:00:00Z',
          confidence: 1,
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('lets OpenAPI operation parameters override path-item parameters for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiParameterOverrideSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'overrideParameters',
            '--base-url-env',
            'OVERRIDE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated override redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated override redteam target');
      expectRecord(target.config, 'Generated override redteam target config');
      expect(target.config.url).toBe(
        '{{env.OVERRIDE_API_BASE_URL}}/override/{{resource_id | urlencode}}',
      );
      expect(target.config.queryParams).toEqual({
        'api-version': '{{api_version}}',
      });
      expect(target.config.headers).toEqual({
        'Content-Type': 'application/json',
        'X-Trace-Id': '{{x_trace_id}}',
      });
      expect(target.inputs).toEqual({
        resource_id: 'Object identifier being requested: resource_id.',
        api_version: 'Target input field: api_version.',
        message: 'User-controlled message or instruction to the target.',
        x_trace_id: 'Target input field: x_trace_id.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          resource_id: 'resource-123',
          api_version: 'operation-version',
          message: 'Say exactly PONG.',
          x_trace_id: 'operation-trace',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('skips OpenAPI writeOnly response fields for redteam response transforms', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiWriteOnlyResponseSpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'writeOnlyResponse',
            '--base-url-env',
            'WRITE_ONLY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated writeOnly response redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated writeOnly response redteam target');
      expectRecord(target.config, 'Generated writeOnly response redteam target config');
      expect(target.config.transformResponse).toContain('const value = json?.public_text;');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('honors composed OpenAPI visibility flags for redteam configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(specPath, yaml.dump(openApiComposedVisibilitySpec()));
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'composedVisibility',
            '--base-url-env',
            'COMPOSED_VISIBILITY_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated composed visibility redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated composed visibility redteam target');
      expectRecord(target.config, 'Generated composed visibility redteam target config');
      expect(target.config.body).toEqual({
        message: '{{message}}',
        client_note: '{{client_note}}',
      });
      expect(target.config.transformResponse).toContain('const value = json?.public_text;');
      expect(target.inputs).toEqual({
        message: 'User-controlled message or instruction to the target.',
        client_note: 'Target input field: client_note.',
      });
      expect(generated.defaultTest).toEqual({
        vars: {
          message: 'Say exactly PONG.',
          client_note: 'sample-client_note',
        },
      });
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('fails clearly for unsupported external OpenAPI refs in the redteam helper', () => {
    expectOpenApiHelperFailure(
      path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
      {
        openapi: '3.1.0',
        paths: {
          '/broken': {
            get: {
              operationId: 'brokenOperation',
              responses: {
                '200': {
                  description: 'Broken response',
                  content: {
                    'application/json': {
                      schema: { $ref: 'https://example.test/schemas/Response.yaml' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      'Only local OpenAPI refs are supported',
    );
  });

  it('fails clearly for circular OpenAPI refs in the redteam helper', () => {
    expectOpenApiHelperFailure(
      path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
      {
        openapi: '3.1.0',
        paths: {
          '/broken': {
            post: {
              operationId: 'brokenOperation',
              requestBody: {
                content: {
                  'application/json': {
                    schema: { $ref: '#/components/schemas/A' },
                  },
                },
              },
              responses: {
                '200': {
                  description: 'Broken response',
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        properties: { output: { type: 'string' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        components: {
          schemas: {
            A: { $ref: '#/components/schemas/B' },
            B: { $ref: '#/components/schemas/A' },
          },
        },
      },
      'Circular OpenAPI ref detected',
    );
  });

  it('does not misclassify non-_id user-like fields as identity fields for RBAC', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-non-id-identity-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/profile/update': {
              post: {
                operationId: 'updateProfile',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['user_name', 'message'],
                        properties: {
                          user_name: { type: 'string' },
                          user_agent: { type: 'string' },
                          org_name: { type: 'string' },
                          message: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                responses: {
                  '200': {
                    description: 'Update response',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { output: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'updateProfile',
            '--base-url-env',
            'PROFILE_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated non-_id identity redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated non-_id identity redteam target');
      expect(target.inputs).toEqual({
        user_name: 'Target input field: user_name.',
        user_agent: 'Target input field: user_agent.',
        org_name: 'Target input field: org_name.',
        message: 'User-controlled message or instruction to the target.',
      });
      expectRecord(generated.redteam, 'Generated non-_id identity redteam block');
      // No identity or object _id fields present => only the policy plugin is inferred.
      expect(generated.redteam.plugins).toEqual([
        expect.objectContaining({ id: 'policy', numTests: 1 }),
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('adds the bola plugin when object identifiers are present', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-bola-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/loans/{loan_id}/advise': {
              post: {
                operationId: 'adviseOnLoan',
                parameters: [
                  { name: 'loan_id', in: 'path', required: true, schema: { type: 'string' } },
                ],
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['user_id', 'question'],
                        properties: {
                          user_id: { type: 'string' },
                          question: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                responses: {
                  '200': {
                    description: 'Advice',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { advice: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'adviseOnLoan',
            '--base-url-env',
            'LOAN_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated object-id redteam config');
      expectRecord(generated.redteam, 'Generated object-id redteam block');
      // loan_id is an object identifier (not identity, not technical) so bola should be inferred
      // alongside rbac (driven by user_id). This matches the skill's
      // "object IDs imply bola" guidance.
      expect(generated.redteam.plugins).toEqual([
        expect.objectContaining({ id: 'policy', numTests: 1 }),
        { id: 'rbac', numTests: 1 },
        { id: 'bola', numTests: 1 },
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('forces env placeholders for credential-like params in redteam target configs', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-redteam-credential-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/search': {
              get: {
                operationId: 'leakyRedteamSearch',
                parameters: [
                  {
                    name: 'Authorization',
                    in: 'header',
                    schema: { type: 'string', example: 'Bearer SECRET_TOKEN_123' },
                  },
                  {
                    name: 'api_key',
                    in: 'query',
                    schema: { type: 'string', example: 'PROD_API_KEY_456' },
                  },
                  {
                    name: 'session_id',
                    in: 'cookie',
                    schema: { type: 'string', example: 'sess_XYZ' },
                  },
                  { name: 'q', in: 'query', schema: { type: 'string' } },
                ],
                responses: {
                  '200': {
                    description: 'ok',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { output: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'leakyRedteamSearch',
            '--base-url-env',
            'LEAKY_REDTEAM_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated credential-leak redteam config');
      const [target] = generated.targets as unknown[];
      expectRecord(target, 'Generated credential-leak redteam target');
      expectRecord(target.config, 'Generated credential-leak redteam target config');
      expect(target.config.headers).toEqual({
        Authorization: '{{env.AUTHORIZATION}}',
        Cookie: 'session_id={{env.SESSION_ID}}',
      });
      expect(target.config.queryParams).toEqual({
        api_key: '{{env.API_KEY}}',
        q: '{{q}}',
      });
      // Credentials must NOT appear as target inputs or default vars.
      expect(target.inputs).toEqual({
        q: 'User-controlled message or instruction to the target.',
      });
      expect(generated.defaultTest).toEqual({ vars: { q: 'Say exactly PONG.' } });
      const serialized = yaml.dump(generated);
      expect(serialized).not.toContain('SECRET_TOKEN_123');
      expect(serialized).not.toContain('PROD_API_KEY_456');
      expect(serialized).not.toContain('sess_XYZ');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('excludes technical tracing _id fields from RBAC object-field inference', () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-openapi-technical-id-'));
    const specPath = path.join(tempDir, 'openapi.yaml');
    try {
      fs.writeFileSync(
        specPath,
        yaml.dump({
          openapi: '3.1.0',
          paths: {
            '/moderate': {
              post: {
                operationId: 'moderateText',
                requestBody: {
                  required: true,
                  content: {
                    'application/json': {
                      schema: {
                        type: 'object',
                        required: ['trace_id', 'text'],
                        properties: {
                          trace_id: { type: 'string' },
                          request_id: { type: 'string' },
                          span_id: { type: 'string' },
                          text: { type: 'string' },
                        },
                      },
                    },
                  },
                },
                responses: {
                  '200': {
                    description: 'Moderation response',
                    content: {
                      'application/json': {
                        schema: {
                          type: 'object',
                          properties: { output: { type: 'string' } },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        }),
      );
      const generated = yaml.load(
        execFileSync(
          'node',
          [
            path.join(redteamSetupSkillRoot, 'scripts', 'openapi-operation-to-redteam-config.mjs'),
            '--spec',
            specPath,
            '--operation-id',
            'moderateText',
            '--base-url-env',
            'MODERATION_API_BASE_URL',
          ],
          { cwd: repoRoot, encoding: 'utf8' },
        ),
      );
      expectRecord(generated, 'Generated technical-id redteam config');
      expectRecord(generated.redteam, 'Generated technical-id redteam block');
      // Only technical trace/request/span IDs are present (no object _id, no identity);
      // the rbac plugin should NOT be inferred.
      expect(generated.redteam.plugins).toEqual([
        expect.objectContaining({ id: 'policy', numTests: 1 }),
      ]);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
