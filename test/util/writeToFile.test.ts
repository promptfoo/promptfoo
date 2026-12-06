import { once } from 'node:events';
import { Writable } from 'node:stream';
import { setImmediate } from 'node:timers/promises';

import { beforeEach, expect, it, vi } from 'vitest';
import { JsonlFileWriter } from '../../src/util/exportToFile/writeToFile';

const createStream = vi.hoisted(() => vi.fn());
vi.mock('fs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('fs')>()),
  createWriteStream: createStream,
}));

beforeEach(() => {
  createStream.mockReset();
});

async function writerWithHeldClose() {
  let release!: (error: Error | null) => void;
  const stream = new Writable({
    write(_chunk, _encoding, done) {
      done();
    },
    destroy(_error, done) {
      release = done;
    },
  });
  createStream.mockReturnValueOnce(stream);
  const writer = new JsonlFileWriter('out.jsonl');
  await writer.write({ row: 1 });
  return { stream, writer, release: (error: Error | null) => release(error) };
}

it.each(['finished', 'destroyed'] as const)(
  'waits for a %s stream to release its handle',
  async (state) => {
    const { writer, stream, release } = await writerWithHeldClose();
    if (state === 'destroyed') {
      stream.destroy();
    }
    const settled = vi.fn();
    const closing = writer.close().then(settled);
    await setImmediate();
    expect(stream.destroyed).toBe(true);
    expect(stream.closed).toBe(false);
    expect(settled).not.toHaveBeenCalled();
    release(null);
    await closing;
    expect(stream.closed).toBe(true);
  },
);

it('reports a late file descriptor error after flushing all rows', async () => {
  const { writer, stream, release } = await writerWithHeldClose();
  const finish = once(stream, 'finish');
  const closing = writer.close();
  await finish;
  const cause = new Error('disk full');
  release(cause);
  await expect(closing).rejects.toMatchObject({
    message: 'Failed to close JSONL output out.jsonl: disk full',
    cause,
  });
});

it('retains the first failure between writes through a subsequent write and close', async () => {
  const { writer, stream, release } = await writerWithHeldClose();
  const cause = new Error('bad descriptor');
  stream.destroy();
  release(cause);
  await setImmediate();
  expect(stream.closed).toBe(true);
  stream.emit('error', new Error('late error'));
  await expect(writer.write({ row: 2 })).rejects.toMatchObject({
    message: 'Failed to write JSONL output out.jsonl: bad descriptor',
    cause,
  });
  await expect(writer.close()).rejects.toMatchObject({
    message: 'Failed to close JSONL output out.jsonl: bad descriptor',
    cause,
  });
});

it('destroys the stream after a synchronous end failure', async () => {
  const { writer, stream, release } = await writerWithHeldClose();
  vi.spyOn(stream, 'end').mockImplementationOnce(() => {
    throw new Error('end failed');
  });
  const closing = writer.close();
  expect(stream.destroyed).toBe(true);
  release(null);
  await expect(closing).rejects.toThrow('Failed to close JSONL output out.jsonl: end failed');
});
