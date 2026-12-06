import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../../util/utils';

import type { CallApiContextParams } from '../../../src/types';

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
