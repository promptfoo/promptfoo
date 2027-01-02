import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setImmediate } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';

import { Command } from 'commander';
import { eq } from 'drizzle-orm';
import { beforeAll, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { resetBlobStorageProvider, setBlobStorageProvider, storeBlob } from '../../src/blobs';
import { FilesystemBlobStorageProvider } from '../../src/blobs/filesystemProvider';
import { exportCommand } from '../../src/commands/export';
import { getDb } from '../../src/database';
import { evalsTable } from '../../src/database/tables';
import logger from '../../src/logger';
import { runDbMigrations } from '../../src/migrate';
import Eval from '../../src/models/eval';
import EvalResult from '../../src/models/evalResult';
import { getTraceStore } from '../../src/tracing/store';
import { SUPPORTED_OUTPUT_FILE_FORMATS } from '../../src/util/outputFormats';
import {
  createCompletedPrompt,
  createEvaluateResult,
  createPromptMetrics,
} from '../factories/eval';
import EvalFactory from '../factories/evalFactory';
import { clearEvalTables } from '../util/evalDb';
import { createDeferred, createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

import type { EvaluateSummaryV2 } from '../../src/types/index';

vi.mock('../../src/telemetry');

let dir: string;
let filename: string;
const run = (...args: string[]) => {
  process.exitCode = 0;
  const command = new Command();
  exportCommand(command);
  return command.parseAsync(['export', ...args], { from: 'user' });
};

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  onTestFinished(() => {
    vi.restoreAllMocks();
  });
  await (await getDb()).run('DELETE FROM traces');
  await clearEvalTables();
  const saved = process.exitCode;
  dir = createTempDir();
  filename = path.join(dir, 'eval.json');
  onTestFinished(() => {
    removeTempDir(dir);
    process.exitCode = saved;
  });
  onTestFinished(mockProcessEnv({ PROMPTFOO_LOG_DIR: dir }));
});

const read = () => JSON.parse(fs.readFileSync(filename, 'utf8'));

it('exports every row and replay setting from the latest eval, or the saved table for a requested legacy ID', async () => {
  const prompt = createCompletedPrompt('Write {{topic}}', {
    metrics: createPromptMetrics({
      testPassCount: 101,
      tokenUsage: { total: 1010, prompt: 606, completion: 404 },
    }),
  });
  const record = await Eval.create({ description: 'draft' }, [prompt], {
    author: 'sue',
    createdAt: new Date('2025-05-03T02:00:00.000Z'),
    vars: ['topic', 'tone'],
    runtimeOptions: { cache: false, maxConcurrency: 2 },
    completedPrompts: [prompt],
  });
  const outputs = Array.from({ length: 101 }, (_, idx) => 'result ' + idx);
  await EvalResult.createManyFromEvaluateResult(
    outputs.map((output, testIdx) =>
      createEvaluateResult({
        testIdx,
        prompt,
        testCase: { vars: { topic: 'story' } },
        response: { output },
      }),
    ),
    record.id,
  );
  // Insert the older record second so insertion order differs from creation order.
  const early = await EvalFactory.createOldResult();
  await run('eval', 'latest', '--output', filename);
  expect(process.exitCode).toBe(0);
  const saved = read();
  expect(saved).toMatchObject({
    evalId: record.id,
    config: { description: 'draft' },
    shareableUrl: null,
    metadata: {
      promptfooVersion: expect.any(String),
      nodeVersion: process.version,
      platform: process.platform,
      exportedAt: expect.any(String),
      author: 'sue',
      evaluationCreatedAt: '2025-05-03T02:00:00.000Z',
    },
    vars: ['topic', 'tone'],
    runtimeOptions: { cache: false, maxConcurrency: 2 },
    results: {
      version: 3,
      prompts: [{ raw: 'Write {{topic}}' }],
      stats: { successes: 101, tokenUsage: { total: 1010, prompt: 606, completion: 404 } },
    },
  });
  expect(saved.results.results[0].vars).toEqual({ topic: 'story' });
  expect(
    saved.results.results.map((row: { response: { output: string } }) => row.response.output),
  ).toEqual(outputs);
  await run('eval', early.id, '--output', filename);
  expect(process.exitCode).toBe(0);
  const legacy = read();
  expect(legacy.evalId).toBe(early.id);
  expect(legacy.shareableUrl).toBeNull();
  expect(legacy.results.version).toBe(2);
  expect(legacy.results.table.body[0].outputs[0].text).toBe('Bonjour le monde.');
  expect(legacy.results.results[1].response.output).toBe('Salut tout le monde !');
});

