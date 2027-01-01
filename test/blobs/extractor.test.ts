import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { getShareAuthorizedBlob, storeBlob } from '../../src/blobs';
import { extractAndStoreBinaryData } from '../../src/blobs/extractor';
import { getDb } from '../../src/database';
import { blobReferencesTable } from '../../src/database/tables';
import { runDbMigrations } from '../../src/migrate';
import * as http from '../../src/util/fetch/index';
import { prepareBlobStore } from './localStore';

import type { ProviderResponse } from '../../src/types/providers';

const context = { evalId: 'local', promptIdx: 1, testIdx: 0 };
const bytes = Buffer.alloc(1024, 0xff);
const encoded = bytes.toString('base64');
const url = 'data:image/jpeg;base64,' + encoded;
const clip = { data: encoded, format: ' MP3 ', transcript: 'hello' };
const extract = (response: ProviderResponse) => extractAndStoreBinaryData(response, context);
let provider: Awaited<ReturnType<typeof prepareBlobStore>>;

beforeAll(async () => {
  await runDbMigrations();
});
beforeEach(async () => {
  provider = await prepareBlobStore();
  vi.spyOn(provider, 'store');
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_SHARING', 'false');
  vi.stubEnv('PROMPTFOO_API_KEY', 'local-test');
  vi.spyOn(http, 'fetchWithProxy').mockRejectedValue(new Error('unexpected upload'));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function hashOf(uri: unknown) {
  expect(uri).toMatch(/^promptfoo:\/\/blob\/[a-f0-9]+$/);
  return String(uri).slice('promptfoo://blob/'.length);
}

async function expectStored(
  hash: string,
  data: Buffer,
  kind: string,
  location: string,
  mimeType: string,
) {
  const stored = await getShareAuthorizedBlob(hash, context.evalId);
  expect(stored?.data).toEqual(data);
  expect(stored?.metadata.mimeType).toBe(mimeType);
  const refs = await (await getDb()).select().from(blobReferencesTable);
  expect(refs).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ ...context, blobHash: hash, kind, location }),
    ]),
  );
}

it('stores audio aliases and safe MIME types, falling back to WAV for unsafe subtypes', async () => {
  let index = 0;
  async function storedType(format?: string) {
    const data = Buffer.alloc(1024, index++).toString('base64');
    const result = await extract({ audio: { data, format } });
    return result?.audio?.blobRef?.mimeType;
  }
  for (const [input, mime] of [
    [' M4A ', 'audio/mp4'],
    ['ogg', 'audio/ogg'],
    ['flac', 'audio/flac'],
    ['aac', 'audio/aac'],
    ['webm', 'audio/webm'],
    ['audio/x-ogg+codec', 'audio/x-ogg+codec'],
    ['X-Custom_2', 'audio/x-custom_2'],
  ]) {
    expect(await storedType(input), input).toBe(mime);
  }
  for (const unsafe of [
    undefined,
    '',
    '  ',
    'wav.html',
    'audio/wav.html',
    '../file',
    'audio/x/y',
    'audio\\wav',
    'wav\r\nContent-Type: text/html',
    'wav;html',
  ]) {
    expect(await storedType(unsafe), unsafe).toBe('audio/wav');
  }
});

it('externalizes identical concurrent images, output and nested previews once without sending their bytes', async () => {
  const { ref } = await storeBlob(Buffer.from('existing'), 'image/png');
  vi.mocked(provider.store).mockClear();
  const image = { data: url, mimeType: 'image/jpeg' };
  const input = {
    output: url,
    images: [image, image, { blobRef: ref, mimeType: 'image/png' }],
    metadata: { files: [{ preview: url }, 'text'] },
  };
  const result = await extract(input);
  const blob = result!.images![0].blobRef!;
  expect(blob.uri).toBe(`promptfoo://blob/${blob.hash}`);
  expect(result).toMatchObject({
    output: blob.uri,
    images: [{ blobRef: blob }, { blobRef: blob }, { blobRef: ref }],
    metadata: { files: [{ preview: blob.uri }, 'text'] },
  });
  expect(result!.images!.slice(0, 2).map((i) => i.data)).toEqual([undefined, undefined]);
  expect(input.images[0]).toEqual({ data: url, mimeType: 'image/jpeg' });
  expect(provider.store).toHaveBeenCalledOnce();
  await expectStored(blob.hash, bytes, 'image', 'response.images[0].data', 'image/jpeg');
  expect(http.fetchWithProxy).not.toHaveBeenCalled();
});

