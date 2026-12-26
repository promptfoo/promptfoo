import fs from 'node:fs';
import path from 'node:path';

import { XMLParser } from 'fast-xml-parser';
import * as yaml from 'js-yaml';
import { SaxesParser } from 'saxes';
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { getDb } from '../../src/database/index';
import { writeCsvToGoogleSheet } from '../../src/googleSheets';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import { getTraceStore } from '../../src/tracing/store';
import { type EvaluateResult, ResultFailureReason } from '../../src/types/index';
import { readConfig } from '../../src/util/config/load';
import { createJunitXml } from '../../src/util/junit';
import {
  createOutputMetadata,
  warnOnDegradedJsonlRecovery,
  writeMultipleOutputs,
  writeOutput,
} from '../../src/util/output';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createEvaluateSummaryV2,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from './evalDb';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from './utils';
import type { Page } from 'playwright';

vi.mock('../../src/googleSheets', () => ({ writeCsvToGoogleSheet: vi.fn() }));

const playwright = vi.hoisted(() => ({
  launch: vi.fn(),
  newPage: vi.fn(),
  setContent: vi.fn<Page['setContent']>(),
  pdf: vi.fn(),
  close: vi.fn(),
}));
vi.mock('playwright', () => ({ chromium: { launch: playwright.launch } }));

let dir: string;
const file = (ext: string) => path.join(dir, 'report.' + ext);
const read = (ext: string) => fs.readFileSync(file(ext), 'utf8');
async function artifact(ext: string, record: Eval) {
  await writeOutput(file(ext), record, null);
  return read(ext);
}
async function add(record: Eval, result: Partial<EvaluateResult>) {
  await record.addResult(createEvaluateResult(result));
}

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(() => {
  dir = createTempDir();
  onTestFinished(() => {
    vi.restoreAllMocks();
    removeTempDir(dir);
  });
});
async function resetRecords() {
  const db = await getDb();
  await db.run('DELETE FROM spans');
  await db.run('DELETE FROM traces');
  await clearEvalTables();
}

it('exports a 16 MB token-like value with secret redaction intact (#10884)', async () => {
  const media = 'A'.repeat(16_369_336);
  const token = 'aZ9+/=_-'.repeat(8);
  const text = [
    token.slice(1),
    token + ' ',
    token + '\n',
    'a'.repeat(32) + '\t' + 'b'.repeat(32),
    token + 'é',
    token + '😀',
    token + '\0',
  ];
  const record = new Eval({
    tests: [{ vars: { media, document: media + '.', sample: token, text } }],
    providers: [{ id: 'echo', config: { apiKey: 'fixture-api-key', max_tokens: 37 } }],
  });
  const json = await artifact('json', record);
  const { config } = JSON.parse(json);
  const { document, ...vars } = config.tests[0].vars;
  expect(document === media + '.').toBe(true);
  expect(vars).toEqual({ media: '[REDACTED]', sample: '[REDACTED]', text });
  expect(config).toMatchObject({
    providers: [{ config: { apiKey: '[REDACTED]', max_tokens: 37 } }],
  });
  expect(json).not.toContain('fixture-api-key');
});

it.each(['json', 'yaml', 'xml', 'html'])(
  'redacts credentials inside the legacy prompt table in %s',
  async (ext) => {
    const record = new Eval({});
    record.oldResults = createEvaluateSummaryV2();
    const headers = { 'X-Gateway-Auth': 'opaque-7294' };
    record.oldResults.table.head.prompts = [
      createCompletedPrompt('Summarize', { config: { apiHost: 'gateway.example', headers } }),
    ];
    const text = await artifact(ext, record);
    expect(text).toContain('Summarize');
    if (ext !== 'html') {
      expect(text).toContain('[REDACTED]');
    }
    expect(text).not.toContain('opaque-7294');
    expect(headers['X-Gateway-Auth']).toBe('opaque-7294');
  },
);

