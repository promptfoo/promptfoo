import path from 'path';

import { Messages } from '@anthropic-ai/sdk/resources/messages';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { loadFromJavaScriptFile } from '../../src/assertions/utils';
import cliState from '../../src/cliState';
import { importModule } from '../../src/esm';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { renderLlmRubricPrompt } from '../../src/matchers/rubric';
import { tryParse } from '../../src/matchers/shared';
import { DEFAULT_ANTHROPIC_MODEL } from '../../src/providers/anthropic/defaults';
import { OpenAiChatCompletionProvider } from '../../src/providers/openai/chat';
import { DefaultGradingProvider } from '../../src/providers/openai/defaults';
import * as remoteGrading from '../../src/remoteGrading';
import {
  accumulateAssertionTokenUsage,
  createEmptyAssertions,
} from '../../src/util/tokenUsageUtils';
import { createMockProvider, createProviderResponse } from '../factories/provider';
import { mockProcessEnv, TestGrader } from '../util/utils';

import type { Assertion, GradingConfig } from '../../src/types/index';

const createImageRubricContext = (data: string, mimeType: string) => ({
  providerResponse: {
    output: 'Generated image',
    images: [{ data, mimeType }],
  },
});

const createPassingGrade = (reason: string = 'Remote grading passed') => ({
  pass: true,
  score: 1,
  reason,
});

const createNullOutputResponse = () => ({
  response: {
    output: null,
    tokenUsage: { total: 10, prompt: 5, completion: 5 },
  },
});

const createUploadTraceMetadata = () => ({
  uploadId: 'upload-123',
  trace: { id: 'trace-456' },
});

vi.mock('../../src/esm', () => ({
  importModule: vi.fn(),
}));
vi.mock('../../src/remoteGrading', () => ({
  doRemoteGrading: vi.fn(),
}));
vi.mock('../../src/redteam/remoteGeneration', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/redteam/remoteGeneration')>();
  return {
    ...actual,
    shouldGenerateRemote: vi.fn().mockReturnValue(false),
  };
});
const mockBlobResolver = vi.fn();
// Create mock functions that can be configured in tests - use vi.hoisted for mock factory access
const { mockExistsSync, mockReadFileSync } = vi.hoisted(() => ({
  mockExistsSync: vi.fn(),
  mockReadFileSync: vi.fn(),
}));

const mockReadFile = vi.hoisted(() =>
  vi.fn((filePath: string, ...args: unknown[]) => {
    if (!mockExistsSync(filePath)) {
      throw Object.assign(new Error(`ENOENT: no such file or directory, open '${filePath}'`), {
        code: 'ENOENT',
      });
    }
    return mockReadFileSync(filePath, ...args);
  }),
);

vi.mock('fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('fs')>();
  return {
    ...actual,
    existsSync: mockExistsSync,
    readFileSync: mockReadFileSync,
  };
});

vi.mock('fs/promises', () => ({
  default: {
    readFile: mockReadFile,
  },
  readFile: mockReadFile,
}));

const Grader = new TestGrader();