it.each(['response.audio.data', 'response.turns[0].audio.data', 'response.metadata.audio.data'])(
  'stores realtime audio from %s and reuses the same bytes for its mirrors',
  async (location) => {
    const top = location === 'response.audio.data';
    const turns = location !== 'response.metadata.audio.data';
    const input = {
      ...(top && { audio: clip }),
      ...(turns && { turns: [{ audio: clip }] }),
      metadata: { audio: clip, preview: 'data:audio/mpeg;base64,' + encoded },
    };
    const result = await extract(input);
    const blob = result!.metadata!.audio.blobRef;
    const stored = { format: clip.format, transcript: 'hello', blobRef: blob, data: undefined };
    expect(result).toEqual({
      ...(top && { audio: stored }),
      ...(turns && { turns: [{ audio: stored }] }),
      metadata: { audio: stored, preview: blob.uri },
    });
    expect(provider.store).toHaveBeenCalledOnce();
    await expectStored(blob.hash, bytes, 'audio', location, 'audio/mpeg');
  },
);

it('records each copied reference under the right result without granting share access', async () => {
  const hashes = [];
  const uris = [];
  for (const text of ['first', 'second']) {
    const { ref } = await storeBlob(Buffer.from(text), 'image/png', {
      evalId: 'other',
      kind: 'image',
    });
    hashes.push(ref.hash);
    uris.push(ref.uri);
  }
  const input = { output: 'first ' + uris[0] + ' repeated ' + uris[0] + ' second ' + uris[1] };
  expect(await extract(input)).toEqual(input);
  const refs = await (await getDb()).select().from(blobReferencesTable);
  const local = refs.filter((ref) => ref.evalId === 'local');
  expect(local.map((ref) => ref.blobHash).sort()).toEqual(hashes.sort());
  for (const ref of local) {
    expect(ref).toMatchObject({ ...context, kind: null, location: 'response.output' });
    expect(await getShareAuthorizedBlob(ref.blobHash, 'local')).toBeNull();
  }
});

it('leaves absent, small and explicitly inline content in place', async () => {
  expect(await extractAndStoreBinaryData(undefined)).toBeUndefined();
  expect(await extractAndStoreBinaryData(null)).toBeNull();
  const shortClip = { data: 'YQ==', format: 'wav' };
  const brief = { audio: shortClip, turns: [{ audio: shortClip }] };
  expect(await extractAndStoreBinaryData(brief)).toEqual(brief);
  const small = { output: 'data:image/png;base64,' + bytes.subarray(1).toString('base64') };
  expect(await extract(small)).toEqual(small);
  vi.stubEnv('PROMPTFOO_INLINE_MEDIA', 'yes');
  const raw = { audio: clip, output: url, metadata: { preview: url } };
  expect(await extract(raw)).toEqual(raw);
  expect(provider.store).not.toHaveBeenCalled();
});

it('adds a single retrievable small SVG preview without replacing the text or prior previews', async () => {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" label="one'two" detail="one > two /> three" tabs="one\ttwo" empty=""><rect width="4"/></svg>`;
  const result = await extract({ output: svg, metadata: { blobUris: ['prior'] } });
  const uri = result!.metadata!.blobUris[1];
  expect(result).toMatchObject({ output: svg, metadata: { blobUris: ['prior', uri] } });
  await expectStored(hashOf(uri), Buffer.from(svg), 'image', 'response.output', 'image/svg+xml');
  expect(await extract(result!)).toEqual(result);
  expect(http.fetchWithProxy).not.toHaveBeenCalled();
  for (const output of [
    svg + svg,
    '<svg label="unfinished><circle/></svg>',
    '<svg = "value"><circle/></svg>',
  ]) {
    expect(await extract({ output })).toEqual({ output });
  }
  expect(provider.store).toHaveBeenCalledOnce();
  expect(await extract({ output: svg })).toMatchObject({
    output: svg,
    metadata: { blobUris: [uri] },
  });
});

it('externalizes each image in a JSON response in order', async () => {
  const second = Buffer.alloc(1024, 13);
  const values = [encoded, second.toString('base64'), encoded];
  const response = await extract({
    output: JSON.stringify({ data: values.map((b64_json) => ({ b64_json })) }),
    format: 'json',
  });
  const uris = JSON.parse(String(response?.output));
  expect(uris).toHaveLength(3);
  expect(uris[2]).toBe(uris[0]);
  expect(response?.metadata).toMatchObject({ blobUris: uris, originalFormat: 'json' });
  for (const [idx, data] of [bytes, second].entries()) {
    await expectStored(
      hashOf(uris[idx]),
      data,
      'image',
      'response.output.data[].b64_json',
      'image/png',
    );
  }
  const single = await extract({ output: JSON.stringify({ data: [null, { b64_json: encoded }] }) });
  expect(single?.output).toBe(uris[0]);
  expect(single?.metadata?.blobUris).toEqual([uris[0]]);
  expect(http.fetchWithProxy).not.toHaveBeenCalled();
});

