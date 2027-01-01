import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';

import { load } from 'js-yaml';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../../../src/cache';
import * as providerLoader from '../../../../src/providers';
import { EchoProvider } from '../../../../src/providers/echo';
import { mockHttp } from '../../../providers/mockHttp';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../../util/utils';
import { mcpSession } from '../session';

const session = mcpSession();

describe('testing and comparing providers over MCP', () => {
  const tool = 'compare_providers';
  const testPrompt = 'hello';
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('reports the original inference error and recovers on the next request', async () => {
    const id = vi.fn(() => {
      throw new Error('provider not found');
    });
    vi.spyOn(providerLoader, 'loadApiProvider').mockResolvedValueOnce({
      id,
      callApi: vi.fn().mockRejectedValue(new Error('inference failed')),
    });
    const args = { provider: 'echo' };
    const failure = await session.error('test_provider', args);
    expect(failure).toContain('Provider test failed: inference failed');
    expect(id).not.toHaveBeenCalled();
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ output: 'recovered' });
    const retry = await session.call('test_provider', args);
    expect(retry).toMatchObject({ providerId: 'echo', response: 'recovered' });
  });

  it('reports an error returned by the provider during a connection test', async () => {
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({
      error: 'model offline',
      output: 'partial',
    });
    expect(await session.error('test_provider', { provider: 'echo', testPrompt })).toContain(
      'Provider test failed: model offline',
    );
  });

  it('measures a successful response without output as zero characters', async () => {
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({}).mockResolvedValueOnce({});
    const result = await session.call('test_provider', { provider: 'echo', testPrompt });
    expect(result).toMatchObject({
      success: true,
      metadata: { responseLength: 0, responseQuality: 'no_response' },
    });
    expect(result).not.toHaveProperty('response');

    const comparison = await session.call(tool, { providers: ['echo', 'echo'], testPrompt });
    expect(comparison.summary.successfulResponses).toBe(2);
    expect(comparison.analysis.rankings.responseDetail).toMatchObject([
      { responseLength: testPrompt.length },
      { responseLength: 0 },
    ]);
  });

  it.each([
    { output: { answer: 'Paris', length: 1 }, text: '{"answer":"Paris","length":1}' },
    { output: ['Paris', 'Lyon'], text: '["Paris","Lyon"]' },
    { output: [], text: '[]' },
    { output: false, text: 'false' },
    { output: 0, text: '0' },
    { output: 'Paris', text: 'Paris' },
    { output: null, text: '' },
  ])('preserves $output when testing a provider', async ({ output, text }) => {
    vi.spyOn(EchoProvider.prototype, 'callApi').mockResolvedValueOnce({ output });

    const result = await session.call('test_provider', { provider: 'echo', testPrompt });

    expect(result).toMatchObject({
      response: output,
      metadata: { responseLength: text.length, responseQuality: text ? 'poor' : 'no_response' },
    });
  });

  it('ranks structured and text responses by the length of their text', async () => {
    const object = new EchoProvider({ id: 'object' });
    const list = new EchoProvider({ id: 'list' });
    const answer = { answer: 'Paris', length: 1 };
    const cities = ['Paris', 'Lyon'];
    vi.spyOn(object, 'callApi').mockResolvedValueOnce({ output: answer });
    vi.spyOn(list, 'callApi').mockResolvedValueOnce({ output: cities });
    vi.spyOn(providerLoader, 'loadApiProviders').mockResolvedValueOnce([
      new EchoProvider(),
      list,
      object,
    ]);

    const result = await session.call(tool, { providers: ['echo', 'list', 'object'], testPrompt });

    expect(result.comparison).toMatchObject([
      { response: testPrompt },
      { response: cities },
      { response: answer },
    ]);
    expect(result.analysis.rankings.responseDetail).toEqual([
      { rank: 1, providerId: 'object', responseLength: JSON.stringify(answer).length },
      { rank: 2, providerId: 'list', responseLength: JSON.stringify(cities).length },
      { rank: 3, providerId: 'echo', responseLength: testPrompt.length },
    ]);
  });

  it('keeps a returned provider error out of comparison rankings', async () => {
    const offline = new EchoProvider({ id: 'offline' });
    vi.spyOn(offline, 'callApi').mockResolvedValueOnce({
      error: 'model offline',
      output: 'partial',
    });
    const providers = [offline, new EchoProvider()];
    vi.spyOn(providerLoader, 'loadApiProviders').mockResolvedValueOnce(providers);

    const result = await session.call(tool, { providers: ['offline', 'echo'], testPrompt });
    expect(result).toMatchObject({
      summary: { successfulResponses: 1, failedResponses: 1 },
      comparison: [
        { providerId: 'offline', success: false, error: 'model offline' },
        { providerId: 'echo', success: true, response: testPrompt },
      ],
      analysis: { rankings: { responseTime: [{ providerId: 'echo' }] } },
    });
  });

  it('compares the maximum ten providers', async () => {
    const providers = Array(10).fill('echo');
    const result = await session.call(tool, { providers, testPrompt });
    expect(result).toMatchObject({
      summary: { totalProviders: 10, successfulResponses: 10, failedResponses: 0 },
      comparison: Array(10).fill({ response: testPrompt }),
    });
  });

  it('rejects oversized input before traversing entries', async () => {
    const providers = Array(11).fill('echo');
    const read = vi.fn(() => {
      throw new Error('oversized input traversed');
    });
    Object.defineProperty(providers, 0, { get: read });
    expect(await session.error(tool, { providers, testPrompt })).toContain('Maximum 10 providers');
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a single provider and an empty entry', async () => {
    const error = (providers: string[]) => session.error(tool, { providers, testPrompt });
    expect(await error(['echo'])).toContain('At least 2 providers');
    expect(await error(['echo', ''])).toContain('providers');
  });

  it('returns the successful result when a sibling exceeds the default deadline', async () => {
    vi.useFakeTimers();
    const call = vi
      .spyOn(EchoProvider.prototype, 'callApi')
      .mockImplementationOnce(() => new Promise(() => {}));
    const pending = session.call(tool, { providers: ['echo', 'echo'], testPrompt });
    await vi.advanceTimersByTimeAsync(30000);
    expect(call).toHaveBeenCalledTimes(2);
    const data = await pending;
    expect(data.summary).toMatchObject({ successfulResponses: 1, failedResponses: 1 });
    expect(data.comparison).toMatchObject([
      { success: false, error: expect.stringContaining('Provider'), responseTime: 30000 },
      { success: true, response: 'hello' },
    ]);
  });
});