describe('matchesLlmRubric', () => {
  const mockFilePath = path.join('path', 'to', 'external', 'rubric.txt');
  const mockFileContent = 'This is an external rubric prompt';

  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetAllMocks();
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(mockFileContent);

    cliState.config = {};
    cliState.selectedProviderConfigs = undefined;

    vi.mocked(remoteGrading.doRemoteGrading).mockReset();
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(createPassingGrade());

    vi.spyOn(DefaultGradingProvider, 'callApi').mockReset();
    vi.spyOn(DefaultGradingProvider, 'callApi').mockResolvedValue({
      output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });
  });

  afterEach(() => {
    cliState.selectedProviderConfigs = undefined;
  });

  it('should pass when the grading provider returns a passing result', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    };

    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ pass: true, reason: 'Test grading output' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual(
      expect.objectContaining({
        pass: true,
        reason: 'Test grading output',
        score: 1,
        tokensUsed: {
          total: expect.any(Number),
          prompt: expect.any(Number),
          completion: expect.any(Number),
          cached: expect.any(Number),
          completionDetails: expect.any(Object),
          numRequests: 0,
        },
      }),
    );
  });

  it('preserves component-only grading usage through matcher normalization and assertion aggregation', async () => {
    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ pass: true, reason: 'Test grading output' }),
      tokenUsage: { prompt: 7, completion: 3 },
    });

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    });
    const assertionUsage = createEmptyAssertions();
    accumulateAssertionTokenUsage(assertionUsage, result.tokensUsed);

    expect(result.tokensUsed).toMatchObject({ total: 10, prompt: 7, completion: 3 });
    expect(assertionUsage).toMatchObject({ total: 10, prompt: 7, completion: 3 });
  });

  it('should keep reserved output and rubric vars ahead of user vars', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, reason: 'Test grading output' }),
        tokenUsage: { total: 10, prompt: 5, completion: 5 },
      },
    });
    const options: GradingConfig = {
      rubricPrompt: 'output={{ output }}\nrubric={{ rubric }}\nextra={{ extra }}',
      provider,
    };

    await matchesLlmRubric('rubric from assertion', 'output from provider', options, {
      output: 'vars output sentinel',
      rubric: 'vars rubric sentinel',
      extra: 'kept user var',
    });

    const [prompt, callApiContext] = provider.callApi.mock.calls[0];
    expect(prompt).toContain('output=output from provider');
    expect(prompt).toContain('rubric=rubric from assertion');
    expect(prompt).toContain('extra=kept user var');
    expect(prompt).not.toContain('vars output sentinel');
    expect(prompt).not.toContain('vars rubric sentinel');
    expect(callApiContext?.vars).toMatchObject({
      output: 'output from provider',
      rubric: 'rubric from assertion',
      extra: 'kept user var',
    });
  });

  it('should handle when provider returns direct object output instead of string', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: { pass: true, score: 0.85, reason: 'Direct object output' },
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual(
      expect.objectContaining({
        pass: true,
        score: 0.85,
        reason: 'Direct object output',
        tokensUsed: {
          total: 10,
          prompt: 5,
          completion: 5,
          cached: 0,
          completionDetails: {
            reasoning: 0,
            acceptedPrediction: 0,
            rejectedPrediction: 0,
          },
          numRequests: 0,
        },
      }),
    );
  });

  it('should preserve provider completion details when grader JSON omits them', async () => {
    const completionDetails = {
      reasoning: 3,
      acceptedPrediction: 2,
      rejectedPrediction: 1,
    };

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          tokenUsage: {
            total: 10,
            prompt: 5,
            completion: 5,
            completionDetails,
          },
        },
      }),
    });

    expect(result.tokensUsed?.completionDetails).toEqual(completionDetails);
  });

  it('should merge provider metadata into the grading result metadata', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          metadata: createUploadTraceMetadata(),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      trace: { id: 'trace-456' },
      renderedGradingPrompt: 'Grading prompt',
    });
  });

  it('preserves response-cache provenance when the provider retains historical token usage', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'cached grading result' }),
          cached: true,
          tokenUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      }),
    });

    expect(result.metadata).toMatchObject({
      cachedResponse: true,
      renderedGradingPrompt: 'Grading prompt',
    });
    expect(result.tokensUsed?.total).toBe(37);
  });

  it('does not trust cache provenance supplied in fresh provider metadata', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Fresh grading result' }),
          cached: false,
          metadata: { cachedResponse: true, uploadId: 'upload-123' },
          tokenUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      renderedGradingPrompt: 'Grading prompt',
    });
    expect(result.tokensUsed).toMatchObject({ total: 37, numRequests: 1 });
  });

  it('derives cached provenance from the provider response instead of conflicting metadata', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Cached grading result' }),
          cached: true,
          metadata: { cachedResponse: false, uploadId: 'upload-123' },
          tokenUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      renderedGradingPrompt: 'Grading prompt',
      cachedResponse: true,
    });
  });

  it('should preserve renderedGradingPrompt when provider metadata uses the same key', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          metadata: {
            renderedGradingPrompt: 'spoofed prompt',
            uploadId: 'upload-123',
          },
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      renderedGradingPrompt: 'Grading prompt',
    });
  });

  it('should ignore array provider metadata', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          metadata: ['ignored'] as any,
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      renderedGradingPrompt: 'Grading prompt',
    });
  });

  it('should keep the served model reported to the default Anthropic grader', async () => {
    const restoreEnv = mockProcessEnv({
      OPENAI_API_KEY: undefined,
      AZURE_DEPLOYMENT_NAME: undefined,
      AZURE_OPENAI_DEPLOYMENT_NAME: undefined,
      ANTHROPIC_API_KEY: 'test-anthropic-key',
    });
    const create = vi.spyOn(Messages.prototype, 'create').mockResolvedValue({
      id: 'msg_grade',
      type: 'message',
      role: 'assistant',
      model: `${DEFAULT_ANTHROPIC_MODEL}-20260101`,
      content: [
        {
          type: 'tool_use',
          id: 'grade-id',
          name: 'grade_output',
          input: { pass: true, score: 1, reason: 'Mentions the refund window' },
        },
      ],
      stop_reason: 'tool_use',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 20 },
    } as unknown as Awaited<ReturnType<Messages['create']>>);
    try {
      const result = await matchesLlmRubric(
        'Mentions the refund window',
        'Refunds are accepted within 30 days of purchase.',
        {},
      );

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({
        model: DEFAULT_ANTHROPIC_MODEL,
        tool_choice: { type: 'tool', name: 'grade_output' },
      });
      expect(result.pass).toBe(true);
      expect(result.metadata?.model).toBe(`${DEFAULT_ANTHROPIC_MODEL}-20260101`);
    } finally {
      create.mockRestore();
      restoreEnv();
    }
  });

  it('should sanitize circular provider metadata before attaching it to the grading result', async () => {
    const responseMetadata: Record<string, any> = createUploadTraceMetadata();
    responseMetadata.self = responseMetadata;

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          metadata: responseMetadata,
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    });

    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      trace: { id: 'trace-456' },
      renderedGradingPrompt: 'Grading prompt',
    });
    expect(result.metadata).not.toHaveProperty('self');
  });

  it('should attach image outputs to the grading provider prompt', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    const result = await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Grade this output: Generated image' },
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJjMTIz' } },
        ],
      },
    ]);
    expect(provider.callApi).toHaveBeenCalledWith(
      prompt,
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: prompt,
        }),
      }),
    );
    expect(result.metadata).toEqual({
      renderedGradingPrompt: 'Grade this output: Generated image',
      renderedGradingPromptImages: 1,
    });
  });

  it('should accept URL-safe base64 image outputs and canonicalize them to standard base64', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    // `q-_z` is valid base64url; canonicalized to standard base64 it is `q+/z`.
    const result = await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      {
        providerResponse: {
          output: 'Generated image',
          images: [{ data: 'q-_z', mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    const imagePart = JSON.parse(prompt)[0].content.at(-1);
    expect(imagePart).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,q+/z' },
    });
    expect(result.metadata?.renderedGradingPromptImages).toBe(1);
    expect(provider.callApi).toHaveBeenCalled();
  });

  it('should pad unpadded standard base64 image outputs', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      { rubricPrompt: 'Grade this output: {{ output }}', provider },
      {},
      undefined,
      {
        providerResponse: {
          output: 'Generated image',
          images: [{ data: 'qg', mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content.at(-1)).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,qg==' },
    });
  });

  it.each(['a=', 'a==', 'YWJj='])('rejects incomplete base64 padding: %s', async (data) => {
    const provider = createMockProvider();
    await expect(
      matchesLlmRubric('An image is attached.', 'image', { provider }, {}, undefined, {
        providerResponse: { images: [{ data, mimeType: 'image/png' }] },
      }),
    ).rejects.toThrow('not valid base64');
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it.each(['uri array', 'base64 objects', 'data wrapper'])(
    'replaces image-only structured output: %s',
    async (shape) => {
      const images = [
        { data: 'data:image/png;base64,YWJj', mimeType: 'image/png' },
        { data: 'data:image/png;base64,ZGVm', mimeType: 'image/png' },
      ];
      const parts = images.map(({ data }) => ({ b64_json: data.split(',')[1] }));
      const output = JSON.stringify(
        shape === 'uri array'
          ? images.map(({ data }) => data)
          : shape === 'data wrapper'
            ? { data: parts }
            : parts,
      );
      const provider = createMockProvider({ response: { output: '{"pass":true,"score":1}' } });
      const result = await matchesLlmRubric(
        'An image is attached.',
        output,
        { provider },
        {},
        undefined,
        {
          providerResponse: { output, images },
        },
      );
      expect(result.metadata?.renderedGradingPrompt).toContain('[Image output attached.');
      expect(result.metadata?.renderedGradingPrompt).not.toContain('YWJj');
      expect(result.metadata?.renderedGradingPromptImages).toBe(2);
    },
  );

  it.each([
    { output: 'data:image/png;base64,qg==', data: 'qg' },
    { output: 'qg', data: 'data:image/png;base64,qg==' },
    { output: 'q-_z', data: 'data:image/png;base64,q+/z' },
    { output: 'data:image/png;base64, q g = = ', data: 'qg==' },
    { output: JSON.stringify([{ b64_json: 'qg' }]), data: 'qg==' },
  ])('replaces equivalent image encodings in output: $output', async ({ output, data }) => {
    const provider = createMockProvider({ response: { output: '{"pass":true,"score":1}' } });
    const result = await matchesLlmRubric(
      'An image is attached.',
      output,
      { provider },
      {},
      undefined,
      { providerResponse: { output, images: [{ data, mimeType: 'image/png' }] } },
    );
    expect(result.pass).toBe(true);
    expect(result.metadata?.renderedGradingPrompt).toContain('[Image output attached.');
    expect(result.metadata?.renderedGradingPromptImages).toBe(1);
  });

  it.each(['scalar', 'array', 'object'])(
    'preserves accompanying image description: %s',
    async (shape) => {
      const uri = `promptfoo://blob/${'a'.repeat(64)}`;
      const description = 'The bicycle has a blue frame.';
      const output =
        shape === 'scalar'
          ? `${uri}\n${description}`
          : JSON.stringify(shape === 'array' ? [uri, description] : { b64_json: uri, description });
      const provider = createMockProvider({ response: { output: '{"pass":true,"score":1}' } });
      const result = await matchesLlmRubric(
        'Describe the bicycle.',
        output,
        { provider },
        {},
        undefined,
        {
          providerResponse: { output, images: [{ data: uri }] },
          resolveImageBlob: async () => ({ data: Buffer.from('abc'), mimeType: 'image/png' }),
        },
      );
      expect(result.metadata?.renderedGradingPrompt).toContain(description);
    },
  );

  it.each([
    { shape: 'plain', payload: 'q+/zQUJD' },
    { shape: 'plain', payload: 'q+/z\nQUJD' },
    { shape: 'quoted', payload: 'q+/z\nQUJD' },
    { shape: 'json', payload: 'q+/z\nQUJD' },
  ])('preserves captions without inline image bytes in $shape text', async ({ shape, payload }) => {
    const caption = 'A blue bicycle.';
    const other = 'data:image/webp;base64,rQ==';
    const text = `data:image/png;base64,${payload}\n${caption} ${other}`;
    const output = shape === 'plain' ? text : JSON.stringify(shape === 'json' ? { text } : text);
    const provider = createMockProvider({ response: { output: '{"pass":true,"score":1}' } });
    const result = await matchesLlmRubric(
      'Check the image',
      output,
      { provider, rubricPrompt: 'Grade {{ output }}' },
      {},
      undefined,
      {
        providerResponse: { output, images: [{ data: 'q-_zQUJD' }] },
      },
    );
    const content = JSON.parse(provider.callApi.mock.calls[0][0] as string)[0].content;
    expect(content[0].text).not.toContain('q+/z');
    expect(content).toContainEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,q+/zQUJD' },
    });
    expect(result.metadata?.renderedGradingPrompt).not.toMatch(/q\+\/z|QUJD/);
    expect(result.metadata?.renderedGradingPrompt).toContain(caption);
    expect(result.metadata?.renderedGradingPrompt).toContain(other);
  });

  it('redacts only attached images in mixed JSON output', async () => {
    const output = JSON.stringify({
      data: [{ b64_json: 'q+/z', revised_prompt: 'A blue bicycle' }, { b64_json: 'other' }],
    });
    const provider = createMockProvider({ response: { output: '{"pass":true,"score":1}' } });
    const result = await matchesLlmRubric('Check the image', output, { provider }, {}, undefined, {
      providerResponse: { output, images: [{ data: 'q-_z' }] },
    });
    const prompt = result.metadata?.renderedGradingPrompt;
    expect(prompt).not.toContain('q+/z');
    expect(prompt).toContain('A blue bicycle');
    expect(prompt).toContain('other');
    expect(prompt).toContain('[Image output attached.');
  });

  it('should accept URL-safe base64 inside a data URI image output', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    const result = await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      {
        providerResponse: {
          output: 'Generated image',
          images: [{ data: 'data:image/png;base64,q-_z', mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    const imagePart = JSON.parse(prompt)[0].content.at(-1);
    expect(imagePart).toEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,q+/z' },
    });
    expect(result.metadata?.renderedGradingPromptImages).toBe(1);
  });

  it('should replace image data URI text output when attaching image outputs to the grading provider prompt', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    const imageOutput = 'data:image/png;base64,YWJjMTIz';

    const result = await matchesLlmRubric(
      'Does the image match?',
      imageOutput,
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      {
        providerResponse: {
          output: imageOutput,
          images: [{ data: imageOutput, mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content[0]).toEqual({
      type: 'text',
      text: 'Grade this output: [Image output attached. Inspect the attached image directly for visual grading.]',
    });
    expect(result.metadata).toEqual({
      renderedGradingPrompt:
        'Grade this output: [Image output attached. Inspect the attached image directly for visual grading.]',
      renderedGradingPromptImages: 1,
    });
  });

  it('should preserve JSON chat rubric prompts when attaching images', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: JSON.stringify([
          { role: 'system', content: 'Return JSON.' },
          { role: 'user', content: 'Grade this output: {{ output }}' },
        ]),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('YWJjMTIz', 'image/webp'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Grade this output: Generated image' },
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'image_url', image_url: { url: 'data:image/webp;base64,YWJjMTIz' } },
        ],
      },
    ]);
  });

  it('should preserve YAML chat rubric prompts when attaching images', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: [
          '- role: system',
          '  content: Return JSON.',
          '- role: user',
          '  content: "Grade this output: {{ output }}"',
        ].join('\n'),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('YWJjMTIz', 'image/webp'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Grade this output: Generated image' },
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'image_url', image_url: { url: 'data:image/webp;base64,YWJjMTIz' } },
        ],
      },
    ]);
  });

  it('should use Anthropic image parts for Anthropic grading providers', async () => {
    const provider = createMockProvider({
      id: 'anthropic:messages:claude-3-5-sonnet-latest',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content).toContainEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'YWJjMTIz',
      },
    });
  });

  it.each([
    'cloudflare-ai-gateway:anthropic:messages:claude-3-5-sonnet-latest',
    'cloudflare-gateway:anthropic:claude-sonnet-4-20250514',
    'bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0',
    'bedrock:converse:anthropic.claude-3-5-sonnet-20241022-v2:0',
    'vertex:claude-3-5-sonnet-v2@20241022',
  ])('should use Anthropic image parts for wrapped Anthropic grading provider %s', async (id) => {
    const provider = createMockProvider({
      id,
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content).toContainEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'YWJjMTIz',
      },
    });
  });

  it.each(['google:gemini-2.5-pro', 'vertex:gemini-2.5-pro'])(
    'should use Google inlineData image parts for Gemini grading provider %s',
    async (id) => {
      const provider = createMockProvider({
        id,
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
        },
      });

      await matchesLlmRubric(
        'Does the image match?',
        'Generated image',
        {
          rubricPrompt: 'Grade this output: {{ output }}',
          provider,
        },
        {},
        undefined,
        createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
      );

      const prompt = provider.callApi.mock.calls[0][0] as string;
      expect(JSON.parse(prompt)).toEqual([
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Grade this output: Generated image' },
            {
              type: 'text',
              text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
            },
            { inlineData: { mimeType: 'image/png', data: 'YWJjMTIz' } },
          ],
        },
      ]);
    },
  );

  it('should convert existing chat content parts when using Gemini grading providers', async () => {
    const provider = createMockProvider({
      id: 'google:gemini-2.5-pro',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: JSON.stringify([
          { role: 'system', content: 'Return JSON.' },
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Grade this output: {{ output }}' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,existing' } },
            ],
          },
        ]),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Grade this output: Generated image' },
          { inlineData: { mimeType: 'image/png', data: 'existing' } },
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { inlineData: { mimeType: 'image/png', data: 'YWJjMTIz' } },
        ],
      },
    ]);
  });

  it('should normalize supported existing image content shapes for Gemini grading providers', async () => {
    const provider = createMockProvider({
      id: 'google:gemini-2.5-pro',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: JSON.stringify([
          {
            role: 'user',
            content: [
              'Literal chat content',
              { type: 'text', text: 'Grade this output: {{ output }}' },
              { type: 'input_image', image_url: 'data:image/jpeg;base64,input123' },
              { type: 'input_image', image_url: 'not-a-data-uri' },
              {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: 'image/webp',
                  data: 'anthro123',
                },
              },
              { inlineData: { mimeType: 'image/gif', data: 'inline123' } },
              { inline_data: { mime_type: 'image/png', data: 'snake123' } },
              { unexpected: 'value' },
              null,
            ],
          },
        ]),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'text', text: 'Literal chat content' },
          { type: 'text', text: 'Grade this output: Generated image' },
          { inlineData: { mimeType: 'image/jpeg', data: 'input123' } },
          {
            type: 'text',
            text: '{"type":"input_image","image_url":"not-a-data-uri"}',
          },
          { inlineData: { mimeType: 'image/webp', data: 'anthro123' } },
          { inlineData: { mimeType: 'image/gif', data: 'inline123' } },
          { inlineData: { mimeType: 'image/png', data: 'snake123' } },
          { type: 'text', text: '{"unexpected":"value"}' },
          { type: 'text', text: 'null' },
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { inlineData: { mimeType: 'image/png', data: 'YWJjMTIz' } },
        ],
      },
    ]);
  });

  it('should use Responses image parts for Responses grading providers', async () => {
    const provider = createMockProvider({
      id: 'openai:responses:gpt-5.4',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Grade this output: Generated image' },
          {
            type: 'input_text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'input_image', image_url: 'data:image/png;base64,YWJjMTIz' },
        ],
      },
    ]);
  });

  it.each([
    ['azure:my-deployment', 'AzureResponsesProvider'],
    ['bedrock:openai.gpt-5.5', 'BedrockOpenAiResponsesProvider'],
    ['openai:gpt-5.5', 'OpenAiResponsesProvider'],
  ])(
    'should use Responses image parts for %s when provider class is %s',
    async (id, providerClassName) => {
      const provider = createMockProvider({
        id,
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
        },
      });
      Object.defineProperty(provider, 'constructor', {
        value: { name: providerClassName },
      });

      await matchesLlmRubric(
        'Does the image match?',
        'Generated image',
        {
          rubricPrompt: 'Grade this output: {{ output }}',
          provider,
        },
        {},
        undefined,
        createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
      );

      const prompt = provider.callApi.mock.calls[0][0] as string;
      expect(JSON.parse(prompt)[0].content).toContainEqual({
        type: 'input_image',
        image_url: 'data:image/png;base64,YWJjMTIz',
      });
    },
  );

  it('should not use Responses image parts for Bedrock completion providers', async () => {
    const provider = createMockProvider({
      id: 'bedrock:completion:openai.gpt-oss-120b-1:0',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });
    Object.defineProperty(provider, 'constructor', {
      value: { name: 'AwsBedrockCompletionProvider' },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content).toContainEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,YWJjMTIz' },
    });
  });

  it('should convert existing chat content parts when using Responses grading providers', async () => {
    const provider = createMockProvider({
      id: 'openai:responses:gpt-5.4',
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: JSON.stringify([
          { role: 'system', content: 'Return JSON.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Grade this output: {{ output }}' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,existing' } },
            ],
          },
        ]),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Grade this output: Generated image' },
          { type: 'input_image', image_url: 'data:image/png;base64,existing' },
          {
            type: 'input_text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'input_image', image_url: 'data:image/png;base64,YWJjMTIz' },
        ],
      },
    ]);
  });

  it('should append a user message when a JSON chat rubric has no user message', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: JSON.stringify([{ role: 'system', content: 'Return JSON.' }]),
        provider,
      },
      {},
      undefined,
      createImageRubricContext('data:image/png;base64,YWJjMTIz', 'image/png'),
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual([
      { role: 'system', content: 'Return JSON.' },
      {
        role: 'user',
        content: [
          {
            type: 'text',
            text: 'The evaluated output includes the attached image(s). Treat the attached image(s) as primary evidence in <Output>. Inspect the visual content directly, and do not infer visual traits, demographics, safety issues, or rubric failures from the user prompt or from any base64/data URI text.',
          },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,YWJjMTIz' } },
        ],
      },
    ]);
  });

  it('should leave the grading prompt unchanged when image outputs cannot be materialized', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'text only ok' }),
      },
    });

    const result = await matchesLlmRubric(
      'Does the output match?',
      'Generated output',
      {
        rubricPrompt: 'Grade this output: {{ output }}',
        provider,
      },
      {},
      undefined,
      {
        providerResponse: {
          output: 'Generated output',
          images: [{}],
        },
      },
    );

    expect(provider.callApi).toHaveBeenCalledWith(
      'Grade this output: Generated output',
      expect.any(Object),
    );
    expect(result.metadata).toEqual({
      renderedGradingPrompt: 'Grade this output: Generated output',
    });
  });

  it('should reject remote image URLs before grading', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await expect(
      matchesLlmRubric(
        'Does the image match?',
        'Generated image',
        {
          rubricPrompt: 'Grade this output',
          provider,
        },
        {},
        undefined,
        {
          providerResponse: {
            output: 'Generated image',
            images: [{ data: 'https://example.com/image.png', mimeType: 'image/png' }],
          },
        },
      ),
    ).rejects.toThrow(
      'Remote image URLs are not supported for multimodal grading. Provide local image output as a data URI or raw base64 string instead.',
    );
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should resolve blob-backed image outputs and attach them to the grader', async () => {
    const hash = 'a'.repeat(64);
    mockBlobResolver.mockResolvedValue({ data: Buffer.from('hello'), mimeType: 'image/png' });
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    const result = await matchesLlmRubric(
      'Does the image match?',
      // The evaluator externalizes the output to a blob URI for large images.
      `promptfoo://blob/${hash}`,
      { rubricPrompt: 'Grade this output: {{ output }}', provider },
      {},
      undefined,
      {
        providerResponse: {
          output: `promptfoo://blob/${hash}`,
          images: [
            {
              mimeType: 'image/png',
              blobRef: {
                uri: `promptfoo://blob/${hash}`,
                hash,
                mimeType: 'image/png',
                sizeBytes: 5,
                provider: 'filesystem',
              },
            },
          ],
        },
        resolveImageBlob: mockBlobResolver,
      },
    );

    expect(mockBlobResolver).toHaveBeenCalledWith(hash);
    const prompt = provider.callApi.mock.calls[0][0] as string;
    const content = JSON.parse(prompt)[0].content;
    // The resolved blob is attached as an image part...
    expect(content.at(-1)).toEqual({
      type: 'image_url',
      image_url: { url: `data:image/png;base64,${Buffer.from('hello').toString('base64')}` },
    });
    // ...and the blob-URI text output is replaced with the placeholder.
    expect(content[0]).toEqual({
      type: 'text',
      text: 'Grade this output: [Image output attached. Inspect the attached image directly for visual grading.]',
    });
    expect(result.metadata?.renderedGradingPromptImages).toBe(1);
  });

  it('should fail clearly when a blob-backed image output cannot be resolved', async () => {
    const hash = 'b'.repeat(64);
    mockBlobResolver.mockRejectedValue(new Error('blob not found'));
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await expect(
      matchesLlmRubric(
        'Does the image match?',
        'Generated image',
        { rubricPrompt: 'Grade this output', provider },
        {},
        undefined,
        {
          providerResponse: {
            output: 'Generated image',
            images: [
              {
                blobRef: {
                  uri: `promptfoo://blob/${hash}`,
                  hash,
                  mimeType: 'image/png',
                  sizeBytes: 11,
                  provider: 'filesystem',
                },
              },
            ],
          },
          resolveImageBlob: mockBlobResolver,
        },
      ),
    ).rejects.toThrow('Failed to load blob-backed image output for multimodal grading');
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  const blobRefFor = (hash: string, sizeBytes: number) => ({
    uri: `promptfoo://blob/${hash}`,
    hash,
    mimeType: 'image/png',
    sizeBytes,
    provider: 'filesystem',
  });

  it('should reject too many blob-backed images before reading any blob', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_MAX_IMAGES: '1' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [
                { blobRef: blobRefFor('a'.repeat(64), 5) },
                { blobRef: blobRefFor('b'.repeat(64), 5) },
              ],
            },
            resolveImageBlob: mockBlobResolver,
          },
        ),
      ).rejects.toThrow('Too many images for multimodal grading: received 2, maximum is 1.');
    } finally {
      restoreEnv();
    }
    expect(mockBlobResolver).not.toHaveBeenCalled();
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should reject a blob image whose declared sizeBytes exceeds the limit before reading it', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_IMAGE_MAX_BYTES: '10' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [{ blobRef: blobRefFor('c'.repeat(64), 30) }],
            },
            resolveImageBlob: mockBlobResolver,
          },
        ),
      ).rejects.toThrow(
        'Image output exceeds multimodal grading size limit: 30 bytes, maximum is 10.',
      );
    } finally {
      restoreEnv();
    }
    expect(mockBlobResolver).not.toHaveBeenCalled();
  });

  it('should reject a blob whose actual read size exceeds the limit even if sizeBytes under-reports', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_IMAGE_MAX_BYTES: '10' });
    mockBlobResolver.mockResolvedValue({ data: Buffer.alloc(30), mimeType: 'image/png' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    const hash = 'd'.repeat(64);
    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [{ blobRef: blobRefFor(hash, 1) }],
            },
            resolveImageBlob: mockBlobResolver,
          },
        ),
      ).rejects.toThrow(
        'Image output exceeds multimodal grading size limit: 30 bytes, maximum is 10.',
      );
    } finally {
      restoreEnv();
    }
    expect(mockBlobResolver).toHaveBeenCalledWith(hash);
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should include inline bytes in the cumulative limit before encoding a blob', async () => {
    const restoreEnv = mockProcessEnv({
      PROMPTFOO_GRADING_IMAGE_MAX_BYTES: '10',
      PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_BYTES: '9',
    });
    const blob = Buffer.alloc(5);
    const toStringSpy = vi.spyOn(blob, 'toString');
    mockBlobResolver.mockResolvedValue({ data: blob, mimeType: 'image/png' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    const hash = 'e'.repeat(64);

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [
                { data: Buffer.alloc(5).toString('base64'), mimeType: 'image/png' },
                { blobRef: blobRefFor(hash, 1) },
              ],
            },
            resolveImageBlob: mockBlobResolver,
          },
        ),
      ).rejects.toThrow(
        'Image outputs exceed multimodal grading total size limit: 10 bytes, maximum is 9.',
      );
      expect(toStringSpy).not.toHaveBeenCalledWith('base64');
    } finally {
      restoreEnv();
      toStringSpy.mockRestore();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should enforce cumulative raw characters before encoding a blob', async () => {
    const restoreEnv = mockProcessEnv({
      PROMPTFOO_GRADING_IMAGE_MAX_RAW_CHARS: '30',
      PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS: '38',
    });
    const blob = Buffer.alloc(3);
    const toStringSpy = vi.spyOn(blob, 'toString');
    mockBlobResolver.mockResolvedValue({ data: blob, mimeType: 'image/png' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    const hash = 'f'.repeat(64);

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [{ data: 'AAAA', mimeType: 'image/png' }, { blobRef: blobRefFor(hash, 3) }],
            },
            resolveImageBlob: mockBlobResolver,
          },
        ),
      ).rejects.toThrow(
        'Image outputs raw data exceeds multimodal grading total size limit: 39 characters, maximum is 38.',
      );
      expect(toStringSpy).not.toHaveBeenCalledWith('base64');
    } finally {
      restoreEnv();
      toStringSpy.mockRestore();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should count mimeType length in the raw-char cap for raw base64 image outputs', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_IMAGE_MAX_RAW_CHARS: '20' });
    const provider = createMockProvider({
      response: { output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }) },
    });
    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          { rubricPrompt: 'Grade this output', provider },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              // Tiny base64 payload, huge mimeType: only caught once mimeType counts toward the cap.
              images: [{ data: 'abc', mimeType: `image/${'x'.repeat(30)}` }],
            },
          },
        ),
      ).rejects.toThrow('Image output raw data exceeds multimodal grading size limit');
    } finally {
      restoreEnv();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should replace a raw base64url output that matches an attached image with the placeholder', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    const result = await matchesLlmRubric(
      'Does the image match?',
      'q-_z',
      { rubricPrompt: 'Grade this output: {{ output }}', provider },
      {},
      undefined,
      {
        providerResponse: {
          output: 'q-_z',
          images: [{ data: 'q-_z', mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    const content = JSON.parse(prompt)[0].content;
    expect(content[0]).toEqual({
      type: 'text',
      text: 'Grade this output: [Image output attached. Inspect the attached image directly for visual grading.]',
    });
    expect(result.metadata?.renderedGradingPromptImages).toBe(1);
  });

  it('should normalize whitespace-padded base64 image output before grading', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await matchesLlmRubric(
      'Does the image match?',
      'Generated image',
      {
        rubricPrompt: 'Grade this output',
        provider,
      },
      {},
      undefined,
      {
        providerResponse: {
          output: 'Generated image',
          images: [{ data: 'data:image/png;base64, a b c 1 2 3 ', mimeType: 'image/png' }],
        },
      },
    );

    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)[0].content).toContainEqual({
      type: 'image_url',
      image_url: { url: 'data:image/png;base64,abc123==' },
    });
  });

  it('should reject whitespace-only image output data before grading', async () => {
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    await expect(
      matchesLlmRubric(
        'Does the image match?',
        'Generated image',
        {
          rubricPrompt: 'Grade this output',
          provider,
        },
        {},
        undefined,
        {
          providerResponse: {
            output: 'Generated image',
            images: [{ data: '   ', mimeType: 'image/png' }],
          },
        },
      ),
    ).rejects.toThrow('Image output data must contain non-empty base64 image data.');
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should reject raw image data that exceeds the raw character cap before grading', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_IMAGE_MAX_RAW_CHARS: '20' });
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          {
            rubricPrompt: 'Grade this output',
            provider,
          },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [{ data: `YWJjMTIz${' '.repeat(20)}`, mimeType: 'image/png' }],
            },
          },
        ),
      ).rejects.toThrow('Image output raw data exceeds multimodal grading size limit');
    } finally {
      restoreEnv();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should reject too many image outputs before grading', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_MAX_IMAGES: '1' });
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          {
            rubricPrompt: 'Grade this output',
            provider,
          },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [
                { data: 'YWJjMTIz', mimeType: 'image/png' },
                { data: 'def456', mimeType: 'image/png' },
              ],
            },
          },
        ),
      ).rejects.toThrow('Too many images for multimodal grading: received 2, maximum is 1.');
    } finally {
      restoreEnv();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should reject oversized inline image outputs before grading', async () => {
    const restoreEnv = mockProcessEnv({ PROMPTFOO_GRADING_IMAGE_MAX_BYTES: '4' });
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          {
            rubricPrompt: 'Grade this output',
            provider,
          },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [{ data: Buffer.alloc(5).toString('base64'), mimeType: 'image/png' }],
            },
          },
        ),
      ).rejects.toThrow(
        'Image output exceeds multimodal grading size limit: 5 bytes, maximum is 4.',
      );
    } finally {
      restoreEnv();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should reject inline image outputs that exceed the total size limit before grading', async () => {
    const restoreEnv = mockProcessEnv({
      PROMPTFOO_GRADING_IMAGE_MAX_BYTES: '10',
      PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_BYTES: '9',
    });
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'image ok' }),
      },
    });

    try {
      await expect(
        matchesLlmRubric(
          'Does the image match?',
          'Generated image',
          {
            rubricPrompt: 'Grade this output',
            provider,
          },
          {},
          undefined,
          {
            providerResponse: {
              output: 'Generated image',
              images: [
                { data: Buffer.alloc(5).toString('base64'), mimeType: 'image/png' },
                { data: Buffer.alloc(5).toString('base64'), mimeType: 'image/png' },
              ],
            },
          },
        ),
      ).rejects.toThrow(
        'Image outputs exceed multimodal grading total size limit: 10 bytes, maximum is 9.',
      );
    } finally {
      restoreEnv();
    }
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it('should render rubric when provided as an object', async () => {
    const rubric = { prompt: 'Describe the image' };
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grade: {{ rubric }}',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'ok' }),
          tokenUsage: { total: 1, prompt: 1, completion: 1 },
        },
      }),
    };

    await matchesLlmRubric(rubric, output, options);

    expect(options.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining(JSON.stringify(rubric)),
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: expect.stringContaining(JSON.stringify(rubric)),
        }),
        vars: expect.objectContaining({
          output: 'Sample output',
          rubric: rubric,
        }),
      }),
    );
  });

  it('should fail when output is neither string nor object', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 42, // Numeric output
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason:
        'llm-rubric produced malformed response - output must be string or object. Output: 42',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
        numRequests: 0,
      },
    });
  });

  it('should fail when output is null', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider(createNullOutputResponse()),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'No output',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
        numRequests: 0,
      },
    });
  });

  it('preserves trusted cache provenance when a cached grading response has no output', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: null,
          cached: true,
          tokenUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      }),
    });

    expect(result).toMatchObject({
      pass: false,
      reason: 'No output',
      metadata: { graderError: true, cachedResponse: true },
      tokensUsed: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
    });
  });

  it('counts a fresh failed grading request even when its provider reports no usage', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({ response: { output: null } }),
    });

    expect(result).toMatchObject({
      pass: false,
      reason: 'No output',
      metadata: { graderError: true },
      tokensUsed: { total: 0, numRequests: 1 },
    });
  });

  it('should fail when output is an array', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: [{ pass: false, score: 0, reason: 'bad' }],
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason:
        'llm-rubric produced malformed response - output must be string or object. Output: [{"pass":false,"score":0,"reason":"bad"}]',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
        numRequests: 0,
      },
    });
  });

  it('should handle string output with invalid JSON format', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: '{ "pass": true, "reason": "Invalid JSON missing closing brace',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: expect.stringContaining('Could not extract JSON from llm-rubric response'),
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
        numRequests: 0,
      },
    });
  });

  it('preserves cache provenance when a cached grading response contains malformed JSON', async () => {
    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 'This cached response does not contain JSON',
          cached: true,
          tokenUsage: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
        },
      }),
    });

    expect(result).toMatchObject({
      pass: false,
      metadata: { graderError: true, cachedResponse: true },
      tokensUsed: { total: 37, prompt: 23, completion: 14, numRequests: 1 },
    });
  });

  it('should fail when string output contains no JSON objects', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 'This is a valid text response but contains no JSON objects',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'Could not extract JSON from llm-rubric response',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
        numRequests: 0,
      },
    });
  });

  it('should fail when string output contains only empty JSON array', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 'Here is the result: []',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'Could not extract JSON from llm-rubric response',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        numRequests: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it('should fail when string contains only null', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 'Result: null',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    // Since extractJsonObjects only looks for objects starting with {, this returns no objects
    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'Could not extract JSON from llm-rubric response',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        numRequests: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it('should fail when string contains only a JSON string primitive', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: '"just a string"',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'Could not extract JSON from llm-rubric response',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        numRequests: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it('should fail when string contains only a number', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          output: 'Result: 123',
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual({
      pass: false,
      score: 0,
      reason: 'Could not extract JSON from llm-rubric response',
      metadata: { graderError: true },
      tokensUsed: {
        total: 10,
        prompt: 5,
        completion: 5,
        cached: 0,
        numRequests: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it('should fail when the grading provider returns a failing result', async () => {
    const expected = 'Expected output';
    const output = 'Different output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    };

    vi.spyOn(Grader, 'callApi').mockResolvedValueOnce({
      output: JSON.stringify({ pass: false, reason: 'Grading failed' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual(
      expect.objectContaining({
        pass: false,
        reason: 'Grading failed',
        score: 0,
        tokensUsed: {
          total: expect.any(Number),
          prompt: expect.any(Number),
          completion: expect.any(Number),
          cached: expect.any(Number),
          completionDetails: expect.any(Object),
          numRequests: 0,
        },
      }),
    );
  });

  it('should throw error when throwOnError is true and provider returns an error', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({
        response: {
          error: 'Provider error',
          output: null,
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    // With throwOnError: true - should throw
    await expect(
      matchesLlmRubric(rubric, llmOutput, grading, {}, undefined, { throwOnError: true }),
    ).rejects.toThrow('Provider error');
  });

  it('should throw error when throwOnError is true and provider returns no result', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider(createNullOutputResponse()),
    };

    // With throwOnError: true - should throw
    await expect(
      matchesLlmRubric(rubric, llmOutput, grading, {}, undefined, { throwOnError: true }),
    ).rejects.toThrow('No output');
  });

  it('should use the overridden llm rubric grading config', async () => {
    const expected = 'Expected output';
    const output = 'Sample output';
    const options: GradingConfig = {
      rubricPrompt: 'Grading prompt',
      provider: {
        id: 'openai:gpt-4o-mini',
        config: {
          apiKey: 'YWJjMTIz',
          temperature: 3.1415926,
        },
      },
    };

    const mockCallApi = vi.spyOn(OpenAiChatCompletionProvider.prototype, 'callApi');
    mockCallApi.mockImplementation(function (this: OpenAiChatCompletionProvider) {
      expect(this.config.temperature).toBe(3.1415926);
      expect(this.getApiKey()).toBe('YWJjMTIz');
      return Promise.resolve({
        output: JSON.stringify({ pass: true, reason: 'Grading passed' }),
        tokenUsage: { total: 10, prompt: 5, completion: 5 },
      });
    });

    await expect(matchesLlmRubric(expected, output, options)).resolves.toEqual(
      expect.objectContaining({
        reason: 'Grading passed',
        pass: true,
        score: 1,
        tokensUsed: {
          total: expect.any(Number),
          prompt: expect.any(Number),
          completion: expect.any(Number),
          cached: expect.any(Number),
          completionDetails: expect.any(Object),
          numRequests: 0,
        },
      }),
    );
    expect(mockCallApi).toHaveBeenCalledWith(
      'Grading prompt',
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: 'Grading prompt',
        }),
        vars: expect.objectContaining({
          output: 'Sample output',
          rubric: 'Expected output',
        }),
      }),
    );

    mockCallApi.mockRestore();
  });

  it('should use provided score threshold if llm does not return pass', async () => {
    const rubricPrompt = 'Rubric prompt';
    const llmOutput = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.5,
    };

    const lowScoreResponse = { score: 0.25, reason: 'Low score' };
    const lowScoreProvider = createMockProvider({
      response: createProviderResponse({ output: JSON.stringify(lowScoreResponse) }),
    });

    await expect(
      matchesLlmRubric(
        rubricPrompt,
        llmOutput,
        { rubricPrompt, provider: lowScoreProvider },
        {},
        assertion,
      ),
    ).resolves.toEqual(expect.objectContaining({ assertion, pass: false, ...lowScoreResponse }));

    const highScoreResponse = { score: 0.75, reason: 'High score' };
    const highScoreProvider = createMockProvider({
      response: createProviderResponse({ output: JSON.stringify(highScoreResponse) }),
    });
    await expect(
      matchesLlmRubric(
        rubricPrompt,
        llmOutput,
        { rubricPrompt, provider: highScoreProvider },
        {},
        assertion,
      ),
    ).resolves.toEqual(expect.objectContaining({ assertion, pass: true, ...highScoreResponse }));
  });

  it('should ignore the score threshold if llm returns pass', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.1,
    };

    const lowScoreResult = { score: 0.25, reason: 'Low score but pass', pass: true };
    const lowScoreOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(lowScoreResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, lowScoreOptions, {}, assertion),
    ).resolves.toEqual(expect.objectContaining({ assertion, ...lowScoreResult }));
  });

  it('should respect both threshold and explicit pass/fail when both are present', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.8,
    };

    // Case 1: Pass is true but score is below threshold
    const failingResult = { score: 0.7, reason: 'Score below threshold', pass: true };
    const failingOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(failingResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, failingOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 0.7,
        pass: false,
        reason: 'Score below threshold',
      }),
    );

    // Case 2: Pass is false but score is above threshold
    const passingResult = {
      score: 0.9,
      reason: 'Score above threshold but explicit fail',
      pass: false,
    };
    const passingOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(passingResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, passingOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 0.9,
        pass: false,
        reason: 'Score above threshold but explicit fail',
      }),
    );
  });

  it('should handle edge cases around threshold value', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.8,
    };

    // Exactly at threshold should pass
    const exactThresholdResult = { score: 0.8, reason: 'Exactly at threshold' };
    const exactOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(exactThresholdResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, exactOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 0.8,
        pass: true,
        reason: 'Exactly at threshold',
      }),
    );

    // Just below threshold should fail
    const justBelowResult = { score: 0.799, reason: 'Just below threshold' };
    const belowOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(justBelowResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, belowOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 0.799,
        pass: false,
        reason: 'Just below threshold',
      }),
    );
  });

  it('should handle missing or invalid scores when threshold is present', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.8,
    };

    // Missing score should default to pass value
    const missingScoreResult = { pass: true, reason: 'No score provided' };
    const missingScoreOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(missingScoreResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, missingScoreOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 1.0,
        pass: true,
        reason: 'No score provided',
      }),
    );

    // Invalid score type should be handled gracefully
    const invalidScoreResult = { score: 'high', reason: 'Invalid score type', pass: true };
    const invalidScoreOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(invalidScoreResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, invalidScoreOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 1.0,
        pass: true,
        reason: 'Invalid score type',
      }),
    );
  });

  it('should handle string scores', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.8,
    };

    const stringScoreResult = { score: '0.9', reason: 'String score' };
    const stringScoreOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(stringScoreResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, stringScoreOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        score: 0.9,
        pass: true,
        reason: 'String score',
      }),
    );
  });

  it('should handle string pass values', async () => {
    const rubricPrompt = 'Rubric prompt';
    const output = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0.8,
    };

    const stringPassResult = { reason: 'String pass', pass: 'true' };
    const stringPassOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(stringPassResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, stringPassOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        pass: true,
        reason: 'String pass',
      }),
    );

    const stringFailResult = { reason: 'String fail', pass: 'false' };
    const stringFailOptions: GradingConfig = {
      rubricPrompt,
      provider: createMockProvider({
        response: {
          output: JSON.stringify(stringFailResult),
        },
      }),
    };

    await expect(
      matchesLlmRubric(rubricPrompt, output, stringFailOptions, {}, assertion),
    ).resolves.toEqual(
      expect.objectContaining({
        assertion,
        pass: false,
        reason: 'String fail',
      }),
    );
  });

  it('should load rubric prompt from external file when specified', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: `file://${mockFilePath}`,
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    expect(mockExistsSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'external', 'rubric.txt')),
    );
    expect(mockReadFileSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'external', 'rubric.txt')),
      'utf8',
    );
    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining(mockFileContent),
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: expect.stringContaining(mockFileContent),
        }),
        vars: expect.objectContaining({
          output: 'Test output',
          rubric: 'Test rubric',
        }),
      }),
    );
    expect(result).toEqual(
      expect.objectContaining({
        pass: true,
        score: 1,
        reason: 'Test passed',
        tokensUsed: {
          total: 10,
          prompt: 5,
          completion: 5,
          cached: 0,
          completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
          numRequests: 0,
        },
      }),
    );
  });

  it('should load rubric prompt from JSON file with Nunjucks templates', async () => {
    // This test verifies the fix for issue #2961:
    // JSON files with Nunjucks templates should be loaded as raw text first,
    // allowing template rendering before JSON parsing.
    const mockJsonFilePath = path.join('path', 'to', 'rubric.json');
    const mockJsonContent = `[
  {%- set system_prompt -%}
  Evaluate the response
  {%- endset -%}
  { "role": "system", "content": {{ system_prompt | dump }} },
  { "role": "user", "content": "Output: {{ output }}" }
]`;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(mockJsonContent);

    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: `file://${mockJsonFilePath}`,
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    expect(mockExistsSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'rubric.json')),
    );
    expect(mockReadFileSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'rubric.json')),
      'utf8',
    );
    // Verify the template was rendered - the Nunjucks set block should be processed
    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Evaluate the response'),
      expect.anything(),
    );
    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Test output'),
      expect.anything(),
    );
    expect(result).toEqual(
      expect.objectContaining({
        pass: true,
        score: 1,
        reason: 'Test passed',
        tokensUsed: {
          total: 10,
          prompt: 5,
          completion: 5,
          cached: 0,
          completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
          numRequests: 0,
        },
      }),
    );
  });

  it('should load rubric prompt from YAML file with Nunjucks templates', async () => {
    const mockYamlFilePath = path.join('path', 'to', 'rubric.yaml');
    const mockYamlContent = `{%- set system_prompt -%}
Evaluate the response
{%- endset -%}
- role: system
  content: {{ system_prompt }}
- role: user
  content: "Output: {{ output }}"`;
    mockExistsSync.mockReturnValue(true);
    mockReadFileSync.mockReturnValue(mockYamlContent);

    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: `file://${mockYamlFilePath}`,
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    expect(mockExistsSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'rubric.yaml')),
    );
    expect(mockReadFileSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'rubric.yaml')),
      'utf8',
    );
    // Verify the template was rendered
    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Evaluate the response'),
      expect.anything(),
    );
    expect(result).toEqual(
      expect.objectContaining({
        pass: true,
        score: 1,
        reason: 'Test passed',
        tokensUsed: {
          total: 10,
          prompt: 5,
          completion: 5,
          cached: 0,
          completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
          numRequests: 0,
        },
      }),
    );
  });

  it('should load rubric prompt from js file when specified', async () => {
    const filePath = path.join('path', 'to', 'external', 'file.js');
    const mockImportModule = vi.mocked(importModule);
    const mockFunction = vi.fn(() => 'Do this: {{ rubric }}');
    mockImportModule.mockResolvedValue(mockFunction);

    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: `file://${filePath}`,
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
        },
      }),
    };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    await expect(loadFromJavaScriptFile(filePath, undefined, [])).resolves.toBe(
      'Do this: {{ rubric }}',
    );

    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Do this: Test rubric'),
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: expect.stringContaining('Do this: Test rubric'),
        }),
        vars: expect.objectContaining({
          output: 'Test output',
          rubric: 'Test rubric',
        }),
      }),
    );
    expect(mockImportModule).toHaveBeenCalledWith(filePath, undefined);

    expect(result).toEqual(
      expect.objectContaining({ pass: true, score: 1, reason: 'Test passed' }),
    );
  });

  it('should throw an error when the external file is not found', async () => {
    mockExistsSync.mockReturnValue(false);

    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: `file://${mockFilePath}`,
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    await expect(matchesLlmRubric(rubric, llmOutput, grading)).rejects.toThrow(
      'File does not exist',
    );

    expect(mockExistsSync).toHaveBeenCalledWith(
      expect.stringContaining(path.join('path', 'to', 'external', 'rubric.txt')),
    );
    expect(mockReadFileSync).not.toHaveBeenCalled();
    expect(grading.provider.callApi).not.toHaveBeenCalled();
  });

  it('should not call remote when rubric prompt is overridden, even if redteam is enabled', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      rubricPrompt: 'Custom prompt',
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Test passed' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    // Give it a redteam config
    cliState.config = { redteam: {} };

    await matchesLlmRubric(rubric, llmOutput, grading);

    const { doRemoteGrading } = remoteGrading;
    expect(doRemoteGrading).not.toHaveBeenCalled();

    expect(grading.provider.callApi).toHaveBeenCalledWith(
      expect.stringContaining('Custom prompt'),
      expect.objectContaining({
        prompt: expect.objectContaining({
          label: 'llm-rubric',
          raw: expect.stringContaining('Custom prompt'),
        }),
        vars: expect.objectContaining({
          output: 'Test output',
          rubric: 'Test rubric',
        }),
      }),
    );
  });

  it('should not call remote when a grading provider is configured, even if redteam is enabled', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Local provider used' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    (cliState as any).config = { redteam: {} };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    expect(remoteGrading.doRemoteGrading).not.toHaveBeenCalled();
    expect(grading.provider.callApi).toHaveBeenCalled();
    expect(result.reason).toBe('Local provider used');
  });

  it('should call remote when a caller prefers remote despite an injected default provider', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      provider: createMockProvider({
        id: 'implicit-default-provider',
        response: createProviderResponse({
          output: JSON.stringify({ pass: true, score: 1, reason: 'Local provider used' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        }),
      }),
    };

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(createPassingGrade());
    (cliState as any).config = { redteam: {} };

    const result = await matchesLlmRubric(rubric, llmOutput, grading, undefined, undefined, {
      preferRemote: true,
    });

    expect(remoteGrading.doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: llmOutput,
      vars: {},
    });
    expect(grading.provider.callApi).not.toHaveBeenCalled();
    expect(result.reason).toBe('Remote grading passed');
  });

  it('should include Cloud target context in remote grading requests', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    (cliState as any).config = {
      providers: ['promptfoo://provider/cloud-target-123'],
      redteam: {},
    };

    await matchesLlmRubric(rubric, llmOutput, {});

    expect(remoteGrading.doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: llmOutput,
      vars: {},
      targetId: 'cloud-target-123',
    });
  });

  it('should prefer filtered providers when building remote grading context', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    cliState.config = {
      providers: ['promptfoo://provider/excluded-target'],
      redteam: {},
    };
    cliState.selectedProviderConfigs = ['promptfoo://provider/selected-target'];

    await matchesLlmRubric(rubric, llmOutput, {});

    expect(remoteGrading.doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: llmOutput,
      vars: {},
      targetId: 'selected-target',
    });
  });

  it('should call remote with image outputs when multimodal grading is remote-eligible', async () => {
    const rubric = 'Does the image match?';
    const llmOutput = 'Generated image';
    const grading = {};
    const vars = { expectedColor: 'blue' };

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(
      createPassingGrade('Remote multimodal grading passed'),
    );
    (cliState as any).config = { redteam: {} };

    const result = await matchesLlmRubric(rubric, llmOutput, grading, vars, undefined, {
      providerResponse: {
        output: llmOutput,
        images: [{ data: 'YWJjMTIz', mimeType: 'image/webp' }],
      },
    });

    expect(remoteGrading.doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: llmOutput,
      vars,
      images: [{ data: 'data:image/webp;base64,YWJjMTIz', mimeType: 'image/webp' }],
    });
    expect(DefaultGradingProvider.callApi).not.toHaveBeenCalled();
    expect(result.reason).toBe('Remote multimodal grading passed');
  });

  it('should replace image data URI text output for remote multimodal grading', async () => {
    const rubric = 'Does the image match?';
    const llmOutput = 'data:image/webp;base64,YWJjMTIz';
    const grading = {};

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(
      createPassingGrade('Remote multimodal grading passed'),
    );
    (cliState as any).config = { redteam: {} };

    await matchesLlmRubric(rubric, llmOutput, grading, {}, undefined, {
      providerResponse: {
        output: llmOutput,
        images: [{ data: llmOutput, mimeType: 'image/webp' }],
      },
    });

    expect(remoteGrading.doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: '[Image output attached. Inspect the attached image directly for visual grading.]',
      vars: {},
      images: [{ data: 'data:image/webp;base64,YWJjMTIz', mimeType: 'image/webp' }],
    });
  });

  it('should use local multimodal grading when a local grading provider is configured', async () => {
    const rubric = 'Does the image match?';
    const llmOutput = 'Generated image';
    const provider = createMockProvider({
      response: {
        output: JSON.stringify({ pass: true, score: 1, reason: 'Local multimodal grading passed' }),
      },
    });
    const grading = {
      provider,
    };

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);
    (cliState as any).config = { redteam: {} };

    const result = await matchesLlmRubric(rubric, llmOutput, grading, {}, undefined, {
      providerResponse: {
        output: llmOutput,
        images: [{ data: 'data:image/png;base64,YWJjMTIz', mimeType: 'image/png' }],
      },
    });

    expect(remoteGrading.doRemoteGrading).not.toHaveBeenCalled();
    expect(provider.callApi).toHaveBeenCalled();
    const prompt = provider.callApi.mock.calls[0][0] as string;
    expect(JSON.parse(prompt)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          role: 'user',
          content: expect.arrayContaining([
            {
              type: 'image_url',
              image_url: { url: 'data:image/png;base64,YWJjMTIz' },
            },
          ]),
        }),
      ]),
    );
    expect(result.reason).toBe('Local multimodal grading passed');
  });

  it('should call remote when redteam is enabled and rubric prompt is not overridden and no provider is configured', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    // No provider configured - this is the key change
    const grading = {};

    // Clear and set up specific mock behavior for this test
    vi.mocked(remoteGrading.doRemoteGrading).mockClear();
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(createPassingGrade());

    // Import and set up shouldGenerateRemote mock properly
    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);

    // Give it a redteam config
    (cliState as any).config = { redteam: {} };

    await matchesLlmRubric(rubric, llmOutput, grading);

    const { doRemoteGrading } = remoteGrading;
    expect(doRemoteGrading).toHaveBeenCalledWith({
      task: 'llm-rubric',
      rubric,
      output: llmOutput,
      vars: {},
    });
    expect(remoteGeneration.shouldGenerateRemote).toHaveBeenCalledWith({
      canUseCodexDefaultProvider: true,
    });
  });

  it('should tag remote-grading transport failures with metadata.graderError', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {};

    vi.mocked(remoteGrading.doRemoteGrading).mockClear();
    vi.mocked(remoteGrading.doRemoteGrading).mockRejectedValue(new Error('network down'));

    const remoteGeneration = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration.shouldGenerateRemote).mockReturnValue(true);

    (cliState as any).config = { redteam: {} };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
    expect(result.reason).toContain('Could not perform remote grading');
    expect(result.metadata?.graderError).toBe(true);
  });

  it('should use local provider when redteam.provider is configured even if remote generation is available', async () => {
    const rubric = 'Test rubric';
    const llmOutput = 'Test output';
    const grading = {
      provider: createMockProvider({
        response: {
          output: JSON.stringify({ pass: true, score: 1, reason: 'Local provider used' }),
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        },
      }),
    };

    // Clear and set up specific mock behavior for this test
    vi.mocked(remoteGrading.doRemoteGrading).mockClear();
    vi.mocked(remoteGrading.doRemoteGrading).mockResolvedValue(createPassingGrade());

    // Import and set up shouldGenerateRemote mock properly
    const remoteGeneration2 = await import('../../src/redteam/remoteGeneration');
    vi.mocked(remoteGeneration2.shouldGenerateRemote).mockReturnValue(true);

    // Give it a redteam config WITH a provider configured
    (cliState as any).config = { redteam: { provider: 'ollama:llama3.2' } };

    const result = await matchesLlmRubric(rubric, llmOutput, grading);

    // Remote grading should NOT be called when redteam.provider is configured
    const { doRemoteGrading } = remoteGrading;
    expect(doRemoteGrading).not.toHaveBeenCalled();

    // Local provider should be used instead
    expect(grading.provider.callApi).toHaveBeenCalled();
    expect(result.reason).toBe('Local provider used');
  });
});

