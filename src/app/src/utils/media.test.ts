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
  getMediaRefreshKey,
  hashToNumber,
  isMediaRef,
  markMediaLoadFailed,
  normalizeMediaText,
  resolveAudioSource,
  resolveBlobUri,
  resolveImageSource,
  resolveVideoSource,
} from './media';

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
    expect(resolveBlobUri('/api/blobs/abc')).toBe('/api/blobs/abc');
    expect(resolveBlobUri('/api/media/a.png')).toBe('/api/media/a.png');
    expect(resolveBlobUri('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==');
  });

  it('rewrites every embedded reference under the configured proxy', () => {
    expect(normalizeMediaText('ordinary text')).toBe('ordinary text');
    expect(normalizeMediaText('storageRef:photo')).toBe('/api/media/photo');
    useApiConfig.setState({ apiBaseUrl: '/proxy/' });
    const a = 'a'.repeat(32);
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
    expect(resolveVideoSource({ url, storageRef, blobRef: { hash: 'abc' } })?.src).toBe(
      'https://api.example/proxy/api/blobs/abc',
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
    const uri = 'promptfoo://blob/clip';
    expect(
      resolveVideoSource({ blobRef: { uri }, thumbnail: 'promptfoo://blob/thumb', format: 'webm' }),
    ).toEqual({
      src: '/api/blobs/clip',
      type: 'video/webm',
      poster: '/api/blobs/thumb',
    });
    expect(
      resolveVideoSource({ blobRef: uri, url: '/api/other', storageRef: { key: 'other' } }),
    ).toEqual({
      src: '/api/blobs/clip',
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
    expect(resolveImageSource('promptfoo://blob/abc')).toBe('/api/blobs/abc');
    expect(resolveImageSource('storageRef:images/a.png')).toBe('/api/media/images/a.png');
    expect(resolveImageSource({ blobRef: 'promptfoo://blob/abc', data: 'AA==' })).toBe(
      '/api/blobs/abc',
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
    const blobRef = 'promptfoo://blob/clip';
    expect(resolveAudioSource({ blobRef, format: 'wav', data: 'AA==' })).toEqual({
      src: '/api/blobs/clip',
      type: 'audio/wav',
    });
    expect(resolveAudioSource({ blobRef })).toEqual({ src: '/api/blobs/clip', type: 'audio/mpeg' });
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

it('plays video bytes from an inlined share when the provider supplied only a blob reference', () => {
  expect(resolveVideoSource({ data: 'AAEC', format: 'webm' })).toMatchObject({
    src: 'data:video/webm;base64,AAEC',
    type: 'video/webm',
  });
});

describe('evaluation-scoped media URLs', () => {
  const hash = 'a'.repeat(64);
  const evalId = 'shared-eval';
  const expected = `/api/blobs/${hash}?evalId=${evalId}`;

  it('uses the displayed evaluation for blob references and embedded API URLs', () => {
    expect(resolveBlobUri(`promptfoo://blob/${hash}`, evalId)).toBe(expected);
    expect(resolveBlobUri(`/api/blobs/${hash}?evalId=private-eval`, evalId)).toBe(expected);
    expect(normalizeMediaText(`![x](promptfoo://blob/${hash})`, evalId)).toBe(`![x](${expected})`);
    expect(normalizeMediaText(`![x](/api/blobs/${hash}?evalId=private-eval)`, evalId)).toBe(
      `![x](${expected})`,
    );
  });

  it.each(['/promptfoo', 'https://api.example.com/promptfoo'])(
    'normalizes complete blob URLs once with API base %s',
    (apiBase) => {
      useApiConfig.setState({ apiBaseUrl: apiBase });
      const normalized = `![x](${apiBase}${expected})`;
      for (const source of [
        `promptfoo://blob/${hash}`,
        `/api/blobs/${hash}?evalId=private-eval`,
        `${apiBase}/api/blobs/${hash}?evalId=private-eval`,
      ]) {
        expect(normalizeMediaText(`![x](${source})`, evalId)).toBe(normalized);
      }
      expect(normalizeMediaText(normalized, evalId)).toBe(normalized);
    },
  );

  it.each(['PROMPTFOO://BLOB/', 'Promptfoo://Blob/'])(
    'normalizes mixed-case blob prefix %s',
    (prefix) => {
      expect(normalizeMediaText(`![x](${prefix}${hash})`, evalId)).toBe(`![x](${expected})`);
    },
  );

  it('leaves ordinary paths and external URLs unchanged alongside blob URLs', () => {
    const plain = '/docs/providers/openai and https://example.com/api/blobs/example';
    expect(normalizeMediaText(`${plain} ![x](/api/blobs/${hash})`, evalId)).toBe(
      `${plain} ![x](${expected})`,
    );
  });

  it('carries evaluation context through each media kind', () => {
    const blobRef = { hash };
    expect(resolveAudioSource({ blobRef }, undefined, evalId)?.src).toBe(expected);
    expect(resolveImageSource({ blobRef }, evalId)).toBe(expected);
    expect(
      resolveVideoSource({ blobRef, thumbnail: `/api/blobs/${hash}?evalId=other` }, evalId),
    ).toMatchObject({ src: expected, poster: expected });
  });

  it('scopes absolute blob URLs on the configured API server', () => {
    useApiConfig.setState({ apiBaseUrl: 'https://api.example.com' });
    const url = `https://api.example.com/api/blobs/${hash}?evalId=private-eval`;
    expect(resolveVideoSource({ url }, evalId)?.src).toBe(`https://api.example.com${expected}`);
    expect(normalizeMediaText(`![x](${url})`, evalId)).toBe(
      `![x](https://api.example.com${expected})`,
    );
  });

  it('scopes current-origin absolute blob URLs with a relative API base', () => {
    useApiConfig.setState({ apiBaseUrl: '/promptfoo' });
    const url = `${window.location.origin}/promptfoo/api/blobs/${hash}?evalId=previous-eval`;
    const scoped = `/promptfoo${expected}`;
    expect(resolveBlobUri(url, evalId)).toBe(scoped);
    expect(resolveImageSource(url, evalId)).toBe(scoped);
    expect(resolveVideoSource({ url }, evalId)?.src).toBe(scoped);
    expect(normalizeMediaText(`![x](${url})`, evalId)).toBe(`![x](${scoped})`);

    const external = `https://images.example.test/promptfoo/api/blobs/${hash}`;
    expect(resolveBlobUri(external, evalId)).toBeUndefined();
    expect(normalizeMediaText(`![x](${external})`, evalId)).toBe(`![x](${external})`);
  });
});

it('discards failed media only when no mounted cell shares the source', () => {
  const element = document.createElement('img');
  const shared = '/api/blobs/shared';
  const mounted = document.createElement('img');
  mounted.dataset.mediaRefreshKey = getMediaRefreshKey(shared);
  document.body.append(mounted);
  markMediaLoadFailed(shared, element);

  const stale = '/api/blobs/stale';
  markMediaLoadFailed(stale, document.createElement('img'));
  expect(getMediaRefreshKey(stale)).toBe(`${stale}:1`);
  for (let i = 0; i < 256; i++) {
    markMediaLoadFailed(`/api/blobs/detached-${i}`, document.createElement('img'));
  }
  mounted.remove();
  expect(getMediaRefreshKey(stale)).toBe(`${stale}:0`);
  expect(getMediaRefreshKey(shared)).toBe(`${shared}:1`);
});
