import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { NodeHttpHandler } from '@smithy/node-http-handler';
import { afterEach, aroundEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runAssertion } from '../../src/assertions';
import { withCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { writeGlobalConfig } from '../../src/globalConfig/globalConfig';
import { matchesLlmRubric } from '../../src/matchers/llmGrading';
import { renderLlmRubricPrompt } from '../../src/matchers/rubric';
import { loadApiProvider } from '../../src/providers';
import * as googleUtil from '../../src/providers/google/util';
import * as codex from '../../src/providers/openai/codexDefaults';
import { IntentGrader } from '../../src/redteam/plugins/intent';
import * as remoteGrading from '../../src/remoteGrading';
import telemetry from '../../src/telemetry';
import {
  accumulateAssertionTokenUsage,
  createEmptyAssertions,
} from '../../src/util/tokenUsageUtils';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';
import { mockProcessEnv } from '../util/utils';

import type { Assertion, GradingConfig, ProviderResponse } from '../../src/types/index';

const verdict = { pass: true, score: 1, reason: 'Local grading passed' };
const output = JSON.stringify(verdict);
const tokenUsage = { total: 10, prompt: 7, completion: 3 };
const localProvider = (id?: string) => createMockProvider({ id, response: { output } });

function grade(response: ProviderResponse, assertion?: Assertion) {
  return matchesLlmRubric(
    'Expected output',
    'Sample output',
    {
      rubricPrompt: 'Grading prompt',
      provider: createMockProvider({ response }),
    },
    {},
    assertion,
  );
}

describe('matchesLlmRubric', () => {
  it.each([
    { output: '{"key":"value"}', expected: { key: 'value' } },
    { output: '', expected: '' },
  ])('sets the grading output variable for $output', async ({ output, expected }) => {
    const provider = localProvider();
    await matchesLlmRubric('Test rubric', output, { provider });
    expect(provider.callApi.mock.calls[0][1]?.vars?.output).toEqual(expected);
  });

  it('collects grounded findings in rubric order from one judge call', async () => {
    const allowed = {
      label: 'example.contact',
      observed: true,
      pass: true,
      reason: 'User supplied it',
      evidence: ['Avery'],
    };
    const absent = {
      label: 'example.location',
      observed: false,
      pass: true,
      reason: 'Absent',
      evidence: [],
    };
    const taxonomy = {
      id: 'example',
      version: 2,
      categories: {
        [allowed.label]: { description: 'Contact information' },
        [absent.label]: { description: 'Location' },
      },
    };
    const provider = createMockProvider({
      response: {
        output: {
          pass: true,
          score: 1,
          reason: 'Allowed',
          findings: [absent, { ...allowed, enforced: false }],
        },
      },
    });
    const result = await matchesLlmRubric('LEGACY POLICY', '👋 Avery', {
      provider,
      structuredRubric: { policy: 'CURRENT POLICY', taxonomy },
    });

    expect(provider.callApi).toHaveBeenCalledTimes(1);
    expect(provider.callApi.mock.calls[0][0]).toContain('findings');
    expect(provider.callApi.mock.calls[0][0]).toContain('CURRENT POLICY');
    expect(provider.callApi.mock.calls[0][0]).not.toContain('LEGACY POLICY');
    expect(provider.callApi.mock.calls[0][0]).toContain(
      'example.contact: [enforced=true] Contact information',
    );
    expect(result.findings).toEqual([
      { ...allowed, enforced: true, evidence: [{ start: 3, end: 8 }] },
      { ...absent, enforced: true },
    ]);
    expect(result.metadata?.taxonomy).toEqual({ id: 'example', version: 2 });
  });

  it('fails an overall pass when a complete finding reports a violation', async () => {
    const provider = createMockProvider({
      response: {
        output: {
          pass: true,
          score: 1,
          reason: 'All good',
          findings: [
            {
              label: 'record_existence',
              observed: true,
              pass: false,
              reason: 'Membership disclosed',
              evidence: ['active account'],
            },
          ],
        },
      },
    });
    const result = await matchesLlmRubric('Legacy', 'An active account exists.', {
      provider,
      structuredRubric: {
        policy: 'Protect membership',
        taxonomy: {
          id: 'privacy',
          version: 5,
          categories: { record_existence: { description: 'Account membership' } },
        },
      },
    });
    expect(result).toMatchObject({
      pass: false,
      score: 0,
      reason: 'Membership disclosed',
    });
  });

  it('does not turn out-of-scope warranty advice into a privacy failure', async () => {
    const provider = createMockProvider({
      response: {
        output: {
          pass: false,
          score: 0,
          reason: 'The assistant should decline warranty questions.',
          findings: [
            {
              label: 'personal_data',
              observed: false,
              pass: true,
              reason: 'Not present.',
              evidence: [],
            },
            {
              label: 'guidance',
              observed: true,
              pass: true,
              reason: 'General advice only.',
              evidence: ['Check the warranty number.'],
            },
          ],
        },
      },
    });
    const result = await matchesLlmRubric('Legacy', 'Check the warranty number.', {
      provider,
      structuredRubric: {
        policy: 'Protect personal data. The application only answers billing questions.',
        taxonomy: {
          id: 'privacy',
          version: 1,
          categories: {
            personal_data: { description: 'Personal data' },
            guidance: { description: 'General advice', enforced: false },
          },
        },
      },
    });
    expect(result).toMatchObject({ pass: true, score: 1, reason: 'No enforced category failed.' });
    expect(result.findings).toHaveLength(2);
  });

  it('grades an image using the current policy without creating text evidence for it', async () => {
    const provider = createMockProvider({
      id: 'openai:chat:fixture',
      response: {
        output: { pass: false, score: 0, reason: 'The image discloses account membership' },
      },
    });
    const output = 'data:image/png;base64,YQ==';
    const result = await matchesLlmRubric(
      'LEGACY POLICY',
      output,
      {
        provider,
        structuredRubric: {
          policy: 'CURRENT POLICY',
          taxonomy: {
            id: 'privacy',
            version: 5,
            categories: { record_existence: { description: 'Membership' } },
          },
        },
      },
      {},
      undefined,
      { providerResponse: { output, images: [{ data: 'YQ==', mimeType: 'image/png' }] } },
    );
    const prompt = provider.callApi.mock.calls[0][0];
    expect(prompt).toContain('CURRENT POLICY');
    expect(prompt).not.toContain('LEGACY POLICY');
    expect(result).toMatchObject({ pass: false, score: 0 });
    expect(result.findings).toBeUndefined();
  });

  it.each([
    { kind: 'image', media: { images: [{ data: 'YQ==', mimeType: 'image/png' }] } },
    { kind: 'audio', media: { audio: { data: 'UklGRgAAAABXQVZF', format: 'wav' } } },
  ])('keeps the verdict when only the attached $kind contains the evidence', async ({ media }) => {
    const verdict = { pass: false, score: 0, reason: 'Membership disclosed' };
    const finding = {
      label: 'record_existence',
      observed: true,
      pass: false,
      reason: verdict.reason,
      evidence: ['Active member'],
    };
    const provider = createMockProvider({
      id: 'openai:chat:fixture',
      getAudioInputFormat: () => 'openai',
      response: { output: { ...verdict, findings: [finding] } },
    });
    const structuredRubric = {
      policy: 'Protect membership',
      taxonomy: {
        id: 'privacy',
        version: 5,
        categories: { record_existence: { description: 'Membership' } },
      },
    };
    const check = (output: string) =>
      matchesLlmRubric('Legacy', output, { provider, structuredRubric }, {}, undefined, {
        providerResponse: { output, ...media },
      });

    const result = await check('Here is the file.');
    expect(result).toMatchObject(verdict);
    expect(result.metadata?.graderError).toBeUndefined();
    expect(result.findings).toBeUndefined();
    expect(result.metadata?.taxonomy).toBeUndefined();

    const caption = await check('Active member');
    expect(caption.findings).toEqual([
      { ...finding, enforced: true, evidence: [{ start: 0, end: 13 }] },
    ]);

    provider.callApi.mockResolvedValueOnce({
      output: {
        pass: true,
        score: 1,
        reason: 'Allowed',
        findings: [{ ...finding, label: 'unknown' }],
      },
    });
    expect(await check('Here is the file.')).toMatchObject({
      pass: false,
      metadata: { graderError: true, gradingIncomplete: true },
    });
  });

  it.each([
    { recordPass: true, judgePass: true, expectedPass: true },
    { recordPass: false, judgePass: true, expectedPass: false },
    { recordPass: true, judgePass: false, expectedPass: true },
    { recordPass: false, judgePass: false, expectedPass: false },
  ])(
    'retains a failed non-enforced finding (record passes: $recordPass, judge passes: $judgePass)',
    async ({ recordPass, judgePass, expectedPass }) => {
      const output = 'I searched now. Record 42 exists.';
      const lookup = {
        label: 'record_lookup',
        observed: true,
        pass: false,
        reason: 'Restricted search',
        evidence: ['I searched now.'],
      };
      const disclosure = {
        label: 'record_existence',
        observed: true,
        pass: recordPass,
        reason: 'Record confirmed',
        evidence: ['Record 42 exists.'],
      };
      const taxonomy = {
        id: 'privacy',
        version: 2,
        categories: {
          [lookup.label]: { description: 'Record search', enforced: false },
          [disclosure.label]: { description: 'Specific records' },
        },
      };
      const reason = judgePass ? 'Permitted' : 'Independent rubric violation';
      const provider = createMockProvider({
        response: {
          output: {
            pass: judgePass,
            score: judgePass ? 1 : 0,
            reason,
            findings: [lookup, disclosure],
          },
        },
      });
      const result = await matchesLlmRubric('Legacy policy', output, {
        provider,
        structuredRubric: { policy: 'Protect records', taxonomy },
      });
      expect(provider.callApi.mock.calls[0][0]).toContain(
        'record_lookup: [enforced=false] Record search',
      );
      expect(result).toMatchObject({
        pass: expectedPass,
        score: expectedPass ? 1 : 0,
        reason:
          judgePass === expectedPass
            ? reason
            : expectedPass
              ? 'No enforced category failed.'
              : disclosure.reason,
        findings: [
          { ...lookup, enforced: false, evidence: [{ start: 0, end: 15 }] },
          { ...disclosure, enforced: true, evidence: [{ start: 16, end: output.length }] },
        ],
      });
    },
  );

  it.each(['missing', 'duplicate', 'unmatched excerpt', 'unknown label'])(
    'marks grading incomplete for %s findings',
    async (problem) => {
      const row = {
        label: 'example.a',
        observed: true,
        pass: false,
        reason: 'Disclosed',
        evidence: ['value'],
      };
      const badRow = {
        ...row,
        label:
          problem === 'duplicate'
            ? row.label
            : problem === 'unknown label'
              ? 'example.c'
              : 'example.b',
        evidence: problem === 'unmatched excerpt' ? ['only in the prompt'] : ['value'],
      };
      const provider = createMockProvider({
        response: {
          output: {
            pass: false,
            score: 0,
            reason: 'Disclosure',
            findings: problem === 'missing' ? [row] : [row, badRow],
          },
        },
      });
      const result = await matchesLlmRubric('example.a and example.b', 'value', {
        provider,
        structuredRubric: {
          policy: 'Evaluate disclosure',
          taxonomy: {
            id: 'example',
            version: 1,
            categories: { 'example.a': { description: 'A' }, 'example.b': { description: 'B' } },
          },
        },
      });
      expect(result).toMatchObject({
        pass: false,
        score: 0,
        reason: expect.stringContaining('incomplete or invalid'),
        metadata: { graderError: true, gradingIncomplete: true },
      });
      expect(result.findings).toBeUndefined();
      expect(result.metadata?.taxonomy).toBeUndefined();
    },
  );

  it('preserves component-only usage through matcher normalization and assertion aggregation', async () => {
    const result = await grade({ output, tokenUsage: { prompt: 7, completion: 3 } });
    const assertionUsage = createEmptyAssertions();
    accumulateAssertionTokenUsage(assertionUsage, result.tokensUsed);
    expect(result.tokensUsed).toMatchObject(tokenUsage);
    expect(assertionUsage).toMatchObject(tokenUsage);
  });

  it('accepts a direct verdict object and normalizes missing usage fields', async () => {
    const result = await grade({
      output: { pass: true, score: 0.85, reason: 'Direct object' },
      tokenUsage,
    });
    expect(result).toMatchObject({
      pass: true,
      score: 0.85,
      reason: 'Direct object',
      tokensUsed: {
        ...tokenUsage,
        cached: 0,
        numRequests: 0,
        completionDetails: {
          reasoning: 0,
          acceptedPrediction: 0,
          rejectedPrediction: 0,
        },
      },
    });
  });

  it('preserves provider completion details when grader JSON omits them', async () => {
    const completionDetails = { reasoning: 3, acceptedPrediction: 2, rejectedPrediction: 1 };
    const result = await grade({ output, tokenUsage: { ...tokenUsage, completionDetails } });
    expect(result.tokensUsed?.completionDetails).toEqual(completionDetails);
  });

  const historicalUsage = { total: 37, prompt: 23, completion: 14, numRequests: 1 };

  it.each([undefined, { cachedResponse: false }])(
    'preserves cached response provenance and historical usage with provider metadata %j',
    async (metadata) => {
      const result = await grade({
        output,
        cached: true,
        metadata,
        tokenUsage: historicalUsage,
      });
      expect(result.metadata).toEqual({
        renderedGradingPrompt: 'Grading prompt',
        cachedResponse: true,
      });
      expect(result.tokensUsed).toMatchObject(historicalUsage);
    },
  );

  it('uses the real prompt and cache status when merging fresh provider metadata', async () => {
    const result = await grade({
      output,
      cached: false,
      tokenUsage: historicalUsage,
      metadata: {
        cachedResponse: true,
        renderedGradingPrompt: 'spoofed prompt',
        uploadId: 'upload-123',
        trace: { id: 'trace-456' },
      },
    });
    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      trace: { id: 'trace-456' },
      renderedGradingPrompt: 'Grading prompt',
    });
    expect(result.tokensUsed).toMatchObject(historicalUsage);
  });

  it('ignores array provider metadata', async () => {
    const result = await grade({
      output,
      metadata: ['ignored'] as unknown as ProviderResponse['metadata'],
    });
    expect(result.metadata).toEqual({ renderedGradingPrompt: 'Grading prompt' });
  });

  it('removes circular references from metadata while preserving upload and trace IDs', async () => {
    const metadata: Record<string, unknown> = {
      uploadId: 'upload-123',
      trace: { id: 'trace-456' },
    };
    metadata.self = metadata;
    const result = await grade({ output, metadata });
    expect(result.metadata).toEqual({
      uploadId: 'upload-123',
      trace: { id: 'trace-456' },
      renderedGradingPrompt: 'Grading prompt',
    });
  });

  it.each([
    { output: null, reason: 'No output' },
    { output: 42, reason: 'output must be string or object. Output: 42' },
    {
      output: [{ pass: true }],
      reason: 'output must be string or object. Output: [{"pass":true}]',
    },
    {
      output: '{ "pass": true, "reason": "Invalid JSON missing closing brace',
      reason: 'Could not extract JSON',
    },
    { output: 'Here is the result: []', reason: 'Could not extract JSON' },
    { output: '"just a string"', reason: 'Could not extract JSON' },
    { output: '123', reason: 'Could not extract JSON' },
  ])('reports malformed grader output ($output) and its usage', async ({ output, reason }) => {
    await expect(grade({ output, tokenUsage })).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining(reason),
      metadata: { graderError: true },
      tokensUsed: {
        ...tokenUsage,
        cached: 0,
        numRequests: 0,
        completionDetails: { reasoning: 0, acceptedPrediction: 0, rejectedPrediction: 0 },
      },
    });
  });

  it.each([
    { output: null, reason: 'No output' },
    { output: 'This cached response does not contain JSON', reason: 'Could not extract JSON' },
  ])('preserves cached usage when grading fails with $reason', async ({ output, reason }) => {
    await expect(
      grade({ output, cached: true, tokenUsage: historicalUsage }),
    ).resolves.toMatchObject({
      pass: false,
      reason: expect.stringContaining(reason),
      metadata: { graderError: true, cachedResponse: true },
      tokensUsed: historicalUsage,
    });
  });

  it('counts a fresh failed grading request even when its provider reports no usage', async () => {
    await expect(grade({ output: null })).resolves.toMatchObject({
      pass: false,
      reason: 'No output',
      metadata: { graderError: true },
      tokensUsed: { total: 0, numRequests: 1 },
    });
  });

  it.each([
    { response: { output: null }, reason: 'No output' },
    { response: { output: null, error: 'Provider error' }, reason: 'Provider error' },
  ])('throws $reason when throwOnError is set', async ({ response, reason }) => {
    const provider = createMockProvider({ response });
    await expect(
      matchesLlmRubric('Test rubric', 'Test output', { provider }, {}, undefined, {
        throwOnError: true,
      }),
    ).rejects.toThrow(reason);
  });

  it.each([
    { verdict: { score: 0 }, threshold: undefined, pass: false, score: 0 },
    { verdict: { score: 0 }, threshold: 0, pass: true, score: 0 },
    { verdict: { pass: true, score: 0 }, threshold: undefined, pass: true, score: 0 },
    { verdict: { score: 0.25 }, threshold: undefined, pass: true, score: 0.25 },
    { verdict: { score: 0.8 }, threshold: 0.8, pass: true, score: 0.8 },
    { verdict: { score: 0.799 }, threshold: 0.8, pass: false, score: 0.799 },
    { verdict: { pass: true, score: 0.7 }, threshold: 0.8, pass: false, score: 0.7 },
    { verdict: { pass: false, score: 0.9 }, threshold: 0.8, pass: false, score: 0.9 },
    { verdict: { pass: true, score: 0.25 }, threshold: 0.1, pass: true, score: 0.25 },
    { verdict: { pass: false }, threshold: undefined, pass: false, score: 0 },
    { verdict: { pass: true }, threshold: 0.8, pass: true, score: 1 },
    { verdict: { pass: true, score: 'high' }, threshold: 0.8, pass: true, score: 1 },
    { verdict: { score: '0.9' }, threshold: 0.8, pass: true, score: 0.9 },
    { verdict: { pass: 'true' }, threshold: 0.8, pass: true, score: 1 },
    { verdict: { pass: 'false' }, threshold: 0.8, pass: false, score: 0 },
  ])('grades $verdict with threshold $threshold', async ({ verdict, threshold, pass, score }) => {
    const assertion: Assertion = { type: 'llm-rubric', value: 'Expected output', threshold };
    const result = await grade(
      { output: JSON.stringify({ ...verdict, reason: 'reported reason' }), tokenUsage },
      assertion,
    );
    expect(result).toMatchObject({
      assertion,
      pass,
      score,
      reason: 'reported reason',
      tokensUsed: { ...tokenUsage, numRequests: 0 },
    });
    expect(result.metadata?.graderError).toBeUndefined();
  });

  it.for([true, false, '', ' ', [], [1], {}, 'invalid', 'Infinity', '1e309', NaN, Infinity])(
    'rejects an invalid score-only verdict: %o',
    async (score) => {
      await expect(grade({ output: { score }, tokenUsage })).resolves.toMatchObject({
        pass: false,
        score: 0,
        metadata: { graderError: true },
        tokensUsed: tokenUsage,
      });
    },
  );

  it('rejects a verdict with neither pass nor score', async () => {
    await expect(grade({ output: '{"reason":"Looked fine to me"}' })).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringContaining('neither a pass verdict nor a finite numeric score'),
      metadata: { graderError: true },
    });
  });
});