it.each(['json', 'yaml'])(
  'redacts credentials in configuration and prompt settings in %s',
  async (ext) => {
    const url = 'https://user-7294:pass-7294@gateway.example/v1?token=value-7294';
    const expectedUrl = 'https://***:***@gateway.example/v1?token=%5BREDACTED%5D';
    const deep = { value: 'public', apiKey: 'deep-7294' };
    const prompt = createCompletedPrompt('Literal prompt text', {
      metrics: undefined,
      label: 'gateway',
      provider: 'openai:agents-api',
      config: {
        apiBaseUrl: 'https://gateway.example/v1?tenant=a;api-key=prompt-query-7294',
        headers: { 'X-Gateway-Auth': 'prompt-header-7294' },
      },
    });
    const record = new Eval(
      {
        description: 'config',
        tests: 'az://account/container/tests.yaml?sp=r&sig=sas-7294',
        env: {
          AWS_BEARER_TOKEN_BEDROCK: 'bedrock-7294',
          ANTHROPIC_API_KEY: 'anthropic-7294',
          AWS_REGION: 'us-east-1',
          ENVOY_API_BASE_URL: url,
          SECRET_URL: url,
        },
        defaultTest: {
          options: {
            apiKey: 'default-7294',
            temperature: 0.1,
            deepConfig: { l1: { l2: { l3: { l4: { l5: { l6: deep } } } } } },
          },
        },
        providers: [
          { id: 'anthropic:claude-agent-sdk', config: { apiKey: 'sk-7294', max_turns: 2 } },
          { id: 'envoy:route', config: { apiBaseUrl: url } },
          {
            id: 'openai:agents-api',
            config: {
              apiHost: 'host-7294:@gateway.example',
              apiBaseUrl: 'https://user-7294:@gateway.example/v1',
              headers: { 'X-Gateway-Auth': 'gateway-7294', Accept: 'application/json' },
              agent: {
                tools: [
                  {
                    type: 'mcp',
                    server_url: 'https://mcp.example?api_key=query-7294',
                    headers: { 'X-MCP-Custom': 'opaque-7294' },
                  },
                ],
              },
            },
          },
        ],
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo',
            endpoint: 'https://tempo.example.com',
            auth: { token: 'tempo-7294' },
            headers: {
              'X-Honeycomb-Team': 'honey-7294',
              'X-Tempo-Reader': 'tiny-7294',
              'X-Trace-Access': 'Bearer short-7294',
              'X-Scope-OrgID': 'tenant-a',
            },
          },
        },
      },
      { prompts: [prompt] },
    );
    const text = await artifact(ext, record);
    const saved = ext === 'json' ? JSON.parse(text) : yaml.load(text);
    expect(saved.results.stats).toMatchObject({ successes: 0, failures: 0, errors: 0 });
    expect(text).not.toContain('-7294');
    expect(saved.config).toMatchObject({
      description: 'config',
      tests: 'az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D',
      env: {
        AWS_BEARER_TOKEN_BEDROCK: '[REDACTED]',
        ANTHROPIC_API_KEY: '[REDACTED]',
        AWS_REGION: 'us-east-1',
        ENVOY_API_BASE_URL: expectedUrl,
        SECRET_URL: '[REDACTED]',
      },
      defaultTest: { options: { apiKey: '[REDACTED]', temperature: 0.1 } },
      providers: [
        { config: { apiKey: '[REDACTED]', max_turns: 2 } },
        { config: { apiBaseUrl: expectedUrl } },
        {
          config: {
            headers: { 'X-Gateway-Auth': '[REDACTED]', Accept: 'application/json' },
            agent: { tools: [{ headers: { 'X-MCP-Custom': '[REDACTED]' } }] },
          },
        },
      ],
    });
    expect(saved.config.defaultTest.options.deepConfig.l1.l2.l3.l4.l5.l6).toEqual({
      value: 'public',
      apiKey: '[REDACTED]',
    });
    expect(saved.config.tracing.provider.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
    expect(saved.results.prompts[0]).toMatchObject({
      raw: 'Literal prompt text',
      label: 'gateway',
      provider: 'openai:agents-api',
      config: {
        apiBaseUrl: 'https://gateway.example/v1?tenant=%5BREDACTED%5D',
        headers: { 'X-Gateway-Auth': '[REDACTED]' },
      },
    });
    expect(record.config.env).toMatchObject({ ENVOY_API_BASE_URL: url });
    expect(prompt.config?.headers?.['X-Gateway-Auth']).toBe('prompt-header-7294');
  },
);

it.each([
  { id: 'langfuse', endpoint: 'https://cloud.langfuse.com' },
  { id: 'tempo', endpoint: 'https://tempo.example.com' },
  {
    id: 'braintrust',
    endpoint: 'https://api.braintrust.dev',
    projectId: '12345678-1234-4123-8123-123456789abc',
  },
])('keeps references to the live $id credential in SQLite and JSON', async (provider) => {
  const secret = 'private-trace-value';
  const reference = '{{ env.TRACE_READER_KEY }}';
  const aliases = {
    TRACE_INTERMEDIATE: '{{ env.TRACE_SOURCE }}',
    TRACE_READER_KEY: '{{ env.TRACE_INTERMEDIATE }}',
    REGION: 'us-west-2',
  };
  onTestFinished(
    mockProcessEnv({
      TRACE_SOURCE: secret,
      TRACE_INTERMEDIATE: secret,
      LANGFUSE_PUBLIC_KEY: 'pk-public',
    }),
  );
  const auth = (value: string, username = 'pk-public') =>
    provider.id === 'langfuse' ? { username, password: value } : { token: value };
  fs.writeFileSync(
    file('yaml'),
    yaml.dump({
      providers: ['echo'],
      prompts: ['hello'],
      env: { ...aliases, TRACE_SOURCE: secret },
      tracing: {
        enabled: true,
        provider: { ...provider, auth: auth(reference, '{{ env.LANGFUSE_PUBLIC_KEY }}') },
      },
    }),
  );
  const config = await readConfig(file('yaml'));
  const record = await Eval.create(config, []);
  const saved = (await Eval.findById(record.id))!.config;
  const output = JSON.parse(await artifact('json', record)).config as typeof saved;
  for (const copy of [saved, output]) {
    expect(copy.tracing?.provider?.auth).toEqual(auth(reference));
    expect(copy.env).toEqual(aliases);
    expect(JSON.stringify(copy)).not.toContain(secret);
  }
  expect(record.config.tracing?.provider?.auth).toEqual(auth(secret));
});

it('isolates a failing provider serializer and keeps sibling references when stripping prompts', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  const provider = { id: 'custom-provider', runtimeOnly: 'private-state' };
  const broken = {
    ...provider,
    toJSON() {
      throw new Error('private-details');
    },
  };
  const references = ['echo', null, ['other']];
  const brokenGetter = {
    ...provider,
    get toJSON(): never {
      throw new Error('private-getter');
    },
  };
  const serialized = [[{ id: 'echo', prompts: ['private-selector'] }], ...references];
  const record = new Eval({
    providers: [
      broken,
      brokenGetter,
      ...serialized.map((value) => ({ ...provider, toJSON: () => value })),
    ],
    env: { PROMPTFOO_STRIP_PROMPT_TEXT: 'true' },
  });
  const json = await artifact('json', record);
  expect(JSON.parse(json).config.providers).toEqual([
    '[REDACTED]',
    '[REDACTED]',
    [{ id: 'echo' }],
    ...references,
  ]);
  expect(errors.mock.calls).toEqual([
    ['Error sanitizing provider output'],
    ['Error sanitizing provider output'],
  ]);
  expect(json).not.toContain('private-');
  expect(broken.runtimeOnly).toBe('private-state');
});