it.each([
  ['image/png', 'image'],
  ['audio/wav', 'audio'],
])(
  'decodes each %s output and metadata value once and links the resulting bytes',
  async (mime, kind) => {
    const output = Buffer.alloc(2000, 5);
    const preview = Buffer.alloc(2000, 7);
    const dataUrl = (data: Buffer) => 'data:' + mime + ';base64,' + data.toString('base64');
    const decode = vi.spyOn(Buffer, 'from');
    const result = await extract({
      output: dataUrl(output),
      metadata: { preview: dataUrl(preview) },
    });
    for (const data of [output, preview]) {
      const value = data.toString('base64');
      expect(decode.mock.calls.filter(([source]) => source === value)).toHaveLength(1);
    }
    decode.mockRestore();
    await expectStored(hashOf(result?.output), output, kind, 'response.output', mime);
    await expectStored(
      hashOf(result?.metadata?.preview),
      preview,
      kind,
      'response.metadata.preview',
      mime,
    );
  },
);

it('links the metadata preview after the same bytes fail to store as a JSON image', async () => {
  const preview = 'data:image/png;base64,' + encoded;
  const response = {
    output: JSON.stringify({ data: [{ b64_json: encoded }] }),
    metadata: { preview },
  };
  vi.mocked(provider.store).mockRejectedValueOnce(new Error('temporary write failure'));
  const result = await extract(response);
  expect(result?.output).toBe(response.output);
  expect(response.metadata.preview).toBe(preview);
  await expectStored(
    hashOf(result?.metadata?.preview),
    bytes,
    'image',
    'response.metadata.preview',
    'image/png',
  );
});

it('records both audio and image references when their bytes are identical', async () => {
  const result = await extract({
    audio: { data: encoded, format: 'wav' },
    images: [{ data: url, mimeType: 'image/png' }],
  });
  const blob = result!.audio!.blobRef!;
  expect(result!.images![0].blobRef!.hash).toBe(blob.hash);
  expect(provider.store).toHaveBeenCalledWith(bytes, 'image/jpeg');
  await expectStored(blob.hash, bytes, 'audio', 'response.audio.data', 'audio/wav');
  const refs = await (await getDb()).select().from(blobReferencesTable);
  expect(refs).toContainEqual(
    expect.objectContaining({
      ...context,
      blobHash: blob.hash,
      location: 'response.images[0].data',
      kind: 'image',
    }),
  );
});

it.each([
  'DATA:audio/wav;base64,',
  'data:audio/wav;charset=utf-8;base64,',
  'data:AUDIO/WAV;name=clip.wav;Base64,',
])('stores the original audio bytes for %s', async (prefix) => {
  const result = await extract({ audio: { data: prefix + encoded } });
  await expectStored(
    hashOf(result?.audio?.blobRef?.uri),
    bytes,
    'audio',
    'response.audio.data',
    'audio/wav',
  );
});

it('links a parameterized image across outputs without treating arbitrary strings as images', async () => {
  const data = 'DATA:IMAGE/PNG;name=test.png;BASE64,' + encoded;
  const other = 'data:text/plain;base64,' + encoded;
  const result = await extract({
    output: data,
    images: [{ data, mimeType: 'image/jpeg' }],
    metadata: { preview: data, other, encoded },
  });
  const uri = result?.images?.[0].blobRef?.uri;
  expect(result?.output).toBe(uri);
  expect(result?.metadata).toEqual({ preview: uri, other, encoded });
  expect(provider.store).toHaveBeenCalledOnce();
  await expectStored(hashOf(uri), bytes, 'image', 'response.images[0].data', 'image/png');
});

it('leaves a media data URL whose payload is wrapped across lines in place', async () => {
  const data = Buffer.alloc(2048, 0x5a);
  const wrapped = `data:audio/wav;base64,${data.toString('base64').replace(/(.{60})/g, '$1\n')}`;
  const result = await extract({ audio: { data: wrapped } });
  expect(result?.audio?.blobRef).toBeUndefined();
  expect(result?.audio?.data).toBe(wrapped);
});