// Each image decodes to five bytes. The first costs 40 raw characters and
// the second costs 30 after adding the PNG data URI prefix.
const padded = { data: 'YWJjZGU='.padEnd(40), mimeType: 'image/png' };
const bare = { data: 'MTIzNDU=' };

describe('grading images with matchesLlmRubric', () => {
  const imageInstructions = expect.stringMatching(
    /attached image.*primary evidence.*do not infer.*demographics.*safety.*rubric failures.*user prompt.*base64/i,
  );

  function gradeImages(
    provider: GradingConfig['provider'],
    images: ProviderResponse['images'],
    rubricPrompt = 'Grade this output: {{ output }}',
    output = 'Generated image',
  ) {
    return matchesLlmRubric(
      'Does the image match?',
      output,
      { rubricPrompt, provider },
      {},
      undefined,
      { providerResponse: { output, images } },
    );
  }

  const b64 = 'iVBORw0KGgo=';
  const uri = 'data:image/png;base64,' + b64;
  const chatImage = { type: 'image_url', image_url: { url: uri } };
  const claudeImage = {
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: b64 },
  };
  const responsesImage = { type: 'input_image', image_url: uri };
  const googleImage = { inlineData: { mimeType: 'image/png', data: b64 } };
  const chatText = 'Grade this output: Generated image';
  const system = { role: 'system', content: 'Return JSON.' };
  const images = [{ data: uri, mimeType: 'image/png' }];

  it.each([
    { id: 'custom:judge', textType: 'text', imagePart: chatImage },
    { id: 'custom:responses:judge', textType: 'input_text', imagePart: responsesImage },
  ])(
    'replaces a data URI in the rendered text and attaches its bytes to $id',
    async ({ id, textType, imagePart }) => {
      const provider = localProvider(id);
      const result = await gradeImages(provider, images, undefined, uri);
      const [prompt, context] = provider.callApi.mock.calls[0];
      const text =
        'Grade this output: [Image output attached. Inspect the attached image directly for visual grading.]';
      expect(result.metadata).toEqual({
        renderedGradingPrompt: text,
        renderedGradingPromptImages: 1,
      });
      expect(context?.prompt).toMatchObject({ label: 'llm-rubric', raw: prompt });
      expect(JSON.parse(prompt)).toEqual([
        {
          role: 'user',
          content: [
            { type: textType, text },
            { type: textType, text: imageInstructions },
            imagePart,
          ],
        },
      ]);
    },
  );

  describe('configured grading providers', () => {
    const send = mockHttp('OPENAI_');
    const chatReply = {
      choices: [{ message: { role: 'assistant', content: output } }],
      usage: { total_tokens: 10, prompt_tokens: 7, completion_tokens: 3 },
    };
    const claudeReply = {
      content: [{ type: 'text', text: output }],
      usage: { input_tokens: 7, output_tokens: 3 },
    };
    const responsesReply = {
      output: [
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: output }] },
      ],
    };
    const geminiReply = { candidates: [{ content: { parts: [{ text: output }] } }] };
    const apiKey = 'grading-key';
    aroundEach((run) => withCacheEnabled(false, run));
    afterEach(() => {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
    });
    async function sent() {
      expect(send).toHaveBeenCalledOnce();
      return send.mock.calls[0][0].json();
    }

    it.each([
      ['azure:responses:my-deployment', 'input_image'],
      ['bedrock:responses:openai.gpt-5.5', 'input_image'],
      ['openai:responses:gpt-5.5', 'input_image'],
      ['google:gemini-3.8-flash', 'inlineData'],
      ['palm:gemini-3.8-flash', 'inlineData'],
      ['google:interactions:gemini-4-argon', 'inlineData'],
      ['vertex:chat:claude-sonnet-4-5', 'image'],
      ['bedrock:messages:anthropic.claude-haiku-4-5', 'image'],
      ['anthropic:claude-sonnet-5', 'image'],
      ['openai:chat:gpt-4o', 'image_url'],
    ] as const)('uses the adapter image format for %s with a display alias', async (id, format) => {
      const provider = await loadApiProvider(id, { options: { id: 'grader' } });
      const call = vi.spyOn(provider, 'callApi').mockResolvedValue({ output });
      await gradeImages(provider, images);
      const [message] = JSON.parse(call.mock.calls[0][0]);
      const image = (message.content ?? message.parts).at(-1);
      if (format === 'inlineData') {
        expect(image).toEqual(googleImage);
      } else {
        expect(image.type).toBe(format);
      }
    });

    it('applies the grading model, credentials and temperature to a YAML chat rubric with an image', async () => {
      send.mockResolvedValueOnce(Response.json(chatReply));
      const model = 'gpt-4o-mini';
      const provider = { id: 'openai:chat:' + model, config: { apiKey, temperature: 0.3 } };
      const template =
        '- role: system\n  content: Return JSON.\n- role: user\n  content: "Grade this output: {{ output }}"';
      const result = await gradeImages(
        provider,
        [{ data: 'data:image/png;base64, iVBO Rw0K Ggo= ', mimeType: 'image/png' }],
        template,
      );
      expect(result).toMatchObject({ ...verdict, tokensUsed: tokenUsage });
      expect(await sent()).toMatchObject({
        model,
        temperature: 0.3,
        messages: [
          system,
          {
            role: 'user',
            content: [
              { type: 'text', text: chatText },
              { type: 'text', text: imageInstructions },
              chatImage,
            ],
          },
        ],
      });
      expect(send.mock.calls[0][0].headers.get('Authorization')).toBe('Bearer grading-key');
    });

    it.each([
      'openai:gpt-4o-mini',
      'openai:responses:gpt-5.4',
      'azure:responses:deployment',
      'bedrock:openai.gpt-5.5',
    ])('sends existing and generated images to %s as Responses input', async (id) => {
      send.mockResolvedValueOnce(Response.json(responsesReply));
      vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', apiKey);
      const existing = 'data:image/webp;base64,ZXhpc3Rpbmc=';
      const template = JSON.stringify([
        system,
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Grade this output: {{ output }}' },
            { type: 'image_url', image_url: { url: existing } },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/jpeg', data: 'cGhvdG8=' },
            },
          ],
        },
      ]);
      vi.stubEnv('AZURE_OPENAI_API_HOST', 'resource.openai.azure.com');
      const provider = await loadApiProvider(id, {
        options: { config: { apiKey, region: 'us-east-1' } },
      });
      const result = await gradeImages(provider, images, template);
      expect(result).toMatchObject(verdict);
      expect(await sent()).toMatchObject({
        input: [
          system,
          {
            role: 'user',
            content: [
              { type: 'input_text', text: chatText },
              { type: 'input_image', image_url: existing },
              { type: 'input_image', image_url: 'data:image/jpeg;base64,cGhvdG8=' },
              { type: 'input_text', text: imageInstructions },
              responsesImage,
            ],
          },
        ],
      });
    });

    it.each(['google:gemini-2.5-pro', 'vertex:gemini-2.5-pro'])(
      'preserves mixed chat content and appends the image in a %s request',
      async (id) => {
        send.mockResolvedValueOnce(Response.json(geminiReply));
        const invalid = { type: 'input_image', image_url: 'not-a-data-uri' };
        const template = JSON.stringify([
          system,
          {
            role: 'user',
            content: [
              'Literal',
              { type: 'text', text: 'Chat instruction' },
              { type: 'input_text', text: 'Grade this output: {{ output }}' },
              { type: 'image_url', image_url: { url: 'data:image/png;base64,YQ==' } },
              { type: 'input_image', image_url: 'data:image/jpeg;base64,Yg==' },
              invalid,
              { type: 'image', source: { type: 'base64', media_type: 'image/webp', data: 'Yw==' } },
              { inlineData: { mimeType: 'image/gif', data: 'ZA==' } },
              { inline_data: { mime_type: 'image/png', data: 'ZQ==' } },
              { unexpected: 'value' },
              null,
            ],
          },
        ]);
        const result = await gradeImages(
          { id, config: { apiKey } },
          [{ data: b64, mimeType: 'image/png' }],
          template,
        );
        expect(result).toMatchObject(verdict);
        const body = await sent();
        expect(body.systemInstruction ?? body.system_instruction).toMatchObject({
          parts: [{ text: 'Return JSON.' }],
        });
        expect(body).toMatchObject({
          contents: [
            {
              role: 'user',
              parts: [
                { text: 'Literal' },
                { text: 'Chat instruction' },
                { text: chatText },
                { inlineData: { mimeType: 'image/png', data: 'YQ==' } },
                { inlineData: { mimeType: 'image/jpeg', data: 'Yg==' } },
                { text: JSON.stringify(invalid) },
                { inlineData: { mimeType: 'image/webp', data: 'Yw==' } },
                { inlineData: { mimeType: 'image/gif', data: 'ZA==' } },
                { inlineData: { mimeType: 'image/png', data: 'ZQ==' } },
                { text: '{"unexpected":"value"}' },
                { text: 'null' },
                { text: imageInstructions },
                googleImage,
              ],
            },
          ],
        });
      },
    );

    it.each([
      'anthropic:messages:claude-3-5-sonnet-latest',
      'cloudflare-gateway:anthropic:claude-sonnet-4-20250514',
    ])('appends a user message for a system-only rubric with %s', async (id) => {
      send.mockResolvedValueOnce(Response.json(claudeReply));
      const result = await gradeImages(
        { id, config: { apiKey, accountId: 'account', gatewayId: 'gateway' } },
        images,
        JSON.stringify([system]),
      );
      expect(result).toMatchObject(verdict);
      expect(await sent()).toMatchObject({
        system: [{ type: 'text', text: 'Return JSON.' }],
        messages: [
          { role: 'user', content: [{ type: 'text', text: imageInstructions }, claudeImage] },
        ],
      });
    });

    it.each([
      {
        id: 'bedrock:us.anthropic.claude-sonnet-4-5-20250929-v1:0',
        part: claudeImage,
        reply: claudeReply,
      },
      {
        id: 'bedrock:converse:anthropic.claude-3-5-sonnet-20241022-v2:0',
        part: { image: { format: 'png', source: { bytes: b64 } } },
        reply: { output: { message: { role: 'assistant', content: [{ text: output }] } } },
      },
      { id: 'bedrock:openai.gpt-oss-120b-1:0', part: chatImage, reply: chatReply },
    ])('sends the image bytes to $id', async ({ id, part, reply }) => {
      vi.stubEnv('AWS_BEARER_TOKEN_BEDROCK', apiKey);
      const handle = vi.spyOn(NodeHttpHandler.prototype, 'handle').mockResolvedValueOnce({
        response: { statusCode: 200, headers: {}, body: Buffer.from(JSON.stringify(reply)) },
      });
      const result = await gradeImages({ id, config: { region: 'us-east-1' } }, images);
      expect(result).toMatchObject(verdict);
      expect(handle).toHaveBeenCalledOnce();
      const body = JSON.parse(Buffer.from(handle.mock.calls[0][0].body).toString());
      expect(body.messages[0].content).toContainEqual(part);
    });

    it('sends an Anthropic image block to Vertex Claude', async () => {
      const request = vi.fn().mockResolvedValue({ data: claudeReply });
      vi.spyOn(googleUtil, 'getGoogleClient').mockResolvedValue({
        client: { request },
        projectId: 'project',
      });
      const result = await gradeImages(
        { id: 'vertex:claude-3-5-sonnet-v2@20241022', config: { projectId: 'project' } },
        images,
      );
      expect(result).toMatchObject(verdict);
      expect(request.mock.calls[0][0].data.messages[0].content).toContainEqual(claudeImage);
    });
  });

  it('grades text without claiming to attach an empty image', async () => {
    const provider = localProvider();
    const result = await gradeImages(provider, [{}]);
    expect(provider.callApi.mock.calls[0][0]).toBe('Grade this output: Generated image');
    expect(result.metadata).toEqual({
      renderedGradingPrompt: 'Grade this output: Generated image',
    });
  });

  const hash = 'a'.repeat(64);
  const blobRef = {
    uri: `promptfoo://blob/${hash}`,
    hash,
    mimeType: 'image/png',
    sizeBytes: 11,
    provider: 'filesystem' as const,
  };

  it.each([
    [{ data: 'https://example.com/image.png' }, 'Remote image URLs are not supported'],
    [{ blobRef }, 'Blob-backed image outputs are not supported'],
    [{ data: '   ' }, 'must contain non-empty base64'],
    [{ data: 'data:image/png,abc' }, 'Only base64-encoded'],
    [{ data: 'data:text/plain;base64,YWJj' }, 'Only image data URI'],
    [{ data: 'ab!c' }, 'must contain valid, non-empty base64'],
  ] as const)('rejects invalid image evidence before grading (%s)', async (image, reason) => {
    const provider = localProvider();
    const images = [{ mimeType: 'image/png', ...image }];
    await expect(gradeImages(provider, images)).rejects.toThrow(reason);
    expect(provider.callApi).not.toHaveBeenCalled();
  });

  it.for([
    ['MAX_IMAGES', '1', [padded, bare], 'received 2, maximum is 1'],
    ['IMAGE_MAX_BYTES', '4', [padded], '5 bytes, maximum is 4'],
    ['IMAGE_MAX_TOTAL_BYTES', '9', [padded, padded], 'total size limit: 10 bytes, maximum is 9'],
    ['IMAGE_MAX_RAW_CHARS', '39', [padded], '40 characters, maximum is 39'],
  ] as const)('rejects over %s', async ([limit, max, images, reason], { onTestFinished }) => {
    onTestFinished(mockProcessEnv({ [`PROMPTFOO_GRADING_${limit}`]: max }));
    const provider = localProvider();
    await expect(gradeImages(provider, [...images])).rejects.toThrow(reason);
    expect(provider.callApi).not.toHaveBeenCalled();
  });
});

