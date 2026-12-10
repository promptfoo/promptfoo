import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it, onTestFinished, vi } from 'vitest';
import { isBlobStorageEnabled } from '../../src/blobs/extractor';
import cliState from '../../src/cliState';
import {
  getMediaStorage,
  isMediaStorageEnabled,
  LocalFileSystemProvider,
  mediaExists,
  resetMediaStorage,
  retrieveMedia,
  setMediaStorage,
  storeMedia,
} from '../../src/storage';
import { createTempDir, removeTempDir } from '../util/utils';

it.each([
  [undefined, true],
  ['', true],
  ['0', true],
  ['false', true],
  ['FALSE', true],
  ['no', true],
  ['unsupported', true],
  [' true ', true],
  ['1', false],
  ['true', false],
  ['TRUE', false],
  ['TrUe', false],
  ['yes', false],
  ['YES', false],
  ['yup', false],
  ['YePpErS', false],
] as const)('agrees with extraction for PROMPTFOO_INLINE_MEDIA=%s', (value, enabled) => {
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', undefined);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  cliState.withEnv(value === undefined ? {} : { PROMPTFOO_INLINE_MEDIA: value }, () => {
    expect(isMediaStorageEnabled()).toBe(enabled);
    expect(isBlobStorageEnabled()).toBe(enabled);
  });
});

it('stores and retrieves through the installed owner until explicitly reset', async () => {
  const dir = createTempDir();
  onTestFinished(() => {
    resetMediaStorage();
    removeTempDir(dir);
  });
  const scope = (name: string) =>
    cliState.withEnv({ PROMPTFOO_MEDIA_PATH: path.join(dir, name) }, () => getMediaStorage());
  const bytes = Buffer.from('clip');
  const meta = { mediaType: 'audio', contentType: 'audio/ogg' } as const;
  scope('first');
  const original = scope('second');
  const { ref } = await storeMedia(bytes, meta);
  expect(fileURLToPath((await original.getUrl(ref.key))!)).toContain(path.join(dir, 'first'));
  const custom = new LocalFileSystemProvider({ basePath: path.join(dir, 'custom') });
  setMediaStorage(custom);
  expect(await mediaExists(ref.key)).toBe(false);
  const uploaded = await storeMedia(Buffer.from('replacement'), meta);
  expect(await custom.retrieve(uploaded.ref.key)).toEqual(Buffer.from('replacement'));
  expect(await retrieveMedia(uploaded.ref.key)).toEqual(Buffer.from('replacement'));
  resetMediaStorage();
  scope('first');
  expect(await mediaExists(ref.key)).toBe(true);
  expect(await retrieveMedia(ref.key)).toEqual(bytes);
});
