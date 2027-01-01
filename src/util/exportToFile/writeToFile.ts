import { createWriteStream, type WriteStream } from 'fs';

import { prepareJsonlOutputPath } from './resolveJsonlOutputPath';

export class JsonlFileWriter {
  private readonly flags: 'a' | 'w';
  private writeStream?: WriteStream;
  private opening?: Promise<WriteStream>;
  // The first async stream error (e.g. an fd failure that surfaces between writes). Captured
  // by a persistent listener so it can be re-thrown from the next write()/close() instead of
  // escaping as an unhandled 'error' event that would crash the process.
  private streamError: Error | undefined;

  constructor(
    private filePath: string,
    { append = false }: { append?: boolean } = {},
  ) {
    // Open lazily on the first write so we never truncate an existing file for an eval that
    // produces no rows — e.g. one that throws during setup before writing anything. The
    // first write still truncates (flags 'w') so a reused path holds only the current run.
    this.flags = append ? 'a' : 'w';
  }

  // The evaluator can report failures from multiple output files together.
  private wrapStreamError(action: 'write' | 'close', cause: unknown): Error {
    const message = cause instanceof Error ? cause.message : String(cause);
    return new Error(`Failed to ${action} JSONL output ${this.filePath}: ${message}`, { cause });
  }

  private async openStream(): Promise<WriteStream> {
    await prepareJsonlOutputPath(this.filePath);
    const stream = createWriteStream(this.filePath, { flags: this.flags });
    // Capture errors between writes, including late errors after close.
    stream.on('error', (error: Error) => {
      this.streamError ??= error;
    });
    return stream;
  }

  async write(data: unknown): Promise<void> {
    if (this.streamError) {
      throw this.wrapStreamError('write', this.streamError);
    }
    const jsonLine = JSON.stringify(data) + '\n';

    // Concurrent first writes and close share one open, in invocation order.
    if (!this.writeStream) {
      this.opening ??= this.openStream().catch((error) => {
        this.opening = undefined;
        throw this.wrapStreamError('write', error);
      });
      this.writeStream = await this.opening;
    }
    const stream = this.writeStream;

    return new Promise<void>((resolve, reject) => {
      stream.write(jsonLine, (error) => {
        if (error) {
          reject(this.wrapStreamError('write', error));
        } else {
          resolve();
        }
      });
    });
  }

  async close(): Promise<void> {
    const stream = this.writeStream ?? (await this.opening);
    if (!stream) {
      // Nothing was ever written, so no stream was opened and the destination is untouched.
      return;
    }
    // Settle on 'close' (the fd is actually released), not on end()'s flush callback, so
    // callers can immediately rename/reopen/delete the file — on Windows the handle is
    // still held between 'finish' and 'close'. Relies on createWriteStream's default
    // emitClose: true, so 'close' always fires once the stream ends, errors, or is
    // destroyed. closeError is seeded from any error recorded before close() was called.
    return new Promise<void>((resolve, reject) => {
      let closeError = this.streamError;
      const onError = (error: Error) => {
        closeError ??= error;
      };
      const settle = () => {
        stream.off('error', onError);
        stream.off('close', settle);
        if (closeError) {
          reject(this.wrapStreamError('close', closeError));
        } else {
          resolve();
        }
      };
      stream.once('error', onError);
      stream.once('close', settle);

      if (stream.closed) {
        settle();
      } else if (!stream.destroyed) {
        try {
          stream.end();
        } catch (error) {
          onError(error instanceof Error ? error : new Error(String(error)));
          stream.destroy();
        }
      }
    });
  }
}