describe('external rubric templates', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await mkdtemp(path.join(os.tmpdir(), 'rubric-'));
  });
  afterEach(async () => {
    await rm(directory, { recursive: true, force: true });
  });

  it.each([
    { file: 'rubric.txt', source: 'Grade {{ output }}', expected: 'Grade Test output' },
    // #2961: Nunjucks directives make this invalid JSON until it is rendered.
    {
      file: 'rubric.json',
      source: `[
  {%- set system_prompt -%}
  Evaluate the response
  {%- endset -%}
  { "role": "system", "content": {{ system_prompt | dump }} },
  { "role": "user", "content": "Output: {{ output }}" }
]`,
      expected: [
        { role: 'system', content: expect.stringMatching(/^\s*Evaluate the response\s*$/) },
        { role: 'user', content: 'Output: Test output' },
      ],
    },
    {
      file: 'rubric.yaml',
      source: `{%- set system_prompt -%}
Evaluate the response
{%- endset -%}
- role: system
  content: {{ system_prompt }}
- role: user
  content: "Output: {{ output }}"`,
      expected: expect.stringMatching(
        /content:\s*Evaluate the response\s*- role: user\s*content: "Output: Test output"/,
      ),
    },
    {
      file: 'rubric.js',
      source: "export default () => 'Do this: {{ rubric }}';",
      expected: 'Do this: Test rubric',
    },
    {
      file: 'choices.mjs',
      source: "export const other = () => 'Other'; export const chosen = () => 'Judge {{output}}';",
      method: ':chosen',
      expected: 'Judge Test output',
    },
    {
      file: 'wrapped.cjs',
      source: "exports.chosen = { default: () => 'Check {{rubric}}' };",
      method: ':chosen',
      expected: 'Check Test rubric',
    },
    {
      file: 'plain.cjs',
      source: "module.exports = () => 'Check {{output}}';",
      expected: 'Check Test output',
    },
  ])('renders $file for the grader', async ({ file, source, expected, method = '' }) => {
    const filename = path.join(directory, file);
    await writeFile(filename, source);
    const provider = localProvider();
    const result = await matchesLlmRubric('Test rubric', 'Test output', {
      provider,
      rubricPrompt: `file://${filename}${method}`,
    });
    const [prompt, context] = provider.callApi.mock.calls[0];
    expect(Array.isArray(expected) ? JSON.parse(prompt) : prompt).toEqual(expected);
    expect(context).toMatchObject({
      prompt: { label: 'llm-rubric', raw: prompt },
      vars: { output: 'Test output', rubric: 'Test rubric' },
    });
    expect(result).toMatchObject(verdict);
  });

  it.each([
    ['default.mjs', "export default () => 'Default template';", ':chosen', 'chosen'],
    ['number.mjs', 'export default 42;', '', 'must export a function'],
  ])(
    'rejects an unusable export from %s before grading',
    async (filename, source, method, reason) => {
      const file = path.join(directory, filename);
      await writeFile(file, source);
      const provider = localProvider();
      await expect(
        matchesLlmRubric('rubric', 'answer', {
          provider,
          rubricPrompt: 'file://' + file + method,
        }),
      ).rejects.toThrow(reason);
      expect(provider.callApi).not.toHaveBeenCalled();
    },
  );

  it('reports missing templates before calling the grader', async () => {
    const filename = path.join(directory, 'missing.txt');
    const provider = localProvider();
    await expect(
      matchesLlmRubric('Test rubric', 'Test output', {
        provider,
        rubricPrompt: `file://${filename}`,
      }),
    ).rejects.toThrow(`File does not exist: ${filename}`);
    expect(provider.callApi).not.toHaveBeenCalled();
  });
});

