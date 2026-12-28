import fs from 'fs';
import path from 'path';

import { createClient } from '@libsql/client/node';
import { Command } from 'commander';
import { sql } from 'drizzle-orm';
import express from 'express';
import request from 'supertest';
import { beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
  getBlobByHash,
  getShareAuthorizedBlob,
  resetBlobStorageProvider,
  setBlobStorageProvider,
  storeBlob,
} from '../../src/blobs';
import * as blobRefs from '../../src/blobs/blobRefs';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { importCommand } from '../../src/commands/import';
import { getDb, getDbSignalPath } from '../../src/database/index';
import { hasDeleteComponent, readSignalEvalId, readSignalFile } from '../../src/database/signal';
import { evalsTable } from '../../src/database/tables';
import { clearUserEmail, getAuthor, setUserEmail } from '../../src/globalConfig/accounts';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { blobsRouter } from '../../src/server/routes/blobs';
import { TraceStore } from '../../src/tracing/store';
import { ResultFailureReason } from '../../src/types/index';
import { setConfigDirectoryPath } from '../../src/util/config/manage';
import { sha256 } from '../../src/util/createHash';
import { getStandaloneEvals } from '../../src/util/database';
import { createOutputData } from '../../src/util/output';
import { oldStyleEval } from '../factories/data/eval/database_records';
import { clearEvalTables } from '../util/evalDb';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/telemetry');

const fixture = (name: string) => path.join(__dirname, '../__fixtures__', name);
const sampleFile = fixture('sample-export.json');
const sample = () => JSON.parse(fs.readFileSync(sampleFile, 'utf8'));
let directory: string;

beforeAll(async () => {
  await runDbMigrations();
});

beforeEach(async () => {
  const previousExitCode = process.exitCode;
  directory = createTempDir('promptfoo-import-');
  setConfigDirectoryPath(directory);
  onTestFinished(() => {
    vi.restoreAllMocks();
    setConfigDirectoryPath(undefined);
    removeTempDir(directory);
    process.exitCode = previousExitCode;
  });
  vi.spyOn(logger, 'error');
  vi.spyOn(logger, 'warn');

  const db = await getDb();
  await db.run('DELETE FROM blob_references');
  await db.run('DELETE FROM blob_assets');
  await db.run('DELETE FROM spans');
  await db.run('DELETE FROM traces');
  await clearEvalTables();
});

async function importFile(file: string, ...flags: string[]) {
  process.exitCode = 0;
  const program = new Command();
  importCommand(program);
  await program.parseAsync(['import', ...flags, file], { from: 'user' });
  return process.exitCode;
}

function importData(data: unknown, ...flags: string[]) {
  const file = path.join(directory, 'input.json');
  fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  return importFile(file, ...flags);
}

it('reports a missing file', async () => {
  expect(await importFile(path.join(directory, 'missing.json'))).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('ENOENT'));
});

it('rejects result rows without a current version or legacy table', async () => {
  expect(
    await importData({
      id: 'unsupported',
      config: {},
      results: { results: [{ success: true, response: { output: 'answer' } }] },
    }),
  ).toBe(1);
  expect(logger.error).toHaveBeenCalledWith(
    expect.stringContaining('Unsupported eval export results format'),
  );
  expect(await Eval.getMany()).toEqual([]);
});

it('preserves the exported identity, prompts and rows and derives variables without a media scan', async () => {
  const scan = vi.spyOn(blobRefs, 'collectBlobHashes');
  onTestFinished(mockProcessEnv({ PROMPTFOO_API_KEY: 'local-key' }));
  onTestFinished(clearUserEmail);
  setUserEmail('local@example.com');
  const data = sample();
  const { evalId, config, metadata } = data;
  expect(getAuthor(metadata.author)).toBe('local@example.com');

  expect(await importFile(sampleFile)).toBe(0);
  expect(scan).not.toHaveBeenCalled();
  const imported = await Eval.findById(evalId);
  expect(imported).toMatchObject({
    id: evalId,
    author: metadata.author,
    createdAt: Date.parse(metadata.evaluationCreatedAt),
    config: { description: config.description, providers: config.providers },
    vars: ['riddle'],
  });
  expect(readSignalEvalId()).toBe(evalId);
  const { results } = await createOutputData(imported!, null);
  expect(results).toMatchObject({ version: 3, prompts: data.results.prompts });
  expect(results.results).toHaveLength(4);
  for (const { id: _id, ...row } of data.results.results) {
    const cell = results.results.find(
      (r) => r.testIdx === row.testIdx && r.promptIdx === row.promptIdx,
    );
    expect(cell).toMatchObject(row);
  }

  delete data.metadata.author;
  data.evalId = 'unknown-author';
  expect(await importData(data)).toBe(0);
  expect((await Eval.findById(data.evalId))?.author).toBeNull();
});