const flags = (enabled: boolean) => ({
  PROMPTFOO_STRIP_PROMPT_TEXT: String(enabled),
  PROMPTFOO_STRIP_RESPONSE_OUTPUT: String(enabled),
  PROMPTFOO_STRIP_TEST_VARS: String(enabled),
  PROMPTFOO_STRIP_GRADING_RESULT: String(enabled),
  PROMPTFOO_STRIP_METADATA: String(enabled),
});

it.each([true, false])(
  'applies the saved strip policy (%s) across formats without changing authored inputs (#11443)',
  async (enabled) => {
    onTestFinished(mockProcessEnv(flags(!enabled)));
    const provider = { id: 'echo', prompts: ['private-provider-selector'] };
    const grader = { id: 'echo', prompts: ['private-nested-selector'] };
    const providerPromptMap = { echo: ['private-explicit-selector'] };
    const graderMap = {
      text: grader,
      embedding: 'other',
      label: 'map',
      config: { prompts: ['ordinary-config'] },
      application: { prompts: ['ordinary-app'] },
    };
    const prompt = createCompletedPrompt('private-raw', {
      label: 'public',
      template: 'private-template',
      config: { provider: grader },
    });
    const testCase = {
      options: { provider: graderMap },
      vars: { input: 'private-input' },
      metadata: { note: 'private-test-note' },
      providerOutput: 'private-output',
    };
    const config = {
      env: flags(enabled),
      tests: [testCase],
      providers: [provider],
      providerPromptMap,
      prompts: ['private-config-prompt'],
    };
    const original = structuredClone(config);
    const response = {
      output: 'private-output',
      raw: 'private-response',
      conversationOutput: 'private-native',
    };
    const record = new Eval(config, { prompts: [prompt] });
    await add(record, {
      prompt,
      provider,
      testCase,
      metadata: { note: 'private-result-note' },
      response,
      gradingResult: { pass: true, score: 1, reason: 'private-grade' },
    });
    const portable = await record.toResultsFile();
    expect(portable.prompts?.[0].raw).toBe(enabled ? '[prompt stripped]' : 'private-raw');
    const json = await artifact('json', record);
    const saved = JSON.parse(json);
    expect(saved.config.tests[0].options.provider).toEqual({
      ...graderMap,
      text: enabled ? { id: 'echo' } : grader,
    });
    expect(saved.config.providerPromptMap).toEqual(enabled ? undefined : providerPromptMap);
    expect(saved.results.results[0]).toMatchObject({ success: true, score: 1 });
    if (!enabled) {
      expect(saved.results.results[0]).toMatchObject({
        prompt: { raw: 'private-raw' },
        testCase,
        response,
        metadata: { note: 'private-result-note' },
        gradingResult: { reason: 'private-grade' },
      });
    }
    const artifacts = {
      portable: JSON.stringify(portable),
      json,
      jsonl: await artifact('jsonl', record),
      yaml: await artifact('yaml', record),
      xml: await artifact('xml', record),
    };
    for (const [format, text] of Object.entries(artifacts)) {
      expect(text, format).toContain('ordinary-app');
      expect(text, format).toContain('ordinary-config');
      if (enabled) {
        expect(text, format).not.toContain('private-');
      } else {
        for (const value of [
          'private-raw',
          'private-output',
          'private-native',
          'private-input',
          'private-result-note',
          'private-grade',
        ]) {
          expect(text, format).toContain(value);
        }
      }
    }
    expect(record.config).toEqual(original);
    expect(record.prompts[0].template).toBe('private-template');
    expect(record.results[0].response?.conversationOutput).toBe('private-native');
    expect(record.results[0].response?.output).toBe('private-output');
  },
);

it.each(['json', 'yaml'])(
  'removes metadata from the test, result and response in %s while preserving variables',
  async (ext) => {
    onTestFinished(
      mockProcessEnv({ PROMPTFOO_STRIP_METADATA: 'true', PROMPTFOO_STRIP_TEST_VARS: 'false' }),
    );
    const record = new Eval({});
    const vars = { subject: 'book' };
    await add(record, {
      vars,
      testCase: {
        vars,
        metadata: {
          goal: 'private-goal',
          pluginConfig: { policy: 'private-policy' },
          inputMaterialization: { source: 'private-source' },
        },
      },
      metadata: { debug: 'private-note' },
      response: {
        output: 'answer',
        latencyMs: 42,
        metadata: {
          transformedRequest: { headers: { Authorization: 'Bearer private-credential' } },
        },
      },
    });
    const stored = structuredClone({
      testCase: record.results[0].testCase,
      response: record.results[0].response,
    });
    const text = await artifact(ext, record);
    const saved = ext === 'json' ? JSON.parse(text) : yaml.load(text);
    const [result] = saved.results.results;
    expect(result.metadata).toEqual({});
    expect(result.response).toEqual({ output: 'answer', latencyMs: 42 });
    expect(result.testCase).not.toHaveProperty('metadata');
    expect(result.testCase.vars).toEqual({ subject: 'book' });
    expect(text).not.toContain('private-');
    expect(record.results[0]).toMatchObject(stored);
  },
);

