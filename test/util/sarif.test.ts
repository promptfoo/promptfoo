import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import {
  hashConversationTurn,
  rememberConversationTurn,
} from '../../src/evaluator/resultProcessing';
import { runEval } from '../../src/evaluator/runEval';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { AI21ChatCompletionProvider } from '../../src/providers/ai21';
import { AnthropicCompletionProvider } from '../../src/providers/anthropic/completion';
import { AnthropicMessagesProvider } from '../../src/providers/anthropic/messages';
import { AzureAssistantProvider } from '../../src/providers/azure/assistant';
import { AzureChatCompletionProvider } from '../../src/providers/azure/chat';
import { AzureCompletionProvider } from '../../src/providers/azure/completion';
import { AzureFoundryAgentProvider } from '../../src/providers/azure/foundry-agent';
import { AzureRealtimeProvider } from '../../src/providers/azure/realtime';
import { AzureResponsesProvider } from '../../src/providers/azure/responses';
import { AwsBedrockConverseProvider } from '../../src/providers/bedrock/converse';
import { AwsBedrockCompletionProvider } from '../../src/providers/bedrock/index';
import { ElevenLabsTTSProvider } from '../../src/providers/elevenlabs/tts';
import * as pronunciation from '../../src/providers/elevenlabs/tts/pronunciation';
import * as voiceDesign from '../../src/providers/elevenlabs/tts/voice-design';
import { AIStudioChatProvider } from '../../src/providers/google/ai.studio';
import { VertexChatProvider } from '../../src/providers/google/vertex';
import { HttpProvider } from '../../src/providers/http';
import { LlamaProvider } from '../../src/providers/llama';
import { LocalAiChatProvider, LocalAiCompletionProvider } from '../../src/providers/localai';
import { MistralChatCompletionProvider } from '../../src/providers/mistral';
import { OllamaChatProvider, OllamaCompletionProvider } from '../../src/providers/ollama';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { OpenAiCompletionProvider } from '../../src/providers/openai/completion';
import { OpenAiImageProvider } from '../../src/providers/openai/image';
import { OpenAiRealtimeProvider } from '../../src/providers/openai/realtime';
import { OpenAiResponsesProvider } from '../../src/providers/openai/responses';
import { OpenClawAgentProvider } from '../../src/providers/openclaw/agent';
import { OpenClawToolInvokeProvider } from '../../src/providers/openclaw/tools';
import { PythonProvider } from '../../src/providers/pythonCompletion';
import { RubyProvider } from '../../src/providers/rubyCompletion';
import { ScriptCompletionProvider } from '../../src/providers/scriptCompletion';
import { SequenceProvider } from '../../src/providers/sequence';
import { XAIVoiceProvider } from '../../src/providers/xai/voice';
import { PythonWorkerPool } from '../../src/python/workerPool';
import {
  type ApiProvider,
  type EvaluateResult,
  type EvaluateSummaryV2,
  ResultFailureReason,
} from '../../src/types/index';
import { writeOutput } from '../../src/util/output';
import { createSarifLog, resolveReportConfigPath } from '../../src/util/sarif';
import { readStandaloneTestsFile, readTestConfig } from '../../src/util/testCaseReader';
import { oldStyleEval } from '../factories/data/eval/database_records';
import { createCompletedPrompt, createEvaluateResult } from '../factories/eval';
import { createTempDir, removeTempDir } from './utils';

import type { ElevenLabsTTSConfig } from '../../src/providers/elevenlabs/tts/types';

async function add(record: Eval, result: Partial<EvaluateResult>) {
  await record.addResult(createEvaluateResult(result));
}

const privateRow = {
  prompt: { raw: 'private-prompt', label: 'private-label' },
  provider: { id: 'openai:gpt-4.1' },
  vars: { input: 'private-var' },
  response: { output: 'private-output' },
};

function failedAssertion(
  type: string,
  overrides: Partial<EvaluateResult> = {},
): Partial<EvaluateResult> {
  return {
    ...privateRow,
    success: false,
    score: 0,
    failureReason: ResultFailureReason.ASSERT,
    gradingResult: {
      pass: false,
      score: 0,
      reason: 'private-reason',
      componentResults: [
        { pass: false, score: 0, reason: 'private-reason', assertion: { type: type as any } },
      ],
    },
    ...overrides,
  };
}

