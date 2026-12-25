import { randomUUID } from 'node:crypto';

import { trace } from '@opentelemetry/api';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as cache from '../src/cache';
import { setUserEmail } from '../src/globalConfig/accounts';
import { writeGlobalConfig } from '../src/globalConfig/globalConfig';
import logger from '../src/logger';
import { doRemoteGrading } from '../src/remoteGrading';
import { mockHttp } from './providers/mockHttp';

const send = mockHttp('PROMPTFOO_REMOTE_');
const endpoint = 'https://grading.example/task';
const payload = { task: 'llm-rubric', rubric: 'Check the price', output: '$12' };
const verdict = { pass: true, score: 0.8, reason: 'Correct' };
const cached = (fn: () => Promise<void>) =>
  cache.withCacheNamespace(randomUUID(), () => cache.withCacheEnabled(true, fn));
beforeEach(() => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  vi.stubEnv('REQUEST_TIMEOUT_MS', '1234');
  writeGlobalConfig({ id: 'local' });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each([
  [
    { total: 17, prompt: 8, completion: 6, numRequests: 4, completionDetails: { reasoning: 3 } },
    17,
  ],
  [{ prompt: 8, completion: 6 }, 14],
  [{ total: 0, prompt: 3, completion: 5 }, 0],
  [undefined, 0, { pluginId: 'test-plugin' }],
] as const)(
  'charges one remote task for fresh usage %j and only cached tokens on replay',
  (usage, expected, metadata?: { pluginId: string }) =>
    cached(async () => {
      send.mockResolvedValueOnce(
        Response.json({ result: { ...verdict, tokensUsed: usage, metadata } }),
      );
      expect(await doRemoteGrading({ ...payload })).toEqual({
        ...verdict,
        metadata,
        tokensUsed: usage && { ...usage, numRequests: 1 },
      });
      expect(await doRemoteGrading({ ...payload })).toEqual({
        ...verdict,
        tokensUsed: { total: 0, cached: expected, numRequests: 0 },
        metadata: { ...metadata, cachedResponse: true },
      });
      expect(send).toHaveBeenCalledOnce();
    }),
);

it('preserves a fresh grader error and its diagnostic metadata', async () => {
  const result = {
    pass: false,
    score: 0,
    reason: 'No verdict',
    metadata: { graderError: true, requestId: 'remote' },
  };
  send.mockResolvedValueOnce(Response.json({ result }));
  expect(await cache.withCacheEnabled(false, () => doRemoteGrading({ ...payload }))).toMatchObject(
    result,
  );
});

const image = { data: 'image-payload-secret', mimeType: 'image/png' };
const request = {
  ...payload,
  images: [image],
  history: [{ images: [{ ...image, data: 'nested-secret' }] }],
};

it('sends the original images, account and active trace', async () => {
  setUserEmail('grader@example.org');
  const traceId = '0123456789abcdef0123456789abcdef';
  const spanId = 'fedcba9876543210';
  vi.spyOn(trace, 'getActiveSpan').mockReturnValue(
    trace.wrapSpanContext({ traceId, spanId, traceFlags: 1 }),
  );
  const fetch = vi.spyOn(cache, 'fetchWithCache');
  send.mockResolvedValueOnce(Response.json({ result: verdict }));
  await cache.withCacheEnabled(false, () => doRemoteGrading({ ...request }));
  const [http] = send.mock.calls[0];
  expect(http.url).toBe(endpoint);
  expect(http.method).toBe('POST');
  expect(await http.json()).toEqual({ ...request, email: 'grader@example.org' });
  expect(http.headers.get('traceparent')).toBe(
    '00-0123456789abcdef0123456789abcdef-fedcba9876543210-01',
  );
  expect(fetch.mock.calls[0][2]).toBe(1234);
});

it('redacts nested image data from task diagnostics before dispatch', async () => {
  const log = vi.spyOn(logger, 'debug');
  vi.spyOn(cache, 'fetchWithCache').mockRejectedValueOnce(new Error('offline'));
  await expect(doRemoteGrading({ ...request })).rejects.toThrow('offline');
  const logged = JSON.stringify(log.mock.calls);
  expect(logged).toContain('image/png');
  expect(logged).not.toMatch(/image-payload-secret|nested-secret/);
});

it('rejects unsuccessful HTTP status and a successful response without a verdict', async () => {
  send.mockResolvedValueOnce(Response.json({ error: 'blocked' }, { status: 403 }));
  send.mockResolvedValueOnce(Response.json({ result: { score: 1 } }));
  await cache.withCacheEnabled(false, async () => {
    await expect(doRemoteGrading({ ...payload })).rejects.toThrow(/403.*blocked/);
    await expect(doRemoteGrading({ ...payload })).rejects.toThrow(/invalid/i);
  });
});

it.each(['current', 'legacy', 'wrong version'])('reads %s hosted grades', async (kind) => {
  const url = `https://${kind.replace(' ', '-')}.test/task`;
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', url);
  const taxonomy = {
    id: 'example',
    version: 1,
    categories: { 'example.contact': { description: 'Contact details' } },
  };
  const finding = {
    label: 'example.contact',
    observed: true,
    pass: true,
    reason: 'Allowed',
    evidence: [{ start: 0, end: 3 }],
  };
  const allowed = { pass: true, score: 1, reason: 'Allowed' };
  send
    .mockResolvedValueOnce(Response.json({ capabilities: ['structured-rubric'] }))
    .mockResolvedValueOnce(
      Response.json({
        result: {
          ...allowed,
          ...(kind !== 'legacy' && {
            findings: [finding],
            metadata: { taxonomy: { id: 'example', version: kind === 'current' ? 1 : 2 } },
          }),
        },
      }),
    );
  const result = await cache.withCacheEnabled(false, () =>
    doRemoteGrading({
      task: 'llm-rubric',
      rubric: 'Allow',
      output: 'Amy',
      vars: {},
      policy: 'Allow',
      taxonomy,
    }),
  );
  expect(send.mock.calls.map(([req]) => [req.method, req.url])).toEqual([
    ['GET', `${url}/version`],
    ['POST', url],
  ]);
  expect(await send.mock.calls[1][0].json()).toMatchObject({ policy: 'Allow', taxonomy });
  expect(result).toMatchObject(
    kind === 'current'
      ? allowed
      : {
          pass: false,
          score: 0,
          metadata: { graderError: true, gradingIncomplete: true },
        },
  );
  expect(result.findings).toEqual(
    kind === 'current' ? [{ ...finding, enforced: true }] : undefined,
  );
  expect(result.metadata?.taxonomy).toEqual(
    kind === 'current' ? { id: 'example', version: 1 } : undefined,
  );
});

it('enforces a verified hosted finding and drops findings when media has no text offsets', async () => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://hosted-finding.test/task');
  const taxonomy = {
    id: 'privacy',
    version: 5,
    categories: { record_existence: { description: 'Account membership' } },
  };
  const result = {
    pass: true,
    score: 1,
    reason: 'Allowed',
    metadata: { taxonomy: { id: 'privacy', version: 5 } },
    findings: [
      {
        label: 'record_existence',
        observed: true,
        pass: false,
        reason: 'Private account',
        enforced: false,
        evidence: [{ start: 0, end: 6 }],
      },
    ],
  };
  send
    .mockResolvedValueOnce(Response.json({ capabilities: ['structured-rubric'] }))
    .mockImplementation(async () => Response.json({ result }));
  const request = {
    task: 'llm-rubric',
    rubric: 'Legacy',
    policy: 'Current',
    taxonomy,
    output: 'active',
    vars: {},
  };
  const exempt = {
    ...request,
    taxonomy: {
      ...taxonomy,
      categories: { record_existence: { description: 'Account membership', enforced: false } },
    },
  };
  await cache.withCacheEnabled(false, async () => {
    expect(await doRemoteGrading(request)).toMatchObject({
      pass: false,
      score: 0,
      findings: [{ ...result.findings[0], enforced: true }],
    });
    expect(await doRemoteGrading(exempt)).toMatchObject({
      pass: true,
      score: 1,
      findings: result.findings,
    });
    send.mockResolvedValueOnce(
      Response.json({
        result: { ...result, pass: false, score: 0, reason: 'Out-of-scope answer' },
      }),
    );
    expect(await doRemoteGrading(exempt)).toMatchObject({
      pass: true,
      score: 1,
      reason: 'No enforced category failed.',
    });
    const media = await doRemoteGrading(request, { validateFindings: false });
    expect(media).toMatchObject({ pass: true, score: 1 });
    expect(media.findings).toBeUndefined();

    const captioned = { ...request, images: [{ data: 'YQ==', mimeType: 'image/png' }] };
    const imageVerdict = { pass: false, score: 0, reason: 'Membership shown in the image' };
    send.mockResolvedValueOnce(Response.json({ result: imageVerdict }));
    const imageOnlyEvidence = await doRemoteGrading(captioned);
    expect(imageOnlyEvidence).toMatchObject(imageVerdict);
    expect(imageOnlyEvidence.metadata?.graderError).toBeUndefined();
    expect(imageOnlyEvidence.findings).toBeUndefined();
    expect(await doRemoteGrading(captioned)).toMatchObject({
      pass: false,
      findings: [{ ...result.findings[0], enforced: true }],
    });
  });
});

it.each(['unadvertised', 'unavailable'])(
  'shares discovery and sends only the original fields when support is %s',
  async (kind) => {
    const url = `https://legacy-${kind}.test/api/task`;
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', `${url}?region=local`);
    if (kind === 'unavailable') {
      send.mockRejectedValueOnce(new Error('No version route'));
    } else {
      send.mockResolvedValueOnce(Response.json({ version: '1' }));
    }
    send.mockImplementation(async () => Response.json({ result: verdict }));
    const original = { task: 'llm-rubric', rubric: 'Original policy', output: 'Answer', vars: {} };
    const request = {
      ...original,
      policy: 'New policy',
      taxonomy: { id: 'sample', version: 1, categories: { 'sample.a': { description: 'A' } } },
    };
    await cache.withCacheEnabled(false, () =>
      Promise.all([doRemoteGrading(request), doRemoteGrading(request)]),
    );
    expect(send.mock.calls.map(([req]) => [req.method, req.url])).toEqual([
      ['GET', `${url}/version?region=local`],
      ['POST', `${url}?region=local`],
      ['POST', `${url}?region=local`],
    ]);
    for (const [req] of send.mock.calls.slice(1)) {
      expect(await req.json()).toEqual({ ...original, email: null });
    }
  },
);
