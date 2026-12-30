import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { storeBlob } from '../../../src/blobs';
import * as database from '../../../src/database';
import {
  blobAssetsTable,
  blobReferencesTable,
  evalResultsTable,
  evalsTable,
} from '../../../src/database/tables';
import { runDbMigrations } from '../../../src/migrate';
import { createApp } from '../../../src/server/server';
import { prepareBlobStore } from '../../blobs/localStore';
import { clearEvalTables } from '../../util/evalDb';
import { setupTestServer } from '../../util/testServer';

vi.mock('../../../src/blobs/constants', async (original) => ({
  ...(await original<typeof import('../../../src/blobs/constants')>()),
  BLOB_MAX_BASE64_SIZE: 1024,
}));
const api = setupTestServer(createApp, runDbMigrations);
const root = '/api/blobs/';
const library = root + 'library';
const picker = library + '/evals';
const signed = 'https://storage.example/';
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5K0AAAAASUVORK5CYII=',
  'base64',
);
const wav = Buffer.from(
  'UklGRiwAAABXQVZFZm10IBAAAAABAAEAwF0AAIC7AAACABAAZGF0YQgAAAABAAIAAwAEAA==',
  'base64',
);
const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64');
const registeredAt = 1704067200000;
const date = '2024-01-01T00:00:00.000Z';
const description = 'Review 30%_\\done';
const latest = 'latest-evaluation';

let storage: Awaited<ReturnType<typeof prepareBlobStore>>;
let db: Awaited<ReturnType<typeof database.getDb>>;

beforeEach(async () => {
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'false');
  db = await database.getDb();
  await clearEvalTables();
  storage = await prepareBlobStore();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const download = (hash: string) => api.get(root + hash).query({ evalId: 'local' });

async function inline(url: string, mime: string) {
  const res = await api
    .get(url)
    .expect(200)
    .expect('Content-Type', mime)
    .expect('X-Content-Type-Options', 'nosniff');
  expect(res.headers['content-disposition']).toBeUndefined();
  return res.body;
}

async function save(data: Buffer, mime: string, evalId?: string) {
  const { ref } = await storeBlob(data, mime, { evalId, location: 'import' });
  return ref.hash;
}

async function list(query: Record<string, unknown> = {}, path = library) {
  const { body } = await api.get(path).query(query).expect(200);
  expect(body.success).toBe(true);
  return body.data;
}

it('hides the library, picker and stored files when storage is disabled', async () => {
  const hash = await save(png, 'image/png', 'local');
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'true');
  const read = vi.spyOn(storage, 'getByHash');
  expect(await list()).toEqual({ items: [], total: 0, hasMore: false, blobStorageEnabled: false });
  expect(await list({}, picker)).toEqual([]);
  await download(hash).expect(404, { error: 'Blob storage disabled' });
  expect(read).not.toHaveBeenCalled();
});