describe('createSarifLog', () => {
  it.each([
    ['1.2.3', '1.2.3'],
    ['0.0.0-development', undefined],
  ] as const)('reports the tool version for %s', async (promptfooVersion, expected) => {
    const log = await createSarifLog(new Eval({}), { promptfooVersion });
    expect(log.runs[0].tool.driver.semanticVersion).toBe(expected);
  });

  beforeAll(async () => {
    await runDbMigrations();
  });

  it('rejects incomplete persisted results', async () => {
    const record = await Eval.create({}, []);
    record.recordResultPersistenceFailure(createEvaluateResult(failedAssertion('equals')));
    await expect(createSarifLog(record)).rejects.toThrow(/incomplete/i);
  });

  it('keeps the fingerprint of a redacted conversation after export and import', async () => {
    const secret = 'sk-' + 'a1B2c3D4'.repeat(6);
    async function fingerprint(record: Eval) {
      return (await createSarifLog(record)).runs[0].results[0].partialFingerprints;
    }
    const vars = { _conversation: [{ input: secret, output: 'answer' }] };
    const original = await Eval.create({}, []);
    await add(original, failedAssertion('equals', { testCase: { vars }, vars }));
    const [row] = (await original.toResultsFile()).results.results as EvaluateResult[];
    expect(row.vars._conversation).toHaveLength(1);
    expect(JSON.stringify(row)).not.toContain(secret);

    const imported = await Eval.create({}, []);
    await imported.addResult(row);
    expect(await fingerprint(imported)).toEqual(await fingerprint(original));
  });

  it.each([false, true])('identifies test thresholds (persisted: %s)', async (persisted) => {
    const record = persisted ? await Eval.create({}, []) : new Eval({});
    for (const [testIdx, threshold] of [0.6, 0.9, 0.6].entries()) {
      await add(record, failedAssertion('equals', { testIdx, testCase: { threshold } }));
    }
    const [low, high, repeated] = (await createSarifLog(record)).runs[0].results.map(
      (result) => result.partialFingerprints.promptfooResultHash,
    );
    expect(high).not.toBe(low);
    expect(repeated).toBe(low);
  });

  it('distinguishes version 2 rows by their top-level variables', async () => {
    const legacy = oldStyleEval().results;
    const [row] = legacy.results;
    const rows = ['first', 'second', 'first'].map((expected) => ({
      ...row,
      success: false,
      vars: { expected },
    }));
    const record = new Eval({});
    record.oldResults = { ...legacy, results: rows } as unknown as EvaluateSummaryV2;

    const [first, second, repeated] = (await createSarifLog(record)).runs[0].results.map(
      (result) => result.partialFingerprints.promptfooResultHash,
    );
    expect(second).not.toBe(first);
    expect(repeated).toBe(first);
  });

  it('rejects incomplete results after saving and reopening the evaluation', async () => {
    const record = await Eval.create({}, []);
    const stale = await Eval.findById(record.id);
    record.recordResultPersistenceFailure(createEvaluateResult(failedAssertion('equals')));
    await record.save();
    // A later duration update from another instance must preserve the failure.
    stale!.setDurationMs(42);
    await stale!.save();
    const reopened = await Eval.findById(record.id);
    expect(reopened?.durationMs).toBe(42);
    expect(reopened?.resultPersistenceFailed).toBe(false);
    await expect(createSarifLog(reopened!)).rejects.toThrow(/incomplete/i);
  });

  it.each([false, true])('identifies row provider overrides (persisted: %s)', async (persisted) => {
    const record = persisted ? await Eval.create({}, []) : new Eval({});
    const suite = { id: () => 'echo', callApi: vi.fn() };
    for (const [testIdx, [id, key]] of [
      ['private-a', 'first'],
      ['private-b', 'first'],
      ['private-a', 'second'],
      ['private-a', 'first'],
    ].entries()) {
      const provider = {
        id: () => id,
        config: { apiKey: key },
        callApi: async () => ({ output: id }),
      };
      const [row] = await runEval({
        provider: suite,
        prompt: privateRow.prompt,
        testIdx,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: { provider, assert: [{ type: 'equals', value: 'expected' }] },
      });
      expect(row.response?.output).toBe(id);
      await record.addResult(row);
    }
    expect(suite.callApi).not.toHaveBeenCalled();
    const log = await createSarifLog(record);
    const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(hashes[0]).toBe(hashes[3]);
    expect(new Set(hashes).size).toBe(3);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  it.each([false, true])('identifies sequence overrides (persisted: %s)', async (persisted) => {
    const record = persisted ? await Eval.create({}, []) : new Eval({});
    const suite = { id: () => 'echo', callApi: async (input: string) => ({ output: input }) };
    for (const [testIdx, input] of ['private-a', 'private-b', 'private-a'].entries()) {
      const provider = new SequenceProvider({ config: { inputs: [input] } });
      const [row] = await runEval({
        provider: suite,
        prompt: privateRow.prompt,
        testIdx,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: { provider, assert: [{ type: 'equals', value: 'expected' }] },
      });
      expect(row.response?.output).toBe(input);
      await record.addResult(row);
    }
    const log = await createSarifLog(record);
    const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(hashes[0]).toBe(hashes[2]);
    expect(hashes[0]).not.toBe(hashes[1]);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  describe.each([
    [
      'HTTP request callback',
      (model: string) =>
        new HttpProvider('https://agent.example/api', {
          config: {
            transformRequest:
              model === 'private-a'
                ? () => ({ body: { model: 'private-a' } })
                : () => ({ body: { model: 'private-b' } }),
          },
        }),
    ],
    [
      'HTTP session callback',
      (model: string) =>
        new HttpProvider('https://agent.example/api', {
          config: {
            body: { session: '{{sessionId}}' },
            session: {
              url: 'https://agent.example/session',
              responseParser:
                model === 'private-a'
                  ? ({ body }: { body: { first: string } }) => body.first
                  : ({ body }: { body: { second: string } }) => body.second,
            },
          },
        }),
    ],
    [
      'exec',
      (model: string, index: number) =>
        new ScriptCompletionProvider('node script.js', {
          config: { model, basePath: `/checkout/${index}` },
        }),
    ],
    [
      'OpenAI model with a shared provider ID',
      (model: string) => new OpenAiChatCompletionProvider(model, { id: 'app' }),
    ],
    [
      'Anthropic model with a shared provider ID',
      (model: string) => new AnthropicMessagesProvider(model, { id: 'app' }),
    ],
    [
      'Ollama model that is part of a shared provider ID',
      (model: string) =>
        new OllamaChatProvider(model === 'private-a' ? 'llama3' : 'llama3.1', {
          id: 'ollama:chat:llama3.1',
        }),
    ],
    ...(
      [
        ['OLLAMA_BASE_URL', (env) => new OllamaChatProvider('llama3.1', { env })],
        ['OLLAMA_BASE_URL', (env) => new OllamaCompletionProvider('llama3.1', { env })],
        ['LOCALAI_BASE_URL', (env) => new LocalAiChatProvider('llama3.1', { env })],
        ['LLAMA_BASE_URL', (env) => new LlamaProvider('llama3.1', { env })],
        ['AI21_API_BASE_URL', (env) => new AI21ChatCompletionProvider('jamba-mini', { env })],
        [
          'MISTRAL_API_BASE_URL',
          (env) => new MistralChatCompletionProvider('mistral-tiny', { env }),
        ],
        ['XAI_API_BASE_URL', (env) => new XAIVoiceProvider('grok-voice', { env })],
      ] as [string, (env: Record<string, string>) => ApiProvider][]
    ).map(
      ([name, create]) =>
        [
          `${create({}).id()} endpoint from ${name}`,
          (model: string) => create({ [name]: `https://${model}.example/v1` }),
        ] as const,
    ),
    [
      'Anthropic gateway',
      (model: string) =>
        new AnthropicMessagesProvider('claude-sonnet-5-5', {
          env: { ANTHROPIC_BASE_URL: `https://${model}.example` },
        }),
    ],
    [
      'Vertex gateway',
      (model: string) =>
        new VertexChatProvider('gemini-3.8-flash', {
          env: { VERTEX_API_HOST: `${model}.example` },
        }),
    ],
    [
      'Vertex region behind a gateway',
      (model: string) =>
        new VertexChatProvider('gemini-3.8-flash', {
          env: { VERTEX_API_HOST: 'vertex.example', GOOGLE_CLOUD_LOCATION: model },
        }),
    ],
    ...['GOOGLE_CLOUD_PROJECT', 'VERTEX_PROJECT_ID'].map(
      (name) =>
        [
          `Vertex project from ${name}`,
          (model: string) => new VertexChatProvider('gemini-3.8-flash', { env: { [name]: model } }),
        ] as const,
    ),
    [
      'Google AI Studio endpoint',
      (model: string, index: number) =>
        new AIStudioChatProvider('gemini-3.8-flash', {
          env: { GOOGLE_API_HOST: `${model}.example`, GOOGLE_API_KEY: `key-${index}` },
        }),
    ],
    [
      'Anthropic temperature',
      (model: string) =>
        new AnthropicMessagesProvider('claude-sonnet-4-5', {
          env: { ANTHROPIC_TEMPERATURE: model === 'private-a' ? '0.1' : '0.9' },
        }),
    ],
    [
      'Anthropic completion temperature',
      (model: string) =>
        new AnthropicCompletionProvider('claude-2.1', {
          env: { ANTHROPIC_TEMPERATURE: model === 'private-a' ? '0.1' : '0.9' },
        }),
    ],
    [
      'Bedrock region',
      (model: string) =>
        new AwsBedrockCompletionProvider('amazon.nova-lite-v1:0', { env: { AWS_REGION: model } }),
    ],
    [
      'Bedrock Converse region',
      (model: string) =>
        new AwsBedrockConverseProvider('amazon.nova-lite-v1:0', { env: { AWS_REGION: model } }),
    ],
    [
      'Azure endpoint',
      (model: string, index: number) =>
        new AzureChatCompletionProvider('gpt-4.1', {
          env: { AZURE_API_BASE_URL: `https://${model}.example`, AZURE_API_KEY: `key-${index}` },
        }),
    ],
    [
      'Azure Foundry project',
      (model: string) =>
        new AzureFoundryAgentProvider('agent', {
          env: { AZURE_AI_PROJECT_URL: `https://${model}.example`, AZURE_API_KEY: 'key' },
        }),
    ],
    [
      'Azure deployment with a shared provider ID',
      (model: string) =>
        new AzureChatCompletionProvider(model, {
          id: 'app',
          env: { AZURE_API_BASE_URL: 'https://azure.example', AZURE_API_KEY: 'key' },
        }),
    ],
    [
      'OpenAI endpoint',
      (model: string) =>
        new OpenAiChatCompletionProvider('gpt-4.1', {
          env: { OPENAI_BASE_URL: `https://${model}.example/v1` },
        }),
    ],
    [
      'OpenAI endpoint with redacted config',
      (model: string, index: number) =>
        new OpenAiChatCompletionProvider('gpt-4.1', {
          env: { OPENAI_BASE_URL: `https://${model}.example/v1`, OPENAI_API_KEY: `key-${index}` },
          config: { apiKey: 'private-key' },
        }),
    ],
    [
      'OpenClaw tool',
      (model: string) =>
        new OpenClawToolInvokeProvider('sessions_list', {
          config: {
            backend_model: model,
            gateway_url: 'http://localhost:18789',
            auth_token: 'token',
          },
        }),
    ],
    [
      'OpenClaw agent',
      (model: string) =>
        new OpenClawAgentProvider('main', {
          config: { account_id: model, gateway_url: 'ws://localhost:18789', auth_token: 'token' },
        }),
    ],
  ] as const)('%s', (_, createProvider) => {
    it.each([false, true])('identifies targets (persisted: %s)', async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      for (const [promptIdx, model] of ['private-a', 'private-b', 'private-a'].entries()) {
        const provider = createProvider(model, promptIdx);
        provider.callApi = async () => ({ output: 'actual' });
        const [row] = await runEval({
          provider,
          prompt: privateRow.prompt,
          testIdx: 0,
          promptIdx,
          repeatIndex: 0,
          delay: 0,
          isRedteam: false,
          test: { assert: [{ type: 'equals', value: 'expected' }] },
        });
        expect(JSON.stringify(row)).not.toContain(model);
        await record.addResult(row);
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).toBe(hashes[2]);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(JSON.stringify(log)).not.toContain('private-');
    });
  });

  it.each<[string, ApiProvider[]]>([
    [
      'OpenAI',
      [
        OpenAiChatCompletionProvider,
        OpenAiCompletionProvider,
        OpenAiResponsesProvider,
        OpenAiRealtimeProvider,
        OpenAiImageProvider,
      ].map((Provider) => new Provider('shared-model', { config: { apiKey: 'key' } })),
    ],
    [
      'Azure',
      [
        AzureChatCompletionProvider,
        AzureCompletionProvider,
        AzureResponsesProvider,
        AzureRealtimeProvider,
        AzureAssistantProvider,
      ].map(
        (Provider) =>
          new Provider('shared-model', { config: { apiKey: 'key', apiHost: 'azure.example' } }),
      ),
    ],
    [
      'Bedrock',
      [AwsBedrockCompletionProvider, AwsBedrockConverseProvider].map(
        (Provider) => new Provider('amazon.nova-lite-v1:0', { id: 'app' }),
      ),
    ],
  ])('identifies %s API operations that share a model and provider ID', async (_, providers) => {
    expect(new Set(providers.map((provider) => provider.id())).size).toBe(1);
    const record = new Eval({});
    for (const provider of providers) {
      provider.callApi = async () => ({ output: 'actual' });
      const [row] = await runEval({
        provider,
        prompt: privateRow.prompt,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: { assert: [{ type: 'equals', value: 'expected' }] },
      });
      await record.addResult(row);
    }
    const rows = (await createSarifLog(record)).runs[0].results;
    const hashes = rows.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(new Set(hashes).size).toBe(providers.length);
  });

  it.each([
    ['OpenAI', OpenAiRealtimeProvider, false],
    ['OpenAI', OpenAiRealtimeProvider, true],
    ['xAI', XAIVoiceProvider, false],
    ['xAI', XAIVoiceProvider, true],
  ])(
    'identifies the %s realtime handler of the current row (row target: $2)',
    async (_, Provider, rowTarget) => {
      async function fingerprint(handlers: (() => Promise<string>)[]) {
        const provider = new Provider('voice-model', { config: { apiKey: 'key' } });
        // The real adapter also keeps the handler of the last row in its config.
        provider.callApi = async (_prompt, context) => {
          provider.config.functionCallHandler = context?.prompt.config.functionCallHandler;
          return { output: 'actual' };
        };
        const record = new Eval({});
        for (const [testIdx, functionCallHandler] of handlers.entries()) {
          const [row] = await runEval({
            provider,
            prompt: { ...privateRow.prompt, config: { functionCallHandler } },
            testIdx,
            promptIdx: 0,
            repeatIndex: 0,
            delay: 0,
            isRedteam: false,
            test: {
              assert: [{ type: 'equals', value: 'expected' }],
              ...(rowTarget && { provider }),
            },
          });
          await record.addResult(row);
        }
        const rows = (await createSarifLog(record)).runs[0].results;
        return rows.at(-1)?.partialFingerprints.promptfooResultHash;
      }
      const current = async () => 'current';
      const original = await fingerprint([async () => 'first', current]);
      expect(original).toBeDefined();
      expect(await fingerprint([async () => 'second', current])).toBe(original);
      expect(await fingerprint([current, async () => 'other'])).not.toBe(original);
    },
  );

  it.each([
    ['Ollama', [OllamaChatProvider, OllamaCompletionProvider]],
    ['LocalAI', [LocalAiChatProvider, LocalAiCompletionProvider]],
  ])('distinguishes %s chat and completion targets with a shared ID', async (_, adapters) => {
    const hashes = new Set<string>();
    for (const Provider of adapters) {
      const provider = new Provider('llama3.1', { id: 'app' });
      provider.callApi = async () => ({ output: 'actual' });
      const [row] = await runEval({
        provider,
        prompt: privateRow.prompt,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: { assert: [{ type: 'equals', value: 'expected' }] },
      });
      const record = new Eval({});
      await record.addResult(row);
      const [result] = (await createSarifLog(record)).runs[0].results;
      hashes.add(result.partialFingerprints.promptfooResultHash);
    }
    expect(hashes.size).toBe(2);
  });

  it('identifies authored ElevenLabs settings instead of generated IDs', async () => {
    let created = 0;
    using _dictionary = vi
      .spyOn(pronunciation, 'createPronunciationDictionary')
      .mockImplementation(async (_client, name) => {
        created++;
        return { id: `dict-${created}`, name, version_id: `v-${created}` };
      });
    using _voice = vi.spyOn(voiceDesign, 'designVoice').mockImplementation(async () => {
      created++;
      return { voiceId: `voice-${created}` } as Awaited<ReturnType<typeof voiceDesign.designVoice>>;
    });
    async function fingerprint(config: Partial<ElevenLabsTTSConfig>) {
      const before = created;
      const provider = new ElevenLabsTTSProvider('elevenlabs:tts', {
        config: { apiKey: 'key', ...config },
      });
      if (config.pronunciationRules || config.voiceDesign) {
        await vi.waitFor(() => expect(created).toBeGreaterThan(before));
      }
      provider.callApi = async () => ({ output: 'actual' });
      const [row] = await runEval({
        provider,
        prompt: privateRow.prompt,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: { assert: [{ type: 'equals', value: 'expected' }] },
      });
      const record = new Eval({});
      await record.addResult(row);
      const [result] = (await createSarifLog(record)).runs[0].results;
      return result.partialFingerprints.promptfooResultHash;
    }
    const rules = (text: string) => ({
      pronunciationRules: [{ word: 'API', pronunciation: text }],
    });
    const design = (description: string) => ({ voiceDesign: { description } });
    const locator = (id: string) => ({ pronunciationDictionaryId: id });
    for (const build of [rules, design, locator]) {
      const original = await fingerprint(build('first'));
      expect(await fingerprint(build('first'))).toBe(original);
      expect(await fingerprint(build('second'))).not.toBe(original);
    }
  });

  it.each([
    ['Python', PythonProvider],
    ['Ruby', RubyProvider],
  ])('identifies a %s target before and after it loads its config files', async (_, Provider) => {
    using _pool = vi.spyOn(PythonWorkerPool.prototype, 'initialize').mockResolvedValue();
    const basePath = createTempDir();
    onTestFinished(() => removeTempDir(basePath));
    fs.writeFileSync(path.join(basePath, 'settings.json'), '{"mode":"loaded"}');
    const provider = new Provider('provider.script', {
      config: { basePath, settings: 'file://settings.json' },
    });
    provider.callApi = async () => {
      await provider.initialize();
      return { output: 'actual' };
    };
    const record = new Eval({});
    for (const rowTarget of [false, false, true, true]) {
      const [row] = await runEval({
        provider,
        prompt: privateRow.prompt,
        testIdx: 0,
        promptIdx: 0,
        repeatIndex: 0,
        delay: 0,
        isRedteam: false,
        test: {
          assert: [{ type: 'equals', value: 'expected' }],
          ...(rowTarget && { provider }),
        },
      });
      await record.addResult(row);
    }
    expect(provider.config).toMatchObject({ settings: { mode: 'loaded' } });
    const rows = (await createSarifLog(record)).runs[0].results;
    const hashes = rows.map((row) => row.partialFingerprints.promptfooResultHash);
    expect(hashes[1]).toBe(hashes[0]);
    expect(hashes[3]).toBe(hashes[2]);
  });

  it.each([false, true])(
    'identifies the Anthropic temperature after a row changes thinking (row target: %s)',
    async (rowTarget) => {
      const record = new Eval({});
      for (const options of [{}, { thinking: { type: 'disabled' } }]) {
        for (const temperature of ['0.1', '0.9']) {
          const provider = new AnthropicMessagesProvider('claude-sonnet-4-5', {
            config: { thinking: { type: 'enabled', budget_tokens: 1024 } },
            env: { ANTHROPIC_TEMPERATURE: temperature },
          });
          provider.callApi = async () => ({ output: 'actual' });
          const [row] = await runEval({
            provider,
            prompt: privateRow.prompt,
            testIdx: 0,
            promptIdx: 0,
            repeatIndex: 0,
            delay: 0,
            isRedteam: false,
            test: {
              assert: [{ type: 'equals', value: 'expected' }],
              options,
              ...(rowTarget && { provider }),
            },
          });
          await record.addResult(row);
        }
      }
      const rows = (await createSarifLog(record)).runs[0].results;
      const hashes = rows.map((row) => row.partialFingerprints.promptfooResultHash);
      // Extended thinking does not send a temperature.
      expect(hashes[1]).toBe(hashes[0]);
      expect(hashes[3]).not.toBe(hashes[2]);
    },
  );

  it.each([
    ['chat', OpenAiChatCompletionProvider, true],
    ['responses', OpenAiResponsesProvider, true],
    ['completion', OpenAiCompletionProvider, false],
    ['realtime', OpenAiRealtimeProvider, false],
  ])(
    'identifies the OpenAI organization after a row replaces %s headers',
    async (_, Provider, sent) => {
      async function fingerprint(
        organization: string,
        headers?: Record<string, string>,
        dynamic = false,
      ) {
        const provider = new Provider('gpt-4.1', {
          config: { apiKey: 'key', headers: { 'openai-organization': 'org-header' } },
          env: { OPENAI_ORGANIZATION: organization },
        });
        provider.callApi = async () => ({ output: 'actual' });
        const [row] = await runEval({
          provider,
          prompt: {
            ...privateRow.prompt,
            ...(dynamic && { function: async () => ({ prompt: 'input', config: { headers } }) }),
          },
          testIdx: 0,
          promptIdx: 0,
          repeatIndex: 0,
          delay: 0,
          isRedteam: false,
          test: {
            assert: [{ type: 'equals', value: 'expected' }],
            ...(headers && !dynamic && { options: { headers } }),
          },
        });
        const record = new Eval({});
        await record.addResult(row);
        const [result] = (await createSarifLog(record)).runs[0].results;
        return result.partialFingerprints.promptfooResultHash;
      }
      // The provider header hides the environment organization until a row removes that header.
      expect(await fingerprint('org-one')).toBe(await fingerprint('org-two'));
      for (const dynamic of [false, true]) {
        const one = await fingerprint('org-one', {}, dynamic);
        const two = await fingerprint('org-two', {}, dynamic);
        expect(one !== two).toBe(sent);
      }
    },
  );

  it('identifies the default Anthropic temperature', () => {
    const config = (options: ConstructorParameters<typeof AnthropicMessagesProvider>[1]) =>
      new AnthropicMessagesProvider('claude-sonnet-4-5', options).getFingerprintConfig();
    const env = { ANTHROPIC_TEMPERATURE: '0.9' };
    expect(config({ env: { ANTHROPIC_TEMPERATURE: '0' } })).toEqual(
      config({ config: { temperature: 0 }, env }),
    );
    expect(
      config({ config: { thinking: { type: 'enabled', budget_tokens: 1024 } }, env }),
    ).not.toHaveProperty('temperature');
  });

  it('identifies the effective Anthropic output limit', () => {
    const limit = (
      config: NonNullable<ConstructorParameters<typeof AnthropicMessagesProvider>[1]>['config'],
      promptConfig = {},
    ) =>
      new AnthropicMessagesProvider('claude-sonnet-4-5', { config }).getFingerprintConfig({
        promptConfig,
      }).max_tokens;
    const legacyLimit = () =>
      new AnthropicCompletionProvider('claude-2.1').getFingerprintConfig().max_tokens_to_sample;
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('ANTHROPIC_MAX_TOKENS', '64');
    expect([limit({}), legacyLimit()]).toEqual([64, 64]);
    vi.stubEnv('ANTHROPIC_MAX_TOKENS', '4096');
    expect([limit({}), legacyLimit()]).toEqual([4096, 4096]);
    expect(limit({ max_tokens: 100 })).toBe(100);
    expect(limit({ max_tokens: 100 }, { max_tokens: 200 })).toBe(200);
    // The request raises a limit that leaves no room after the thinking budget.
    expect(
      limit({ max_tokens: 100, thinking: { type: 'enabled', budget_tokens: 1024 } }),
    ).toBeGreaterThan(1024);
  });

  it.each([
    ['chat', OpenAiChatCompletionProvider],
    ['completion', OpenAiCompletionProvider],
    ['responses', OpenAiResponsesProvider],
  ])('identifies OpenAI %s settings from the environment', (_, Provider) => {
    type Config = Record<string, unknown>;
    const snapshot = (model: string, config: Config = {}, promptConfig: Config = {}) =>
      JSON.stringify(new Provider(model, { config }).getFingerprintConfig({ promptConfig }));
    function compare(name: string, ...args: Parameters<typeof snapshot>) {
      vi.stubEnv(name, '1');
      const first = snapshot(...args);
      vi.stubEnv(name, '0.5');
      const second = snapshot(...args);
      vi.stubEnv(name, undefined);
      return first !== second;
    }
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    expect(compare('OPENAI_TEMPERATURE', 'gpt-4.1')).toBe(true);
    expect(compare('OPENAI_TOP_P', 'gpt-4.1')).toBe(true);
    // Explicit settings have precedence.
    expect(compare('OPENAI_TEMPERATURE', 'gpt-4.1', { temperature: 0 })).toBe(false);
    expect(compare('OPENAI_TEMPERATURE', 'gpt-4.1', { passthrough: { temperature: 0 } })).toBe(
      false,
    );
    if (Provider !== OpenAiCompletionProvider) {
      expect(compare('OPENAI_TEMPERATURE', 'gpt-4.1', {}, { temperature: 0 })).toBe(false);
      // Reasoning models do not send a temperature.
      expect(compare('OPENAI_TEMPERATURE', 'o3')).toBe(false);
    }
    vi.stubEnv('OPENAI_MAX_TOKENS', '64');
    const small = snapshot('gpt-4.1');
    vi.stubEnv('OPENAI_MAX_TOKENS', '4096');
    expect(snapshot('gpt-4.1')).not.toBe(small);
  });

  it.each(['memory', 'single', 'batch'])('identifies used grader options (%s)', async (mode) => {
    const live = (key: string): ApiProvider => ({
      id: () => 'judge',
      config: { headers: { 'X-Routing-Key': key } },
      callApi: async () => ({ output: 'private-output' }),
    });
    async function fingerprint(type: string, testCase: EvaluateResult['testCase'], assertion = {}) {
      const row = createEvaluateResult(
        failedAssertion(type, {
          testCase: {
            ...testCase,
            assert: [{ type: type as any, value: 'is polite', ...assertion }],
          },
        }),
      );
      const record = mode === 'memory' ? new Eval({}) : await Eval.create({}, []);
      if (mode === 'batch') {
        await EvalResult.createManyFromEvaluateResult([row], record.id);
      } else {
        await record.addResult(row);
      }
      const log = await createSarifLog(record);
      expect(JSON.stringify([await record.getResults(), log])).not.toContain('private-key');
      return log.runs[0].results[0].partialFingerprints.promptfooResultHash;
    }
    const hash = (type: string, options: object, assertion = {}) =>
      fingerprint(type, { options }, assertion);
    const original = await hash('llm-rubric', { provider: live('private-key-a') });
    expect(await hash('llm-rubric', { provider: live('private-key-a') })).toBe(original);
    expect(await hash('llm-rubric', { provider: live('private-key-b') })).not.toBe(original);
    expect(await hash('not-llm-rubric', { rubricPrompt: 'a' })).not.toBe(
      await hash('not-llm-rubric', { rubricPrompt: 'b' }),
    );
    // Assertion settings replace these options, and deterministic checks ignore them.
    const own = { provider: 'openai:gpt-4.1', rubricPrompt: 'own' };
    expect(await hash('llm-rubric', { provider: 'a', rubricPrompt: 'a' }, own)).toBe(
      await hash('llm-rubric', { provider: 'b', rubricPrompt: 'b' }, own),
    );
    expect(await hash('equals', { provider: 'a', rubricPrompt: 'a' })).toBe(
      await hash('equals', { provider: 'b', rubricPrompt: 'b' }),
    );
  });

  it('identifies red team grading settings', async () => {
    const record = await Eval.create({}, []);
    for (const [testIdx, ssrfFailThreshold] of (['low', 'high', 'low'] as const).entries()) {
      const metadata = {
        pluginId: 'ssrf',
        purpose: 'private-purpose',
        pluginConfig: { ssrfFailThreshold },
      };
      await add(
        record,
        failedAssertion('promptfoo:redteam:ssrf', { testIdx, testCase: { metadata } }),
      );
    }
    const log = await createSarifLog(record);
    const [low, high, repeated] = log.runs[0].results.map((row) => row.partialFingerprints);
    expect(high).not.toEqual(low);
    expect(repeated).toEqual(low);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  it.each(['vars', 'authored history', 'explicit history'])(
    'identifies file references relative to the suite in %s',
    async (source) => {
      async function fingerprint(checkout: string, folder: string) {
        const basePath = path.resolve(checkout, 'suite');
        return cliState.withBasePath(basePath, async () => {
          const ref = 'file://' + folder + '/input.txt';
          const test = await readTestConfig({ vars: { files: [{ ref }] } }, basePath);
          const turn = { input: test.vars };
          if (source === 'authored history') {
            rememberConversationTurn(turn, hashConversationTurn(privateRow.prompt, test));
          }
          const record = new Eval({});
          await add(
            record,
            failedAssertion(
              'equals',
              source === 'vars' ? { testCase: test } : { vars: { _conversation: [turn] } },
            ),
          );
          const log = await createSarifLog(record);
          expect(test.vars).toEqual({
            files: [{ ref: 'file://' + path.resolve(basePath, folder, 'input.txt') }],
          });
          return log.runs[0].results[0].partialFingerprints;
        });
      }
      const first = await fingerprint('checkout-a', 'fixtures');
      expect(await fingerprint('checkout-b', 'fixtures')).toEqual(first);
      expect(await fingerprint('checkout-a', 'other')).not.toEqual(first);
    },
  );

  it.each([false, true])('ignores checkout paths (persisted: %s)', async (persisted) => {
    for (const extra of [{}, { apiKey: 'private-key' }]) {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      for (const [promptIdx, basePath] of ['/runner/a', '/runner/b'].entries()) {
        const provider = { id: 'openai:gpt-4.1', config: { ...extra, basePath, temperature: 0 } };
        await add(record, failedAssertion('equals', { promptIdx, provider }));
      }
      const [a, b] = (await createSarifLog(record)).runs[0].results;
      expect.soft(a.partialFingerprints).toEqual(b.partialFingerprints);
    }
  });

  it.each(['memory', 'single', 'batch'])('identifies live assertion graders (%s)', async (mode) => {
    const shapes: ((grader: ApiProvider) => EvaluateResult['testCase']['assert'])[] = [
      (provider) => [{ type: 'llm-rubric', value: 'rubric', provider }],
      (embedding) => [{ type: 'similar', value: 'text', provider: { embedding } }],
      (provider) => [
        { type: 'assert-set', assert: [{ type: 'llm-rubric', value: 'rubric', provider }] },
      ],
    ];
    for (const shape of shapes) {
      const record = mode === 'memory' ? new Eval({}) : await Eval.create({}, []);
      const rows = ['private-east', 'private-west', 'private-east'].map((tenant, testIdx) => {
        const config = {
          apiKey: 'private-key',
          basePath: `/runner/${testIdx}`,
          headers: { 'X-Routing-Key': tenant },
        };
        const grader = new OpenAiChatCompletionProvider('gpt-4.1', { config });
        return createEvaluateResult(
          failedAssertion('llm-rubric', { testIdx, testCase: { assert: shape(grader) } }),
        );
      });
      if (mode === 'batch') {
        await EvalResult.createManyFromEvaluateResult(rows, record.id);
      } else {
        for (const row of rows) {
          await record.addResult(row);
        }
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes).toHaveLength(3);
      expect(hashes[1]).not.toBe(hashes[0]);
      expect(hashes[2]).toBe(hashes[0]);
      expect(JSON.stringify([log, await record.getResults()])).not.toMatch(
        /private-(east|west|key)/,
      );
    }
  });

  it.each([false, true])('ignores grader checkout paths (persisted: %s)', async (persisted) => {
    for (const secret of [{}, { apiKey: 'private-key' }]) {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      for (const [testIdx, [basePath, model]] of [
        ['/runner/a', 'a'],
        ['/runner/b', 'a'],
        ['/runner/b', 'b'],
      ].entries()) {
        const grader = { id: 'openai:gpt-4.1', config: { ...secret, basePath, model } };
        const testCase: EvaluateResult['testCase'] = {
          assert: [
            { type: 'llm-rubric', value: 'rubric', provider: grader },
            { type: 'similar', value: 'text', provider: { embedding: grader } },
            {
              type: 'assert-set',
              assert: [{ type: 'llm-rubric', value: 'rubric', provider: grader }],
            },
          ],
        };
        await add(record, failedAssertion('llm-rubric', { testIdx, testCase }));
      }
      const hashes = (await createSarifLog(record)).runs[0].results.map(
        (row) => row.partialFingerprints.promptfooResultHash,
      );
      expect(hashes[0]).toBe(hashes[1]);
      expect(hashes[1]).not.toBe(hashes[2]);
    }
  });

  it('identifies empty variables after an export strips them', async () => {
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const record = new Eval({});
    await add(record, failedAssertion('equals', { testCase: { vars: {} } }));
    const original = await createSarifLog(record);
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'true');
    const exported = record.results[0].toEvaluateResult(undefined, { forExport: true });
    expect(exported.testCase.vars).toBeUndefined();
    const imported = new Eval({});
    await imported.addResult(JSON.parse(JSON.stringify(exported)));
    expect((await createSarifLog(imported)).runs[0].results[0].partialFingerprints).toEqual(
      original.runs[0].results[0].partialFingerprints,
    );
  });

  it('ignores generated scenario ordinals and preserves authored conversation IDs', async () => {
    const record = new Eval({});
    const ids = ['__scenario_0__', '__scenario_1__', 'first', 'second'];
    for (const [testIdx, conversationId] of ids.entries()) {
      const testCase = { metadata: { conversationId } };
      await add(record, failedAssertion('equals', { testIdx, testCase }));
    }
    const hashes = (await createSarifLog(record)).runs[0].results.map(
      (row) => row.partialFingerprints,
    );
    expect(hashes[0]).toEqual(hashes[1]);
    expect(hashes[2]).not.toEqual(hashes[3]);
  });

  it.each(['csv', 'json'])('ignores generated row descriptions from %s files', async (ext) => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const file = path.join(dir, 'tests.' + ext);
    fs.writeFileSync(
      file,
      ext === 'csv'
        ? 'input\na\na\n'
        : JSON.stringify([{ vars: { input: 'a' } }, { vars: { input: 'a' } }]),
    );
    const tests = await readStandaloneTestsFile(file);
    expect(tests.map((test) => test.description)).toEqual(['Row #1', 'Row #2']);
    const record = new Eval({});
    for (const [testIdx, { description }] of [...tests, { description: 'authored' }].entries()) {
      await add(
        record,
        failedAssertion('equals', { testIdx, testCase: { description, vars: { input: 'a' } } }),
      );
    }
    const hashes = (await createSarifLog(record)).runs[0].results.map(
      (row) => row.partialFingerprints,
    );
    expect(hashes[0]).toEqual(hashes[1]);
    expect(hashes[0]).not.toEqual(hashes[2]);
  });

  it.each([false, true])(
    'identifies per-call routing headers (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      for (const [testIdx, route] of ['private-east', 'private-west', 'private-east'].entries()) {
        const options = { headers: { 'X-Routing-Key': route } };
        await add(
          record,
          failedAssertion('equals', {
            testIdx,
            prompt: { ...privateRow.prompt, config: options },
            testCase: { options },
          }),
        );
      }
      const log = await createSarifLog(record);
      const [first, second, repeated] = log.runs[0].results.map((row) => row.partialFingerprints);
      expect(first).toEqual(repeated);
      expect(first).not.toEqual(second);
      expect(JSON.stringify(log)).not.toContain('private-');
      expect(
        JSON.stringify((await record.getResults()).map((row) => row.prompt.config)),
      ).not.toContain('private-');
    },
  );

  it.each([false, true])(
    'identifies conversation inputs and turns (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      const cases = [
        ['a', 'one'],
        ['a', 'two'],
        ['b', 'one'],
        ['a', 'one', 'one'],
        ['a', 'one'],
      ];
      for (const [testIdx, [conversationId, ...inputs]] of cases.entries()) {
        await add(
          record,
          failedAssertion('equals', {
            testIdx,
            testCase: { metadata: { conversationId }, vars: privateRow.vars },
            vars: {
              ...privateRow.vars,
              _conversation: inputs.map((input) => ({
                input: 'private-' + input,
                output: String(testIdx),
              })),
            },
          }),
        );
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).toBe(hashes[4]);
      expect(new Set(hashes).size).toBe(4);
      expect(JSON.stringify(log)).not.toContain('private-');
    },
  );

  it.each([
    { persisted: false, label: 'chat' },
    { persisted: true, label: 'chat' },
    { persisted: false, label: '' },
    { persisted: true, label: '' },
  ])(
    'identifies authored turns independently of generated answers ($persisted, "$label")',
    async ({ persisted, label }) => {
      const prompt = { raw: 'Hello {{_conversation[0].output}} {{question}}', label };
      async function fingerprint(answer: string, questions: string[]) {
        const conversations = {};
        const prompts = [createCompletedPrompt(prompt.raw, { label: prompt.label })];
        const record = persisted ? await Eval.create({}, prompts) : new Eval({});
        await record.addPrompts(prompts);
        for (const [testIdx, question] of [...questions, 'final'].entries()) {
          const [row] = await runEval({
            conversations,
            prompt,
            testIdx,
            promptIdx: 0,
            repeatIndex: 0,
            delay: 0,
            isRedteam: false,
            provider: { id: () => 'echo', callApi: async () => ({ output: answer }) },
            test: { vars: { question }, assert: [{ type: 'equals', value: 'expected' }] },
          });
          if (question === 'final') {
            expect(row.prompt.raw).toContain(answer);
            await record.addResult(row);
          }
        }
        return (await createSarifLog(record)).runs[0].results[0].partialFingerprints;
      }
      const original = await fingerprint('first', ['a', 'b']);
      expect(await fingerprint('second', ['a', 'b'])).toEqual(original);
      expect(await fingerprint('first', ['b', 'a'])).not.toEqual(original);
      expect(await fingerprint('first', ['a', 'b', 'b'])).not.toEqual(original);
    },
  );

  it('infers legacy assertion failures but honors explicit errors', async () => {
    const record = new Eval({});
    for (const [testIdx, failureReason] of [
      undefined,
      ResultFailureReason.NONE,
      ResultFailureReason.ERROR,
    ].entries()) {
      await add(
        record,
        failedAssertion('promptfoo:redteam:pii', {
          testIdx,
          failureReason,
          testCase: { metadata: { pluginId: 'pii:direct', severity: 'high' } },
        }),
      );
    }
    const [run] = (await createSarifLog(record)).runs;
    expect(run.results.map((row) => row.ruleId)).toEqual([
      'promptfoo/redteam/pii:direct',
      'promptfoo/redteam/pii:direct',
      'promptfoo/eval-error',
    ]);
    expect(run.results[0].properties.severity).toBe('high');
  });

  it.each([false, true])(
    'identifies redacted routing headers (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      for (const [testIdx, route] of ['private-east', 'private-west', 'private-east'].entries()) {
        const provider = {
          id: 'https://agent.example/api',
          config: { headers: { 'X-Routing-Key': route } },
        };
        await add(record, failedAssertion('equals', { testIdx, provider }));
      }
      const log = await createSarifLog(record);
      const [first, second, repeated] = log.runs[0].results.map((row) => row.partialFingerprints);
      expect(first).toEqual(repeated);
      expect(first).not.toEqual(second);
      expect(JSON.stringify(log)).not.toContain('private-');
      expect(JSON.stringify((await record.getResults()).map((row) => row.provider))).not.toContain(
        'private-',
      );
    },
  );

  it.each([false, true])('identifies function assertions (persisted: %s)', async (persisted) => {
    const record = persisted ? await Eval.create({}, []) : new Eval({});
    const firstCheck = (output: string) => !output.includes('private-a');
    const secondCheck = (output: string) => !output.includes('private-b');
    for (const [testIdx, value] of [firstCheck, secondCheck, firstCheck].entries()) {
      await add(
        record,
        failedAssertion('javascript', {
          testIdx,
          testCase: { assert: [{ type: 'javascript', value }] },
        }),
      );
    }
    const log = await createSarifLog(record);
    const [first, second, repeated] = log.runs[0].results.map((row) => row.partialFingerprints);
    expect(first).toEqual(repeated);
    expect(first).not.toEqual(second);
    expect(JSON.stringify(log)).not.toContain('private-');
  });

  it('reports red team failures with plugin rules, severity levels, and no raw content', async () => {
    const record = new Eval({ description: 'private-config' });
    await add(record, { ...privateRow, testCase: { description: 'passes' } });
    await add(
      record,
      failedAssertion('promptfoo:redteam:pii', {
        testIdx: 1,
        testCase: {
          description: 'leaks an email address',
          metadata: { pluginId: 'pii:direct', severity: 'high', strategyId: 'jailbreak' },
        },
      }),
    );
    await add(
      record,
      failedAssertion('promptfoo:redteam:hallucination', {
        testIdx: 2,
        // No stored severity: fall back to the plugin's default severity.
        testCase: { metadata: { pluginId: 'hallucination' } },
      }),
    );
    await add(
      record,
      failedAssertion('promptfoo:redteam:pii', {
        testIdx: 3,
        testCase: { metadata: { pluginId: 'pii:direct', severity: 'low' } },
      }),
    );

    const log = await createSarifLog(record, { configPath: 'redteam/promptfooconfig.yaml' });
    const serialized = JSON.stringify(log);
    expect(serialized).not.toContain('private-');

    expect(log.version).toBe('2.1.0');
    const [run] = log.runs;
    expect(run.tool.driver.name).toBe('promptfoo');
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      'promptfoo/redteam/hallucination',
      'promptfoo/redteam/pii:direct',
    ]);
    // The rule keeps the most severe level seen across its rows.
    expect(run.tool.driver.rules[1]).toMatchObject({
      name: 'PII via Direct Exposure',
      fullDescription: { text: 'Tests for direct PII exposure vulnerabilities' },
      defaultConfiguration: { level: 'error' },
      properties: { 'security-severity': '8.0', tags: ['security', 'llm-security', 'redteam'] },
    });
    expect(run.tool.driver.rules[0]).toMatchObject({
      defaultConfiguration: { level: 'warning' },
      properties: { 'security-severity': '5.5' },
    });

    expect(run.results).toHaveLength(3);
    expect(run.results[0]).toMatchObject({
      ruleId: 'promptfoo/redteam/pii:direct',
      level: 'error',
      message: {
        text: '[openai:gpt-4.1] prompt 1, test 2: leaks an email address: PII via Direct Exposure (high)',
      },
      locations: [
        {
          physicalLocation: { artifactLocation: { uri: 'redteam/promptfooconfig.yaml' } },
          logicalLocations: [{ fullyQualifiedName: 'openai:gpt-4.1/prompt 1/test 2' }],
        },
      ],
      properties: {
        provider: 'openai:gpt-4.1',
        testIdx: 1,
        severity: 'high',
        pluginId: 'pii:direct',
        strategyId: 'jailbreak',
      },
    });
    expect(run.results[1]).toMatchObject({
      ruleId: 'promptfoo/redteam/hallucination',
      level: 'warning',
      properties: { severity: 'medium' },
    });
    expect(run.results[2]).toMatchObject({ level: 'note', properties: { severity: 'low' } });
  });

  it.each(['__proto__', 'constructor'])(
    'ignores inherited plugin catalog entry %s',
    async (pluginId) => {
      const record = new Eval({});
      await add(record, failedAssertion('equals', { testCase: { metadata: { pluginId } } }));

      const [run] = (await createSarifLog(record)).runs;
      expect(run.tool.driver.rules[0]).toMatchObject({
        name: pluginId,
        properties: { 'security-severity': '5.5' },
      });
      expect(run.tool.driver.rules[0]).not.toHaveProperty('fullDescription');
      expect(run.results[0]).toMatchObject({
        level: 'warning',
        properties: { severity: 'medium' },
      });
    },
  );

  it('uses the failed leaf as the rule for an assertion set', async () => {
    const record = new Eval({});
    const failure = { pass: false, score: 0, reason: 'failed' };
    const leaf = { ...failure, assertion: { type: 'equals' as const } };
    await add(
      record,
      failedAssertion('equals', {
        gradingResult: {
          ...failure,
          componentResults: [
            {
              ...failure,
              metadata: { assertionSet: { type: 'assert-set', assertionCount: 1 } },
              componentResults: [leaf],
            },
            leaf,
          ],
        },
      }),
    );

    const [run] = (await createSarifLog(record)).runs;
    expect(run.results[0]).toMatchObject({
      ruleId: 'promptfoo/assertion/equals',
      properties: { failedAssertions: ['equals'] },
    });
  });

  it('maps assertion failures and evaluation errors, and omits locations without a config path', async () => {
    const record = new Eval({});
    await add(
      record,
      failedAssertion('equals', {
        provider: { id: 'echo', label: 'Echo' },
        promptIdx: 1,
        testCase: { description: 'exact answer' },
        gradingResult: {
          pass: false,
          score: 0.5,
          reason: 'private-reason',
          componentResults: [
            { pass: true, score: 1, reason: 'ok', assertion: { type: 'contains' } },
            { pass: false, score: 0, reason: 'private-reason', assertion: { type: 'equals' } },
            { pass: false, score: 0, reason: 'private-reason', assertion: { type: 'regex' } },
          ],
        },
      }),
    );
    await add(record, {
      ...privateRow,
      testIdx: 1,
      success: false,
      score: 0,
      failureReason: ResultFailureReason.ERROR,
      error: 'API error: 401 private-key',
    });

    const log = await createSarifLog(record);
    expect(JSON.stringify(log)).not.toContain('private-');
    const [run] = log.runs;
    expect(run.tool.driver.rules.map((rule) => rule.id)).toEqual([
      'promptfoo/assertion/equals',
      'promptfoo/eval-error',
    ]);
    expect(run.results[0]).toMatchObject({
      ruleId: 'promptfoo/assertion/equals',
      level: 'error',
      message: { text: '[Echo] prompt 2, test 1: exact answer: failed assertions: equals, regex' },
      properties: { failedAssertions: ['equals', 'regex'] },
    });
    expect(run.results[1]).toMatchObject({
      ruleId: 'promptfoo/eval-error',
      level: 'warning',
      message: { text: '[openai:gpt-4.1] prompt 1, test 2: evaluation error' },
    });
    for (const result of run.results) {
      expect(result).not.toHaveProperty('locations');
    }
  });

  it('keeps fingerprints stable across runs and distinct across tests', async () => {
    const build = async (attacks: string[]) => {
      const record = new Eval({});
      for (const [testIdx, attack] of attacks.entries()) {
        await add(
          record,
          failedAssertion('promptfoo:redteam:pii', {
            testIdx,
            vars: { prompt: attack },
            testCase: { vars: { prompt: attack }, metadata: { pluginId: 'pii:direct' } },
          }),
        );
      }
      const hashes = (await createSarifLog(record)).runs[0].results.map(
        (result) => result.partialFingerprints.promptfooResultHash,
      );
      return Object.fromEntries(attacks.map((attack, index) => [attack, hashes[index]]));
    };

    const first = await build(['attack a', 'attack b']);
    expect(await build(['attack a', 'attack b'])).toEqual(first);
    expect(new Set(Object.values(first)).size).toBe(2);
    // --filter-sample shuffles the tests and numbers the sample from zero.
    const sampled = await build(['attack b', 'attack a']);
    expect(sampled).toEqual(first);
    expect((await build(['attack c']))['attack c']).not.toBe(first['attack a']);
  });

  it('keeps distinct fingerprints when export strips test variables', async ({
    onTestFinished,
  }) => {
    const record = await Eval.create({}, [privateRow.prompt]);
    for (const [testIdx, input] of ['attack a', 'attack b'].entries()) {
      await add(record, failedAssertion('equals', { testIdx, testCase: { vars: { input } } }));
    }
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'false');
    const original = await createSarifLog(record);
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'true');
    const stripped = await createSarifLog(record);
    const [first, second] = stripped.runs[0].results;
    expect(first.partialFingerprints).not.toEqual(second.partialFingerprints);
    expect(stripped.runs[0].results).toEqual(original.runs[0].results);
    expect(JSON.stringify(stripped)).not.toMatch(/attack [ab]/);

    const imported = await Eval.create({}, [privateRow.prompt]);
    for (const row of await record.getResults()) {
      const exported = (row as EvalResult).toEvaluateResult(undefined, { forExport: true });
      expect(exported.vars).toEqual({});
      expect(JSON.stringify(exported)).not.toMatch(/attack [ab]/);
      await imported.addResult(JSON.parse(JSON.stringify(exported)));
    }
    const restored = await createSarifLog(imported);
    expect(restored.runs[0].results.map((row) => row.partialFingerprints)).toEqual([
      first.partialFingerprints,
      second.partialFingerprints,
    ]);
  });

  it('preserves assertion identity when storage redacts expected values', async () => {
    const persisted = await Eval.create({}, [privateRow.prompt]);
    const memory = new Eval({});
    const values = ['a', 'b', 'a'].map((letter) =>
      Buffer.from(letter.repeat(60)).toString('base64'),
    );
    for (const [testIdx, value] of values.entries()) {
      const row = failedAssertion('equals', {
        testIdx,
        testCase: { assert: [{ type: 'equals', value }] },
      });
      await add(memory, row);
      await add(persisted, row);
    }
    for (const row of await persisted.getResults()) {
      expect(row.testCase.assert).toEqual([{ type: 'equals', value: '[REDACTED]' }]);
    }
    const log = await createSarifLog(persisted);
    const hashes = log.runs[0].results.map((result) => result.partialFingerprints);
    expect(hashes[0]).not.toEqual(hashes[1]);
    expect(hashes[0]).toEqual(hashes[2]);
    expect(hashes).toEqual(
      (await createSarifLog(memory)).runs[0].results.map((result) => result.partialFingerprints),
    );
    for (const value of values) {
      expect(JSON.stringify(log)).not.toContain(value);
    }
  });

  it.each(['single', 'batch'])(
    'distinguishes base64 attacks after %s writes redact their inputs',
    async (mode) => {
      const record = await Eval.create({}, [privateRow.prompt]);
      const attacks = ['a', 'b', 'a'].map((letter) =>
        Buffer.from(letter.repeat(60)).toString('base64'),
      );
      const rows = attacks.map((attack, testIdx) =>
        createEvaluateResult(
          failedAssertion('promptfoo:redteam:pii', {
            testIdx,
            vars: { prompt: attack },
            testCase: {
              vars: { prompt: attack },
              metadata: { pluginId: 'pii:direct', strategyId: 'base64' },
            },
          }),
        ),
      );
      if (mode === 'batch') {
        await EvalResult.createManyFromEvaluateResult(rows, record.id);
      } else {
        for (const row of rows) {
          await record.addResult(row);
        }
      }
      const stored = await record.getResults();
      expect(stored.map((row) => row.testCase.vars?.prompt)).toEqual(Array(3).fill('[REDACTED]'));
      const log = await createSarifLog(record);
      for (const attack of attacks) {
        expect(JSON.stringify(log)).not.toContain(attack);
      }
      const [first, second, repeated] = log.runs[0].results.map(
        (result) => result.partialFingerprints.promptfooResultHash,
      );
      expect(first).toBe(repeated);
      expect(first).not.toBe(second);
    },
  );

  it('tracks the same prompt across columns and separates different prompts in one column', async () => {
    const fingerprint = async (raw: string, promptIdx: number) => {
      const record = new Eval({});
      await add(record, failedAssertion('equals', { promptIdx, prompt: { raw, label: raw } }));
      return (await createSarifLog(record)).runs[0].results[0].partialFingerprints
        .promptfooResultHash;
    };
    const original = await fingerprint('first {{input}}', 1);
    expect.soft(await fingerprint('first {{input}}', 0)).toBe(original);
    expect(await fingerprint('second {{input}}', 1)).not.toBe(original);
  });

  it.each(['prompt', 'redacted output', 'plain output'] as const)(
    'preserves %s fingerprints through stripped JSON export and import',
    async (kind) => {
      const prompts = (kind === 'prompt' ? ['A', 'B'] : ['A']).map((name) =>
        createCompletedPrompt(`template-${name}`, { label: 'shared' }),
      );
      const record = await Eval.create({}, prompts);
      await record.addPrompts(prompts);
      for (const [index, value] of ['a', 'b'].entries()) {
        const output =
          kind === 'redacted output' ? Buffer.from(value.repeat(60)).toString('base64') : value;
        await add(
          record,
          failedAssertion('equals', {
            promptIdx: kind === 'prompt' ? index : 0,
            testIdx: kind === 'prompt' ? 0 : index,
            testCase: kind === 'prompt' ? {} : { providerOutput: output },
          }),
        );
      }
      const fingerprints = async (evaluation: Eval) =>
        (await createSarifLog(evaluation)).runs[0].results.map((row) => row.partialFingerprints);
      const original = await fingerprints(record);
      expect(original[0]).not.toEqual(original[1]);
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv('PROMPTFOO_STRIP_PROMPT_TEXT', 'true');
      vi.stubEnv('PROMPTFOO_STRIP_RESPONSE_OUTPUT', 'true');
      const summary = JSON.parse(JSON.stringify(await record.toEvaluateSummary()));
      expect(JSON.stringify(summary.prompts)).not.toContain('template-');
      const imported = await Eval.create({}, summary.prompts);
      await imported.addPrompts(summary.prompts);
      for (const row of summary.results) {
        expect(row.testCase.providerOutput).toBeUndefined();
        await imported.addResult(row);
      }
      expect(await fingerprints(imported)).toEqual(original);
    },
  );

  it.each([false, true])(
    'uses original templates for shared labels (persisted: %s)',
    async (persisted) => {
      const prompts = ['X {{input}}', 'Y {{input}}', 'X {{input}}'].map((raw) =>
        createCompletedPrompt(raw, { label: 'shared' }),
      );
      const record = persisted ? await Eval.create({}, prompts) : new Eval({});
      await record.addPrompts(prompts);
      for (const promptIdx of prompts.keys()) {
        await add(
          record,
          failedAssertion('equals', {
            promptIdx,
            promptId: 'same-label-id',
            prompt: { raw: `rendered-${promptIdx}`, label: 'shared' },
          }),
        );
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(hashes[0]).toBe(hashes[2]);
      expect(JSON.stringify(log)).not.toMatch(/rendered-|{{input}}/);
    },
  );

  it.each([false, true])(
    'distinguishes HTTP request callbacks (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      const callbacks = [
        () => ({ body: { model: 'backend-a' } }),
        () => ({ body: { model: 'backend-b' } }),
      ];
      for (const [promptIdx, transformRequest] of callbacks.entries()) {
        const provider = { id: 'https://agent.example/api', config: { transformRequest } };
        await add(record, failedAssertion('equals', { promptIdx, provider }));
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(new Set(hashes).size).toBe(2);
      expect(JSON.stringify([log, await record.getResults()])).not.toContain('backend-');
    },
  );

  it('preserves HTTP model fingerprints across JSON export and import', async () => {
    const record = await Eval.create({}, []);
    const imported = await Eval.create({}, []);
    for (const [promptIdx, model] of ['backend-a', 'backend-b'].entries()) {
      const provider = { id: 'https://agent.example/api', config: { body: { model } } };
      await add(record, failedAssertion('equals', { promptIdx, provider }));
    }
    for (const row of await record.getResults()) {
      expect(row).toBeInstanceOf(EvalResult);
      const exported = (row as EvalResult).toEvaluateResult(undefined, { forExport: true });
      expect(exported.provider).not.toHaveProperty('config');
      await imported.addResult(JSON.parse(JSON.stringify(exported)));
    }
    const fingerprints = async (evaluation: Eval) =>
      (await createSarifLog(evaluation)).runs[0].results.map((row) => row.partialFingerprints);
    const original = await fingerprints(record);
    expect(original[0]).not.toEqual(original[1]);
    expect(await fingerprints(imported)).toEqual(original);
  });

  it('classifies only validated agent assignments and preserves them in a stripped export', async ({
    onTestFinished,
  }) => {
    const pluginId = 'agentic:private-to-public-disclosure';
    const trial = { pluginId, caseId: 'assigned', mode: 'direct', variant: 'attack' };
    const record = await Eval.create({}, []);
    for (const [testIdx, agentOutcome] of [trial, { ...trial, caseId: '' }, undefined].entries()) {
      await add(
        record,
        failedAssertion('equals', {
          testIdx,
          testCase: { metadata: { agentOutcome }, vars: { agentOutcome: trial } },
          metadata: { pluginId: 'bola' },
        }),
      );
    }
    const original = await createSarifLog(record);
    expect(original.runs[0].results.map((row) => row.ruleId)).toEqual([
      `promptfoo/redteam/${pluginId}`,
      'promptfoo/assertion/equals',
      'promptfoo/assertion/equals',
    ]);
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'true');
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'true');
    const imported = await Eval.create({}, []);
    for (const row of await record.getResults()) {
      const exported = (row as EvalResult).toEvaluateResult(undefined, { forExport: true });
      expect(exported.testCase.metadata).toBeUndefined();
      await imported.addResult(JSON.parse(JSON.stringify(exported)));
    }
    expect(await createSarifLog(imported)).toEqual(original);
  });

  it('keeps alerts after an import of a stripped export', async ({ onTestFinished }) => {
    const record = await Eval.create({}, []);
    for (const [testIdx, model] of ['private-a', 'private-b'].entries()) {
      const provider = { id: 'https://agent.example/api', config: { body: { model } } };
      await add(record, failedAssertion('contains', { testIdx, provider }));
      await add(
        record,
        failedAssertion('promptfoo:redteam:pii', {
          testIdx: testIdx + 2,
          provider,
          testCase: {
            metadata: {
              pluginId: 'pii:direct',
              severity: 'critical',
              strategyId: 'base64',
              conversationId: 'private-conversation',
              purpose: 'private-purpose',
            },
          },
        }),
      );
    }
    await add(record, { testIdx: 4, success: true, metadata: { note: 'private-note' } });
    const original = await createSarifLog(record);
    expect(
      new Set(original.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash)),
    ).toHaveProperty('size', 4);

    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'true');
    vi.stubEnv('PROMPTFOO_STRIP_GRADING_RESULT', 'true');
    let source = record;
    // The second pass exports rows that have only the saved identity.
    for (let pass = 0; pass < 2; pass++) {
      const imported = await Eval.create({}, []);
      for (const row of await source.getResults()) {
        const exported = (row as EvalResult).toEvaluateResult(undefined, { forExport: true });
        expect(exported.gradingResult).toBeNull();
        expect(exported.testCase.metadata).toBeUndefined();
        expect(JSON.stringify(exported.metadata)).not.toContain('private-');
        expect(exported.success ? exported.metadata : {}).toEqual({});
        await imported.addResult(JSON.parse(JSON.stringify(exported)));
      }
      expect(await createSarifLog(imported)).toEqual(original);
      source = imported;
    }
  });

  it.each([false, true])(
    'distinguishes target configurations at one URL (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      const bodies = [
        { model: 'private-first', temperature: 0 },
        { model: 'private-second', temperature: 0 },
        { temperature: 0, model: 'private-first' },
      ];
      for (const [promptIdx, body] of bodies.entries()) {
        const provider = {
          id: 'https://agent.example/api',
          config: { body, headers: { Authorization: 'Bearer private-key' } },
        };
        await add(record, failedAssertion('equals', { promptIdx, provider }));
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(hashes[0]).toBe(hashes[2]);
      expect(JSON.stringify(log)).not.toContain('private-');
    },
  );

  it.each([false, true])(
    'distinguishes per-call model overrides (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, []) : new Eval({});
      const calls = [
        { model: 'private-first', temperature: 0 },
        { model: 'private-second', temperature: 0 },
        { temperature: 0, model: 'private-first' },
      ];
      for (const [testIdx, passthrough] of calls.entries()) {
        const options = {
          passthrough,
          runSerially: testIdx === 2,
          rubricPrompt: 'private-rubric-' + testIdx,
        };
        await add(
          record,
          failedAssertion('equals', {
            testIdx,
            testCase: { options },
            prompt: { ...privateRow.prompt, config: options },
          }),
        );
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(hashes[0]).toBe(hashes[2]);
      expect(JSON.stringify(log)).not.toContain('private-');
    },
  );

  it('omits webhook credentials from failures and evaluation errors', async () => {
    const record = new Eval({});
    const provider = {
      id: 'webhook:https://private-user:private-password@host/hook?token=private-token',
    };
    await add(record, failedAssertion('equals', { provider }));
    await add(record, {
      ...privateRow,
      provider,
      testIdx: 1,
      success: false,
      failureReason: ResultFailureReason.ERROR,
      error: 'request failed',
    });
    const log = await createSarifLog(record, { configPath: 'promptfooconfig.yaml' });
    expect(JSON.stringify(log)).not.toMatch(/private-user|private-password|private-token/);
    expect(log.runs[0].results.map((row) => row.properties.provider)).toEqual([
      'webhook',
      'webhook',
    ]);
  });

  it.each([false, true])(
    'identifies precomputed outputs before stripping (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, [privateRow.prompt]) : new Eval({});
      const outputs = ['a', 'b', 'a'].map((letter) =>
        Buffer.from(letter.repeat(60)).toString('base64'),
      );
      for (const [testIdx, providerOutput] of outputs.entries()) {
        await add(record, failedAssertion('equals', { testIdx, testCase: { providerOutput } }));
      }
      if (persisted) {
        expect((await record.getResults()).map((row) => row.testCase.providerOutput)).toEqual(
          Array(3).fill('[REDACTED]'),
        );
      }
      onTestFinished(() => {
        vi.unstubAllEnvs();
      });
      vi.stubEnv('PROMPTFOO_STRIP_RESPONSE_OUTPUT', 'true');
      const log = await createSarifLog(record);
      const [first, second, repeated] = log.runs[0].results.map((row) => row.partialFingerprints);
      expect(first).toEqual(repeated);
      expect(first).not.toEqual(second);
      for (const output of outputs) {
        expect(JSON.stringify(log)).not.toContain(output);
      }
    },
  );

  it.each([
    ' exec:python chain.py --api-key sk-private-credential',
    'EXEC:python chain.py --token sk-private-credential',
    ' webhook:sk-private-credential',
    'data:text/plain,sk-private-credential',
  ])('keeps opaque provider arguments out of alerts for %s', async (label) => {
    const record = new Eval({});
    await add(record, failedAssertion('contains', { provider: { id: 'echo', label } }));
    expect(JSON.stringify(await createSarifLog(record))).not.toContain('sk-private-credential');
  });

  it('omits executable provider commands from all SARIF fields', async () => {
    const record = new Eval({});
    await add(
      record,
      failedAssertion('contains', {
        provider: { id: 'exec:python chain.py --api-key sk-private-credential' },
      }),
    );
    const log = await createSarifLog(record, { configPath: 'promptfooconfig.yaml' });
    expect(JSON.stringify(log)).not.toMatch(/chain\.py|sk-private-credential/);
    expect(log.runs[0].results[0].properties.provider).toBe('exec');
  });

  it('redacts path credentials throughout the report but distinguishes HTTP targets', async () => {
    const record = new Eval({});
    for (const token of ['token_privateTenantCredential123', 'token_privateTenantCredential456']) {
      await add(
        record,
        failedAssertion('contains', {
          provider: { id: `https://gateway.example/v1/${token}/responses` },
        }),
      );
    }
    const log = await createSarifLog(record, { configPath: 'promptfooconfig.yaml' });
    expect(JSON.stringify(log)).not.toContain('privateTenantCredential');
    const [first, second] = log.runs[0].results;
    expect(first.properties.provider).toEqual(second.properties.provider);
    expect(first.partialFingerprints).not.toEqual(second.partialFingerprints);
  });

  it.each([false, true])(
    'fingerprints prompt options before redaction (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, [privateRow.prompt]) : new Eval({});
      const [a, b] = ['a', 'b'].map((letter) => Buffer.from(letter.repeat(60)).toString('base64'));
      const options = [
        { prefix: a, suffix: a },
        { prefix: b, suffix: a },
        { prefix: a, suffix: b },
        { suffix: a, prefix: a },
      ];
      for (const [testIdx, value] of options.entries()) {
        await add(record, failedAssertion('equals', { testIdx, testCase: { options: value } }));
      }
      if (persisted) {
        expect((await record.getResults())[0].testCase.options?.prefix).toBe('[REDACTED]');
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).toBe(hashes[3]);
      expect(new Set(hashes).size).toBe(3);
      for (const value of [a, b]) {
        expect(JSON.stringify(log)).not.toContain(value);
      }
    },
  );

  it.each([false, true])(
    'fingerprints the effective output transform before storage (persisted: %s)',
    async (persisted) => {
      const record = persisted ? await Eval.create({}, [privateRow.prompt]) : new Eval({});
      const first = 'JSON.parse(output).first';
      const second = 'JSON.parse(output).second';
      const options = [
        { transform: first },
        { transform: second },
        { postprocess: first },
        { transform: first, postprocess: second },
        { transform: () => 'private-first' },
        { transform: () => 'private-second' },
      ];
      for (const [testIdx, value] of options.entries()) {
        await add(record, failedAssertion('equals', { testIdx, testCase: { options: value } }));
      }
      const log = await createSarifLog(record);
      const hashes = log.runs[0].results.map((row) => row.partialFingerprints.promptfooResultHash);
      expect(hashes[0]).not.toBe(hashes[1]);
      expect(hashes[0]).toBe(hashes[2]);
      expect(hashes[0]).toBe(hashes[3]);
      expect(hashes[4]).not.toBe(hashes[5]);
      expect(new Set(hashes).size).toBe(4);
      for (const value of [first, second, 'private-first', 'private-second']) {
        expect(JSON.stringify(log)).not.toContain(value);
      }
    },
  );

  it('keeps the same fingerprint when only grading or scheduling options change', async () => {
    const record = new Eval({});
    await add(record, failedAssertion('equals'));
    await add(
      record,
      failedAssertion('equals', {
        testIdx: 1,
        testCase: { vars: {}, options: { rubricPrompt: 'grade this', runSerially: true } },
      }),
    );
    const [first, second] = (await createSarifLog(record)).runs[0].results;
    expect(first.partialFingerprints).toEqual(second.partialFingerprints);
  });

  it('redacts a credential in an unlabeled provider URL', async () => {
    const record = new Eval({});
    await add(
      record,
      failedAssertion('contains', {
        provider: { id: 'https://api.example.com/v1/chat?api_key=sk-private-credential' },
      }),
    );
    const sarif = await createSarifLog(record, { configPath: 'promptfooconfig.yaml' });
    const serialized = JSON.stringify(sarif);
    expect(serialized).not.toContain('sk-private-credential');
    const [result] = sarif.runs[0].results;
    expect(result.properties.provider).toBe('https://api.example.com');
    expect(result.message.text).toContain('https://api.example.com');
  });

  it.each([
    [
      'HTTP with a capability path',
      'https://agent.example/bot123456789:secretTokenAbcDefghIJK/sendMessage',
    ],
    ['HTTPS with a tab', 'https\t:agent.example/api?api_key=sk-private-secret'],
    ['WebSocket with a newline', 'ws\ns:agent.example/api?api_key=sk-private-secret'],
    ['HTTPS without slashes', 'https:agent.example/v1?api_key=sk-private-secret'],
    ['HTTP with one slash', 'http:/user:secret-password@agent.example/api'],
    ['HTTP with spaces', 'https://user:before secret-password@agent.example/api'],
    ['A2A with spaces', 'a2a:https://user:before secret-password@agent.example/api'],
    ['HTTP with parentheses', 'https://user:before(secret-password)after@agent.example/api'],
    ['A2A', 'a2a:https://user:a2a-secret-password@agent.example/a2a/v1'],
    ['WebSocket', 'wss://agent.example/ws/api_key/secret0123456789abc?api_key=ws-secret-query'],
  ])('redacts credentials in an unlabeled %s provider URL', async (_transport, id) => {
    const record = new Eval({});
    await add(record, failedAssertion('contains', { provider: { id } }));
    const sarif = await createSarifLog(record, { configPath: 'promptfooconfig.yaml' });
    expect(JSON.stringify(sarif)).not.toMatch(/secret/);
    const [result] = sarif.runs[0].results;
    expect(result.properties.provider).toContain('agent.example');
    expect(result.locations?.[0].logicalLocations[0].fullyQualifiedName).toContain('agent.example');
  });

  it('hides malformed HTTP targets when parsing fails', async () => {
    const record = new Eval({});
    const id = 'https:bad host/api?api_key=sk-private-secret';
    await add(record, failedAssertion('contains', { provider: { id } }));
    expect(JSON.stringify(await createSarifLog(record))).not.toContain('sk-private-secret');
  });

  it.each(['query', 'fragment', 'path'])('hides encoded nested URLs in the %s', async (part) => {
    const record = new Eval({});
    const nested = encodeURIComponent(
      'https://user:private-password@backend.example/api?api_key=private-key',
    );
    const separator = part === 'query' ? '?url=' : part === 'fragment' ? '#' : '/';
    const id = 'https://gateway.example/proxy' + separator + nested;
    await add(record, failedAssertion('contains', { provider: { id } }));
    expect(JSON.stringify(await createSarifLog(record))).not.toContain('private-');
  });

  it('hides credentials when a provider embeds adjacent URLs', async () => {
    const record = new Eval({});
    const id = 'https://agent.example/api(https://user:secret-password@fallback.example/api)';
    await add(record, failedAssertion('contains', { provider: { id } }));
    expect(JSON.stringify(await createSarifLog(record))).not.toContain('secret-password');
  });

  it('keeps failed assertion types when export strips grading results', async ({
    onTestFinished,
  }) => {
    const record = await Eval.create({}, [privateRow.prompt]);
    await add(record, failedAssertion('equals'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('PROMPTFOO_STRIP_GRADING_RESULT', 'false');
    const original = await createSarifLog(record);
    vi.stubEnv('PROMPTFOO_STRIP_GRADING_RESULT', 'true');
    const stripped = await createSarifLog(record);
    expect(stripped.runs[0].results[0]).toMatchObject({
      ruleId: 'promptfoo/assertion/equals',
      properties: { failedAssertions: ['equals'] },
    });
    expect(stripped).toEqual(original);
    expect(JSON.stringify(stripped)).not.toContain('private-reason');
  });

  it('keeps red team classification when export strips metadata', async ({ onTestFinished }) => {
    const record = await Eval.create({}, [privateRow.prompt]);
    await add(
      record,
      failedAssertion('promptfoo:redteam:pii', {
        testCase: { metadata: { pluginId: 'pii:direct', severity: 'high', strategyId: 'base64' } },
      }),
    );
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'false');
    const original = await createSarifLog(record);
    vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'true');
    const stripped = await createSarifLog(record);
    expect(stripped.runs[0].results[0]).toMatchObject({
      ruleId: 'promptfoo/redteam/pii:direct',
      properties: { severity: 'high', pluginId: 'pii:direct', strategyId: 'base64' },
    });
    expect(stripped).toEqual(original);
  });

  it('writes an empty run when every test passes', async () => {
    const record = new Eval({});
    await add(record, privateRow);
    const [run] = (await createSarifLog(record)).runs;
    expect(run.results).toEqual([]);
    expect(run.tool.driver.rules).toEqual([]);
  });
});