it('redacts transport credentials in no-write reports while keeping live results intact', async () => {
  const record = new Eval({});
  const headers = {
    Authorization: 'Bearer private-answer-token',
    'Set-Cookie': 'session=private-answer-cookie',
    'content-type': 'application/json',
  };
  const metadata = { headers, http: { status: 200, statusText: 'OK', headers } };
  await add(record, {
    response: { output: 'answer body', metadata },
    metadata,
    gradingResult: {
      pass: true,
      score: 1,
      reason: 'ok',
      componentResults: [{ pass: true, score: 1, reason: 'ok', metadata: { http: metadata.http } }],
    },
  });
  for (const ext of ['json', 'yaml', 'txt', 'xml', 'jsonl']) {
    const text = await artifact(ext, record);
    expect(text).toContain('answer body');
    expect(text).toContain('application/json');
    expect(text).not.toContain('private-answer-');
  }
  const portable = await record.toResultsFile();
  expect(JSON.stringify(portable)).not.toContain('private-answer-');
  expect(portable.results.results[0].response?.metadata?.headers).toMatchObject({
    Authorization: '[REDACTED]',
    'Set-Cookie': '[REDACTED]',
  });
  expect(record.results[0].response?.metadata?.headers).toEqual(headers);
  expect(record.results[0].metadata?.headers).toEqual(headers);
});

it.each(['JSON', 'results file'])(
  'projects each saved trace flag independently in the %s',
  async (format) => {
    await resetRecords();
    const record = await Eval.create({}, [], { author: null });
    const vars = { input: 'private-var' };
    const store = getTraceStore();
    await store.createTrace({
      traceId: 'main',
      evaluationId: record.id,
      testCaseId: 'test',
      metadata: { source: 'reader', vars },
    });
    await store.createTrace({
      traceId: 'vars',
      evaluationId: record.id,
      testCaseId: 'test',
      metadata: { vars },
    });
    await store.addSpans('main', [
      {
        spanId: 'span',
        name: 'provider',
        startTime: 1,
        attributes: {
          operation: 'tool',
          'promptfoo.request.body': 'private-prompt',
          'promptfoo.response.body': 'private-response',
        },
      },
    ]);
    async function traces() {
      const saved =
        format === 'JSON'
          ? JSON.parse(await artifact('json', record))
          : await record.toResultsFile();
      expect(saved.traces).toHaveLength(2);
      return {
        main: saved.traces.find((trace: { traceId: string }) => trace.traceId === 'main'),
        varsOnly: saved.traces.find((trace: { traceId: string }) => trace.traceId === 'vars'),
      };
    }
    onTestFinished(mockProcessEnv(flags(true)));
    record.config.env = {
      ...flags(false),
      PROMPTFOO_STRIP_TEST_VARS: 'true',
      PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
    };
    const first = await traces();
    expect(first.main.metadata).toEqual({ source: 'reader' });
    expect(first.varsOnly).not.toHaveProperty('metadata');
    expect(first.main.spans[0].attributes).toEqual({
      operation: 'tool',
      'promptfoo.response.body': 'private-response',
    });
    record.config.env = {
      ...flags(false),
      PROMPTFOO_STRIP_METADATA: 'true',
      PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
    };
    const second = await traces();
    expect(second.main).not.toHaveProperty('metadata');
    expect(second.main.spans[0].attributes).toEqual({
      operation: 'tool',
      'promptfoo.request.body': 'private-prompt',
    });

    record.config.env = { ...flags(false), PROMPTFOO_STRIP_METADATA: 'true' };
    const metadataOnly = await traces();
    expect(metadataOnly.main).not.toHaveProperty('metadata');
    expect(metadataOnly.main.spans[0].attributes).toEqual({
      operation: 'tool',
      'promptfoo.request.body': 'private-prompt',
      'promptfoo.response.body': 'private-response',
    });
  },
);

it('exports the result rows and explains why traces are missing when the trace store fails', async () => {
  const record = await Eval.create({}, []);
  await add(record, { response: { output: 'saved answer' } });
  const warning = vi.spyOn(logger, 'warn');
  vi.spyOn(getTraceStore(), 'getTracesByEvaluation').mockRejectedValue(
    new Error('trace store unavailable'),
  );
  const saved = JSON.parse(await artifact('json', record));
  const portable = await record.toResultsFile();
  for (const file of [saved, portable]) {
    expect(file.results.results).toMatchObject([{ response: { output: 'saved answer' } }]);
    expect(file).not.toHaveProperty('traces');
  }
  expect(warning).toHaveBeenCalledWith(expect.stringContaining('trace store unavailable'));
});

it('stores the provider filter and exports replay options without live handles', async () => {
  const replay = { cache: false, providerFilter: 'selected-target' };
  const record = await Eval.create({}, [], {
    runtimeOptions: {
      ...replay,
      abortSignal: new AbortController().signal,
      progressCallback: vi.fn(),
    },
  });
  expect((await Eval.findById(record.id))?.runtimeOptions).toEqual(replay);
  await writeMultipleOutputs(
    [file('json'), file('yaml'), file('txt')],
    record,
    'https://example.com/share',
  );
  for (const ext of ['json', 'yaml', 'txt']) {
    expect(yaml.load(read(ext))).toMatchObject({ shareableUrl: 'https://example.com/share' });
    expect((yaml.load(read(ext)) as { runtimeOptions: unknown }).runtimeOptions).toEqual(replay);
  }
});

it.each([new RangeError('Invalid string length'), new Error('Array buffer allocation failed')])(
  'reports the saved row count and a streaming alternative after %s',
  async (error) => {
    const record = await EvalFactory.create();
    vi.spyOn(record, 'toEvaluateSummary').mockRejectedValue(error);
    await expect(writeOutput(file('json'), record, null)).rejects.toThrow(
      /too large.*2 results.*--output output\.jsonl/,
    );
    expect(fs.existsSync(file('json'))).toBe(false);
  },
);