describe('generating and validating test cases over MCP', () => {
  const tool = 'generate_dataset';
  const args = { prompt: 'Discuss {{topic}}', numSamples: 1 };
  const dataset = [{ vars: { topic: 'gardening' } }];
  const outputs = ['{"personas":["A reader"]}', '{"vars":[{"topic":"gardening"}]}'];

  const send = mockHttp('ANTHROPIC_');
  let dir: string;
  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(() => {
    dir = realpathSync.native(createTempDir());
    const restore = mockProcessEnv({
      ANTHROPIC_API_KEY: 'anthropic-key',
      OPENAI_API_KEY: 'openai-key',
    });
    return () => {
      restore();
      removeTempDir(dir);
    };
  });

  function openaiResponses() {
    for (const content of outputs) {
      send.mockResolvedValueOnce(
        Response.json({ choices: [{ message: { role: 'assistant', content } }] }),
      );
    }
  }

  async function expectRequests(url: string, model: string) {
    expect(send).toHaveBeenCalledTimes(2);
    for (const [request] of send.mock.calls) {
      expect(request.url).toBe(url);
      expect((await request.json()).model).toBe(model);
    }
  }

  it.each(['advertised', 'typed'])('saves a dataset via %s Anthropic IDs', async (format) => {
    const provider =
      format === 'advertised'
        ? await session.anthropicExample(tool, 'provider')
        : 'anthropic:messages:claude-sonnet-5';
    for (const text of outputs) {
      send.mockResolvedValueOnce(
        Response.json({
          content: [{ type: 'text', text }],
          usage: { input_tokens: 1, output_tokens: 1 },
          stop_reason: 'end_turn',
        }),
      );
    }
    const outputPath = join(dir, 'cases.yaml');
    const result = await session.call(tool, { ...args, provider, outputPath });
    expect(result.dataset).toEqual(dataset);
    expect(load(readFileSync(outputPath, 'utf8'))).toEqual({ tests: dataset });
    await expectRequests('https://api.anthropic.com/v1/messages', 'claude-sonnet-5');
  });

  it.each(['gpt-4.1-mini', 'team/served-model:revision-1'])(
    'routes both stages to %s',
    async (model) => {
      openaiResponses();
      const result = await session.call(tool, { ...args, provider: 'openai:chat:' + model });
      expect(result.dataset).toEqual(dataset);
      await expectRequests('https://api.openai.com/v1/chat/completions', model);
    },
  );

  it('validates the saved assertions with the selected prompt config', async () => {
    const outputPath = join(dir, 'tests.yaml');
    openaiResponses();
    const result = await session.call('generate_test_cases', {
      prompt: args.prompt,
      numTestCases: 1,
      provider: 'openai:chat:gpt-4.1-mini',
      assertionTypes: ['contains'],
      outputPath,
    });
    expect(result.testCases).toMatchObject([{ ...dataset[0], assert: [{ type: 'contains' }] }]);
    expect(load(readFileSync(outputPath, 'utf8'))).toEqual({ tests: result.testCases });
    // Complete the generated assertion template before validating two project files.
    result.testCases[0].assert[0].value = 'gardening';
    writeFileSync(outputPath, JSON.stringify({ prompts: [args.prompt], tests: result.testCases }));
    const config = join(dir, 'config.yaml');
    writeFileSync(config, 'providers: [echo]\nprompts: ["{{topic}}"]');
    const configPaths = [config, outputPath];
    const validate = 'validate_promptfoo_config';
    const missing = join(dir, 'missing.yaml');
    expect(await session.error(validate, { configPaths: [config, missing] })).toContain(
      'missing.yaml',
    );
    expect(await session.call(validate, { configPaths })).toMatchObject({
      isValid: true,
      config: { tests: result.testCases },
      summary: { configFiles: configPaths, totalEvaluations: 2, hasAssertions: true },
    });
    await expectRequests('https://api.openai.com/v1/chat/completions', 'gpt-4.1-mini');
  });

  it('rejects invalid generation input before provider calls or file writes', async () => {
    const allowed = join(dir, 'cases.yaml');
    mkdirSync(join(dir, 'nested'));
    writeFileSync(allowed, 'prior dataset');
    expect(
      await session.error('generate_test_cases', { prompt: 'Hello', outputPath: allowed }),
    ).toContain('No variables');
    expect(await session.error(tool, { ...args, provider: 'anthropic:messages:' })).toContain(
      'Failed to load AI provider',
    );
    const outputPath = [dir, '.', 'nested', '..', 'cases.yaml'].join(sep);
    const provider = 'anthropic:messages:claude-sonnet-5';
    expect(await session.error(tool, { ...args, provider, outputPath })).toContain(
      'Path traversal',
    );
    expect(send).not.toHaveBeenCalled();
    expect(readFileSync(allowed, 'utf8')).toBe('prior dataset');
  });
});