it('prioritizes exported metadata and explicit variables and restores runtime measurements', async () => {
  const data = sample();
  data.author = 'stale-author';
  data.results.timestamp = '2025-01-01T00:00:00Z';
  data.vars = ['unused_export_var', 'riddle'];
  data.runtimeOptions = { cache: false, maxConcurrency: 2, repeat: 3 };
  const durations = { durationMs: 4321, generationDurationMs: 123, evaluationDurationMs: 4198 };
  Object.assign(data.results.stats, durations);

  expect(await importData(data)).toBe(0);
  expect(await Eval.findById(data.evalId)).toMatchObject({
    createdAt: Date.parse(data.metadata.evaluationCreatedAt),
    author: data.metadata.author,
    vars: data.vars,
    runtimeOptions: data.runtimeOptions,
    ...durations,
  });
});

it('falls back to the result timestamp when generating an ID from corrupt metadata', async () => {
  const data = sample();
  const info = vi.spyOn(logger, 'info');
  data.metadata.evaluationCreatedAt = 'this-is-not-a-date';
  data.results.timestamp = '2024-06-05T04:03:02.100Z';
  expect(await importData(data, '--new-id')).toBe(0);
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('unparseable metadata.evaluationCreatedAt'),
  );
  const [record] = await Eval.getMany();
  expect(record.createdAt).toBe(Date.parse(data.results.timestamp));
  expect(record.id).toContain('2024-06-05T04:03:02');
  expect(info).toHaveBeenCalledWith(expect.stringContaining(record.id));
});

it('reads a legacy table and drops imported trace credentials before saving it', async () => {
  const legacy = oldStyleEval();
  const evalId = legacy.id;
  expect(
    await importData({
      id: evalId,
      createdAt: legacy.createdAt,
      results: legacy.results,
      author: 'legacy-author',
      config: {
        ...legacy.config,
        redteam: {},
        tracing: {
          enabled: true,
          provider: {
            id: 'tempo',
            endpoint: 'https://tempo.example.com',
            auth: { token: 'imported-legacy-secret' },
            headers: {
              Authorization: 'Bearer imported-header-secret',
              'X-Scope-OrgID': 'tenant-a',
            },
          },
        },
      },
    }),
  ).toBe(0);
  const imported = await Eval.findById(evalId);
  expect(imported?.author).toBe('legacy-author');
  expect(readSignalEvalId()).toBe(evalId);
  const db = await getDb();
  const stored = await db.select().from(evalsTable).where(sql`${evalsTable.id} = ${evalId}`).get();
  expect(stored).toMatchObject({ isRedteam: true, description: 'Simple test' });
  expect(JSON.stringify(stored?.config)).not.toMatch(/imported-(legacy|header)-secret/);
  expect(imported!.config.tracing?.provider?.headers).toEqual({ 'X-Scope-OrgID': 'tenant-a' });
  expect(await imported!.toEvaluateSummary()).toMatchObject({
    version: 2,
    results: legacy.results.results,
    table: {
      head: { vars: ['body', 'language'] },
      body: [
        {
          vars: ['Hello world', 'French'],
          outputs: [{ text: 'Bonjour le monde.' }, { text: 'Salut tout le monde !' }],
        },
      ],
    },
  });
});

function tracedSample() {
  const data = sample();
  const ids = { traceId: 'trace-imported', evaluationId: 'eval-from-another-machine' };
  data.traces = [
    {
      ...ids,
      testCaseId: 'trace-case',
      spans: [{ spanId: 'first-span', name: 'portable span', startTime: 10 }],
    },
  ];
  Object.assign(data.results.results[0], ids);
  return data;
}