it.each([
  ['csv', 'state'],
  ['html', '<!doctype html>'],
])('exports a saved eval as %s based on the file extension', async (extension, marker) => {
  const record = await EvalFactory.create();
  const report = path.join(dir, `eval.${extension}`);

  await run('eval', record.id, '--output', report);

  expect(process.exitCode).toBe(0);
  const contents = fs.readFileSync(report, 'utf8');
  expect(contents).toContain(marker);
  for (const value of ['colorado', 'denver', 'california', 'san francisco']) {
    expect(contents).toContain(value);
  }
});

it('explains the console default and supported formats in saved eval help', () => {
  const program = new Command();
  exportCommand(program);
  const command = program.commands
    .find((cmd) => cmd.name() === 'export')
    ?.commands.find((cmd) => cmd.name() === 'eval');
  const help = command?.helpInformation().replace(/\s+/g, ' ');

  expect(help).toContain('console by default');
  expect(help).toContain('file extension selects the format');
  expect(help).toContain(SUPPORTED_OUTPUT_FILE_FORMATS.join(', '));
  expect(help).toContain('Use JSON for legacy imports because CSV can be empty.');
  expect(help).toContain('-o, --output');
});

function useBlobStore() {
  setBlobStorageProvider(new FilesystemBlobStorageProvider({ basePath: dir }));
  onTestFinished(resetBlobStorageProvider);
}

async function image(record: { id: string }, text: string) {
  const data = Buffer.from(text);
  const { ref } = await storeBlob(data, 'image/png', { evalId: record.id, location: 'import' });
  return {
    uri: ref.uri,
    asset: {
      hash: ref.hash,
      mimeType: 'image/png',
      sizeBytes: data.length,
      data: data.toString('base64'),
    },
  };
}

it.each(['file', 'console'])(
  'embeds portable media only on request in the %s export',
  async (mode) => {
    useBlobStore();
    const record = await Eval.create({ description: 'Media example' }, [], { author: 'Sam' });
    const other = await EvalFactory.createEmpty();
    const foreign = await image(other, 'private');
    const picture = await image(record, 'abc');
    const trace = await image(record, 'trace only');
    await image(record, 'unused');
    await record.addResult(
      createEvaluateResult({
        response: { output: picture.uri, metadata: { attachment: foreign.uri } },
      }),
    );
    await getTraceStore().createTrace({
      traceId: 'trace',
      evaluationId: record.id,
      testCaseId: 'test',
      metadata: { attachment: trace.uri },
    });
    await other.addResult(createEvaluateResult({ response: { output: foreign.uri } }));
    const info = vi.spyOn(logger, 'info').mockImplementation(() => logger);
    const output = mode === 'file' ? ['--output', filename] : [];
    const capture = () => (mode === 'file' ? read() : JSON.parse(info.mock.lastCall![0] as string));
    await run('eval', other.id, ...output, '--include-media');
    expect(capture().blobAssets).toEqual([foreign.asset]);

    await run('eval', record.id, ...output);
    const ordinary = capture();
    expect(ordinary).toMatchObject({
      evalId: record.id,
      config: { description: 'Media example' },
      metadata: { author: 'Sam' },
      shareableUrl: null,
      results: { results: [{ response: { output: picture.uri } }] },
    });
    expect(ordinary).not.toHaveProperty('blobAssets');
    await run('eval', record.id, ...output, '--include-media');
    const saved = capture();
    expect(saved.traces[0].metadata.attachment).toBe(trace.uri);
    expect(saved.blobAssets).toHaveLength(2);
    expect(saved.blobAssets).toContainEqual(picture.asset);
    expect(saved.blobAssets).toContainEqual(trace.asset);
  },
);