describe('tryParse and renderLlmRubricPrompt', () => {
  it('should parse valid JSON', () => {
    const input = '{"key": "value"}';
    expect(tryParse(input)).toEqual({ key: 'value' });
  });

  it('should return original string for invalid JSON', () => {
    const input = 'not json';
    expect(tryParse(input)).toBe('not json');
  });

  it('should handle empty string', () => {
    const input = '';
    expect(tryParse(input)).toBe('');
  });

  it('should handle null and undefined', () => {
    expect(tryParse(null as unknown as string)).toBeNull();
    expect(tryParse(undefined as unknown as string)).toBeUndefined();
  });

  it('should render strings inside JSON objects', async () => {
    const template = '{"role": "user", "content": "Hello {{name}}"}';
    const result = await renderLlmRubricPrompt(template, { name: 'World' });
    const parsed = JSON.parse(result);
    expect(parsed).toEqual({ role: 'user', content: 'Hello World' });
  });

  it('should preserve JSON structure while rendering only strings', async () => {
    const template = '{"nested": {"text": "{{var}}", "number": 42}}';
    const result = await renderLlmRubricPrompt(template, { var: 'test' });
    const parsed = JSON.parse(result);
    expect(parsed).toEqual({ nested: { text: 'test', number: 42 } });
  });

  it('should handle non-JSON templates with legacy rendering', async () => {
    const template = 'Hello {{name}}';
    const result = await renderLlmRubricPrompt(template, { name: 'World' });
    expect(result).toBe('Hello World');
  });

  it('should handle complex objects in context', async () => {
    const template = '{"text": "{{object}}"}';
    const complexObject = { foo: 'bar', baz: [1, 2, 3] };
    const result = await renderLlmRubricPrompt(template, { object: complexObject });
    const parsed = JSON.parse(result);
    expect(typeof parsed.text).toBe('string');
    // With our fix, this should now be stringified JSON instead of [object Object]
    expect(parsed.text).toBe(JSON.stringify(complexObject));
  });

  it('should properly stringify objects', async () => {
    const template = 'Source Text:\n{{input}}';
    // Create objects that would typically cause the [object Object] issue
    const objects = [
      { name: 'Object 1', properties: { color: 'red', size: 'large' } },
      { name: 'Object 2', properties: { color: 'blue', size: 'small' } },
    ];

    const result = await renderLlmRubricPrompt(template, { input: objects });

    // With our fix, this should properly stringify the objects
    expect(result).not.toContain('[object Object]');
    expect(result).toContain(JSON.stringify(objects[0]));
    expect(result).toContain(JSON.stringify(objects[1]));
  });

  it('should handle mixed arrays of objects and primitives', async () => {
    const template = 'Items: {{items}}';
    const mixedArray = ['string item', { name: 'Object item' }, 42, [1, 2, 3]];

    const result = await renderLlmRubricPrompt(template, { items: mixedArray });

    // Objects in array should be stringified
    expect(result).not.toContain('[object Object]');
    expect(result).toContain('string item');
    expect(result).toContain(JSON.stringify({ name: 'Object item' }));
    expect(result).toContain('42');
    expect(result).toContain(JSON.stringify([1, 2, 3]));
  });

  it('should render arrays of objects correctly', async () => {
    const template = '{"items": [{"name": "{{name1}}"}, {"name": "{{name2}}"}]}';
    const result = await renderLlmRubricPrompt(template, { name1: 'Alice', name2: 'Bob' });
    const parsed = JSON.parse(result);
    expect(parsed).toEqual({
      items: [{ name: 'Alice' }, { name: 'Bob' }],
    });
  });

  it('should handle multiline strings', async () => {
    const template = `{"content": "Line 1\\nLine {{number}}\\nLine 3"}`;
    const result = await renderLlmRubricPrompt(template, { number: '2' });
    const parsed = JSON.parse(result);
    expect(parsed).toEqual({
      content: 'Line 1\nLine 2\nLine 3',
    });
  });

  it('should handle nested templates', async () => {
    const template = '{"outer": "{{value1}}", "inner": {"value": "{{value2}}"}}';
    const result = await renderLlmRubricPrompt(template, {
      value1: 'outer value',
      value2: 'inner value',
    });
    const parsed = JSON.parse(result);
    expect(parsed).toEqual({
      outer: 'outer value',
      inner: { value: 'inner value' },
    });
  });

  it('should handle escaping in JSON strings', async () => {
    const template = '{"content": "This needs \\"escaping\\" and {{var}} too"}';
    const result = await renderLlmRubricPrompt(template, { var: 'var with "quotes"' });
    const parsed = JSON.parse(result);
    expect(parsed.content).toBe('This needs "escaping" and var with "quotes" too');
  });

  it('should work with nested arrays and objects', async () => {
    const template = JSON.stringify({
      role: 'system',
      content: 'Process this: {{input}}',
      config: {
        options: [
          { id: 1, label: '{{option1}}' },
          { id: 2, label: '{{option2}}' },
        ],
      },
    });

    const evalResult = await renderLlmRubricPrompt(template, {
      input: 'test input',
      option1: 'First Option',
      option2: 'Second Option',
    });

    const parsed = JSON.parse(evalResult);
    expect(parsed.content).toBe('Process this: test input');
    expect(parsed.config.options[0].label).toBe('First Option');
    expect(parsed.config.options[1].label).toBe('Second Option');
  });

  it('should handle rendering statements with join filter', async () => {
    const statements = ['Statement 1', 'Statement 2', 'Statement 3'];
    const template = 'statements:\n{{statements|join("\\n")}}';
    const result = await renderLlmRubricPrompt(template, { statements });

    const expected = 'statements:\nStatement 1\nStatement 2\nStatement 3';
    expect(result).toBe(expected);
  });

  it('should stringify objects in arrays', async () => {
    const template = 'Items: {{items}}';
    const items = [{ name: 'Item 1', price: 10 }, 'string item', { name: 'Item 2', price: 20 }];

    const result = await renderLlmRubricPrompt(template, { items });

    expect(result).not.toContain('[object Object]');
    expect(result).toContain(JSON.stringify(items[0]));
    expect(result).toContain('string item');
    expect(result).toContain(JSON.stringify(items[2]));
  });

  it('should stringify deeply nested objects and arrays', async () => {
    const template = 'Complex data: {{data}}';
    const data = {
      products: [
        {
          name: 'Item 1',
          price: 10,
          details: {
            color: 'red',
            specs: { weight: '2kg', dimensions: { width: 10, height: 20 } },
          },
        },
        'string item',
        {
          name: 'Item 2',
          price: 20,
          nested: [{ a: 1 }, { b: 2 }],
          metadata: { tags: ['electronics', 'gadget'] },
        },
      ],
    };

    const result = await renderLlmRubricPrompt(template, { data });

    expect(result).not.toContain('[object Object]');
    expect(result).toContain('"specs":{"weight":"2kg"');
    expect(result).toContain('"dimensions":{"width":10,"height":20}');
    expect(result).toContain('[{"a":1},{"b":2}]');
    expect(result).toContain('"tags":["electronics","gadget"]');
    expect(result).toContain('string item');
  });
});