const traces = (evalId: string) => new TraceStore().getTracesByEvaluation(evalId);

it('imports valid trace linkage and spans while skipping malformed entries and clearing absent links', async () => {
  const data = tracedSample();
  data.traces[0].metadata = { source: 'portable-export' };
  Object.assign(data.traces[0].spans[0], {
    endTime: 20,
    attributes: { operation: 'search' },
    statusCode: 1,
  });
  data.traces[0].spans.push({ spanId: 'incomplete' });
  data.traces.push({ evaluationId: data.evalId, testCaseId: 'no-id', spans: [] });
  Object.assign(data.results.results[1], { traceId: 'missing', evaluationId: 'foreign' });
  expect(await importData(data)).toBe(0);
  expect(await traces(data.evalId)).toMatchObject([
    {
      traceId: 'trace-imported',
      evaluationId: data.evalId,
      testCaseId: 'trace-case',
      metadata: { source: 'portable-export' },
      spans: [
        {
          spanId: 'first-span',
          name: 'portable span',
          attributes: { operation: 'search' },
          statusCode: 1,
        },
      ],
    },
  ]);
  const rows = (await EvalResult.findManyByEvalId(data.evalId)).map((r) => r.toEvaluateResult());
  const linked = rows.find((r) => r.testIdx === 0 && r.promptIdx === 1);
  const unlinked = rows.find((r) => r.testIdx === 0 && r.promptIdx === 0);
  expect(linked).toMatchObject({ traceId: 'trace-imported', evaluationId: data.evalId });
  expect(unlinked).toBeDefined();
  expect(unlinked!.traceId).toBeUndefined();
  expect(unlinked!.evaluationId).toBeUndefined();
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('Skipping malformed trace span'),
  );
  expect(logger.warn).toHaveBeenCalledWith(
    expect.stringContaining('Skipping malformed trace during import'),
  );
});

it.each([
  { mode: '--new-id', flags: ['--new-id'], id: undefined, spanId: 'first-span' },
  { mode: 'a foreign eval ID', flags: [], id: 'foreign-eval', spanId: 'second-span' },
])(
  'remaps colliding traces under $mode and preserves the original',
  async ({ flags, id, spanId }) => {
    const data = tracedSample();
    const original = data.evalId;
    expect(await importData(data)).toBe(0);
    data.evalId = id ?? original;
    Object.assign(data.traces[0].spans[0], { spanId, name: 'other span' });
    data.traces.push({
      ...data.traces[0],
      traceId: 'unused-trace',
      testCaseId: 'second-case',
      spans: [],
    });
    expect(await importData(data, ...flags)).toBe(0);

    const second = readSignalEvalId()!;
    expect(second).not.toBe(original);
    expect(await Eval.getMany()).toHaveLength(2);
    expect(await traces(original)).toMatchObject([
      { traceId: 'trace-imported', spans: [{ spanId: 'first-span', name: 'portable span' }] },
    ]);
    const imported = await traces(second);
    expect(imported).toHaveLength(2);
    const unused = imported.find((t) => t.testCaseId === 'second-case')!;
    if (id) {
      expect(second).toBe(id);
      expect(unused.traceId).toBe('unused-trace');
    } else {
      expect(unused.traceId).not.toBe('unused-trace');
    }
    const trace = imported.find((t) => t.testCaseId === 'trace-case')!;
    expect(trace.traceId).not.toBe('trace-imported');
    expect(trace.spans).toMatchObject([{ spanId, name: 'other span' }]);
    const rows = await EvalResult.findManyByEvalId(second);
    const linked = rows.find((r) => r.testIdx === 0 && r.promptIdx === 1);
    expect(linked!.toEvaluateResult()).toMatchObject({
      traceId: trace.traceId,
      evaluationId: second,
    });
  },
);

function blobStorage(basePath = directory) {
  const storage = new FilesystemBlobStorageProvider({ basePath });
  setBlobStorageProvider(storage);
  onTestFinished(resetBlobStorageProvider);
  onTestFinished(mockProcessEnv({ PROMPTFOO_INLINE_MEDIA: 'false' }));
  return storage;
}