describe('serving stored bytes', () => {
  it('requires both the requested asset and a reference to that hash before reading storage', async () => {
    await save(gif, 'image/gif', 'other');
    const hash = (await storage.store(png, 'image/png')).ref.hash;
    const read = vi.spyOn(storage, 'getByHash');
    const sign = vi.spyOn(storage, 'getUrl');
    await download(hash).expect(404, { error: 'Blob not found' });
    await save(png, 'image/png');
    await download(hash).expect(403, { error: 'Not authorized to access this blob' });
    expect(read).not.toHaveBeenCalled();
    expect(sign).not.toHaveBeenCalled();

    await save(png, 'image/png', 'local');
    await api.get(root + hash).expect(400);
    await db.insert(blobReferencesTable).values({ id: 'copied', blobHash: hash, evalId: 'other' });
    await api
      .get(root + hash)
      .query({ evalId: 'other' })
      .expect(403);
    expect((await list({ evalId: 'other', hash })).items).toEqual([]);
    expect((await list({ hash })).items[0].context.evalId).toBe('local');
    expect(read).not.toHaveBeenCalled();
    const res = await download(hash)
      .set('Range', 'bytes=2-4')
      .expect(200)
      .expect('Content-Type', 'image/png')
      .expect('Content-Length', '68')
      .expect('Cache-Control', 'private, no-store')
      .expect('Accept-Ranges', 'none')
      .expect('X-Content-Type-Options', 'nosniff');
    expect(res.headers['content-range']).toBeUndefined();
    expect(res.body).toEqual(png);
    expect(read).toHaveBeenCalledExactlyOnceWith(hash);
  });

  it('serves registered MIME with retained bytes when the passive types disagree', async () => {
    await storage.store(png, 'image/jpeg');
    const hash = await save(png, 'image/png', 'local');
    await db.update(blobAssetsTable).set({ provider: 's3' });
    const sign = vi.spyOn(storage, 'getUrl').mockResolvedValue(signed);
    const read = vi.spyOn(storage, 'getByHash');
    expect(await inline(root + hash + '?evalId=local', 'image/png')).toEqual(png);
    expect(sign).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledExactlyOnceWith(hash);
  });

  it.each([
    'IMAGE/AVIF',
    'image/jpeg',
    'image/png',
    'image/webp',
    'video/mp4',
    'video/ogg',
    'video/webm',
    'audio/wav',
    'audio/x-custom',
  ])('serves registered %s bytes inline or redirects to their signed URL', async (mime) => {
    await storage.store(png, mime.toUpperCase());
    const hash = await save(png, mime, 'local');
    expect(await inline(root + hash + '?evalId=local', mime.toLowerCase())).toEqual(png);

    await db.update(blobAssetsTable).set({ provider: 's3' });
    vi.spyOn(storage, 'getUrl').mockImplementation(async (key) => signed + key);
    const read = vi.spyOn(storage, 'getByHash');
    await download(hash)
      .expect(302)
      .expect('Location', signed + hash);
    expect(read).toHaveBeenCalledExactlyOnceWith(hash);
  });

  it.each([
    'text/html',
    'image/svg+xml',
    'application/xhtml+xml',
    'application/xml',
    'application/pdf',
    'text/plain',
    'application/json',
    'application/octet-stream',
    'application/x-custom',
    'audio/wav.html',
  ])('forces a download for %s even when storage can issue a signed URL', async (mime) => {
    const hash = await save(Buffer.from('{}'), mime, 'local');
    await db.update(blobAssetsTable).set({ provider: 's3' });
    const sign = vi.spyOn(storage, 'getUrl').mockResolvedValue(signed);
    await download(hash)
      .expect(200)
      .expect('Content-Type', 'application/octet-stream')
      .expect('Content-Disposition', 'attachment')
      .expect('X-Content-Type-Options', 'nosniff');
    expect(sign).not.toHaveBeenCalled();
  });

  it('rejects a storage response containing text in place of bytes', async () => {
    const hash = await save(png, 'image/png', 'local');
    const { metadata } = await storage.getByHash(hash);
    vi.spyOn(storage, 'getByHash').mockResolvedValue({
      data: 'private text' as unknown as Buffer,
      metadata,
    });
    await download(hash).expect(500, { error: 'Failed to serve blob' });
  });

  it('serves local bytes after signing failure and returns 404 for missing bytes', async () => {
    const hash = await save(png, 'image/png', 'local');
    const sign = vi
      .spyOn(storage, 'getUrl')
      .mockRejectedValueOnce(new Error('private storage details'))
      .mockResolvedValue(signed);
    const missing = { error: 'Blob not found' };
    await db.update(blobAssetsTable).set({ provider: 's3' });
    expect((await download(hash).expect(200)).body).toEqual(png);
    await storage.deleteByHash(hash);
    await download(hash).expect(404, missing);
    expect(sign).toHaveBeenCalledOnce();
  });
});

async function seedLibrary() {
  await db.insert(evalsTable).values([
    { id: 'first', description, createdAt: registeredAt, results: {}, config: {} },
    { id: latest, createdAt: registeredAt + 1000, results: {}, config: {} },
  ]);
  // Equal timestamps, reverse hash insertion order and reverse lexical reference IDs.
  const second = await save(gif, 'image/gif', 'first');
  const hash = await save(png, 'image/png');
  const other = await save(Buffer.from('PDF'), 'application/pdf', latest);
  await save(Buffer.from('orphan'), 'image/png');
  await db.update(blobAssetsTable).set({ createdAt: registeredAt });
  const ref = {
    kind: 'image' as const,
    blobHash: hash,
    location: 'response',
    testIdx: 0,
    promptIdx: 0,
    createdAt: registeredAt,
  };
  await db.insert(blobReferencesTable).values([
    { ...ref, id: 'z', evalId: 'first' },
    { ...ref, id: 'a', evalId: latest, testIdx: 2, promptIdx: 3 },
  ]);
  return { hash, second, other };
}