describe('matchesLlmRubric missing-verdict fail-closed semantics', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([true, false, '', ' ', [], [1], {}, 'invalid', 'Infinity', '1e309', NaN, Infinity])(
    'rejects an invalid score-only verdict: %j',
    async (score) => {
      const provider = createMockProvider({
        response: createProviderResponse({
          output: { score },
          tokenUsage: { total: 10, prompt: 5, completion: 5 },
        }),
      });

      const result = await matchesLlmRubric('Expected output', 'Sample output', {
        rubricPrompt: 'Grading prompt',
        provider,
      });

      expect(result).toMatchObject({
        pass: false,
        score: 0,
        metadata: { graderError: true },
        tokensUsed: { total: 10, prompt: 5, completion: 5 },
      });
    },
  );

  it('fails when the grader response omits both pass and score', async () => {
    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ reason: 'Looked fine to me' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    });

    expect(result.pass).toBe(false);
    expect(result.reason).toContain('neither a pass verdict nor a finite numeric score');
  });

  it('derives pass from a positive score when pass is omitted', async () => {
    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ score: 1, reason: 'Strong match' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    });

    expect(result.pass).toBe(true);
    expect(result.score).toBe(1);
  });

  it('fails a zero score when pass is omitted', async () => {
    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ score: 0, reason: 'Did not meet the rubric' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    });

    expect(result.pass).toBe(false);
    expect(result.score).toBe(0);
  });

  it('passes a score-only zero verdict when threshold is exactly 0', async () => {
    const rubricPrompt = 'Grading prompt';
    const llmOutput = 'Sample output';
    const assertion: Assertion = {
      type: 'llm-rubric',
      value: rubricPrompt,
      threshold: 0,
    };

    const atFloorProvider = createMockProvider({
      response: createProviderResponse({
        output: JSON.stringify({ score: 0, reason: 'At the floor' }),
      }),
    });

    await expect(
      matchesLlmRubric(
        rubricPrompt,
        llmOutput,
        { rubricPrompt, provider: atFloorProvider },
        {},
        assertion,
      ),
    ).resolves.toEqual(expect.objectContaining({ assertion, pass: true }));
  });

  it('still honors an explicit pass alongside score 0', async () => {
    vi.spyOn(Grader, 'callApi').mockResolvedValue({
      output: JSON.stringify({ pass: true, score: 0, reason: 'Passing per rubric override' }),
      tokenUsage: { total: 10, prompt: 5, completion: 5 },
    });

    const result = await matchesLlmRubric('Expected output', 'Sample output', {
      rubricPrompt: 'Grading prompt',
      provider: Grader,
    });

    expect(result.pass).toBe(true);
  });
});