const asset = (bytes: Buffer, mimeType = 'image/png') => ({
  hash: sha256(bytes),
  mimeType,
  sizeBytes: bytes.length,
  data: bytes.toString('base64'),
});
const uri = (hash: string) => 'promptfoo://blob/' + hash;

function sampleWithMedia(...assets: ReturnType<typeof asset>[]) {
  const data = sample();
  data.blobAssets = assets;
  data.results.results[0].response = { output: assets.map((a) => uri(a.hash)).join(' ') };
  return data;
}

async function exportMedia(id: string) {
  const record = await Eval.findById(id);
  return (await createOutputData(record!, null, { includeMedia: true })).blobAssets;
}

const binary = 'application/octet-stream';
const html = Buffer.from('<script>alert("example")</script>');
const svg = Buffer.from('<svg onload="alert(1)" />');

it('restores referenced result and trace media, sanitizing active MIME types and skipping unused bytes', async () => {
  const storage = blobStorage();
  const output = asset(Buffer.from('image'));
  const attachment = asset(Buffer.from('audio'), 'audio/wav');
  const orphan = { ...asset(Buffer.from('wrong')), hash: sha256('right') };
  const active = [asset(html, 'text/html'), asset(svg, 'image/svg+xml')];
  const data = sampleWithMedia(output, ...active);
  data.blobAssets.push(attachment, orphan);
  data.traces = [
    {
      traceId: 'media',
      testCaseId: 'media-case',
      evaluationId: data.evalId,
      metadata: { attachment: uri(attachment.hash) },
      spans: [],
    },
  ];

  expect(await importData(data)).toBe(0);
  const exported = await exportMedia(data.evalId);
  expect(exported).toHaveLength(4);
  const downloads = active.map((file) => ({ ...file, mimeType: binary }));
  for (const file of [output, attachment, ...downloads]) {
    expect(exported).toContainEqual(expect.objectContaining(file));
  }
  expect(await storage.exists(orphan.hash)).toBe(false);
  expect(await storage.exists(sha256('wrong'))).toBe(false);
  await expect(getBlobByHash(orphan.hash)).rejects.toThrow();
});

async function expectUnregistered(hash: string) {
  const db = await getDb();
  expect(await db.all(sql`SELECT hash FROM blob_assets WHERE hash = ${hash}`)).toEqual([]);
  expect(await db.all(sql`SELECT id FROM blob_references WHERE blob_hash = ${hash}`)).toEqual([]);
}

async function leaveOrphan(
  provider: FilesystemBlobStorageProvider,
  bytes: Buffer,
  mimeType: string,
) {
  const hash = sha256(bytes);
  // The failed FK rolls back registration after the filesystem write.
  await expect(storeBlob(bytes, mimeType, { evalId: 'missing' })).rejects.toMatchObject({
    cause: expect.objectContaining({
      message: expect.stringMatching(/FOREIGN KEY constraint failed/),
    }),
  });
  await expectUnregistered(hash);
  const retained = await provider.getByHash(hash);
  expect(retained).toMatchObject({ data: bytes, metadata: { mimeType } });
  return retained;
}

it('keeps a reference-only result without adopting an unregistered file from a failed store', async () => {
  const provider = blobStorage();
  const bytes = Buffer.from('unregistered file');
  const file = asset(bytes);
  const hash = file.hash;
  const retained = await leaveOrphan(provider, bytes, file.mimeType);
  const data = sampleWithMedia(file);
  data.results.results = data.results.results.slice(0, 1);
  delete data.blobAssets;

  expect(await importData(data)).toBe(0);
  const rows = await EvalResult.findManyByEvalId(data.evalId);
  expect(rows.map((r) => r.toEvaluateResult().response?.output)).toEqual([uri(hash)]);
  await expectUnregistered(hash);
  expect(await provider.getByHash(hash)).toEqual(retained);
  expect(await getShareAuthorizedBlob(hash, data.evalId)).toBeNull();
  expect(await exportMedia(data.evalId)).toBeUndefined();
});

const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5K0AAAAASUVORK5CYII=',
  'base64',
);

