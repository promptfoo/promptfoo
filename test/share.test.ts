import input from '@inquirer/input';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as blobs from '../src/blobs';
import { ShareBlobUploads } from '../src/blobs/shareUpload';
import * as envars from '../src/envars';
import { setUserEmail } from '../src/globalConfig/accounts';
import { cloudConfig } from '../src/globalConfig/cloud';
import logger from '../src/logger';
import { runDbMigrations } from '../src/migrate';
import Eval from '../src/models/eval';
import EvalResult from '../src/models/evalResult';
import ModelAudit from '../src/models/modelAudit';
import {
  createShareableModelAuditUrl,
  createShareableUrl,
  hasEvalBeenShared,
  stripAuthFromUrl,
} from '../src/share';
import { getTraceStore } from '../src/tracing/store';
import { prepareBlobStore } from './blobs/localStore';
import { createCompletedPrompt, createEvaluateResult } from './factories/eval';
import { mockHttp } from './providers/mockHttp';
import { clearEvalTables } from './util/evalDb';
import { readUpload } from './util/shareHttp';
import { createDeferred } from './util/utils';

vi.mock('@inquirer/input');

const api = 'https://api.example.com';
const app = 'https://app.example.com';
const cloudResults = api + '/api/v1/results';
const localResults = api + '/api/eval';
const send = mockHttp('PROMPTFOO_CLOUD_');

const blobUrl = api + '/api/blobs';
const link = 'https://promptfoo.app/eval/remote';

function storeImage(text: string, evalId = 'local') {
  return blobs.storeBlob(Buffer.from(text), 'image/png', { evalId, kind: 'image' });
}

const savedTrace = {
  traceId: 'trace',
  evaluationId: 'local',
  testCaseId: 'case',
  metadata: { note: 'private-trace-note' },
};
const savedSpan = {
  name: 'Generate',
  spanId: 'span',
  startTime: 1000,
  endTime: 2000,
  attributes: {
    'promptfoo.request.body': 'private-trace-request',
    'promptfoo.response.body': 'private-trace-response',
    operation: 'provider-call',
  },
};

async function saveTrace(owner = evaluation) {
  const store = getTraceStore();
  const release = owner.persisted ? undefined : store.beginInMemoryEvaluation(owner);
  try {
    await store.createTrace({ ...savedTrace, evaluationId: owner.id });
    await store.addSpans('trace', [{ ...savedSpan, statusCode: 1 }]);
  } finally {
    release?.();
  }
}

let evaluation: Eval;

function useCloud() {
  cloudConfig.setApiHost(api);
  cloudConfig.setAppUrl(app);
  cloudConfig.setApiKey('token');
  cloudConfig.setAuthHeaderName('X-Auth');
  cloudConfig.setCurrentOrganization('org');
}

function rows(values: object[]) {
  evaluation.results = values as EvalResult[];
}

function share(record = evaluation) {
  return createShareableUrl(record, { silent: true });
}

function body(index: number) {
  return readUpload(send.mock.calls[index][0]);
}

function requests() {
  return send.mock.calls.map(([{ method, url }]) => [method, url]);
}

async function expectUploadsToExclude(pattern: RegExp) {
  for (const [request] of send.mock.calls) {
    expect(JSON.stringify(await readUpload(request))).not.toMatch(pattern);
  }
}