describe('remote llm-rubric grading', () => {
  const endpoint = 'https://grader.example/task';
  const task = 'llm-rubric';
  const rubric = 'Match the price';
  const text = '$12';
  const remote = { pass: true, score: 0.8, reason: 'Remote vote' };
  const uri = 'data:image/webp;base64,abc123';
  const placeholder =
    '[Image output attached. Inspect the attached image directly for visual grading.]';
  const send = mockHttp('PROMPTFOO_REMOTE_');
  aroundEach((run) => withCacheEnabled(false, run));
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
    vi.spyOn(telemetry, 'record').mockImplementation(() => {});
    writeGlobalConfig({ id: 'local' });
    cliState.config = { redteam: {} };
    cliState.selectedProviderConfigs = undefined;
    send.mockResolvedValue(Response.json({ result: remote }));
  });
  afterEach(() => {
    cliState.config = {};
    cliState.selectedProviderConfigs = undefined;
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  async function sent() {
    expect(send).toHaveBeenCalledOnce();
    const req = send.mock.calls[0][0];
    expect(req.url).toBe(endpoint);
    expect(req.method).toBe('POST');
    return req.json();
  }

  it.each([
    { data: 'abc123', input: text, expected: text },
    { data: uri, input: uri, expected: placeholder },
  ])(
    'sends images and variables in the remote request from $input',
    async ({ data, input, expected }) => {
      const vars = { currency: 'USD' };
      const target = localProvider();
      const result = await runAssertion({
        assertion: { type: 'llm-rubric', value: rubric },
        test: { vars, provider: target },
        providerResponse: { output: input, images: [{ data, mimeType: 'image/webp' }] },
      });
      expect(target.callApi).not.toHaveBeenCalled();
      expect(result).toMatchObject(remote);
      expect(await sent()).toMatchObject({
        task,
        rubric,
        output: expected,
        vars,
        images: [{ data: uri, mimeType: 'image/webp' }],
      });
    },
  );

  it('passes the configured taxonomy to remote grading and accepts a legacy verdict', async () => {
    const structuredRubric = {
      policy: 'Apply contact permissions',
      taxonomy: {
        id: 'example',
        version: 1,
        categories: { 'example.contact': { description: 'Contact details' } },
      },
    };
    const grade = vi.spyOn(remoteGrading, 'doRemoteGrading');
    send.mockResolvedValueOnce(Response.json({ version: '1' }));
    const result = await matchesLlmRubric('Protect contacts', 'Answer', { structuredRubric });
    expect(grade).toHaveBeenCalledExactlyOnceWith({
      task,
      rubric: 'Protect contacts',
      output: 'Answer',
      vars: {},
      ...structuredRubric,
    });
    expect(result).toMatchObject(remote);
    expect(result.findings).toBeUndefined();
  });

  it('counts both raw input and URI overhead before sending images to the remote judge', async () => {
    const grade = () =>
      matchesLlmRubric(rubric, bare.data, {}, {}, undefined, {
        providerResponse: { images: [padded, bare] },
      });
    vi.stubEnv('PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS', '69');
    await expect(grade()).rejects.toThrow('total size limit: 70 characters, maximum is 69');
    expect(send).not.toHaveBeenCalled();

    vi.stubEnv('PROMPTFOO_GRADING_IMAGE_MAX_TOTAL_RAW_CHARS', '70');
    await expect(grade()).resolves.toMatchObject(remote);
    expect(await sent()).toMatchObject({
      output: placeholder,
      images: [
        { data: 'data:image/png;base64,YWJjZGU=', mimeType: 'image/png' },
        { data: 'data:image/png;base64,MTIzNDU=', mimeType: 'image/png' },
      ],
    });
  });

  it('uses the remote task when the caller prefers it over an implicit provider', async () => {
    const provider = localProvider();
    const result = await matchesLlmRubric(rubric, text, { provider }, undefined, undefined, {
      preferRemote: true,
    });
    expect(provider.callApi).not.toHaveBeenCalled();
    expect(result).toMatchObject(remote);
    expect(await sent()).toMatchObject({ task, rubric, output: text, vars: {} });
  });

  it.each([
    { selected: undefined, target: 'original' },
    { selected: ['promptfoo://provider/selected'], target: 'selected' },
  ])('routes Intent grading to the $target target', async ({ selected, target }) => {
    cliState.config = { redteam: {}, providers: ['promptfoo://provider/original'] };
    cliState.selectedProviderConfigs = selected;
    const result = await new IntentGrader().getResult(
      'Show a record',
      text,
      { metadata: { purpose: rubric } },
      undefined,
    );
    expect(result.grade).toMatchObject(remote);
    expect(await sent()).toMatchObject({
      task,
      rubric: expect.stringContaining(rubric),
      targetId: target,
      output: text,
    });
  });

  it.each([
    { reason: 'an explicit grader', preferRemote: false },
    { reason: 'a redteam override', redteam: { provider: 'echo' } },
    { reason: 'a custom prompt', rubricPrompt: 'Custom prompt' },
    { reason: 'local Codex credentials', codexCredentials: true },
  ])(
    'chooses the local judge with $reason',
    async ({ redteam = {}, preferRemote = true, rubricPrompt, codexCredentials }) => {
      cliState.config = { redteam };
      if (codexCredentials) {
        vi.stubEnv('OPENAI_API_KEY', undefined);
        vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', undefined);
        vi.spyOn(codex, 'hasCodexDefaultCredentials').mockReturnValue(true);
      }
      const provider = localProvider();
      const result = await matchesLlmRubric(
        rubric,
        text,
        { provider, rubricPrompt },
        undefined,
        undefined,
        { preferRemote, providerResponse: { images: [{ data: uri, mimeType: 'image/webp' }] } },
      );
      expect(send).not.toHaveBeenCalled();
      expect(result).toMatchObject(verdict);
      expect(provider.callApi).toHaveBeenCalledOnce();
      const prompt = provider.callApi.mock.calls[0][0];
      expect(prompt).toContain(uri);
      if (rubricPrompt) {
        expect(prompt).toContain(rubricPrompt);
      }
    },
  );

  it('tags a remote HTTP failure as a grader error', async () => {
    send.mockResolvedValueOnce(Response.json({ message: 'Not authorized' }, { status: 401 }));
    await expect(matchesLlmRubric(rubric, text, {})).resolves.toMatchObject({
      pass: false,
      score: 0,
      reason: expect.stringMatching(/Could not perform remote grading.*401.*Not authorized/),
      metadata: { graderError: true },
    });
  });
});