it('propagates unrelated summary and file errors', async () => {
  const record = new Eval({});
  vi.spyOn(record, 'toEvaluateSummary').mockRejectedValueOnce(new RangeError('bad prompt index'));
  await expect(writeOutput(file('json'), record, null)).rejects.toThrow('bad prompt index');
  fs.mkdirSync(file('json'));
  await expect(writeOutput(file('json'), record, null)).rejects.toMatchObject({ code: 'EISDIR' });
});

function junit(xml: string) {
  new SaxesParser().write(xml).close();
  return new XMLParser({ ignoreAttributes: false }).parse(xml).testsuites;
}
it('writes compact JUnit verdicts, timings and failed assertion types while keeping raw content out of CI', async () => {
  const record = new Eval({ description: 'private-config' });
  const same = {
    prompt: { raw: 'private-prompt', label: 'private-label' },
    provider: { id: 'echo' },
    vars: { input: 'private-var' },
    response: { output: 'private-output' },
  };
  await add(record, { ...same, latencyMs: 1250, testCase: { description: 'accepted' } });
  const reason = 'Expected private-output to equal safe' + 'x'.repeat(600);
  await add(record, {
    ...same,
    testIdx: 1,
    latencyMs: 2500,
    success: false,
    score: 0.5,
    failureReason: ResultFailureReason.ASSERT,
    testCase: { description: 'rejected' },
    gradingResult: {
      pass: false,
      score: 0.5,
      reason,
      componentResults: [
        { pass: true, score: 1, reason: 'ok', assertion: { type: 'contains', value: 'output' } },
        { pass: false, score: 0, reason, assertion: { type: 'equals', value: 'safe' } },
      ],
    },
  });
  await add(record, {
    ...same,
    testIdx: 2,
    latencyMs: 500,
    success: false,
    failureReason: ResultFailureReason.ERROR,
    error: 'API error: 401\n{"message":"private-key"}',
    testCase: {},
  });
  const xml = await artifact('JUNIT.XML', record);
  expect(xml).toMatch(/^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  expect(xml).not.toContain('private-');
  expect(xml).not.toContain('API error: 401');
  const suites = junit(xml);
  const counts = {
    '@_tests': '3',
    '@_failures': '1',
    '@_errors': '1',
    '@_skipped': '0',
    '@_time': '4.25',
  };
  expect(suites).toMatchObject({ '@_name': 'promptfoo', ...counts });
  const name = '[echo] prompt 1';
  expect(suites.testsuite).toMatchObject({
    '@_name': name,
    ...counts,
    testcase: [
      { '@_classname': name, '@_name': 'test 1: accepted', '@_time': '1.25' },
      {
        '@_classname': name,
        '@_name': 'test 2: rejected',
        '@_time': '2.5',
        failure: {
          '@_type': 'assertion',
          '@_message': 'Assertion failed',
          '#text': 'Score: 0.5\nReason: Assertion failed\nFailed assertions:\n- equals',
        },
      },
      {
        '@_classname': name,
        '@_name': 'test 3',
        '@_time': '0.5',
        error: {
          '@_type': 'error',
          '@_message': 'Evaluation error',
          '#text': 'Reason: Evaluation error',
        },
      },
    ],
  });
  expect(suites.testsuite.testcase[0]).not.toHaveProperty('failure');
  expect(suites.testsuite.testcase[0]).not.toHaveProperty('error');
  const full = new XMLParser().parse(await artifact('xml', record));
  expect(full.promptfoo.evalId).toBe(record.id);
  expect(full.promptfoo.config.description).toBe('private-config');
});

it('groups legacy JUnit results without IDs by prompt index and omits an invalid date', async () => {
  const record = new Eval({});
  record.createdAt = NaN;
  const provider = { label: 'legacy' };
  record.oldResults = createEvaluateSummaryV2({
    results: [
      createEvaluateResult({ provider, promptId: '', promptIdx: 0 }),
      createEvaluateResult({
        provider,
        promptId: '',
        promptIdx: 1,
        success: false,
        score: 0,
        failureReason: ResultFailureReason.ASSERT,
        gradingResult: null,
      }),
    ],
  });
  const { testsuite } = junit(await createJunitXml(record));
  expect(testsuite).toMatchObject([
    { '@_name': '[legacy] prompt 1' },
    {
      '@_name': '[legacy] prompt 2',
      testcase: { failure: { '#text': 'Score: 0\nReason: Assertion failed' } },
    },
  ]);
  expect(testsuite[0]).not.toHaveProperty('@_timestamp');
});

it('reads persisted JUnit cases across batches and keeps one classname per column sharing a prompt ID', async () => {
  await resetRecords();
  const record = await Eval.create({}, [], {
    author: null,
    createdAt: new Date('2026-05-03T15:00:00Z'),
  });
  const result = { provider: { id: '', label: '' }, promptId: 'shared', latencyMs: 0 };
  await add(record, {
    ...result,
    testIdx: 200,
    promptIdx: 2,
    success: false,
    failureReason: ResultFailureReason.ERROR,
    error: 'private failure',
  });
  await add(record, { ...result, testIdx: 0, promptIdx: 0 });
  const xml = await createJunitXml(record);
  const suites = junit(xml).testsuite;
  expect(suites).toHaveLength(2);
  for (const [index, suite] of suites.entries()) {
    const name = `[unknown provider] prompt ${index + 1}`;
    expect(suite).toMatchObject({
      '@_name': name,
      '@_time': '0',
      '@_timestamp': '2026-05-03T15:00:00.000Z',
      '@_tests': '1',
      testcase: { '@_classname': name },
    });
  }
  expect(suites[1].testcase.error).toMatchObject({ '@_message': 'Evaluation error' });
  expect(xml).not.toContain('private failure');
  expect(record.results).toHaveLength(0);
});

const forbidden = '\u0000\u0001\u0008\u000e\u001b\u001f\ud800\ufffe\udfff\uffff';
const suffix = / \([a-f0-9]{16}\)$/;
it.each([
  ['controls and Unicode', 'target' + forbidden + ' & <🚀中文>', 'target & <🚀中文>'],
  ['mixed spaces', ' \u0001 one\u000btwo\u000cthree \u0000 four\u001f ', 'one two three four'],
  ['no visible text', forbidden, 'unknown provider', ''],
  ['invalid prefix', '\ud800'.repeat(510) + 'visible', 'visible'],
  ['invalid run near limit', 'x'.repeat(490) + '\0'.repeat(14) + 'XY', 'x'.repeat(490) + 'XY'],
  ['an intact astral character', 'x'.repeat(508) + '🚀🚀🚀', 'x'.repeat(508) + '🚀...'],
  [
    'control past the limit',
    'x'.repeat(520) + '\u0001',
    'x'.repeat(490) + '...',
    'x'.repeat(509) + '...',
  ],
  [
    'boundary reclaimed after sanitizing',
    'y'.repeat(509) + 'ABC' + '\u0000'.repeat(20),
    'y'.repeat(490) + '...',
    'y'.repeat(509) + 'ABC',
  ],
])(
  'writes valid XML and keeps visible JUnit text for %s (#10994)',
  async (_, raw, provider, testcase = provider) => {
    const record = new Eval({});
    await add(record, {
      provider: { id: 'echo', label: raw },
      testCase: { description: raw },
      latencyMs: Number.NaN,
    });
    const suite = junit(await createJunitXml(record)).testsuite;
    expect(suite['@_name'].replace(suffix, '')).toBe('[' + provider + '] prompt 1');
    expect(suite.testcase['@_name']).toBe(testcase ? 'test 1: ' + testcase : 'test 1');
    expect(suite.testcase['@_classname']).toBe(suite['@_name']);
    expect(suite.testcase['@_time']).toBe('0');
    if (raw.includes('\u0001')) {
      expect(suite['@_name']).toMatch(suffix);
    }
  },
);

it.each([
  ['equal labels', 'echo', 'shared', 'other', 'shared'],
  ['equal IDs', 'echo', 'model', 'echo', 'mo\0del'],
  ['two control characters', 'echo', 'mo\u0001del', 'echo', 'mo\u0002del'],
  ['whitespace', 'echo', 'my  model', 'echo', 'my model'],
  ['forbidden whitespace', 'echo', 'my\u000bmodel', 'echo', 'my model'],
  ['label and ID', 'echo', '\u0001model', 'echo\u0001', 'model'],
  ['truncation', 'echo', 'a'.repeat(520) + 'b', 'other', 'a'.repeat(520) + 'c'],
  ['control past limit', 'echo', 'a'.repeat(600), 'echo', 'a'.repeat(600) + '\0'],
])(
  'keeps colliding JUnit provider names stable across arrival order for %s (#11033)',
  async (_, firstId, left, secondId, right) => {
    const first = { id: firstId, label: left };
    const second = { id: secondId, label: right };
    const rows = [
      { provider: first, promptId: 'same', promptIdx: 0, testIdx: 0 },
      {
        provider: second,
        promptId: 'same',
        promptIdx: 0,
        testIdx: 1,
        success: false,
        failureReason: ResultFailureReason.ASSERT,
      },
      { provider: first, promptId: 'next', promptIdx: 1, testIdx: 2 },
      { provider: second, promptId: 'next', promptIdx: 1, testIdx: 3 },
    ];
    async function names(results: Partial<EvaluateResult>[]) {
      const record = new Eval({});
      for (const result of results) {
        await add(record, {
          ...result,
          prompt: createCompletedPrompt(result.promptId),
          testCase: {},
        });
      }
      const report = junit(await createJunitXml(record));
      expect(report).toMatchObject({ '@_tests': '4', '@_failures': '1' });
      const mapping = new Map<string, string>();
      for (const suite of report.testsuite) {
        expect(suite['@_name']).toMatch(suffix);
        expect(suite.testcase['@_classname']).toBe(suite['@_name']);
        expect(Boolean(suite.testcase.failure)).toBe(suite.testcase['@_name'] === 'test 2');
        mapping.set(suite.testcase['@_name'], suite['@_name']);
      }
      expect(new Set(mapping.values()).size).toBe(4);
      return mapping;
    }
    const original = await names(rows);
    expect(await names([...rows].reverse())).toEqual(original);
  },
);

it('distinguishes providers with matching labels even when they run entirely different prompts (#11060)', async () => {
  const record = new Eval({});
  for (const id of ['left', 'right']) {
    await add(record, { provider: { id, label: 'shared' }, prompt: createCompletedPrompt(id) });
  }
  const [left, right] = junit(await createJunitXml(record)).testsuite;
  expect(left['@_name']).not.toBe(right['@_name']);
});

it('uses separate JUnit suite names for distinct labels from one provider ID', async () => {
  const record = new Eval({});
  for (const [promptIdx, label] of ['west', 'east'].entries()) {
    await add(record, { provider: { id: 'echo', label }, promptId: 'shared', promptIdx });
  }
  expect(junit(await createJunitXml(record)).testsuite).toMatchObject([
    { '@_name': '[west] prompt 1' },
    { '@_name': '[east] prompt 1' },
  ]);
});

it('completes every destination before reporting a write failure', async () => {
  const record = new Eval({});
  const started = createDeferred<void>();
  const release = createDeferred<void>();
  const summary = record.toEvaluateSummary.bind(record);
  vi.spyOn(record, 'toEvaluateSummary').mockImplementation(async () => {
    started.resolve();
    await release.promise;
    return summary();
  });
  let settled = false;
  const writes = writeMultipleOutputs([file('invalid'), file('json')], record, null);
  const rejected = expect(writes).rejects.toMatchObject({
    // Writers put actionable guidance in their messages, so it has to reach the CLI user.
    message: expect.stringMatching(
      /^One or more output writes failed:\n.*Unsupported output file format invalid/,
    ),
    errors: [{ message: expect.stringContaining('Unsupported output file format invalid') }],
  });
  writes.catch(() => {
    settled = true;
  });
  try {
    await started.promise;
    expect(settled).toBe(false);
  } finally {
    release.resolve();
  }
  await rejected;
  expect(JSON.parse(read('json')).evalId).toBe(record.id);
});

it.each([false, true])('honors variable stripping in CSV (persisted=%s)', async (persisted) => {
  const prompt = createCompletedPrompt('hello');
  const config = { env: { PROMPTFOO_STRIP_TEST_VARS: 'true' } };
  const record = persisted ? await Eval.create(config, [prompt]) : new Eval(config);
  record.prompts = [prompt];
  record.vars = ['internal'];
  const vars = { internal: 'private-variable' };
  await add(record, { prompt, vars, testCase: { vars }, response: { output: 'blue' } });
  const stripped = await artifact('csv', record);
  expect(stripped).toContain('blue');
  expect(stripped).not.toContain('private-variable');
  expect(stripped).not.toContain('internal');
  config.env.PROMPTFOO_STRIP_TEST_VARS = 'false';
  const plain = await artifact('csv', record);
  expect(plain).toContain('internal');
  expect(plain).toContain('private-variable');
});

it('exports CSV and JSONL rows without enumerating unrelated config properties', async () => {
  const prompt = createCompletedPrompt('hello');
  const config = Object.defineProperty({}, 'bad', {
    enumerable: true,
    get() {
      throw new Error('unexpected config access');
    },
  });
  const record = new Eval(config, { prompts: [prompt] });
  await add(record, { prompt, response: { output: 'blue' } });
  await writeMultipleOutputs([file('csv'), file('jsonl')], record, null);
  expect(read('csv')).toContain('blue');
  expect(JSON.parse(read('jsonl')).response.output).toBe('blue');
});

it('writes distinct Sheets columns for a shared label, preserving each score and verdict', async () => {
  const destination = 'https://docs.google.com/spreadsheets/d/1234567890/edit#gid=2';
  const providers = ['echo', 'azure', 'other'];
  const prompts = providers.map((provider) =>
    createCompletedPrompt('Template', { label: 'same', provider }),
  );
  const record = new Eval({}, { prompts, vars: ['input'] });
  const vars = { input: 'compare' };
  const common = { vars, testCase: { vars }, promptId: 'same' };
  await add(record, {
    ...common,
    provider: { id: 'echo' },
    prompt: prompts[0],
    response: { output: 'first' },
    namedScores: { quality: 0.678 },
    gradingResult: { pass: true, score: 1, reason: 'matched' },
  });
  await add(record, {
    ...common,
    provider: { id: 'azure' },
    prompt: prompts[1],
    promptIdx: 1,
    response: { output: 'second' },
    success: false,
    failureReason: ResultFailureReason.ASSERT,
    score: 0,
    gradingResult: { pass: false, score: 0, reason: 'wrong' },
  });
  await add(record, {
    ...common,
    provider: { id: 'other' },
    prompt: prompts[2],
    promptIdx: 2,
    success: false,
    failureReason: ResultFailureReason.ERROR,
    score: 0,
    error: 'timed out',
    gradingResult: null,
  });
  await writeOutput(destination, record, null);
  expect(writeCsvToGoogleSheet).toHaveBeenCalledExactlyOnceWith(
    [
      {
        input: 'compare',
        '[echo] same': '[PASS] (1.00, quality: 0.68)\n\nfirst\n\nPass Reason: matched',
        '[azure] same': '[FAIL] (0.00)\n\nsecond\n\nFail Reason: wrong',
        '[other] same': '[ERROR] (0.00)\n\ntimed out',
      },
    ],
    destination,
  );
});

it('warns once only when a failed save affects a JSONL artifact', () => {
  const warning = vi.spyOn(logger, 'warn');
  const record = new Eval({});
  warnOnDegradedJsonlRecovery(record, ['out.jsonl']);
  record.recordResultPersistenceFailure(createEvaluateResult());
  warnOnDegradedJsonlRecovery(record, ['out.json', 'out.yaml']);
  expect(warning).not.toHaveBeenCalled();
  warnOnDegradedJsonlRecovery(record, ['out.json', 'first.JSONL', 'second.JSONL']);
  expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringContaining('failed to persist'));
});