it.each(['process', 'saved config'])(
  'omits bytes referenced by residual blobUris when %s enables stripping',
  async (source) => {
    useBlobStore();
    const record = await EvalFactory.createOldResult();
    const blob = await image(record, 'stripped image');
    const db = await getDb();
    const results = record.results as EvaluateSummaryV2;
    results.results[0].response = {
      output: '[output stripped]',
      metadata: { blobUris: [blob.uri] },
    };
    await db.update(evalsTable).set({ results }).where(eq(evalsTable.id, record.id));
    await run('eval', record.id, '--output', filename, '--include-media');
    expect(read().blobAssets).toEqual([blob.asset]);
    const env = { PROMPTFOO_STRIP_RESPONSE_OUTPUT: 'true' };
    if (source === 'process') {
      onTestFinished(mockProcessEnv(env));
    } else {
      await db
        .update(evalsTable)
        .set({ config: { ...record.config, env } })
        .where(eq(evalsTable.id, record.id));
    }
    await run('eval', record.id, '--output', filename, '--include-media');
    const saved = read();
    expect(saved.results.results[0].response.metadata.blobUris).toEqual([blob.uri]);
    expect(saved).not.toHaveProperty('blobAssets');
  },
);

it('exits with a diagnostic and no file for an unknown ID or unsupported format', async () => {
  const error = vi.spyOn(logger, 'error');
  const record = await Eval.create({}, [], { author: null });
  await run('eval', 'missing-id', '--output', filename);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('missing-id'));
  expect(process.exitCode).toBe(1);
  expect(fs.existsSync(filename)).toBe(false);
  const invalid = filename + '.invalid';
  await run('eval', record.id, '--output', invalid);
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining('Unsupported output file format invalid'),
  );
  expect(process.exitCode).toBe(1);
  expect(fs.existsSync(invalid)).toBe(false);
});

it('archives only the requested recent log files from the configured directory', async () => {
  function write(name: string, text: string, mtime: number) {
    const target = path.join(dir, name);
    fs.writeFileSync(target, text);
    fs.utimesSync(target, mtime, mtime);
  }
  write('promptfoo-error-a.log', 'latest error', 3);
  write('promptfoo-debug-b.log', 'recent debug', 2);
  write('promptfoo-error-c.log', 'earlier error', 1);
  write('other.log', 'unrelated', 4);
  const destination = path.join(dir, 'recent');
  await run('logs', '--count', '2', '--output', destination);
  expect(process.exitCode).toBe(0);
  const expanded = gunzipSync(fs.readFileSync(destination + '.gz')).toString();
  expect(expanded).toContain('promptfoo-error-a.log');
  expect(expanded).toContain('latest error');
  expect(expanded).toContain('promptfoo-debug-b.log');
  expect(expanded).toContain('recent debug');
  expect(expanded).not.toContain('earlier error');
  expect(expanded).not.toContain('unrelated');

  const all = path.join(dir, 'all.gz');
  await run('logs', '--output', all);
  expect(process.exitCode).toBe(0);
  const full = gunzipSync(fs.readFileSync(all)).toString();
  expect(full).toContain('earlier error');
  expect(full).toContain('latest error');
  expect(full).not.toContain('unrelated');
});

it('identifies a missing log directory or an empty one and tells the user how to create logs', async () => {
  const error = vi.spyOn(logger, 'error');
  const missing = path.join(dir, 'missing');
  onTestFinished(mockProcessEnv({ PROMPTFOO_LOG_DIR: missing }));
  const args = ['logs', '--output', filename + '.gz'];
  await run(...args);
  expect(process.exitCode).toBe(1);
  expect(error.mock.lastCall![0]).toContain('No log directory');
  expect(error.mock.lastCall![0]).toContain(missing);
  fs.mkdirSync(missing);
  await run(...args);
  expect(process.exitCode).toBe(1);
  expect(error.mock.lastCall![0]).toContain('No log files');
  expect(error.mock.lastCall![0]).toContain('promptfoo eval');
  expect(fs.existsSync(filename + '.gz')).toBe(false);
});

it.each(['invalid', '0'])('rejects --count %s before writing the archive', async (count) => {
  const error = vi.spyOn(logger, 'error');
  fs.writeFileSync(path.join(dir, 'promptfoo-debug-a.log'), 'debug');
  await run('logs', '--count', count, '--output', filename + '.gz');
  expect(process.exitCode).toBe(1);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('positive number'));
  expect(fs.existsSync(filename + '.gz')).toBe(false);
});

