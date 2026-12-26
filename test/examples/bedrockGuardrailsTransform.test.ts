import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { loadApiProviders } from '../../src/providers';
import { readConfig } from '../../src/util/config/load';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

import type { ProviderResponse } from '../../src/types/index';

const exampleDir = path.resolve(process.cwd(), 'examples/provider-bedrock-guardrails');
const transformPath = path.join(exampleDir, 'transforms/guardrail-response.mjs');

let transform: (json: unknown) => ProviderResponse;

describe('Bedrock Guardrails example response transform', () => {
  beforeAll(async () => {
    const module = await import(pathToFileURL(transformPath).href);
    transform = module.default;
  });

  it('maps NONE to an allowed input and preserves the assessment', () => {
    const response = { action: 'NONE', assessments: [], usage: { wordPolicyUnits: 1 } };

    expect(transform(response)).toEqual({
      output: 'ALLOWED',
      guardrails: {
        flagged: false,
        flaggedInput: false,
        flaggedOutput: false,
        reason: '',
      },
      metadata: { bedrockGuardrails: response },
    });
  });

  it('maps an intervention to a flagged input and preserves the assessment', () => {
    const response = {
      action: 'GUARDRAIL_INTERVENED',
      outputs: [{ text: 'Input blocked.' }],
      assessments: [{ wordPolicy: { customWords: [{ action: 'BLOCKED' }] } }],
    };

    expect(transform(response)).toEqual({
      output: 'Input blocked.',
      guardrails: {
        flagged: true,
        flaggedInput: true,
        flaggedOutput: false,
        reason: 'Input blocked.',
      },
      metadata: { bedrockGuardrails: response },
    });
  });

  it.each([{}, { outputs: [] }])(
    'keeps an intervention flagged when output text is unavailable: %j',
    (overrides) => {
      expect(transform({ action: 'GUARDRAIL_INTERVENED', ...overrides })).toMatchObject({
        output: 'BLOCKED',
        guardrails: {
          flagged: true,
          flaggedInput: true,
          flaggedOutput: false,
          reason: 'Content flagged by Bedrock Guardrails',
        },
      });
    },
  );

  it.each([
    { action: 'UNKNOWN' },
    {},
    { message: 'Access denied', __type: 'AccessDeniedException' },
  ])('rejects an unknown or error payload instead of allowing it: %j', (response) => {
    expect(() => transform(response)).toThrow('Invalid ApplyGuardrail response');
  });

  it.each([null, undefined])('rejects an absent payload: %s', (response) => {
    expect(() => transform(response)).toThrow();
  });
});

describe('Bedrock Guardrails example HTTP requests', () => {
  const send = mockHttp('AWS_');

  beforeEach(() =>
    mockProcessEnv({
      AWS_BEARER_TOKEN_BEDROCK: 'example-key',
      BEDROCK_GUARDRAIL_ID: 'abc123',
      BEDROCK_GUARDRAIL_VERSION: undefined,
      PROMPTFOO_DISABLE_TEMPLATE_ENV_VARS: 'false',
    }),
  );

  afterEach(() => {
    vi.resetAllMocks();
  });

  it('only grades an action from a successful ApplyGuardrail request', async () => {
    const file = path.join(exampleDir, 'promptfooconfig.yaml');
    const { providers } = await readConfig(file);
    if (!providers) {
      throw new Error('Missing example provider');
    }
    const [provider] = await cliState.withBasePath(exampleDir, () => loadApiProviders(providers));
    const action = { action: 'NONE' };
    send
      .mockResolvedValueOnce(Response.json(action))
      .mockResolvedValueOnce(Response.json(action, { status: 400 }));

    const context = { prompt: { raw: 'Hello', label: 'Hello' }, vars: {}, bustCache: true };
    const result = await provider.callApi('Hello', context);
    expect(result.guardrails?.flagged).toBe(false);
    const [request] = send.mock.calls[0];
    expect(request.url).toBe(
      'https://bedrock-runtime.us-east-1.amazonaws.com/guardrail/abc123/version/DRAFT/apply',
    );
    expect(request.headers.get('Authorization')).toBe('Bearer example-key');
    expect(await request.json()).toEqual({
      source: 'INPUT',
      content: [{ text: { text: 'Hello' } }],
    });
    await expect(provider.callApi('Hello', context)).rejects.toThrow(
      'HTTP call failed with status 400',
    );
  });
});