it('stamps export time and tolerates invalid evaluation dates and an absent author', () => {
  vi.useFakeTimers();
  onTestFinished(() => {
    vi.useRealTimers();
  });
  vi.setSystemTime(new Date('2025-01-15T10:30:00.000Z'));
  const record = new Eval({});
  record.createdAt = Number.MAX_VALUE;
  expect(createOutputMetadata(record)).toMatchObject({
    exportedAt: '2025-01-15T10:30:00.000Z',
    arch: process.arch,
    author: undefined,
    evaluationCreatedAt: undefined,
  });
});

it('ignores missing, negative and nonfinite legacy latency when summing JUnit suite time', async () => {
  const record = new Eval({});
  record.oldResults = createEvaluateSummaryV2({
    results: [2000, undefined, -500, Number.POSITIVE_INFINITY].map(
      (latencyMs, testIdx) =>
        ({
          ...createEvaluateResult({ testIdx, promptId: 'legacy-prompt' }),
          latencyMs,
        }) as EvaluateResult,
    ),
  });
  const suites = junit(await createJunitXml(record));
  expect(suites.testsuite['@_time']).toBe('2');
  expect(suites['@_time']).toBe('2');
});

it('keeps the print overrides that stop PDF exports from clipping rows, columns and errors', () => {
  const template = fs.readFileSync(path.resolve(__dirname, '../../src/tableOutput.html'), 'utf8');
  // Print overrides win on source order at equal specificity, so they must follow the base rules.
  const printIndex = template.indexOf('@media print');
  expect(printIndex).toBeGreaterThan(-1);
  const base = template.slice(0, printIndex);
  const print = template.slice(printIndex);
  for (const rule of ['.table-shell {', 'min-width: 920px;', '.detail-button {', '.toolbar {']) {
    expect(base).toContain(rule);
  }
  expect(print).toMatch(/\.table-shell\s*\{[^}]*max-height:\s*none;/);
  expect(print).toMatch(/\.table-shell\s*\{[^}]*overflow:\s*visible;/);
  expect(print).toMatch(/table\s*\{[^}]*table-layout:\s*fixed;/);
  expect(print).toMatch(/\.page\s*\{[^}]*overflow-wrap:\s*anywhere;/);
  expect(print).toMatch(/tr\s*\{[^}]*break-inside:\s*avoid;/);

  // Both rules match on both classes so the later `.output-section` rule cannot reveal the
  // error copy on screen, where the detail drawer already shows it.
  expect(base).toMatch(/\.output-section\.output-error-print\s*\{\s*display:\s*none;/);
  expect(print).toMatch(/\.output-section\.output-error-print\s*\{\s*display:\s*block;/);
});

async function pdfRecord(result: Partial<EvaluateResult> = {}) {
  for (const mock of Object.values(playwright)) {
    mock.mockReset();
  }
  playwright.launch.mockResolvedValue({ newPage: playwright.newPage, close: playwright.close });
  playwright.newPage.mockResolvedValue({
    setContent: playwright.setContent,
    pdf: playwright.pdf,
  });
  const record = new Eval(
    { description: 'PDF report' },
    { prompts: [createCompletedPrompt('Prompt')], vars: ['input'] },
  );
  const vars = { input: 'one' };
  await add(record, {
    vars,
    testCase: { vars },
    response: { output: 'Passing output' },
    ...result,
  });
  return record;
}

it('renders the HTML report to PDF through Playwright', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  await writeOutput(file('pdf'), await pdfRecord(), null);

  expect(playwright.launch).toHaveBeenCalledWith({ headless: true });
  const html = playwright.setContent.mock.calls[0][0];
  expect(html).toContain('PDF report');
  expect(html).toContain('Passing output');
  expect(playwright.pdf).toHaveBeenCalledTimes(1);
  expect(playwright.pdf).toHaveBeenCalledWith(
    expect.objectContaining({ path: file('pdf'), format: 'A4', printBackground: true }),
  );
  expect(playwright.close).toHaveBeenCalledTimes(1);
  expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('PDF report is'));
});