beforeAll(() => runDbMigrations());
beforeEach(async () => {
  cloudConfig.delete();
  vi.stubEnv('PROMPTFOO_REMOTE_API_BASE_URL', api);
  await clearEvalTables();
  evaluation = new Eval({}, { id: 'local', author: 'author', prompts: [createCompletedPrompt()] });
  rows([{ id: 'first' }, { id: 'second' }]);
  send.mockImplementation(async () => Response.json({ id: 'remote' }));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

it.each([
  [
    'https://user%40:p@ss@example.com/path?query=value#hash',
    'https://example.com/path?query=value#hash',
  ],
  ['invalid', 'invalid'],
])('removes only login credentials from %s', (input, expected) => {
  expect(stripAuthFromUrl(input)).toBe(expected);
});

it('returns the self-hosted query link for the configured remote app', async () => {
  vi.stubEnv('PROMPTFOO_REMOTE_APP_BASE_URL', 'http://user@192.168.1.1:8080/path');
  expect(await share()).toBe('http://192.168.1.1:8080/path/eval/?evalId=remote');
});

it('does not read blobs or send either kind of share when disabled', async () => {
  useCloud();
  vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'true');
  const store = await prepareBlobStore();
  const { ref } = await storeImage('image');
  const read = vi.spyOn(store, 'getByHash');
  rows([{ response: { output: ref.uri } }]);
  const audit = new ModelAudit({ id: 'scan', modelPath: 'model.pkl' });
  expect(await createShareableModelAuditUrl(audit)).toBeNull();
  expect(await share()).toBeNull();
  expect(send).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

it.each([
  [{ configId: 'template', teamId: 'verified' }, 'verified'],
  [{ teamId: 'unverified' }, 'selected'],
  [{}, 'selected'],
])('scopes lookup and eval upload for metadata %j', async (metadata, expected) => {
  useCloud();
  cloudConfig.setCurrentTeamId('selected', 'org');
  cloudConfig.setCurrentTeamId('foreign', 'other');
  evaluation.config.metadata = metadata;
  expect(await hasEvalBeenShared(evaluation)).toBe(true);
  expect(await share()).toBe(app + '/eval/remote');
  expect(requests()).toEqual([
    ['GET', cloudResults + '/local?teamId=' + expected],
    ['POST', cloudResults],
    ['POST', cloudResults + '/remote/results'],
  ]);
  expect((await body(1)).config.metadata).toEqual({ ...metadata, teamId: expected });
  for (const [request] of send.mock.calls) {
    expect(request.headers.get('x-auth')).toBe('Bearer token');
  }
});

it.each(['preset@example.com', null])(
  'shares the saved author %s or backfills a missing author in a terminal',
  async (author) => {
    const original = process.stdout.isTTY;
    process.stdout.isTTY = true;
    onTestFinished(() => {
      process.stdout.isTTY = original;
    });
    vi.spyOn(envars, 'isCI').mockReturnValue(false);
    setUserEmail(author ? '' : 'stored@example.com');
    vi.mocked(input).mockResolvedValue('unexpected@example.com');
    const record = await Eval.create({}, [], { id: 'saved', author });
    await record.addResult(createEvaluateResult());
    expect(await share(record)).toBe(link);
    expect(input).not.toHaveBeenCalled();
    const expected = author ?? 'stored@example.com';
    expect((await body(0)).author).toBe(expected);
    expect((await Eval.findById(record.id))?.author).toBe(expected);
  },
);

async function restrictedMedia() {
  const copied = await storeImage('another image', 'other');
  const unclassified = await blobs.storeBlob(Buffer.from('unclassified'), 'audio/ogg', {
    evalId: 'local',
  });
  return [copied.ref.uri, unclassified.ref.uri];
}

it('uploads repeated media once per distinct coordinate and shares it again under a new remote ID (#9749)', async () => {
  useCloud();
  cloudConfig.setAuthHeaderName('Authorization');
  vi.stubEnv('PROMPTFOO_SHARE_CHUNK_SIZE', '2');
  const store = await prepareBlobStore();
  const { ref } = await blobs.storeBlob(Buffer.from('clip'), 'audio/ogg', {
    evalId: 'local',
    kind: 'audio',
  });
  const read = vi.spyOn(store, 'getByHash');
  const zero = { testIdx: 0, promptIdx: 0 };
  const coordinates = [zero, {}, { testIdx: 0 }, { promptIdx: 0 }, { testIdx: 3, promptIdx: 2 }];
  const response = { output: ref.uri, images: [{ blobRef: ref }] };
  // Repeat zero concurrently in the first chunk and once in a later chunk.
  rows([zero, ...coordinates, zero].map((position) => ({ ...position, response })));
  for (const evalId of ['remote', 'second-remote']) {
    read.mockClear();
    send
      .mockClear()
      .mockImplementation(async (req) =>
        Response.json(req.url === blobUrl ? { ref } : { id: evalId }),
      );
    expect(await share()).toBe(app + '/eval/' + evalId);
    const uploads = send.mock.calls.map(([req]) => req).filter((req) => req.url === blobUrl);
    expect(uploads).toHaveLength(coordinates.length);
    expect(read.mock.calls.length).toBeLessThanOrEqual(coordinates.length);
    for (const req of uploads) {
      expect(req.method).toBe('POST');
      expect(req.headers.get('authorization')).toBe('Bearer token');
      expect(req.headers.get('content-type')).toBe('application/json');
    }
    expect(await Promise.all(uploads.map((req) => req.json()))).toEqual(
      expect.arrayContaining(
        coordinates.map((position) => ({
          data: 'Y2xpcA==',
          mimeType: 'audio/ogg',
          context: { evalId, ...position, kind: 'audio', location: 'share' },
        })),
      ),
    );
  }
});

it('waits for cloud media with the remote row coordinates on a manual share', async () => {
  useCloud();
  evaluation.config.sharing = false;
  const store = await prepareBlobStore();
  const { ref } = await storeImage('image');
  const media = [ref.uri, ...(await restrictedMedia())];
  const read = vi.spyOn(store, 'getByHash');
  const row = { id: 'with-media', testIdx: 1, promptIdx: 2, response: { output: media } };
  rows([row]);
  const pending = createDeferred<Response>();
  send.mockImplementation(async (request) =>
    request.url === blobUrl ? pending.promise : Response.json({ id: 'remote' }),
  );
  const sharing = share();
  try {
    await vi.waitFor(() => expect(requests()).toContainEqual(['POST', blobUrl]));
    expect(requests()).toEqual([
      ['POST', cloudResults],
      ['POST', cloudResults + '/remote/results'],
      ['POST', blobUrl],
    ]);
    const headers = send.mock.calls[2][0].headers;
    expect(headers.get('x-auth')).toBe('Bearer token');
    expect(headers.has('authorization')).toBe(false);
    expect(await body(2)).toEqual({
      data: 'aW1hZ2U=',
      mimeType: 'image/png',
      context: { evalId: 'remote', testIdx: 1, promptIdx: 2, location: 'share', kind: 'image' },
    });
  } finally {
    pending.resolve(Response.json({ ref }));
    await sharing;
  }
  expect(await sharing).toBe(app + '/eval/remote');
  expect(read.mock.calls).toEqual([[ref.hash]]);
  expect(await body(1)).toEqual([row]);
});

it('reauthorizes and uploads a reference after a transient inline read failure', async () => {
  useCloud();
  vi.stubEnv('PROMPTFOO_SHARE_INLINE_BLOBS', 'true');
  const store = await prepareBlobStore();
  const { ref } = await storeImage('image');
  const lookup = vi.spyOn(blobs, 'getShareAuthorizedBlob');
  vi.spyOn(store, 'getByHash').mockRejectedValueOnce(new Error('read interrupted'));
  rows([{ testIdx: 1, promptIdx: 2, response: { output: ref.uri } }]);
  send.mockImplementation(async () => Response.json({ id: 'remote', ref }));
  await share();
  expect(lookup.mock.calls).toEqual([
    [ref.hash, 'local'],
    [ref.hash, 'local'],
  ]);
  expect(requests().at(-1)).toEqual(['POST', blobUrl]);
  expect((await body(2)).context).toMatchObject({ evalId: 'remote', testIdx: 1, promptIdx: 2 });
});

it('inlines imported audio and preserves explicit bytes and copied references', async () => {
  const store = await prepareBlobStore();
  const { ref } = await blobs.storeBlob(Buffer.from('clip'), 'audio/ogg', {
    evalId: 'local',
    location: 'import',
  });
  const missing = await storeImage('missing');
  await store.deleteByHash(missing.ref.hash);
  const references = [...(await restrictedMedia()), missing.ref.uri];
  const lookup = vi.spyOn(blobs, 'getShareAuthorizedBlob');
  const read = vi.spyOn(store, 'getByHash');
  const output = {
    text: 'listen promptfoo://blob/' + ref.hash.toUpperCase() + ' here',
    clips: [
      { blobRef: { hash: ref.hash }, transcript: 'words' },
      { blobRef: ref, data: 'inline', format: 'opus' },
    ],
    references,
  };
  rows([{ response: { output } }, { response: { output: ref.uri } }]);
  expect(await share()).toBe(link);
  const [message, clip] = await body(1);
  expect(clip.response.output).toBe('data:audio/ogg;base64,Y2xpcA==');
  expect(message.response.output).toEqual({
    text: 'listen data:audio/ogg;base64,Y2xpcA== here',
    clips: [
      { data: 'Y2xpcA==', format: 'ogg', transcript: 'words' },
      { data: 'inline', format: 'opus' },
    ],
    references,
  });
  expect(read.mock.calls.map(([hash]) => hash).sort()).toEqual(
    [ref.hash, missing.ref.hash, missing.ref.hash].sort(),
  );
  expect(lookup.mock.calls.map(([hash]) => 'promptfoo://blob/' + hash).sort()).toEqual(
    [ref.uri, ...references, missing.ref.uri].sort(),
  );
  expect(send).toHaveBeenCalledTimes(2);
});

it('shares the complete row and reports each failed blob lookup or upload', async () => {
  useCloud();
  const store = await prepareBlobStore();
  const names = ['ok', 'missing', 'locked', 'unsupported', 'unavailable', 'invalid', 'lost'];
  const refs = await Promise.all(names.map(async (name) => (await storeImage(name)).ref));
  const [ok, missing, locked] = refs;
  await store.deleteByHash(missing.hash);
  const lookup = blobs.getShareAuthorizedBlob;
  vi.spyOn(blobs, 'getShareAuthorizedBlob').mockImplementation((hash, evalId) =>
    hash === locked.hash ? Promise.reject(new Error('db locked')) : lookup(hash, evalId),
  );
  const media = refs.map((ref) => ref.uri);
  rows([{ response: { output: media } }]);
  const attempts: string[] = [];
  send.mockImplementation(async (request) => {
    if (request.url !== blobUrl) {
      return Response.json({ id: 'remote' });
    }
    const data = Buffer.from((await readUpload(request)).data, 'base64').toString();
    attempts.push(data);
    if (data === 'lost') {
      throw new TypeError('fetch failed');
    }
    if (data === 'invalid') {
      return Response.json({ ref: {} });
    }
    const status = data === 'unsupported' ? 404 : data === 'unavailable' ? 503 : 200;
    return Response.json({ ref: ok }, { status });
  });
  const warn = vi.spyOn(logger, 'warn');
  expect(await share()).toBe(app + '/eval/remote');
  expect(attempts.sort()).toEqual(['invalid', 'lost', 'ok', 'unavailable', 'unsupported']);
  expect((await body(1))[0].response.output).toEqual(media);
  for (const ref of refs.slice(1)) {
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('unavailable'),
      expect.objectContaining({ evalId: 'remote', hash: ref.hash }),
    );
  }
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('6 of 7'));
});

describe('privacy of the shared snapshot and result rows', () => {
  it.each([false, true])(
    'strips response media before blob handling (cloud: %s)',
    async (cloud) => {
      if (cloud) {
        useCloud();
      }
      const store = await prepareBlobStore();
      const { uri: outputUri, hash: outputHash } = (await storeImage('private')).ref;
      const { ref: input } = await storeImage('input');
      const read = vi.spyOn(store, 'getByHash');
      send.mockImplementation(async (request) =>
        Response.json(request.url === blobUrl ? { ref: input } : { id: 'remote' }),
      );
      const dataUrl = 'data:image/png;base64,cHJpdmF0ZSBvdXRwdXQ=';
      const svgUrl = 'data:image/svg+xml,%3Csvg%3Eprivate%20output%3C%2Fsvg%3E';
      const preview = { samples: [outputUri, dataUrl, svgUrl], caption: 'data:ready' };
      const conversationOutput = [
        { text: 'native-conversation-private', thoughtSignature: 'private-signature' },
        { inlineData: { mimeType: 'image/png', data: 'bmF0aXZlLXByaXZhdGU=' } },
        { fileData: { mimeType: 'image/png', fileUri: outputUri } },
      ];
      const metadata = {
        audio: { data: outputUri },
        blobUris: [outputUri],
        preview,
        note: 'keep metadata',
      };
      const row = {
        id: 'media-row',
        testCase: { vars: { input: input.uri } },
        metadata,
        response: {
          output: outputUri,
          providerTransformedOutput: outputUri,
          conversationOutput,
          audio: { data: outputUri },
          video: { url: outputUri },
          images: [{ url: outputUri }],
          metadata,
        },
      };
      evaluation.config = { env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' } };
      rows([row]);

      const before = structuredClone(row);
      await share();

      expect(row).toEqual(before);
      expect(read.mock.calls.map(([hash]) => hash)).toContain(input.hash);
      expect(read.mock.calls.map(([hash]) => hash)).not.toContain(outputHash);
      if (cloud) {
        expect(await body(2)).toMatchObject({ data: 'aW5wdXQ=' });
      }
      const [uploaded] = await body(1);
      expect(uploaded.testCase.vars.input).toBe(
        cloud ? input.uri : 'data:image/png;base64,aW5wdXQ=',
      );
      expect(uploaded.response).toEqual({
        output: '[output stripped]',
        metadata: {
          note: 'keep metadata',
          preview: {
            samples: ['[output stripped]', '[output stripped]', '[output stripped]'],
            caption: 'data:ready',
          },
        },
      });
      expect(uploaded.metadata).toEqual(uploaded.response.metadata);
    },
  );

  it('preserves user media metadata except fields overwritten by the provider', async () => {
    const kept = {
      blobUris: ['ordinary user value'],
      preview: 'data:image/png;base64,dXNlciBpbnB1dA==',
    };
    const metadata = { ...kept, audio: { language: 'English' } };
    const output = 'private-output';
    const media = { audio: { data: 'private-audio' } };
    const first = { testCase: { metadata }, metadata, response: { output } };
    const second = {
      testCase: { metadata },
      metadata: { ...metadata, ...media },
      response: { output, metadata: media },
    };
    const before = structuredClone([first, second]);
    evaluation.config = { env: { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' } };
    rows([first, second]);
    await share();
    await expectUploadsToExclude(/private-/);
    const [plain, overridden] = await body(1);
    expect(plain.metadata).toEqual(metadata);
    expect(overridden.metadata).toEqual(kept);
    for (const row of [plain, overridden]) {
      expect(row.testCase.metadata).toEqual(metadata);
      expect(row.response.output).toBe('[output stripped]');
    }
    expect([first, second]).toEqual(before);
  });

  it('omits the duplicate legacy results from the initial share payload', async () => {
    const oldResults = { results: [{ response: { output: 'private-legacy-output' } }] };
    Object.assign(evaluation, { oldResults });

    await share();

    expect(await body(0)).not.toHaveProperty('oldResults');
    expect(evaluation.oldResults?.results[0].response?.output).toBe('private-legacy-output');
  });

  it.each([false, true])(
    'omits runtime provider paths from uploads (strip data: %s)',
    async (stripData) => {
      if (stripData) {
        vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'true');
        vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'true');
        vi.stubEnv('PROMPTFOO_STRIP_RESPONSE_OUTPUT', 'true');
      }
      const basePath = '/home/alice/project';
      const file = 'file:///home/alice/project/';
      const windows = 'file://C:\\Users\\alice\\project\\';
      const origin = { providerBasePath: basePath + '/tests' };
      const grader = { id: file + 'grader.js', config: { basePath } };
      const assertion = { type: 'llm-rubric', provider: grader } as const;
      const prompt = {
        id: file + 'prompt.txt',
        raw: 'file:///literal/prompt.txt',
        label: 'file:///literal/label.txt',
        provider: 'echo',
        config: { provider: grader },
      };
      const provider = {
        id: file + 'target.js',
        config: {
          basePath,
          temperature: 0,
          tools: file + 'tools.json',
          nested: [{ schema: windows + 'schema.json' }],
        },
      };
      const testCase = {
        provider: provider.id,
        options: {
          provider: {
            text: { id: 'openai:chat:test', config: { basePath, temperature: 0 } },
            embedding: file + 'embedding.js',
            classification: windows + 'classifier.js',
          },
        },
        assert: [{ type: 'assert-set' as const, assert: [assertion] }],
        vars: {
          basePath: 'user-variable',
          nested: { files: [file + 'input.txt', windows + 'image.png'] },
          literal: '/ordinary/user/data',
        },
        metadata: { note: 'private-note', __promptfoo: origin },
        providerOutput: 'private-output',
      };
      evaluation.prompts = [prompt];
      evaluation.config = {
        basePath,
        providers: [provider],
        prompts: [prompt],
        defaultTest: testCase,
        tests: [
          testCase,
          { provider: 'echo', metadata: { __promptfoo: { ...origin, remote: true } } },
        ],
        scenarios: [{ config: [testCase], tests: [testCase] }],
      };
      const row = { id: 'source-row', provider, prompt, testCase, metadata: testCase.metadata };
      const before = structuredClone(row);
      rows([row]);
      await share();

      await expectUploadsToExclude(/home\/alice|Users/);
      const snapshot = await body(0);
      const [uploaded] = await body(1);
      expect(snapshot.config.tests[1].metadata.__promptfoo).toEqual({ remote: true });
      for (const projected of [snapshot.config.prompts[0], snapshot.prompts[0], uploaded.prompt]) {
        expect(projected).toMatchObject({
          id: 'file://prompt.txt',
          provider: 'echo',
          raw: prompt.raw,
          label: prompt.label,
        });
      }
      expect(uploaded.provider).toEqual({
        id: 'file://target.js',
        config: {
          temperature: 0,
          tools: 'file://tools.json',
          nested: [{ schema: 'file://schema.json' }],
        },
      });
      expect(uploaded.testCase.options.provider).toEqual({
        text: { id: 'openai:chat:test', config: { temperature: 0 } },
        embedding: 'file://embedding.js',
        classification: 'file://classifier.js',
      });
      if (stripData) {
        expect(JSON.stringify(uploaded)).not.toContain('private-');
        expect(uploaded.testCase.vars).toBeUndefined();
      } else {
        expect(uploaded.metadata.note).toBe('private-note');
        expect(uploaded.testCase.vars).toEqual({
          basePath: 'user-variable',
          literal: '/ordinary/user/data',
          nested: { files: ['file://input.txt', 'file://image.png'] },
        });
      }
      expect(row).toEqual(before);
    },
  );

  it('removes prompt file roots without losing map entries with matching filenames', async () => {
    const prompts = {
      'file:///home/alice/project/first/prompt.txt': 'first',
      'file:///home/alice/project/second/prompt.txt': 'second',
      'literal prompt': 'literal',
    };
    evaluation.config = { prompts };
    const prompt = {
      id: 'file:///home/alice/project/first/prompt.txt',
      raw: 'content',
      label: 'first',
      provider: 'echo',
    };
    evaluation.prompts = [prompt];

    await share();

    const uploaded = await body(0);
    expect(uploaded.config.prompts).toEqual([
      { raw: 'file://prompt.txt', label: 'first' },
      { raw: 'file://prompt.txt', label: 'second' },
      { raw: 'literal prompt', label: 'literal' },
    ]);
    expect(uploaded.prompts[0]).toEqual({ ...prompt, id: 'file://prompt.txt' });
    await expectUploadsToExclude(/home\/alice/);
    expect(evaluation.config.prompts).toEqual(prompts);
    expect(prompt.id).toBe('file:///home/alice/project/first/prompt.txt');
  });

  it('honors saved strip flags when sharing outside the evaluation scope', async () => {
    vi.stubEnv('PROMPTFOO_STRIP_TEST_VARS', 'false');
    vi.stubEnv('PROMPTFOO_STRIP_METADATA', 'false');
    vi.stubEnv('PROMPTFOO_STRIP_RESPONSE_OUTPUT', 'false');
    const grader = { id: 'echo', prompts: ['private-nested-selector'] };
    const testCase = {
      options: { provider: { text: grader } },
      vars: { input: 'private-input' },
      metadata: { note: 'private-note' },
      providerOutput: 'private-output',
    };
    const provider = { id: () => 'echo', callApi: vi.fn(), prompts: ['private-provider-selector'] };
    const config = {
      providerPromptMap: { echo: ['private-explicit-selector'] },
      providers: [{ id: 'echo', prompts: provider.prompts }],
      env: {
        PROMPTFOO_STRIP_PROMPT_TEXT: 'true',
        PROMPTFOO_STRIP_TEST_VARS: 'true',
        PROMPTFOO_STRIP_METADATA: 'true',
        PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true',
      },
      tests: [testCase],
    };
    evaluation.config = config;
    const before = structuredClone(config);
    await saveTrace();
    evaluation.prompts = [{ raw: 'private-prompt', label: 'public', provider: 'echo' }];
    rows([
      {
        id: 'row',
        testCase,
        provider,
        prompt: { raw: 'Hello', label: 'Greeting', config: { provider: grader } },
        gradingResult: {
          pass: true,
          score: 1,
          reason: 'ok',
          assertion: { type: 'equals', value: 'ok', provider: grader },
        },
      },
    ]);

    await share();
    await expectUploadsToExclude(/private-/);
    expect(await body(1)).toHaveLength(1);
    const [trace] = await body(2);
    expect(trace.metadata).toBeUndefined();
    expect(trace.spans).toMatchObject([
      { name: 'Generate', attributes: { operation: 'provider-call' } },
    ]);
    expect((await body(0)).config.providerPromptMap).toBeUndefined();
    expect(evaluation.config).toEqual(before);
    expect(provider.prompts).toEqual(['private-provider-selector']);
    expect(envars.getEnvBool('PROMPTFOO_STRIP_TEST_VARS')).toBe(false);
  });

  it('redacts SAS and gateway URL credentials from shared config without changing the live provider', async () => {
    const gateway = 'https://gateway.example/v1?tenantClientSecret=short-private-value';
    evaluation.config = {
      basePath: '/home/alice/private-project',
      providers: [{ id: 'openai:chat:test', config: { apiBaseUrl: gateway } }],
      tests: 'az://account/container/tests.yaml?sp=r&sig=private-azure-secret',
      metadata: { documentationUrl: 'HTTPS://Docs.Example?version=2' },
    };

    await share();
    const request = await body(0);
    await expectUploadsToExclude(/private-/);
    expect(request.config.tests).toBe('az://account/container/tests.yaml?sp=r&sig=%5BREDACTED%5D');
    expect(request.config.providers[0].config.apiBaseUrl).toContain('%5BREDACTED%5D');
    expect(request.config.metadata.documentationUrl).toBe('HTTPS://Docs.Example?version=2');
    expect(request.config).not.toHaveProperty('basePath');
    expect(evaluation.config.basePath).toBe('/home/alice/private-project');
    expect(JSON.stringify(evaluation.config)).toContain(gateway);
  });

  it('removes in-memory tracing credentials before sharing to a cloud team', async () => {
    useCloud();
    cloudConfig.setCurrentTeamId('selected', 'org');
    evaluation.config = {
      env: { TEMPO_REFERENCE: 'nested-secret', SAFE_REGION: 'us-west-2' },
      tracing: {
        enabled: true,
        provider: {
          id: 'tempo',
          endpoint: 'https://tempo.example.com/tempo?opaque=endpoint-secret',
          auth: {
            username: 'trace-reader',
            password: 'runtime-password',
            token: 'runtime-token',
          },
          headers: {
            Authorization: 'Bearer runtime-header',
            'X-Tempo-Reader': 'tiny',
            'X-Honeycomb-Team': '{{ env.TEMPO_REFERENCE }}',
            'X-Scope-OrgID': 'tenant-a',
          },
        },
      },
    };

    await share();

    const sharedConfig = (await body(0)).config;
    expect(sharedConfig.tracing.provider).toEqual({
      id: 'tempo',
      endpoint: 'https://tempo.example.com/tempo',
      auth: { username: 'trace-reader' },
      headers: {
        'X-Honeycomb-Team': '{{ env.TEMPO_REFERENCE }}',
        'X-Scope-OrgID': 'tenant-a',
      },
    });
    expect(sharedConfig.env).toEqual({ SAFE_REGION: 'us-west-2' });
    await expectUploadsToExclude(
      /endpoint-secret|runtime-password|runtime-token|runtime-header|nested-secret|"tiny"/,
    );
    expect(evaluation.config.tracing?.provider?.headers?.['X-Tempo-Reader']).toBe('tiny');
  });
});

it('sends tags and trace spans with the cloud snapshot and keeps results in the chunk', async () => {
  useCloud();
  const tags = { 'ci.run-id': '123', 'git.sha': 'abc123' };
  evaluation.config.tags = tags;
  await saveTrace();
  await share();
  expect(await body(0)).toMatchObject({
    config: { tags },
    results: [],
    traces: [{ ...savedTrace, spans: [{ ...savedSpan, status: { code: 'ok' } }] }],
  });
  expect(await body(1)).toEqual([{ id: 'first' }, { id: 'second' }]);
});

it('shares saved traces only with their persisted evaluation, even with the same ID', async () => {
  useCloud();
  const saved = await Eval.create({}, [createCompletedPrompt()], { id: evaluation.id });
  onTestFinished(() => saved.delete());
  await saved.addResult(createEvaluateResult());
  await saveTrace(saved);
  expect(await evaluation.getTotalResultRowCount()).toBe(2);
  expect(await saved.getTotalResultRowCount()).toBe(1);
  await share();
  expect((await body(0)).traces).toEqual([]);
  await expectUploadsToExclude(/private-trace/);
  await share(saved);
  expect((await body(2)).traces).toMatchObject([
    { ...savedTrace, spans: [{ ...savedSpan, status: { code: 'ok' } }] },
  ]);
});

it('keeps no-write results and traces in memory when collecting a share email', async () => {
  useCloud();
  const original = process.stdout.isTTY;
  process.stdout.isTTY = true;
  onTestFinished(() => {
    process.stdout.isTTY = original;
  });
  vi.spyOn(envars, 'isCI').mockReturnValue(false);
  setUserEmail('');
  vi.mocked(input).mockResolvedValue('author@example.com');
  evaluation.author = null;
  await saveTrace();
  const save = vi.spyOn(evaluation, 'save');
  await share();
  expect(save).not.toHaveBeenCalled();
  expect(evaluation.persisted).toBe(false);
  expect(await body(0)).toMatchObject({ author: 'author@example.com', traces: [savedTrace] });
  expect(await body(1)).toEqual([{ id: 'first' }, { id: 'second' }]);
});

it('does not create a snapshot without any result rows', async () => {
  rows([]);
  expect(await share()).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('uses each server-assigned ID for a fresh self-hosted share', async () => {
  for (const id of ['one', 'two']) {
    send.mockResolvedValueOnce(Response.json({ id }));
    expect(await share()).toBe('https://promptfoo.app/eval/' + id);
    expect(requests().at(-1)).toEqual(['POST', localResults + '/' + id + '/results']);
  }
});

it.each([403, 200])(
  'stops before sending rows when snapshot status %i yields no ID',
  async (status) => {
    send.mockResolvedValueOnce(Response.json({}, { status }));
    expect(await share()).toBeNull();
    expect(requests()).toEqual([['POST', localResults]]);
  },
);

describe('adaptive result upload', () => {
  const chunkUrl = localResults + '/remote/results';
  const uploadedIds = () =>
    Promise.all(
      send.mock.calls
        .filter(([request]) => request.url === chunkUrl)
        .map(async ([request]) => (await readUpload(request)).map((row: { id: string }) => row.id)),
    );

  it('uploads multiple prompts per case in configured chunks and counts every result in progress', async () => {
    vi.stubEnv('PROMPTFOO_SHARE_CHUNK_SIZE', '2');
    const prompts = [createCompletedPrompt('left'), createCompletedPrompt('right')];
    const saved = await Eval.create({}, prompts, { author: 'author' });
    const [left, right, last] = await EvalResult.createManyFromEvaluateResult(
      [{}, { promptIdx: 1 }, { testIdx: 5 }].map(createEvaluateResult),
      saved.id,
    );
    const progress = vi.spyOn(logger, 'info');
    expect(await share(saved)).toBe(link);
    expect(await body(0)).toMatchObject({ results: [], traces: [] });
    expect((await uploadedIds()).map((ids) => ids.sort())).toEqual([
      [left.id, right.id].sort(),
      [last.id],
    ]);
    expect(progress).toHaveBeenCalledWith(expect.stringContaining('3/3 results shared'));
  });

  it.each(['413', 'network'])(
    'splits after %s and sends every accepted row once',
    async (reason) => {
      rows([{ id: 'a' }, { id: 'b' }, { id: 'c' }]);
      const accepted: string[] = [];
      send.mockImplementation(async (request) => {
        const { url } = request;
        if (url === localResults) {
          return Response.json({ id: 'remote' });
        }
        if (url !== chunkUrl) {
          throw new Error('unexpected URL: ' + url);
        }
        const batch = (await readUpload(request)) as Array<{ id: string }>;
        if (batch.length > 1) {
          if (reason === 'network') {
            throw new TypeError('fetch failed');
          }
          return new Response(null, { status: 413 });
        }
        accepted.push(batch[0].id);
        return new Response(null, { status: 204 });
      });
      expect(await share()).toBe(link);
      expect((await uploadedIds())[0]).toEqual(['a', 'b', 'c']);
      expect(accepted).toEqual(['a', 'b', 'c']);
    },
  );

  const pair = ['first', 'second'];
  it.each([
    {
      failure: 'oversized row after splitting',
      statuses: [413, 204, 413],
      chunks: [pair, ['first'], ['second']],
    },
    { failure: 'server error before splitting', statuses: [500], chunks: [pair] },
  ])('rolls back the remote eval on $failure', async ({ statuses, chunks }) => {
    send.mockResolvedValueOnce(Response.json({ id: 'remote' }));
    for (const status of statuses) {
      send.mockResolvedValueOnce(new Response(null, { status }));
    }
    expect(await share()).toBeNull();
    expect(await uploadedIds()).toEqual(chunks);
    expect(requests()).toEqual([
      ['POST', localResults],
      ...chunks.map(() => ['POST', chunkUrl]),
      ['DELETE', localResults + '/remote'],
    ]);
  });
});

describe('self-hosted trace transfer', () => {
  const url = localResults + '/remote/traces';
  const trace = { ...savedTrace, spans: [savedSpan] };
  function traces(values: Awaited<ReturnType<Eval['getTraces']>>) {
    vi.spyOn(evaluation, 'getTraces').mockResolvedValue(values);
  }
  const batches = () =>
    Promise.all(send.mock.calls.filter(([r]) => r.url === url).map(([r]) => readUpload(r)));

  it('remaps results, metadata and traceparent without leaking source IDs or secrets', async () => {
    const traceId = 'a'.repeat(32);
    const metadata = { evaluationId: 'local', traceId };
    const suffix = '-' + 'b'.repeat(16) + '-01';
    rows([
      { ...metadata, metadata, response: { metadata }, testCase: { metadata } },
      { evaluationId: 'local' },
    ]);
    traces([
      {
        ...trace,
        traceId,
        metadata: { ...metadata, authorization: 'Bearer secret' },
        spans: [
          {
            ...savedSpan,
            attributes: {
              'evaluation.id': 'local',
              'promptfoo.eval.id': 'local',
              'promptfoo.trace_id': traceId,
              traceparent: '00-' + traceId + suffix,
            },
          },
        ],
      },
    ]);
    expect(await share()).toBe(link);
    const [[sent]] = await batches();
    const remote = { evaluationId: 'remote', traceId: sent.traceId };
    expect(sent).toMatchObject({
      ...remote,
      metadata: remote,
      spans: [
        {
          attributes: {
            'evaluation.id': 'remote',
            'promptfoo.eval.id': 'remote',
            'promptfoo.trace_id': sent.traceId,
            traceparent: '00-' + sent.traceId + suffix,
          },
        },
      ],
    });
    expect(await body(1)).toMatchObject([
      {
        ...remote,
        metadata: remote,
        response: { metadata: remote },
        testCase: { metadata: remote },
      },
      { evaluationId: 'remote' },
    ]);
    await expectUploadsToExclude(new RegExp(traceId + '|Bearer secret'));
  });

  it('drops metadata too deeply nested to sanitize', async () => {
    let metadata: Record<string, unknown> = {};
    for (let i = 0; i < 3000; i++) {
      metadata = { next: metadata };
    }
    traces([{ ...trace, metadata }]);
    expect(await share()).toBe(link);
    expect((await batches())[0][0].metadata).toBeUndefined();
  });

  it.each([
    [404, 'No route', false],
    [405, 'No route', false],
    [404, 'Eval not found', true],
    [400, 'secret invalid trace', false],
  ] as const)(
    'handles HTTP %i (%s) without logging remote errors',
    async (status, error, rollback) => {
      const warn = vi.spyOn(logger, 'warn');
      traces([trace]);
      send.mockImplementation(async (request) =>
        request.url === url
          ? Response.json({ error }, { status })
          : Response.json({ id: 'remote' }),
      );
      expect(await share()).toBe(rollback ? null : link);
      expect(requests().some(([method]) => method === 'DELETE')).toBe(rollback);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret invalid trace');
    },
  );

  it('does not fan out failed network requests', async () => {
    traces([trace, { ...trace, traceId: 'another' }]);
    send.mockImplementation(async (request) => {
      if (request.url === url) {
        throw new Error('ETIMEDOUT');
      }
      return Response.json({ id: 'remote' });
    });
    expect(await share()).toBe(link);
    expect(await batches()).toHaveLength(1);
  });

  it.each([0, 600_000])(
    'only uploads accepted trace media after invalid records (%i bytes of padding)',
    async (size) => {
      await prepareBlobStore();
      const bad = await storeImage('bad');
      const good = await storeImage('good');
      traces(
        [bad, good].map(({ ref }, i) => ({
          ...trace,
          traceId: String(i),
          metadata: { media: ref.uri, padding: 'x'.repeat(size) },
        })),
      );
      send.mockImplementation(async (request) => {
        if (request.url === url && (await readUpload(request))[0].metadata.media === bad.ref.uri) {
          return new Response('', { status: 400 });
        }
        return Response.json({ id: 'remote', ref: good.ref });
      });
      expect(await share()).toBe(link);
      expect(await batches()).toHaveLength(size ? 2 : 3);
      expect(requests().filter(([, url]) => url === blobUrl)).toHaveLength(1);
      expect((await body(send.mock.calls.length - 1)).data).toBe(
        Buffer.from('good').toString('base64'),
      );
    },
  );

  it.each([
    [10001, 0],
    [2, 600_000],
    [2, 0],
  ])(
    'segments %i spans with %i padding bytes and sends metadata only until accepted',
    async (count, size) => {
      const spans = Array.from({ length: count }, (_, i) => ({
        spanId: String(i),
        name: 's',
        startTime: 1,
        attributes: { padding: 'x'.repeat(size) },
      }));
      traces([{ ...trace, spans }]);
      const split = count === 2 && size === 0;
      if (split) {
        send.mockImplementation(async (request) => {
          if (request.url === url && (await readUpload(request))[0].spans.length > 1) {
            return new Response('', { status: 413 });
          }
          return Response.json({ id: 'remote' });
        });
      }
      expect(await share()).toBe(link);
      const accepted = (await batches()).slice(split ? 1 : 0).flat();
      expect(accepted.length).toBeGreaterThan(1);
      expect(accepted.flatMap((t) => t.spans)).toHaveLength(count);
      expect(accepted[0].metadata).toMatchObject(trace.metadata);
      expect(accepted.slice(1).every((t) => !t.metadata && t.traceId === accepted[0].traceId)).toBe(
        true,
      );
    },
  );

  it('bounds span counts and bytes across heterogeneous trace chunks', async () => {
    const spans = Array.from({ length: 21 }, (_, i) => ({
      spanId: String(i),
      name: '',
      startTime: 0,
    }));
    traces(
      Array.from({ length: 1010 }, (_, i) => ({
        ...trace,
        spans,
        traceId: String(i),
        metadata: i >= 1000 ? { padding: 'x'.repeat(200_000) } : undefined,
      })),
    );
    expect(await share()).toBe(link);
    const sent = await batches();
    expect(sent.flat()).toHaveLength(1010);
    for (const batch of sent) {
      expect(batch.length * spans.length).toBeLessThanOrEqual(20_000);
      expect(Buffer.byteLength(JSON.stringify(batch))).toBeLessThanOrEqual(0.9 * 1024 * 1024);
    }
  });

  it.each([false, true])(
    'retains result coordinates when inline media is also referenced in multiple traces (cloud %s)',
    async (cloud) => {
      if (cloud) {
        useCloud();
      }
      await prepareBlobStore();
      vi.stubEnv('PROMPTFOO_SHARE_INLINE_BLOBS', 'true');
      vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'true');
      const { ref } = await storeImage('inline');
      rows([{ testIdx: 2, promptIdx: 3, response: { output: ref.uri } }]);
      traces(
        ['one', 'two'].map((traceId) => ({ ...trace, traceId, metadata: { media: ref.uri } })),
      );
      expect(await share()).toBeTruthy();
      expect((await body(1))[0].response.output).toMatch(/^data:image/);
      expect(requests().filter(([, url]) => url === blobUrl)).toHaveLength(1);
      expect((await body(send.mock.calls.length - 1)).context).toMatchObject({
        evalId: 'remote',
        testIdx: 2,
        promptIdx: 3,
      });
    },
  );
});

it.each(['result', 'inline with trace', 'trace'])(
  'bounds concurrent %s uploads after sharing the rows',
  async (kind) => {
    await prepareBlobStore();
    vi.stubEnv('PROMPTFOO_SHARE_INLINE_BLOBS', String(kind === 'inline with trace'));
    const { ref } = await storeImage('shared');
    const indexes = [0, 1, 2, 3, 4];
    if (kind !== 'trace') {
      rows(indexes.map((testIdx) => ({ testIdx, response: { output: ref.uri } })));
    }
    if (kind !== 'result') {
      vi.spyOn(evaluation, 'getTraces').mockResolvedValue(
        indexes.map((testIdx) => ({
          ...savedTrace,
          traceId: String(testIdx),
          spans: [],
          metadata: { media: ref.uri, testIdx },
        })),
      );
    }
    const gate = createDeferred<void>();
    let attempted = 0;
    send.mockImplementation(async (request) => {
      if (request.url === blobUrl) {
        attempted++;
        await gate.promise;
      }
      return Response.json({ id: 'remote', ref });
    });
    const sharing = share();
    try {
      await vi.waitFor(() => expect(attempted).toBe(4), { timeout: 10000 });
      expect(requests()[1]).toEqual(['POST', localResults + '/remote/results']);
    } finally {
      gate.resolve();
      await sharing;
    }
    expect(attempted).toBe(5);
  },
);

it('rejects an invalid self-hosted URL before sending a request', async () => {
  evaluation.config.sharing = { apiBaseUrl: 'not-a-url' };
  expect(await share()).toBeNull();
  expect(send).not.toHaveBeenCalled();
});

it('retains a shared evaluation if final media transfer fails', async () => {
  vi.spyOn(ShareBlobUploads.prototype, 'upload').mockRejectedValueOnce(new Error('failed'));
  expect(await share()).toBe(link);
  expect(requests().map(([method]) => method)).toEqual(['POST', 'POST']);
});
