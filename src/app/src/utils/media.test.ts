import useApiConfig from '@app/stores/apiConfig';
import { captureDownloads } from '@app/tests/downloads';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadMediaItem,
  formatBytes,
  formatCost,
  formatLatency,
  formatMediaDate,
  generateMediaFilename,
  getKindLabel,
  hashToNumber,
  isLegacyMediaPath,
  isMediaRef,
  normalizeMediaText,
  resolveAudioSource,
  resolveBlobRef,
  resolveBlobUri,
  resolveImageSource,
  resolveVideoSource,
} from './media';

const blobHash = 'a'.repeat(64);
const posterHash = 'b'.repeat(64);

afterEach(() => {
  useApiConfig.setState(useApiConfig.getInitialState());
});

it('scales file sizes in powers of 1024 and rounds to the requested precision', () => {
  expect(formatBytes(0)).toBe('0 B');
  expect(formatBytes(1023)).toBe('1023 B');
  expect(formatBytes(1024)).toBe('1 KB');
  expect(formatBytes(1536, 0)).toBe('2 KB');
  expect(formatBytes(1234567, 3)).toBe('1.177 MB');
  expect(formatBytes(2.5 * 1024 ** 3)).toBe('2.5 GB');
  expect(formatBytes(1.75 * 1024 ** 4)).toBe('1.8 TB');
});

it('switches from milliseconds to tenths of a second at 1000ms', () => {
  expect(formatLatency(0)).toBe('0ms');
  expect(formatLatency(999)).toBe('999ms');
  expect(formatLatency(1000)).toBe('1.0s');
  expect(formatLatency(1551)).toBe('1.6s');
});

it('shows sub-cent costs to four decimal places', () => {
  expect(formatCost(0.0001)).toBe('$0.0001');
  expect(formatCost(0.0099)).toBe('$0.0099');
  expect(formatCost(0.01)).toBe('$0.01');
  expect(formatCost(1.999)).toBe('$2.00');
});

it('includes the media creation year', () => {
  expect(formatMediaDate('2024-06-12T10:30:00Z')).toContain('2024');
});

it('labels media kinds and falls back to File', () => {
  expect(getKindLabel('image')).toBe('Image');
  expect(getKindLabel('audio')).toBe('Audio');
  expect(getKindLabel('video')).toBe('Video');
  expect(getKindLabel('other')).toBe('File');
});

it('gives each waveform a repeatable seed based on the content hash', () => {
  const seed = hashToNumber('abc123');
  expect(hashToNumber('abc124')).not.toBe(seed);
  expect(hashToNumber('abc123')).toBe(seed);
});

it.each([
  ['image/jpeg', 'photo.jpg'],
  ['image/svg+xml', 'photo.svg'],
  ['audio/x-wav', 'photo.wav'],
  ['audio/mpeg', 'photo.mp3'],
  ['video/quicktime', 'photo.mov'],
  ['video/x-matroska', 'photo.mkv'],
  ['application/vnd.api+json', 'photo.vnd.api'],
  ['image/', 'photo.bin'],
  ['application', 'photo.bin'],
])('names a %s download using its file extension', (mime, filename) => {
  expect(generateMediaFilename('photo', mime)).toBe(filename);
});

it('clicks the media URL with a shortened filename and cleans up the link', () => {
  const url = 'https://example.org/original';
  const downloads = captureDownloads();
  downloadMediaItem(url, 'abcdef1234567890', 'image/jpeg');
  expect(downloads).toMatchObject([{ url, name: 'abcdef123456.jpg' }]);
  expect(downloads[0].link).not.toBeInTheDocument();
});