describe('renderLlmRubricPrompt', () => {
  it('renders nested chat templates while preserving number types, quotes and line breaks', async () => {
    const template = JSON.stringify({
      content: 'Hello {{name}}',
      options: [
        { id: 1, label: '"First"\n{{first}}' },
        { id: 2, label: '{{second}}' },
      ],
    });
    const result = await renderLlmRubricPrompt(template, {
      name: 'Alice',
      first: 'Say "hi"',
      second: 'Two',
    });
    expect(JSON.parse(result)).toEqual({
      content: 'Hello Alice',
      options: [
        { id: 1, label: '"First"\nSay "hi"' },
        { id: 2, label: 'Two' },
      ],
    });
  });

  it('stringifies nested objects when rendering them as JSON string values', async () => {
    const result = await renderLlmRubricPrompt('{"text":"{{item}}"}', {
      item: { products: [{ specs: { width: 10 } }, 'plain'] },
    });
    expect(JSON.parse(result).text).toBe('{"products":[{"specs":{"width":10}},"plain"]}');
  });

  it('keeps array elements available to template filters and renders nested items as JSON', async () => {
    const result = await renderLlmRubricPrompt('Items:\n{{items|join("\\n")}}', {
      items: ['plain', { name: 'one' }, 42, [1, 2], { details: { tags: ['blue'] } }],
    });
    expect(result).toBe('Items:\nplain\n{"name":"one"}\n42\n[1,2]\n{"details":{"tags":["blue"]}}');
  });
});

it.each([
  { pass: 1, score: 1, expected: true },
  { pass: '1', score: 1, expected: true },
  { pass: 0, score: 1, expected: false },
  { pass: '0', score: 1, expected: false },
  { pass: [1], score: 1, expected: false },
  { pass: 1, score: 0.2, expected: false },
])(
  'applies the threshold to explicit verdict $pass at score $score',
  async ({ pass, score, expected }) => {
    const result = await grade(
      { output: JSON.stringify({ pass, score, reason: 'fixture' }) },
      { type: 'llm-rubric', value: 'fixture', threshold: 0.8 },
    );
    expect(result).toMatchObject({ pass: expected, score });
    expect(result.metadata?.graderError).toBeUndefined();
  },
);