it.each([
  ['text/html', 'text/html', html, binary, false],
  ['image/svg+xml', 'image/svg+xml', svg, binary, false],
  ['text/html', 'image/png', html, 'image/png', false],
  ['image/svg+xml', 'audio/wav', svg, 'audio/wav', false],
  ['image/png', 'image/png', png, 'image/png', true],
] as const)(
  'serves retained %s imported as %s with its registered type',
  async (stored, claimed, bytes, mimeType, redirect) => {
    const provider = blobStorage();
    const retained = await leaveOrphan(provider, bytes, stored);
    const file = asset(bytes, claimed);
    const data = sampleWithMedia(file);
    data.results.results = data.results.results.slice(0, 1);
    const hash = file.hash;
    const api = request(express().use('/api/blobs', blobsRouter));
    const url = '/api/blobs/' + hash;
    const destination = 'https://storage.example.invalid/' + hash;
    const getUrl = vi.spyOn(provider, 'getUrl').mockResolvedValue(destination);
    await api.get(url).expect(404);

    expect(await importData(data)).toBe(0);
    const db = await getDb();
    expect(
      await db.all(sql`SELECT eval_id, location FROM blob_references WHERE blob_hash = ${hash}`),
    ).toEqual([{ eval_id: data.evalId, location: 'import' }]);
    expect(await exportMedia(data.evalId)).toMatchObject([{ ...file, mimeType }]);
    if (redirect) {
      await api.get(url).expect(302).expect('Location', destination);
      expect(getUrl.mock.calls[0][0]).toBe(hash);
    } else {
      const response = await api
        .get(url)
        .expect(200)
        .expect('Content-Type', mimeType)
        .expect('X-Content-Type-Options', 'nosniff');
      expect(response.body).toEqual(bytes);
      expect(response.headers['content-disposition']).toBe(
        mimeType === binary ? 'attachment' : undefined,
      );
      expect(getUrl).not.toHaveBeenCalled();
    }
    expect(await getShareAuthorizedBlob(hash, 'unrelated')).toBeNull();
    await db.run(sql`DELETE FROM blob_references WHERE blob_hash = ${hash}`);
    await api.get(url).expect(403);
    expect(await provider.getByHash(hash)).toEqual(retained);
  },
);

const corruptAsset = { ...asset(Buffer.from('wrong bytes')), hash: 'f'.repeat(64) };
it.each([
  ['hash mismatch', corruptAsset],
  ['byte import limit', { ...asset(Buffer.from('small')), sizeBytes: 60 * 1024 * 1024 }],
] as const)(
  'rejects a referenced asset with a %s before saving the evaluation',
  async (message, file) => {
    const storage = blobStorage();
    const data = sampleWithMedia(file);
    expect(await importData(data)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(message));
    expect(await Eval.findById(data.evalId)).toBeUndefined();
    expect(await storage.exists(file.hash)).toBe(false);
  },
);