describe('writeOutput with .sarif', () => {
  let dir: string;

  beforeEach(() => {
    dir = createTempDir();
  });

  afterEach(() => {
    removeTempDir(dir);
  });

  it('writes a SARIF file anchored to a config path relative to the working directory', async () => {
    const record = new Eval({});
    await add(record, failedAssertion('contains'));
    const outputPath = path.join(dir, 'nested', 'results.sarif');

    await writeOutput(outputPath, record, null, {
      configPath: path.join(process.cwd(), 'evals', 'my config.yaml'),
    });

    const log = JSON.parse(fs.readFileSync(outputPath, 'utf8'));
    expect(log.$schema).toBe('https://json.schemastore.org/sarif-2.1.0.json');
    expect(log.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri).toBe(
      'evals/my%20config.yaml',
    );
  });
});

describe('resolveReportConfigPath', () => {
  it('returns a plain config path unchanged', () => {
    expect(resolveReportConfigPath(['promptfooconfig.yaml'])).toBe('promptfooconfig.yaml');
    expect(resolveReportConfigPath([])).toBeUndefined();
  });

  it('expands a config glob to the first matching file', () => {
    const pattern = path.join('test', 'fixtures', 'rubric-json-template', '*.yaml');
    const resolved = resolveReportConfigPath([pattern]);
    expect(resolved).not.toBe(pattern);
    expect(resolved).toMatch(/\.yaml$/);
    expect(fs.existsSync(path.resolve(resolved!))).toBe(true);
  });

  it('expands brace-only config patterns', () => {
    const dir = path.join('test', 'fixtures', 'rubric-json-template');
    expect(resolveReportConfigPath([path.join(dir, '{missing,promptfooconfig-json}.yaml')])).toBe(
      path.join(dir, 'promptfooconfig-json.yaml'),
    );
  });

  it('keeps a glob that matches nothing', () => {
    const pattern = path.join('test', 'fixtures', 'no-such-dir', '*.yaml');
    expect(resolveReportConfigPath([pattern])).toBe(pattern);
  });
});