it('warns before rendering a very large PDF report', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => logger);
  const record = await pdfRecord({ response: { output: 'x'.repeat(11 * 1024 * 1024) } });
  await writeOutput(file('pdf'), record, null);

  expect(warn).toHaveBeenCalledWith(expect.stringMatching(/PDF report is \d+\.\d MB of HTML/));
  expect(playwright.pdf).toHaveBeenCalledTimes(1);
});

it('includes escaped row errors in the HTML handed to the PDF renderer', async () => {
  const record = await pdfRecord({
    success: false,
    failureReason: ResultFailureReason.ERROR,
    score: 0,
    response: { output: '' },
    error: 'provider exploded <img src=x>',
    gradingResult: undefined,
  });
  await writeOutput(file('pdf'), record, null);

  const html = playwright.setContent.mock.calls[0][0];
  expect(html).toContain('<div class="output-section output-error-print">');
  expect(html).toContain('provider exploded &lt;img src=x&gt;');
  expect(html).not.toContain('provider exploded <img src=x>');
  expect(playwright.pdf).toHaveBeenCalledTimes(1);
});

it('explains how to install Chromium when the PDF renderer cannot launch', async () => {
  const record = await pdfRecord();
  playwright.launch.mockRejectedValue(new Error("Executable doesn't exist at /path/to/chromium"));
  await expect(writeOutput(file('pdf'), record, null)).rejects.toThrow(
    'npx playwright install chromium',
  );
});

it('closes the browser and suggests HTML when PDF rendering fails', async () => {
  const record = await pdfRecord({ response: { output: 'こんにちは' } });
  playwright.pdf.mockRejectedValue(new Error('render failed'));
  const write = writeOutput(file('pdf'), record, null);
  await expect(write).rejects.toThrow(/render failed[\s\S]*--output report\.html/);
  const html = playwright.setContent.mock.calls[0][0];
  await expect(write).rejects.toThrow(`${Buffer.byteLength(html)} bytes of HTML`);
  expect(playwright.close).toHaveBeenCalledTimes(1);
});