describe('OpenAI dashboard exports', () => {
  const row = {
    run_id: 'evalrun/with spaces & slashes',
    data_source_idx: 0,
    item: { input: 'question' },
    grades: { Quality: 0.5 },
    eval_id: 'eval_future_shape',
  };

  it.each([
    ['an empty dashboard array', '[]', /Failed to import eval/],
    ['a partially valid dashboard array', JSON.stringify([row, null]), /Failed to import eval/],
    ['invalid JSON', 'invalid', /Failed to import eval.*(?:Unexpected token|JSON)/i],
    [
      'mixed JSONL',
      JSON.stringify(row) + '\ninvalid\n' + JSON.stringify(row),
      /Failed to import eval/,
    ],
    [
      'unrecognized JSONL',
      '{"foo":1}\n{"bar":2}',
      /parsed as JSONL but line 1 is not a valid OpenAI Evals row/,
    ],
    [
      'invalid row',
      JSON.stringify(row) + '\n{}',
      /parsed as JSONL but line 2 is not a valid OpenAI Evals row/,
    ],
  ] as const)('reports %s and saves no rows', async (_case, text, message) => {
    expect(await importData(text)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringMatching(message));
    expect(await Eval.getMany()).toEqual([]);
  });

  function sourceRows(file: string) {
    return fs
      .readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
  }

  it('imports the original items and grader outcomes under a stable run ID', async () => {
    const file = fixture('openai-evals-items.jsonl');
    const [first, second] = sourceRows(file);
    const id = 'openai-evals-evalrun_import_fixture';
    expect(await importFile(file)).toBe(0);
    const record = (await Eval.findById(id))!;
    expect(record.config.description).toBe('Imported from OpenAI Evals run evalrun_import_fixture');
    expect(record.config.metadata?.openaiEvalsImport).toEqual({
      format: 'dashboard-output-items-jsonl',
      rowCount: 2,
      runIds: [first.run_id],
    });
    expect(record.prompts).toMatchObject([
      {
        metrics: { testPassCount: 1, testFailCount: 1, assertPassCount: 5, assertFailCount: 1 },
      },
    ]);
    expect(record.prompts[0].metrics).not.toHaveProperty('testCacheHitCount');
    expect(record.prompts[0].metrics?.namedScoreWeights).toEqual({});

    const { body } = await record.getTablePage({});
    expect(body.map((r) => r.outputs[0].metadata?.openai?.outputItem)).toEqual([first, second]);
    const [passed, failed] = body.map((r) => r.outputs[0]);
    expect(passed.metadata?.openai).toMatchObject({
      dataSourceIdx: 10,
      graderSamples: first.grader_samples,
    });
    expect(passed.namedScores).toEqual(first.grades);
    expect(passed.gradingResult?.pass).toBe(true);
    expect(passed.gradingResult?.componentResults).toHaveLength(3);
    expect(failed).toMatchObject({
      pass: false,
      score: 2 / 3,
      failureReason: ResultFailureReason.ASSERT,
      testCase: { vars: { item: second.item } },
      gradingResult: { reason: expect.stringContaining('Relevance') },
    });

    expect(await importFile(file)).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining('Eval ' + id + ' already exists'),
    );
    expect(await Eval.getMany()).toHaveLength(1);
  });

  it('re-exports both columns of a multi-run import with the original dashboard items', async () => {
    const file = fixture('openai-evals-multi-run-items.jsonl');
    const items = sourceRows(file);
    expect(await importFile(file)).toBe(0);
    const records = await Eval.getMany();
    expect(records).toHaveLength(1);
    const record = records[0];
    const tokenUsage = { total: 10, prompt: 8, completion: 2, cached: 1, numRequests: 1 };
    expect(record.prompts).toMatchObject(
      items.map(({ run_id }) => ({
        provider: 'openai-evals:' + run_id,
        label: expect.stringContaining(run_id),
      })),
    );
    expect(record.prompts.map((p) => p.metrics)).toMatchObject([
      { testErrorCount: 1, testFailCount: 0 },
      { testPassCount: 1, tokenUsage },
    ]);

    const portable = await createOutputData(record, null);
    const results = portable.results.results.sort((a, b) => a.promptIdx - b.promptIdx);
    expect(results.map((r) => r.metadata?.openai?.outputItem)).toEqual(items);
    expect(results).toMatchObject([
      {
        promptIdx: 0,
        testIdx: 0,
        failureReason: ResultFailureReason.ERROR,
        error: 'Response input item missing role',
        metadata: { openai: { runId: items[0].run_id, sample: items[0].sample } },
      },
      {
        promptIdx: 1,
        testIdx: 0,
        response: { output: 'Hardware', finishReason: 'stop' },
        metadata: { openai: { runId: items[1].run_id } },
      },
    ]);
    expect(results[1].response?.tokenUsage).toEqual(tokenUsage);
    const promptIds = new Set(results.map((r) => r.promptId));
    expect(promptIds.size).toBe(2);
    const history = await getStandaloneEvals();
    expect(new Set(history.map((r) => r.promptId))).toEqual(promptIds);
  });

  it('aligns run columns by both item content and data-source index', async () => {
    const item = { input: 'question', a: 1, b: 2, nested: { x: 10, y: 20 } };
    const reordered = { nested: { y: 20, x: 10 }, b: 2, a: 1, input: 'question' };
    const changed = { ...item, nested: { x: 11, y: 20 } };
    const left = { ...row, item, run_id: 'left' };
    const right = { ...row, item: reordered, run_id: 'right' };
    const otherItem = { ...right, item: changed };
    const otherIndex = { ...left, data_source_idx: 1 };
    const numeric = { ...left, item: { input: 17 } };
    expect(await importData([left, otherItem, otherIndex, right, numeric])).toBe(0);
    const [record] = await Eval.getMany();
    const { head, body } = await record.getTablePage({});
    expect(head.prompts).toMatchObject([
      { provider: 'openai-evals:left', raw: 'Imported OpenAI eval item' },
      { provider: 'openai-evals:right', raw: '{{item.input}}' },
    ]);
    const cells = body.map((r) =>
      head.prompts.map((_, i) => r.outputs[i]?.metadata?.openai?.outputItem),
    );
    expect(cells).toEqual([
      [left, right],
      [undefined, otherItem],
      [otherIndex, undefined],
      [numeric, undefined],
    ]);
    expect(record.config.tests).toHaveLength(4);
    expect(body.map((r) => r.test.vars?.item)).toEqual([item, changed, item, numeric.item]);
  });

  const legacy = (id: string, runIds: string[]) =>
    Eval.create(
      { metadata: { openaiEvalsImport: { format: 'dashboard-output-items-jsonl', runIds } } },
      [],
      { id: 'openai-evals-' + id },
    );

  it('replaces only a matching legacy import even if another run occupies the hashed ID', async () => {
    const run_id = 'evalrun/a';
    const literal = 'hashed-' + sha256(JSON.stringify(run_id));
    const collision = await legacy(literal, [literal]);
    const retry = (...flags: string[]) => importData({ ...row, run_id }, ...flags);
    expect(await retry('--force')).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('--new-id'));
    const original = await legacy('evalrun_a', [run_id]);
    expect(await retry()).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(original.id + ' already exists'),
    );
    expect(await retry('--force')).toBe(0);
    expect(await EvalResult.findManyByEvalId(original.id)).toHaveLength(1);
    expect((await Eval.findById(collision.id))?.config.metadata?.openaiEvalsImport.runIds).toEqual([
      literal,
    ]);
    expect(await Eval.getMany()).toHaveLength(2);
  });

  it('compares complete run IDs before replacing a legacy multi-run import', async () => {
    const original = await legacy('runs-' + sha256('a\nb\nc').slice(0, 24), ['b\nc', 'a']);
    const retry = (...ids: string[]) =>
      importData(
        ids.map((run_id) => ({ ...row, run_id })),
        '--force',
      );
    expect(await retry('a\nb', 'c')).toBe(0);
    expect(await EvalResult.findManyByEvalId(original.id)).toHaveLength(0);
    const separate = (await Eval.getMany()).find(({ id }) => id !== original.id)!;
    expect(separate.id).toMatch(/^openai-evals-runs-encoded-/);
    expect(await EvalResult.findManyByEvalId(separate.id)).toHaveLength(2);
    expect(await retry('a', 'b\nc')).toBe(0);
    expect(await EvalResult.findManyByEvalId(original.id)).toHaveLength(2);
    expect(await Eval.getMany()).toHaveLength(2);
  });

  it('preserves distinct runs that previously sanitized to the same ID', async () => {
    const ids = ['evalrun/a', 'evalrun_a', 'evalrun?a', 'evalrunéa', 'evalrun中a'];
    for (const run_id of ids) {
      expect(await importData({ ...row, run_id, sample: { outputs: [{ content: run_id }] } })).toBe(
        0,
      );
    }
    expect(await importData({ ...row, run_id: ids[0] })).toBe(1);
    const records = await Eval.getMany();
    expect(records).toHaveLength(ids.length);
    for (const record of records) {
      const [runId] = record.config.metadata!.openaiEvalsImport.runIds;
      expect(await EvalResult.findManyByEvalId(record.id)).toMatchObject([
        { response: { output: runId }, metadata: { openai: { runId } } },
      ]);
    }
  });

  it('imports a score-only item as a single JSON object and hashes its unsafe run ID', async () => {
    expect(await importData(row)).toBe(0);
    const record = (await Eval.findById(
      `openai-evals-hashed-${sha256(JSON.stringify(row.run_id))}`,
    ))!;
    expect(record.config.metadata?.openaiEvalsImport).toMatchObject({ runIds: [row.run_id] });
    expect(record.prompts[0].metrics).toMatchObject({
      testPassCount: 1,
      testFailCount: 0,
      assertPassCount: 0,
      assertFailCount: 0,
    });
    const results = await record.getResults();
    expect(results).toHaveLength(1);
    const result = results[0];
    expect(result.success).toBe(true);
    expect(result.namedScores).toEqual(row.grades);
    expect(result.gradingResult?.pass).toBe(true);
    expect(result.gradingResult?.componentResults).toEqual([]);
    expect(result.gradingResult?.reason).toContain('did not include grader pass results');
    expect(result.metadata?.openai?.passes).toEqual({});
    expect(result.metadata?.openai?.outputItem).toEqual(row);
  });
});

