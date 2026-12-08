import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { onTestFinished } from 'vitest';
import { createDeferred, createTempDir, removeTempDir } from '../../util/utils';

import type { CallApiContextParams } from '../../../src/types';
import type { mockHttp } from '../mockHttp';

export function blockNext(target: ReturnType<typeof mockHttp>) {
  const started = createDeferred<Request>();
  target.mockImplementationOnce((request) => {
    started.resolve(request);
    return new Promise<Response>((_, reject) => {
      request.signal.throwIfAborted();
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
    });
  });
  return started.promise;
}

export function audioFile(name = 'voice.mp3', bytes: string | Uint8Array = 'speech') {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  const file = join(dir, name);
  writeFileSync(file, bytes);
  return file;
}

export function context(vars: CallApiContextParams['vars']): CallApiContextParams {
  return { prompt: { raw: 'input', label: 'input' }, vars };
}