describe('media references', () => {
  it('distinguishes reference schemes from ordinary URLs and non-string values', () => {
    expect(isMediaRef('promptfoo://blob/hash')).toBe(true);
    expect(isMediaRef('storageRef:audio/test.mp3')).toBe(true);
    expect(isMediaRef('/api/blobs/hash')).toBe(false);
    expect(isMediaRef('data:audio/mp3;base64,YWJj')).toBe(false);
    expect(isMediaRef('http://example.com/audio.mp3')).toBe(false);
    expect(isMediaRef(null)).toBe(false);
    expect(isMediaRef({})).toBe(false);
  });

  it.each(['promptfoo://blob/', 'promptfoo://blob////', 'storageRef:', 'storageRef:////'])(
    'recognizes the incomplete reference %s without loading an empty path',
    (ref) => {
      expect(isMediaRef(ref)).toBe(true);
      expect(resolveBlobUri(ref)).toBeUndefined();
    },
  );

  it.each([
    'http://example.com/foo',
    'https://example.com/foo',
    '//example.com/image.png',
    '/some/path',
    'https://attacker.com/leak sensitive data',
  ])('prevents auto-loading an untrusted URL from test data: %s', (value) => {
    expect(resolveBlobUri(value)).toBeUndefined();
    expect(resolveImageSource(value)).toBeUndefined();
  });

  it('passes through internal paths and data URIs', () => {
    expect(resolveBlobUri(`/api/blobs/${blobHash}`)).toBe(`/api/blobs/${blobHash}`);
    expect(resolveBlobUri('/api/media/a.png')).toBe('/api/media/a.png');
    expect(resolveBlobUri('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==');
  });

  it('rewrites every embedded reference under the configured proxy', () => {
    expect(normalizeMediaText('ordinary text')).toBe('ordinary text');
    expect(normalizeMediaText('storageRef:photo')).toBe('/api/media/photo');
    useApiConfig.setState({ apiBaseUrl: '/proxy/' });
    const a = 'a'.repeat(64);
    const b = 'b'.repeat(64);
    const text = `[a](promptfoo://blob/${a}) storageRef:/images/a.png promptfoo://blob/${b} storageRef:b.jpg`;
    expect(normalizeMediaText(text)).toBe(
      `[a](/proxy/api/blobs/${a}) /proxy/api/media/images/a.png /proxy/api/blobs/${b} /proxy/api/media/b.jpg`,
    );
  });
});

describe('resolveVideoSource', () => {
  it('returns null without a playable source', () => {
    expect(resolveVideoSource(null)).toBeNull();
    expect(resolveVideoSource({ thumbnail: '/api/thumb' })).toBeNull();
  });

  it('prefers the blob, then the storage key, then the legacy URL under a proxy', () => {
    useApiConfig.setState({ apiBaseUrl: 'https://api.example/proxy/' });
    const url = '/api/output/video/123/video.mp4';
    const storageRef = { key: '/video/clip.mp4' };
    expect(resolveVideoSource({ url, storageRef, blobRef: { hash: blobHash } })?.src).toBe(
      `https://api.example/proxy/api/blobs/${blobHash}`,
    );
    expect(resolveVideoSource({ url, storageRef, thumbnail: 'storageRef:thumb.webp' })).toEqual({
      src: 'https://api.example/proxy/api/media/video/clip.mp4',
      type: 'video/mp4',
      poster: 'https://api.example/proxy/api/media/thumb.webp',
    });
    expect(resolveVideoSource({ url, thumbnail: '/api/thumb.webp' })).toEqual({
      src: 'https://api.example/proxy/api/output/video/123/video.mp4',
      type: 'video/mp4',
      poster: 'https://api.example/proxy/api/thumb.webp',
    });
  });

  it('reads blob URIs as objects or strings and honors the video format', () => {
    const uri = `promptfoo://blob/${blobHash}`;
    expect(
      resolveVideoSource({
        blobRef: { uri },
        thumbnail: `promptfoo://blob/${posterHash}`,
        format: 'webm',
      }),
    ).toEqual({
      src: `/api/blobs/${blobHash}`,
      type: 'video/webm',
      poster: `/api/blobs/${posterHash}`,
    });
    expect(
      resolveVideoSource({ blobRef: uri, url: '/api/other', storageRef: { key: 'other' } }),
    ).toEqual({
      src: `/api/blobs/${blobHash}`,
      type: 'video/mp4',
    });
  });

  it('reads a storage URL and omits an invalid thumbnail', () => {
    expect(resolveVideoSource({ url: 'storageRef:video/a', thumbnail: 'invalid' })).toEqual({
      src: '/api/media/video/a',
      type: 'video/mp4',
    });
  });

  it('preserves a legacy URL on the same origin', () => {
    expect(resolveVideoSource({ url: '/api/output/video/123/video.mp4' })?.src).toBe(
      '/api/output/video/123/video.mp4',
    );
  });

  it.each([
    ['https://cdn.example/video', 'https://cdn.example/thumb', 'webm', 'video/webm'],
    ['http://cdn.example/video', 'http://cdn.example/thumb', undefined, 'video/mp4'],
    ['data:video/mp4;base64,AA==', 'data:image/webp;base64,AQ==', undefined, 'video/mp4'],
  ])(
    'plays %s without rerouting the video or poster through the proxy',
    (url, thumbnail, format, type) => {
      useApiConfig.setState({ apiBaseUrl: '/proxy' });
      expect(resolveVideoSource({ url, thumbnail, format })).toEqual({
        src: url,
        type,
        poster: thumbnail,
      });
    },
  );
});

describe('resolveImageSource', () => {
  it('resolves both reference schemes and prefers the structured blob over inline bytes', () => {
    expect(resolveImageSource(`promptfoo://blob/${blobHash}`)).toBe(`/api/blobs/${blobHash}`);
    expect(resolveImageSource('storageRef:images/a.png')).toBe('/api/media/images/a.png');
    expect(resolveImageSource({ blobRef: `promptfoo://blob/${blobHash}`, data: 'AA==' })).toBe(
      `/api/blobs/${blobHash}`,
    );
  });

  it('recognizes bare PNG bytes while leaving short session IDs as text', () => {
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    expect(resolveImageSource(png)).toBe(`data:image/png;base64,${png}`);
    expect(resolveImageSource('abc123')).toBeUndefined();
    expect(resolveImageSource({ format: 'png' })).toBeUndefined();
  });

  it('defaults structured bytes to PNG and preserves the supplied MIME type', () => {
    expect(resolveImageSource({ data: 'AA==' })).toBe('data:image/png;base64,AA==');
    expect(resolveImageSource({ data: 'AA==', format: 'jpeg' })).toBe(
      'data:image/jpeg;base64,AA==',
    );
    const uri = 'data:image/webp;base64,UklGRg==';
    expect(resolveImageSource(uri)).toBe(uri);
    expect(resolveImageSource({ data: uri })).toBe(uri);
  });
});

describe('resolveAudioSource', () => {
  it('prefers stored audio over inline data and resolves a reference in message content', () => {
    const blobRef = `promptfoo://blob/${blobHash}`;
    expect(resolveAudioSource({ blobRef, format: 'wav', data: 'AA==' })).toEqual({
      src: `/api/blobs/${blobHash}`,
      type: 'audio/wav',
    });
    expect(resolveAudioSource({ blobRef })).toEqual({
      src: `/api/blobs/${blobHash}`,
      type: 'audio/mpeg',
    });
    expect(resolveAudioSource(undefined, 'storageRef:audio/test.mp3')).toEqual({
      src: '/api/media/audio/test.mp3',
      type: 'audio/mpeg',
    });
  });

  it('encodes audio bytes from data or message content with the selected format', () => {
    expect(resolveAudioSource({ data: 'AA==' })).toEqual({
      src: 'data:audio/mp3;base64,AA==',
      type: 'audio/mp3',
    });
    expect(resolveAudioSource({ data: 'AA==', format: 'ogg' }, 'BB==')).toEqual({
      src: 'data:audio/ogg;base64,AA==',
      type: 'audio/ogg',
    });
    expect(resolveAudioSource({ format: 'wav' }, 'AA==')).toEqual({
      src: 'data:audio/wav;base64,AA==',
      type: 'audio/wav',
    });
    expect(resolveAudioSource({}, 'AA==')).toEqual({
      src: 'data:audio/mp3;base64,AA==',
      type: 'audio/mp3',
    });
    const uri = 'data:audio/wav;base64,UklGRg==';
    expect(resolveAudioSource({ data: uri })?.src).toBe(uri);
  });

  it('leaves missing audio and local file paths unplayable', () => {
    const file = 'file://assets/Armstrong_Small_Step.mp3';
    expect(resolveAudioSource(null)).toBeNull();
    expect(resolveAudioSource({})).toBeNull();
    expect(resolveAudioSource({ data: file, format: 'mp3', blobRef: file })).toBeNull();
    expect(resolveAudioSource({}, file)).toBeNull();
  });
});

it('does not classify deeply encoded filenames in other site paths as legacy media', () => {
  expect(isLegacyMediaPath(`/assets/%${'25'.repeat(20)}file.png`)).toBe(false);
  expect(isLegacyMediaPath(`/api/eval/%${'25'.repeat(20)}id`)).toBe(false);
});

it.each([
  '/api/media/video/safe.mp4/../../../eval/private',
  '/api/%6dedia/video/safe.png/../../../eval/private',
  '/api/%256Dedia/video/safe.png/../../../eval/private',
  '/%61pi/%62lobs/safe/../../eval/private',
  '/api%2fmedia%2fvideo/safe.png/../../../eval/private',
  '/api/%6d%65%64%69%61/video/safe.png/../../../eval/private',
  '/api/m%00edia/video/safe.png/../../../eval/private',
  '/api/me%09dia\\video\\safe.png\\..\\..\\..\\eval/private',
  '/api/%6dedia/video/%zz/../../../eval/private',
  '/api/%62lobs/library',
  `/api/%${'25'.repeat(30)}6dedia/video/../../../eval/private`,
  `%${'25'.repeat(30)}2fapi/media/video/../../../eval/private`,
  '/api/./media/%2Fetc',
  '/api/%2e/blobs/invalid',
  '/api/eval/../blobs/invalid',
  '/api/%2e%2e/outside',
  '/other/../api/%6dedia/%2Fetc',
  '/api/media/%2e%2e ',
  '/api/media/..  ',
  '/api/media/video/%2e%2e/../../eval/private',
  '/api/media/video/%252e%252e/../../eval/private',
  '/api/media/video%2f..%2f..%2feval/private',
  '/api/media/video\\..\\..\\eval/private',
  '/api/media\\..\\..\\eval/private',
  '/api\\media\\..\\..\\eval/private',
  '/api/media%2f..%2f..%2feval/private',
  '/api/me\tdia/video/../../../eval/private',
  '/API/MeDiA/video/safe.mp4/../../../eval/private',
  '/api/media/video/safe.mp4\n/../../../eval/private',
  '/api/media/video/../private?download=true#preview',
  `/api/blobs/${'a'.repeat(64)}/../../eval/private`,
  `/api/BlObS/${'a'.repeat(64)}/../../eval/private`,
  `/api/blobs/${'a'.repeat(64)}%2f`,
  '/api/blobs/library/../../eval/private',
  '/api/blobs/abc123',
  '/api/blobs/%ff',
])('rejects a legacy media path before browser normalization: %j', (uri) => {
  expect(isLegacyMediaPath(uri)).toBe(true);
  expect(resolveBlobUri(uri)).toBeUndefined();
  expect(resolveVideoSource({ url: uri })).toBeNull();
  expect(resolveVideoSource({ blobRef: uri })).toBeNull();
  expect(resolveImageSource(uri)).toBeUndefined();
  expect(
    resolveVideoSource({ url: '/api/output/video/safe.mp4', thumbnail: uri })?.poster,
  ).toBeUndefined();
});

it.each([
  '/api/media/video/safe.mp4?download=1&name=../other#t=0',
  '/api/media/..%20',
  '/api/media/video/my%20clip.mp4',
  '/api/media/video/100%25.mp4#preview',
  '/api/MeDiA/video/safe.mp4',
  `/api/blobs/${'a'.repeat(64)}?download=1#preview`,
  `/api/blobs/${'a'.repeat(64)}/?download=1`,
])('preserves legacy URL suffixes, encodings, and API base behavior: %s', (uri) => {
  useApiConfig.setState({ apiBaseUrl: 'https://api.example.com/proxy' });
  expect(isLegacyMediaPath(uri)).toBe(true);
  expect(resolveBlobUri(uri)).toBe(uri);
  expect(resolveVideoSource({ url: uri })?.src).toBe(`https://api.example.com/proxy${uri}`);
  expect(resolveVideoSource({ url: '/api/output/video/safe.mp4', thumbnail: uri })?.poster).toBe(
    `https://api.example.com/proxy${uri}`,
  );
});

it.each([
  [`/api/BlObS/${'A'.repeat(64)}`, `/api/BlObS/${'a'.repeat(64)}`],
  [`/api/blobs/${'%61'.repeat(64)}`, `/api/blobs/${'a'.repeat(64)}`],
  [
    `/api/blobs/${'%41'.repeat(64)}/?download=MyFile#Preview`,
    `/api/blobs/${'a'.repeat(64)}/?download=MyFile#Preview`,
  ],
  [
    `/api/blobs/${'AbCdEf01'.repeat(8)}?download=MyFile#Preview`,
    `/api/blobs/${'abcdef01'.repeat(8)}?download=MyFile#Preview`,
  ],
])('canonicalizes a legacy blob hash without changing its URL suffix: %s', (uri, expected) => {
  useApiConfig.setState({ apiBaseUrl: 'https://api.example.com/proxy' });
  expect(resolveBlobUri(uri)).toBe(expected);
  expect(resolveBlobRef({ uri })).toBe(expected);
  expect(resolveVideoSource({ url: uri, thumbnail: uri })).toEqual({
    src: `https://api.example.com/proxy${expected}`,
    poster: `https://api.example.com/proxy${expected}`,
    type: 'video/mp4',
  });
});

it.each([
  '/api/blobs/library',
  '/api/blobs/library/evals/?limit=1',
  '/api/BlObS/LIBRARY/?hash=ABC#Preview',
  '/api/media/stats',
  '/api/output/video/legacy.mp4',
  '/api/eval/private',
  '/api/media?key=legacy',
  '/api/output/video/%zz',
])('preserves other supported API destinations: %s', (uri) => {
  expect(resolveBlobUri(uri)).toBe(uri);
  expect(resolveVideoSource({ url: uri })?.src).toBe(uri);
});

it.each([
  '../eval/private',
  '../../eval/private',
  './video.mp4',
  'video/../eval/private',
  'video/./test.mp4',
  'video/%2e%2e/eval/private',
  'video/.%2E/eval/private',
  'video/%2e./eval/private',
  'video/%252e%252e/eval/private',
  'video/%25252e%25252e/eval/private',
  `video/%${'25'.repeat(1000)}2e%${'25'.repeat(1000)}2e/eval/private`,
  'video%2f..%2f..%2feval/private',
  'video%252f..%252f..%252feval/private',
  'video\\..\\..\\eval/private',
  'video/%5c../eval/private',
  'video/%255c../eval/private',
  'video/..\t/../eval/private',
  'video/..\r\n/../eval/private',
  'video/%09../eval/private',
  'video/%250a../eval/private',
  'video/%00.mp4',
  'video/%ff.mp4',
  'video/%.mp4',
])('rejects unsafe storage paths across media entry points: %j', (path) => {
  const ref = `storageRef:${path}`;
  expect(resolveBlobUri(ref)).toBeUndefined();
  expect(resolveBlobRef({ uri: ref })).toBeUndefined();
  expect(resolveImageSource(ref)).toBeUndefined();
  expect(resolveVideoSource({ storageRef: { key: path } })).toBeNull();
  expect(resolveVideoSource({ url: ref })).toBeNull();
  expect(
    resolveVideoSource({ url: '/api/media/video/safe.mp4', thumbnail: ref })?.poster,
  ).toBeUndefined();
  expect(normalizeMediaText(`![media](${ref})`)).toBe(`![media](${ref})`);
});

it.each([
  '',
  'abc123',
  'g'.repeat(64),
  'a'.repeat(63),
  'a'.repeat(65),
  '../eval/private',
  '%2e%2e/eval/private',
  `${'a'.repeat(64)}/../../eval/private`,
  `${'a'.repeat(64)}%2f..%2f..%2feval/private`,
  `${'a'.repeat(64)}\\..\\..\\eval/private`,
  `${'a'.repeat(64)}?download=true`,
  `${'a'.repeat(64)}#fragment`,
])('rejects invalid blob IDs without rewriting a valid prefix: %j', (hash) => {
  const ref = `promptfoo://blob/${hash}`;
  expect(resolveBlobUri(ref)).toBeUndefined();
  expect(resolveBlobRef({ hash })).toBeUndefined();
  expect(resolveImageSource({ blobRef: { hash } })).toBeUndefined();
  expect(resolveAudioSource({ blobRef: { hash } })).toBeNull();
  expect(resolveVideoSource({ blobRef: { hash } })).toBeNull();
  expect(normalizeMediaText(`![media](${ref})`)).toBe(`![media](${ref})`);
});

it.each(['a'.repeat(64), 'ABCDEF0123456789'.repeat(4)])(
  'canonicalizes supported SHA-256 IDs: %s',
  (hash) => {
    const expected = `/api/blobs/${hash.toLowerCase()}`;
    expect(resolveBlobUri(`promptfoo://blob/${hash}`)).toBe(expected);
    expect(resolveBlobRef({ hash })).toBe(expected);
    expect(resolveBlobRef({ uri: `promptfoo://blob/${hash}` })).toBe(expected);
    expect(resolveImageSource({ blobRef: { hash } })).toBe(expected);
    expect(resolveAudioSource({ blobRef: { hash } })?.src).toBe(expected);
    expect(normalizeMediaText(`![media](PROMPTFOO://BLOB/${hash})`)).toBe(`![media](${expected})`);
  },
);

it('rejects browser-stripped whitespace in complete references', () => {
  for (const prefix of ['storageRef:video/safe.mp4', `promptfoo://blob/${'a'.repeat(64)}`]) {
    expect(resolveBlobUri(`${prefix}\n/../../eval/private`)).toBeUndefined();
    expect(resolveVideoSource({ url: `${prefix}\t/../../eval/private` })).toBeNull();
  }
});

it.each([
  ['///video/a.mp4', '/api/media/video/a.mp4'],
  ['tenant/nested/video.mp4', '/api/media/tenant/nested/video.mp4'],
  ['video/my clip.mp4', '/api/media/video/my%20clip.mp4'],
  ['video/my%20clip.mp4', '/api/media/video/my%20clip.mp4'],
  ['video/100%25.mp4', '/api/media/video/100%25.mp4'],
  ['video/100%2525.mp4', '/api/media/video/100%2525.mp4'],
  ['video/encoded%2520name.mp4', '/api/media/video/encoded%2520name.mp4'],
  ['video/a?b#c&d.mp4', '/api/media/video/a%3Fb%23c%26d.mp4'],
  ['video/caf%C3%A9.mp4', '/api/media/video/caf%C3%A9.mp4'],
])('keeps legitimate storage keys within the media endpoint: %s', (key, expected) => {
  const src = resolveBlobUri(`storageRef:${key}`);
  expect(src).toBe(expected);
  expect(resolveVideoSource({ storageRef: { key } })?.src).toBe(expected);
  const parsed = new URL(src!, 'https://example.com');
  expect(parsed.pathname).toBe(expected);
  expect(parsed.search).toBe('');
  expect(parsed.hash).toBe('');
});

it.each(['.', ',', ':', '!', ';', '?', '...', '?!', ']', '}', '…', '。', '】', '”'])(
  'normalizes an exact blob hash followed by terminal prose punctuation: %s',
  (punctuation) => {
    const hash = 'ABCDEF01'.repeat(8);
    const ref = `promptfoo://blob/${hash}${punctuation}`;
    useApiConfig.setState({ apiBaseUrl: 'https://api.example.com/proxy' });
    expect(normalizeMediaText(`See ${ref} Next sentence.`)).toBe(
      `See https://api.example.com/proxy/api/blobs/${hash.toLowerCase()}${punctuation} Next sentence.`,
    );
    expect(resolveBlobUri(ref)).toBeUndefined();
  },
);

it.each([
  ['[', ']'],
  ['{', '}'],
  ['“', '”'],
])('preserves prose delimiters around a blob reference: %s%s', (open, close) => {
  const hash = 'a'.repeat(64);
  expect(normalizeMediaText(`${open}promptfoo://blob/${hash}${close}`)).toBe(
    `${open}/api/blobs/${hash}${close}`,
  );
});

it.each([
  '/../eval/private',
  '../eval/private',
  '.\\..\\eval/private',
  '.%2f..%2feval/private',
  '.%252f..%252feval/private',
  '?download=true',
  '?../eval/private',
  ':other',
  '#fragment',
  'a.',
  ']%2f../eval/private',
  '}%252f../eval/private',
  '…/../eval/private',
  ']?download=true',
])('does not normalize a blob hash prefix followed by URL syntax: %s', (suffix) => {
  const ref = `promptfoo://blob/${'a'.repeat(64)}${suffix}`;
  expect(normalizeMediaText(`See ${ref}`)).toBe(`See ${ref}`);
  expect(resolveBlobUri(ref)).toBeUndefined();
});

it('normalizes references separated by prose, newlines, and tabs', () => {
  const hash = 'a'.repeat(64);
  expect(normalizeMediaText(`promptfoo://blob/${hash}\nnext paragraph`)).toBe(
    `/api/blobs/${hash}\nnext paragraph`,
  );
  expect(normalizeMediaText(`storageRef:video/a.mp4\tpromptfoo://blob/${hash}`)).toBe(
    `/api/media/video/a.mp4\t/api/blobs/${hash}`,
  );
  expect(normalizeMediaText(`![media](<promptfoo://blob/${hash}>)`)).toBe(
    `![media](</api/blobs/${hash}>)`,
  );
});

it.each(['/api/blobs/' + 'z'.repeat(64), 'storageRef:../secret', 'promptfoo://blob/invalid'])(
  'does not reinterpret a rejected reference as inline media: %s',
  (uri) => {
    expect(resolveAudioSource(undefined, uri)).toBeNull();
    expect(resolveImageSource(uri)).toBeUndefined();
  },
);