describe('replacing an existing evaluation', () => {
  it('keeps the original on a collision or storage failure, then replaces it when --force is retried', async () => {
    const blocked = path.join(directory, 'not-a-directory');
    fs.writeFileSync(blocked, '');
    blobStorage(blocked);
    const media = asset(Buffer.from('replacement'));
    const data = sampleWithMedia(media);
    const id = data.evalId;
    data.config.description = 'updated description';
    data.results.results = data.results.results.slice(0, 1);

    expect(await importFile(sampleFile, '--force')).toBe(0);
    const original = await EvalResult.findManyByEvalId(id);
    expect(original).toHaveLength(4);
    fs.rmSync(getDbSignalPath());

    expect(await importData(data)).toBe(1);
    for (const message of [id + ' already exists', '--new-id', '--force']) {
      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining(message));
    }
    expect(await importData(data, '--force')).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(expect.stringContaining('not-a-directory'));
    expect((await Eval.findById(id))!.config.description).toBe(sample().config.description);
    expect(await EvalResult.findManyByEvalId(id)).toEqual(original);
    expect(fs.existsSync(getDbSignalPath())).toBe(false);

    fs.rmSync(blocked);
    expect(await importData(data, '--force')).toBe(0);
    expect(await Eval.getMany()).toMatchObject([
      { id, config: { description: 'updated description' } },
    ]);
    expect(await EvalResult.findManyByEvalId(id)).toMatchObject([
      { response: { output: uri(media.hash) } },
    ]);
    expect(await exportMedia(id)).toMatchObject([media]);
    expect(readSignalEvalId()).toBe(id);
    expect(hasDeleteComponent(readSignalFile())).toBe(false);
  });

  it('validates media before consulting a locked database for --force', async () => {
    expect(await importFile(sampleFile)).toBe(0);
    const data = sampleWithMedia(corruptAsset);
    const client = createClient({ url: 'file::memory:?cache=shared' });
    onTestFinished(() => client.close());
    const transaction = await client.transaction('write');
    try {
      await transaction.execute({
        sql: 'UPDATE evals SET description = description WHERE id = ?',
        args: [data.evalId],
      });
      expect(await importData(data, '--force')).toBe(1);
      expect(logger.error).toHaveBeenCalledWith(
        expect.stringContaining('Embedded blob hash mismatch'),
      );
    } finally {
      await transaction.rollback();
    }
    expect(await Eval.findById(data.evalId)).toBeDefined();
    expect(await EvalResult.findManyByEvalId(data.evalId)).toHaveLength(4);
    expect(hasDeleteComponent(readSignalFile())).toBe(false);
  });

  it('announces the lost evaluation when replacement fails after deletion', async () => {
    expect(await importFile(sampleFile)).toBe(0);
    const { evalId } = sample();
    expect(await EvalResult.findManyByEvalId(evalId)).toHaveLength(4);
    const db = await getDb();
    await db.run(
      "CREATE TRIGGER fail_row BEFORE INSERT ON eval_results WHEN NEW.test_idx = 1 BEGIN SELECT RAISE(ABORT, 'result write failed'); END",
    );
    onTestFinished(async () => {
      await db.run('DROP TRIGGER fail_row');
    });
    expect(await importFile(sampleFile, '--force')).toBe(1);
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringMatching(/Failed to import eval: .*?(eval_results|result write failed)/i),
    );
    expect(logger.error).toHaveBeenCalledWith(
      expect.stringContaining(evalId + ' was deleted for a --force replacement'),
    );
    expect(readSignalFile()).toMatchObject({ type: 'delete', deletedEvalIds: [evalId] });
    expect(await EvalResult.findManyByEvalId(evalId)).toHaveLength(0);
  });
});