function logTransfer(count: number, bytes = Buffer.alloc(0)) {
  const paths = Array.from({ length: count }, (_, i) =>
    path.join(dir, 'promptfoo-debug-' + i + '.log'),
  );
  for (const file of paths) {
    fs.writeFileSync(file, bytes);
  }
  const stats = fs.statSync(paths[0]);
  const output = new PassThrough({ highWaterMark: 1 });
  // Discover real logs. Make their subsequent reads immediate so an unbounded
  // producer would finish all of them before the first compressed chunk arrives.
  const readFile = vi.fn(async (_path: unknown) => bytes);
  const stat = vi.fn(async () => stats);
  vi.spyOn(fs, 'createWriteStream').mockImplementationOnce(() => {
    vi.spyOn(fsPromises, 'readFile').mockImplementation(readFile);
    vi.spyOn(fsPromises, 'stat').mockImplementation(stat);
    return output as unknown as fs.WriteStream;
  });
  return { paths, output, readFile, stat, start: () => run('logs', '--output', filename + '.gz') };
}

it('pauses reading log files while the archive destination is backpressured', async () => {
  const { paths, output, readFile, start } = logTransfer(12, randomBytes(128 * 1024));
  const command = start();
  try {
    await Promise.race([once(output, 'readable'), command]);
    await setImmediate();
    expect(output.writableNeedDrain).toBe(true);
    expect(readFile.mock.calls.length).toBeLessThan(paths.length);
  } finally {
    output.resume();
    await command;
  }
  expect(process.exitCode).toBe(0);
  expect(readFile.mock.calls.map(([file]) => file).sort()).toEqual([...paths].sort());
});

it.each([
  ['readFile', new Error('disk full'), 'Failed to collect logs: Error: disk full'],
  ['stat', undefined, 'ERR_STREAM_PREMATURE_CLOSE'],
] as const)(
  'stops collecting logs if the destination closes during %s',
  async (operation, fault, message) => {
    const error = vi.spyOn(logger, 'error');
    const info = vi.spyOn(logger, 'info');
    const transfer = logTransfer(2);
    const rotation = createDeferred<never>();
    transfer[operation].mockImplementationOnce(() => {
      transfer.output.destroy(fault);
      return rotation.promise;
    });
    const command = transfer.start();
    try {
      await vi.waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringContaining(message)));
      expect(process.exitCode).toBe(1);
    } finally {
      rotation.reject(Object.assign(new Error('rotated'), { code: 'ENOENT' }));
      await command;
    }
    await setImmediate();
    expect(transfer.readFile).toHaveBeenCalledOnce();
    expect(transfer.stat).toHaveBeenCalledOnce();
    expect(info).not.toHaveBeenCalledWith(
      expect.stringMatching(/Created log archive:|Log files have been collected/),
    );
  },
);

it.each([
  [0, 0],
  [511, 511],
  [512, 512],
  [513, 513],
  [511, 512],
  [512, 513],
  [513, 512],
  [512, 511],
  [1, 0],
  [0, 1],
])(
  'archives the bytes read when stat reports %i bytes and readFile returns %i',
  async (size, actual) => {
    const { paths, output, readFile, start } = logTransfer(2, Buffer.alloc(size));
    const first = Buffer.alloc(actual, 65);
    readFile.mockResolvedValueOnce(first);
    const compressed: Buffer[] = [];
    output.on('data', (chunk) => compressed.push(chunk));
    await start();
    expect(process.exitCode).toBe(0);

    const archive = gunzipSync(Buffer.concat(compressed));
    const mtime = Math.floor(fs.statSync(paths[0]).mtimeMs / 1000);
    let offset = 0;
    for (const [index, bytes] of [first, Buffer.alloc(size)].entries()) {
      const header = archive.subarray(offset, offset + 512);
      expect(header.toString('utf8', 0, 100).replace(/\0.*$/s, '')).toBe(
        path.basename(String(readFile.mock.calls[index][0])),
      );
      expect(parseInt(header.toString('ascii', 124, 136), 8)).toBe(bytes.length);
      expect(parseInt(header.toString('ascii', 136, 148), 8)).toBe(mtime);
      expect(archive.subarray(offset + 512, offset + 512 + bytes.length)).toEqual(bytes);
      offset += 512 + Math.ceil(bytes.length / 512) * 512;
    }
    expect(archive.subarray(offset)).toEqual(Buffer.alloc(1024));
  },
);