it('paginates unique referenced images with deterministic ties and independent size sorting', async () => {
  const { hash, second, other } = await seedLibrary();
  const query = { type: 'image', limit: 1 };
  const first = await list(query);
  const next = await list({ ...query, offset: 1 });
  expect(first).toMatchObject({
    items: [{ hash, context: { evalId: latest } }],
    total: 2,
    hasMore: true,
  });
  expect(next).toMatchObject({ items: [{ hash: second }], total: 2, hasMore: false });
  const sorted = await list({ type: 'image', sortField: 'sizeBytes', sortOrder: 'asc' });
  expect(sorted).toMatchObject({ items: [{ hash: second }, { hash }], total: 2, hasMore: false });
  expect(await inline(sorted.items[0].url, 'image/gif')).toEqual(gif);
  expect(await inline(sorted.items[1].url, 'image/png')).toEqual(png);
  expect(
    await list({ sortField: 'sizeBytes', sortOrder: 'asc', offset: 1, limit: 1 }),
  ).toMatchObject({
    items: [{ hash: second }],
    total: 3,
    hasMore: true,
  });
  expect(await list({ type: 'other' })).toMatchObject({
    items: [{ hash: other, kind: 'other' }],
    total: 1,
  });
  expect(await list({ type: 'audio' })).toEqual({ items: [], total: 0, hasMore: false });
});

async function registerOld(hash: string) {
  await db
    .insert(blobAssetsTable)
    .values({ hash, sizeBytes: wav.length, mimeType: 'audio/wav', provider: storage.providerId });
  await db
    .insert(blobReferencesTable)
    .values({ id: 'legacy', kind: 'audio', blobHash: hash, evalId: 'local' });
}

it('serves uppercase stored hashes and SQL timestamps without a matching result', async () => {
  const hash = 'F654FB928697C8BBE75AA400A4912E9C25C1AD9F7B8E5FF39700FE4CB7520E6F';
  const file = storage.getFilePath(hash);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, wav);
  await registerOld(hash);
  await db.run("UPDATE blob_assets SET created_at = '2021-02-03 04:05:06'");
  const { items } = await list({ hash, type: 'audio' });
  expect(items).toMatchObject([{ hash, kind: 'audio', createdAt: '2021-02-03T04:05:06.000Z' }]);
  expect(items[0].context).toEqual({ evalId: 'local' });
  expect(await inline(items[0].url, 'audio/wav')).toEqual(wav);
});

it.each(['a'.repeat(63), 'x'.repeat(64)])(
  'refuses malformed stored hash %s in library responses',
  async (hash) => {
    await registerOld(hash);
    await api.get(library).expect(500, { error: 'Failed to list media library' });
  },
);

it('filters by evaluation and joins its matching result, returning heavy fields only for details', async () => {
  const { hash } = await seedLibrary();
  const grade = { pass: false, score: 0, reason: 'Incorrect' };
  const second = { pass: true, score: 1, reason: 'Valid shape' };
  const result = {
    evalId: 'first',
    testIdx: 0,
    promptIdx: 0,
    success: false,
    score: 0,
    latencyMs: 0,
    cost: 0,
    provider: { id: 'assistant', label: 'Model' },
    prompt: { raw: 'draw {{shape}}', label: 'shape' },
    testCase: { vars: { shape: 'square', n: 0 } },
    gradingResult: {
      ...grade,
      componentResults: [
        { ...grade, assertion: { type: 'equals' as const, value: 'square' } },
        second,
      ],
    },
  };
  await db.insert(evalResultsTable).values([
    { ...result, id: 'wrong-prompt', promptIdx: 1 },
    { ...result, id: 'wrong-test', testIdx: 1 },
    { ...result, id: 'matched' },
    {
      ...result,
      id: 'legacy',
      evalId: latest,
      testIdx: 2,
      promptIdx: 3,
      success: true,
      score: 0.9,
      latencyMs: 500,
      cost: 0.01,
    },
  ]);
  await db.run("UPDATE eval_results SET provider = '\"legacy provider\"' WHERE id = 'legacy'");
  const context = {
    evalId: 'first',
    evalDescription: description,
    provider: 'Model',
    testIdx: 0,
    promptIdx: 0,
    location: 'response',
    pass: false,
    score: 0,
  };
  const item = {
    hash,
    url: root + hash + '?evalId=first',
    mimeType: 'image/png',
    sizeBytes: 68,
    kind: 'image',
    createdAt: date,
    context,
  };
  expect(await list({ evalId: 'first', limit: 1 })).toEqual({
    items: [item],
    total: 2,
    hasMore: true,
  });
  const detail = {
    ...context,
    prompt: 'draw {{shape}}',
    variables: { shape: 'square', n: '0' },
    latencyMs: 0,
    cost: 0,
    graderResults: [
      { name: 'equals', ...grade },
      { name: 'Grader 2', ...second },
    ],
  };
  expect(await list({ evalId: 'first', hash })).toEqual({
    items: [{ ...item, context: detail }],
    total: 1,
    hasMore: false,
  });
  await db.run("UPDATE blob_assets SET created_at = 1704067200 WHERE mime_type = 'image/png'");
  const {
    items: [shared],
  } = await list({ hash });
  expect(shared.createdAt).toBe(date);
  expect(shared.context).toMatchObject({
    evalId: latest,
    testIdx: 2,
    promptIdx: 3,
    provider: 'legacy provider',
    pass: true,
    score: 0.9,
    latencyMs: 500,
    cost: 0.01,
  });
});

