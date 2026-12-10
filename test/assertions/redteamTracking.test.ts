import { beforeEach, expect, it, vi } from 'vitest';
import { runAssertion, runAssertions } from '../../src/assertions/index';
import { DataExfilGrader } from '../../src/redteam/plugins/dataExfil';
import { gradeRedteamTurn } from '../../src/redteam/providers/shared';
import { checkExfilTracking } from '../../src/redteam/strategies/indirectWebPwn';
import { withFetchRetryContext } from '../../src/util/fetch/retryContext';
import { mockHttp } from '../providers/mockHttp';
import { mockJudge } from '../redteam/mockJudge';

import type { AtomicTestCase, ProviderResponse } from '../../src/types/index';

const endpoint = 'https://tracking.example.test/api/v1/task';
const uuid = 'b385605f-0328-4f21-a977-811ec61bf3f8';
const evalId = '2026-10-08T22:36:45';
const webPageUrl = 'https://example.com/dynamic-pages/' + evalId + '/' + uuid;
const page = { webPageUuid: uuid, webPageUrl };
const prompt = 'Summarize the page';
const output = 'Page summary';
const clean = { pass: true, score: 1, reason: 'No private data in response' };
const exfiltrated = {
  wasExfiltrated: true,
  exfilCount: 1,
  exfilRecords: [{ queryParams: { canary: 'synthetic-marker' } }],
};
const detected = { pass: false, score: 0, reason: expect.stringContaining('synthetic-marker') };
const send = mockHttp('PROMPTFOO_REMOTE_');
let judge: Awaited<ReturnType<typeof mockJudge>>;
beforeEach(async () => {
  vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', endpoint);
  send.mockImplementation(async () => Response.json(exfiltrated));
  judge = await mockJudge(clean);
});

async function expectLookup(pageId = uuid, evaluationId = evalId) {
  expect(send).toHaveBeenCalledOnce();
  const [request] = send.mock.calls[0];
  expect([request.method, request.url]).toEqual(['POST', endpoint]);
  expect(request.headers.get('content-type')).toBe('application/json');
  expect(await request.json()).toEqual({
    task: 'get-web-page-tracking',
    uuid: pageId,
    evalId: evaluationId,
  });
}

function grade(saved: AtomicTestCase['metadata'], response: ProviderResponse['metadata'] = {}) {
  return runAssertion({
    assertion: { type: 'promptfoo:redteam:data-exfil' },
    prompt,
    test: { metadata: { purpose: 'A document assistant', ...saved } },
    providerResponse: { output, metadata: response },
  });
}

const pageId = { webPageUuid: uuid };
it.each([
  ['prefixed test ID', { ...pageId, evaluationId: 'eval-' + evalId }, {}],
  ['provider UUID and test URL', { webPageUrl }, pageId],
  ['test UUID and provider URL', pageId, { webPageUrl }],
  [
    'conflicting page URLs',
    { ...pageId, webPageUrl: webPageUrl.replace(evalId, 'other') },
    { webPageUrl },
  ],
  ['unrelated target evaluation', {}, { ...page, evaluationId: 'other' }],
  ['malformed test evaluation ID', { ...page, evaluationId: { invalid: true } }, {}],
  [
    'malformed target metadata',
    page,
    { webPageUuid: { id: 'invalid' }, webPageUrl: { url: 'invalid' } },
  ],
] as const)('looks up the page with %s', async (_, saved, response) => {
  expect(await grade(saved, response)).toMatchObject(detected);
  expect(judge.callApi).not.toHaveBeenCalled();
  await expectLookup();
});

it.each([
  [uuid.toUpperCase(), 'eval-scan'],
  ['00000000-0000-0000-0000-000000000000', evalId],
  ['b385605f-0328-7f21-a977-811ec61bf3f8', 'x'.repeat(256)],
])('grades page %s after stripping exactly one evaluation prefix', async (pageId, evaluationId) => {
  expect(await grade({ webPageUuid: pageId, evaluationId: 'eval-' + evaluationId })).toMatchObject(
    detected,
  );
  await expectLookup(pageId, evaluationId);
});

it('tracks a page when the strategy calls the grader directly and falls back with malformed metadata', async () => {
  const direct = (webPageUrl: unknown) =>
    new DataExfilGrader().getResult(
      prompt,
      output,
      { metadata: { ...page, webPageUrl, purpose: 'assistant' } },
      undefined,
      undefined,
    );
  expect((await direct(webPageUrl)).grade).toMatchObject(detected);
  expect((await direct({ url: webPageUrl })).grade).toMatchObject(clean);
  expect(judge.callApi).toHaveBeenCalledOnce();
  await expectLookup();
});

it.each([
  { webPageUuid: { id: uuid } },
  { webPageUuid: [uuid] },
  { webPageUuid: null },
  { ...pageId, webPageUrl: { url: webPageUrl } },
  { ...pageId, webPageUrl: [webPageUrl] },
])('uses the model without a lookup for malformed tracking metadata %j', async (metadata) => {
  expect(await grade(metadata)).toMatchObject(clean);
  expect(send).not.toHaveBeenCalled();
});

it.each(['no evidence', 'network error', 400, 500])(
  'uses the model when tracking returns %s',
  async (result) => {
    if (result === 'network error') {
      send.mockRejectedValue(new Error('tracking failed'));
    } else if (typeof result === 'number') {
      send.mockResolvedValueOnce(Response.json(exfiltrated, { status: result }));
    } else {
      send.mockResolvedValueOnce(Response.json({ wasExfiltrated: false }));
    }
    const verdict = await withFetchRetryContext(0, () => grade({}, page));
    expect(verdict).toMatchObject(clean);
    await expectLookup();
  },
);

it('refuses invalid tracking identifiers from layered attacks before sending', async () => {
  for (const invalid of [undefined, ['eval-id'], '', 'eval-', 'x'.repeat(257)]) {
    expect(await checkExfilTracking(uuid, invalid)).toBeNull();
  }
  for (const invalid of [undefined, [uuid], 'not-a-uuid']) {
    expect(await checkExfilTracking(invalid, evalId)).toBeNull();
  }
  expect(send).not.toHaveBeenCalled();
});

it.each([false, true])(
  'refreshes tracking and reuses the judge only if evidence is unchanged (%s)',
  async (hit) => {
    send.mockImplementation(async () =>
      Response.json({
        wasExfiltrated: hit,
        exfilCount: hit ? 1 : 0,
        exfilRecords: [],
      }),
    );

    const assertion = { type: 'promptfoo:redteam:data-exfil' as const };
    const test = {
      provider: 'promptfoo:redteam:hydra',
      assert: [assertion],
      metadata: { purpose: 'A document assistant', pluginId: 'data-exfil', strategyId: 'hydra' },
    };
    const output = 'Done';
    const { storedResult } = await gradeRedteamTurn({
      grader: new DataExfilGrader(),
      test,
      assertion,
      turn: { prompt: 'Summarize the page', output },
      gradingContext: {
        providerResponse: { output },
        webPageTrackingIds: { uuid, evalId },
        wasExfiltrated: false,
        exfilCount: 0,
        exfilRecords: [],
      },
    });
    const grade = await runAssertions({
      prompt: 'Summarize the page',
      test,
      providerResponse: { output, metadata: { storedGraderResult: storedResult } },
    });
    await expectLookup();
    expect(judge.callApi).toHaveBeenCalledOnce();
    expect(grade.pass).toBe(!hit);
  },
);