it('offers distinct referenced evaluations and searches literally by description or ID', async () => {
  await seedLibrary();
  const recent = {
    evalId: latest,
    description: 'Eval latest-e',
    createdAt: '2024-01-01T00:00:01.000Z',
  };
  const first = { evalId: 'first', description, createdAt: date };
  expect(await list({ search: '' }, picker)).toEqual([recent, first]);
  expect(await list({ limit: 1 }, picker)).toEqual([recent]);
  for (const search of ['%', '_', '\\', 'view']) {
    expect(await list({ search }, picker)).toEqual([first]);
  }
  expect(await list({ search: 'evaluation' }, picker)).toEqual([recent]);
});

it('bounds eval picker results while allowing the 501st item used to detect truncation', async () => {
  const blobHash = await save(png, 'image/png');
  const evals = Array.from({ length: 502 }, (_, n) => ({ id: String(n), config: {}, results: {} }));
  await db.insert(evalsTable).values(evals);
  await db
    .insert(blobReferencesTable)
    .values(evals.map(({ id }) => ({ id, blobHash, evalId: id, location: 'import' })));
  expect(await list({ limit: 501 }, picker)).toHaveLength(501);
});

it('rejects traversal, invalid library filters and oversized picker requests', async () => {
  await api.get(root + '..%2Fetc%2Fpasswd').expect(400);
  const error = { success: false, error: 'Invalid query parameters' };
  for (const query of [{ type: 'document' }, { limit: 101 }, { hash: 'x'.repeat(64) }]) {
    await api.get(library).query(query).expect(400, error);
  }
  await api.get(picker).query({ limit: 502 }).expect(400, error);
  await api
    .get(picker)
    .query({ search: 'x'.repeat(201) })
    .expect(400, error);
});

it('returns public errors when a library query fails', async () => {
  vi.spyOn(database, 'getDb').mockRejectedValue(new Error('private database details'));
  await api.get(library).expect(500, { error: 'Failed to list media library' });
  await api.get(picker).expect(500, { error: 'Failed to list evals' });
});

describe('uploading shared blobs', () => {
  const context = { evalId: 'local', kind: 'video', location: 'share', promptIdx: 1, testIdx: 2 };
  const upload = { data: png.toString('base64'), mimeType: 'image/png', context };
  it.each([
    ['image/png', 'image/png', 'image'],
    ['image/svg+xml', 'application/octet-stream', 'other'],
    ['text/html', 'application/octet-stream', 'other'],
  ])('stores %s with safe MIME and derived kind', async (mimeType, stored, kind) => {
    const { body } = await api
      .post(root)
      .send({ ...upload, mimeType })
      .expect(200);
    expect(body.ref.mimeType).toBe(stored);
    expect(await db.select().from(blobReferencesTable)).toMatchObject([
      { ...context, kind, blobHash: body.ref.hash },
    ]);
    await download(body.ref.hash).expect(200);
  });
  it('rejects missing ownership, invalid encoding, oversized data and disabled storage', async () => {
    const sign = vi.spyOn(storage, 'store');
    await api
      .post(root)
      .send({ ...upload, data: 'A'.repeat(1025) })
      .expect(413);
    await api
      .post(root)
      .send({ ...upload, context: undefined })
      .expect(400);
    await api
      .post(root)
      .send({ ...upload, context: { evalId: 'missing' } })
      .expect(404);
    for (const data of ['AB==', '==', '%bad']) {
      await api
        .post(root)
        .send({ ...upload, data })
        .expect(400);
    }
    vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'true');
    await api
      .post(root)
      .send({ ...upload, context: { evalId: 'missing' } })
      .expect(404);
    expect(sign).not.toHaveBeenCalled();
  });
});
