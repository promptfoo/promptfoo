import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  downloadFile,
  downloadMediaItem,
  formatBytes,
  formatCost,
  formatLatency,
  formatMediaDate,
  generateMediaFilename,
  getExtensionFromMimeType,
  getKindIcon,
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

// Mock the store
vi.mock('@app/stores/apiConfig', () => ({
  default: {
    getState: vi.fn(() => ({ apiBaseUrl: '' })),
  },
}));

import useApiConfig from '@app/stores/apiConfig';

const mockState = (apiBaseUrl: string) =>
  ({
    apiBaseUrl,
    setApiBaseUrl: vi.fn(),
    persistApiBaseUrl: false,
    enablePersistApiBaseUrl: vi.fn(),
  }) as ReturnType<typeof useApiConfig.getState>;

describe('formatBytes', () => {
  it('should format zero bytes', () => {
    expect(formatBytes(0)).toBe('0 B');
  });

  it('should format bytes without conversion', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1023)).toBe('1023 B');
  });

  it('should format kilobytes with one decimal', () => {
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(2048)).toBe('2 KB');
  });

  it('should format megabytes with one decimal', () => {
    expect(formatBytes(1024 * 1024)).toBe('1 MB');
    expect(formatBytes(1.5 * 1024 * 1024)).toBe('1.5 MB');
    expect(formatBytes(10 * 1024 * 1024)).toBe('10 MB');
  });

  it('should format gigabytes with one decimal', () => {
    expect(formatBytes(1024 * 1024 * 1024)).toBe('1 GB');
    expect(formatBytes(2.5 * 1024 * 1024 * 1024)).toBe('2.5 GB');
  });

  it('should format terabytes with one decimal', () => {
    expect(formatBytes(1024 * 1024 * 1024 * 1024)).toBe('1 TB');
    expect(formatBytes(1.75 * 1024 * 1024 * 1024 * 1024)).toBe('1.8 TB');
  });

  it('should respect custom decimal precision', () => {
    expect(formatBytes(1536, 0)).toBe('2 KB');
    expect(formatBytes(1536, 2)).toBe('1.5 KB');
    expect(formatBytes(1234567, 3)).toBe('1.177 MB');
  });
});

describe('formatLatency', () => {
  it('should format milliseconds under 1 second', () => {
    expect(formatLatency(0)).toBe('0ms');
    expect(formatLatency(500)).toBe('500ms');
    expect(formatLatency(999)).toBe('999ms');
  });

  it('should format seconds with one decimal', () => {
    expect(formatLatency(1000)).toBe('1.0s');
    expect(formatLatency(1500)).toBe('1.5s');
    expect(formatLatency(2345)).toBe('2.3s');
    expect(formatLatency(10000)).toBe('10.0s');
  });

  it('should round correctly', () => {
    expect(formatLatency(1549)).toBe('1.5s');
    expect(formatLatency(1551)).toBe('1.6s');
  });
});

describe('formatCost', () => {
  it('should format very small costs with 4 decimals', () => {
    expect(formatCost(0.0001)).toBe('$0.0001');
    expect(formatCost(0.0099)).toBe('$0.0099');
    expect(formatCost(0.00001)).toBe('$0.0000');
  });

  it('should format regular costs with 2 decimals', () => {
    expect(formatCost(0.01)).toBe('$0.01');
    expect(formatCost(0.5)).toBe('$0.50');
    expect(formatCost(1.0)).toBe('$1.00');
    expect(formatCost(10.99)).toBe('$10.99');
    expect(formatCost(100)).toBe('$100.00');
  });

  it('should round correctly for 2 decimal places', () => {
    // Note: 0.015 may round to $0.01 due to floating point precision
    expect(formatCost(0.015)).toBe('$0.01');
    expect(formatCost(1.999)).toBe('$2.00');
    expect(formatCost(0.016)).toBe('$0.02');
  });

  it('should handle zero cost', () => {
    expect(formatCost(0)).toBe('$0.0000');
  });
});

describe('hashToNumber', () => {
  it('should generate consistent hash for same string', () => {
    const hash1 = hashToNumber('test-string');
    const hash2 = hashToNumber('test-string');
    expect(hash1).toBe(hash2);
  });

  it('should generate different hashes for different strings', () => {
    const hash1 = hashToNumber('string1');
    const hash2 = hashToNumber('string2');
    expect(hash1).not.toBe(hash2);
  });

  it('should always return positive numbers', () => {
    expect(hashToNumber('test')).toBeGreaterThanOrEqual(0);
    expect(hashToNumber('')).toBeGreaterThanOrEqual(0);
    expect(hashToNumber('negative-hash-test')).toBeGreaterThanOrEqual(0);
  });

  it('should handle empty string', () => {
    expect(hashToNumber('')).toBe(0);
  });

  it('should handle special characters', () => {
    const hash = hashToNumber('!@#$%^&*()');
    expect(hash).toBeGreaterThanOrEqual(0);
    expect(typeof hash).toBe('number');
  });

  it('should handle unicode characters', () => {
    const hash = hashToNumber('🎨🎬🎵');
    expect(hash).toBeGreaterThanOrEqual(0);
    expect(typeof hash).toBe('number');
  });
});

describe('getExtensionFromMimeType', () => {
  it('should extract basic image extensions', () => {
    expect(getExtensionFromMimeType('image/png')).toBe('png');
    expect(getExtensionFromMimeType('image/gif')).toBe('gif');
    expect(getExtensionFromMimeType('image/webp')).toBe('webp');
  });

  it('should map jpeg to jpg', () => {
    expect(getExtensionFromMimeType('image/jpeg')).toBe('jpg');
  });

  it('should map svg+xml to svg', () => {
    expect(getExtensionFromMimeType('image/svg+xml')).toBe('svg');
  });

  it('should map x-wav to wav', () => {
    expect(getExtensionFromMimeType('audio/x-wav')).toBe('wav');
  });

  it('should map mpeg to mp3', () => {
    expect(getExtensionFromMimeType('audio/mpeg')).toBe('mp3');
  });

  it('should map quicktime to mov', () => {
    expect(getExtensionFromMimeType('video/quicktime')).toBe('mov');
  });

  it('should map x-matroska to mkv', () => {
    expect(getExtensionFromMimeType('video/x-matroska')).toBe('mkv');
  });

  it('should handle video extensions', () => {
    expect(getExtensionFromMimeType('video/mp4')).toBe('mp4');
    expect(getExtensionFromMimeType('video/webm')).toBe('webm');
  });

  it('should handle audio extensions', () => {
    expect(getExtensionFromMimeType('audio/ogg')).toBe('ogg');
    expect(getExtensionFromMimeType('audio/aac')).toBe('aac');
  });

  it('should handle complex MIME types with + by taking first part', () => {
    expect(getExtensionFromMimeType('application/vnd.api+json')).toBe('vnd.api');
  });

  it('should return bin for missing subtype', () => {
    expect(getExtensionFromMimeType('application')).toBe('bin');
    expect(getExtensionFromMimeType('image/')).toBe('bin');
  });

  it('should return bin for empty MIME type', () => {
    expect(getExtensionFromMimeType('')).toBe('bin');
  });
});

describe('generateMediaFilename', () => {
  it('should generate filename with first 12 chars of hash', () => {
    const filename = generateMediaFilename('abcdef123456789012345678', 'image/png');
    expect(filename).toBe('abcdef123456.png');
  });

  it('should use correct extension from MIME type', () => {
    expect(generateMediaFilename('hash123', 'image/jpeg')).toBe('hash123.jpg');
    expect(generateMediaFilename('hash456', 'video/mp4')).toBe('hash456.mp4');
    expect(generateMediaFilename('hash789', 'audio/mpeg')).toBe('hash789.mp3');
  });

  it('should handle short hashes', () => {
    const filename = generateMediaFilename('abc', 'image/png');
    expect(filename).toBe('abc.png');
  });

  it('should handle exact 12 character hash', () => {
    const filename = generateMediaFilename('123456789012', 'video/webm');
    expect(filename).toBe('123456789012.webm');
  });

  it('should apply special MIME type mappings', () => {
    expect(generateMediaFilename('hash', 'image/svg+xml')).toBe('hash.svg');
    expect(generateMediaFilename('hash', 'video/quicktime')).toBe('hash.mov');
  });

  it('should use bin extension for unknown MIME types', () => {
    expect(generateMediaFilename('hash', 'application/unknown')).toBe('hash.unknown');
    expect(generateMediaFilename('hash', '')).toBe('hash.bin');
  });
});

describe('resolveVideoSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));
  });

  describe('null/undefined handling', () => {
    it('returns null for null input', () => {
      expect(resolveVideoSource(null)).toBeNull();
    });

    it('returns null for undefined input', () => {
      expect(resolveVideoSource(undefined)).toBeNull();
    });

    it('returns null for empty object with no resolvable fields', () => {
      expect(resolveVideoSource({})).toBeNull();
    });
  });

  describe('blob reference resolution', () => {
    it('resolves promptfoo:// blob URI in blobRef string', () => {
      const result = resolveVideoSource({
        blobRef:
          'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      });

      expect(result).toEqual({
        src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves blobRef object with hash', () => {
      const result = resolveVideoSource({
        blobRef: { hash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
      });

      expect(result).toEqual({
        src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves blobRef object with uri', () => {
      const result = resolveVideoSource({
        blobRef: {
          uri: 'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        },
      });

      expect(result).toEqual({
        src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('storage reference resolution', () => {
    it('resolves storageRef object with key', () => {
      const result = resolveVideoSource({
        storageRef: { key: 'video/abc123.mp4' },
      });

      expect(result).toEqual({
        src: '/api/media/video/abc123.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('normalizes storageRef key with leading slash', () => {
      const result = resolveVideoSource({
        storageRef: { key: '/video/abc123.mp4' },
      });

      expect(result).toEqual({
        src: '/api/media/video/abc123.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves storageRef: format in url field', () => {
      const result = resolveVideoSource({
        url: 'storageRef:video/abc123.mp4',
      });

      expect(result).toEqual({
        src: '/api/media/video/abc123.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('URL resolution', () => {
    it('resolves legacy /api/ paths', () => {
      const result = resolveVideoSource({
        url: '/api/output/video/test-uuid/video.mp4',
      });

      expect(result).toEqual({
        src: '/api/output/video/test-uuid/video.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves https:// URLs', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
      });

      expect(result).toEqual({
        src: 'https://example.com/video.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves http:// URLs', () => {
      const result = resolveVideoSource({
        url: 'http://example.com/video.mp4',
      });

      expect(result).toEqual({
        src: 'http://example.com/video.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('resolves data: URIs', () => {
      const result = resolveVideoSource({
        url: 'data:video/mp4;base64,AAAA',
      });

      expect(result).toEqual({
        src: 'data:video/mp4;base64,AAAA',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('format handling', () => {
    it('uses mp4 as default format', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
      });

      expect(result?.type).toBe('video/mp4');
    });

    it('uses custom format when specified', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.webm',
        format: 'webm',
      });

      expect(result?.type).toBe('video/webm');
    });
  });

  describe('thumbnail/poster resolution', () => {
    it('resolves storageRef: thumbnail', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
        thumbnail: 'storageRef:video/thumb.webp',
      });

      expect(result?.poster).toBe('/api/media/video/thumb.webp');
    });

    it('resolves /api/ thumbnail paths', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
        thumbnail: '/api/output/video/test-uuid/thumbnail.webp',
      });

      expect(result?.poster).toBe('/api/output/video/test-uuid/thumbnail.webp');
    });

    it('resolves https:// thumbnail URLs', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
        thumbnail: 'https://example.com/thumb.jpg',
      });

      expect(result?.poster).toBe('https://example.com/thumb.jpg');
    });

    it('resolves data: thumbnail URIs', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
        thumbnail: 'data:image/webp;base64,AAAA',
      });

      expect(result?.poster).toBe('data:image/webp;base64,AAAA');
    });

    it('returns undefined poster for unresolvable thumbnail', () => {
      const result = resolveVideoSource({
        url: 'https://example.com/video.mp4',
        thumbnail: 'invalid-thumbnail-path',
      });

      expect(result?.poster).toBeUndefined();
    });

    it('should return an object with the resolved poster URL when the video object includes a thumbnail field with a blob URI, HTTP(S) URL, or legacy API path', () => {
      const videoObject1 = {
        url: 'https://example.com/test.mp4',
        thumbnail:
          'promptfoo://blob/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      };
      const result1 = resolveVideoSource(videoObject1);
      expect(result1?.poster).toBe(
        '/api/blobs/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
      );

      const videoObject2 = {
        url: 'https://example.com/test.mp4',
        thumbnail: 'https://example.com/thumbnail.jpg',
      };
      const result2 = resolveVideoSource(videoObject2);
      expect(result2?.poster).toBe('https://example.com/thumbnail.jpg');

      const videoObject3 = {
        url: 'https://example.com/test.mp4',
        thumbnail: '/api/thumbnails/thumbnail.jpg',
      };
      const result3 = resolveVideoSource(videoObject3);
      expect(result3?.poster).toBe('/api/thumbnails/thumbnail.jpg');
    });
  });

  describe('storageRef resolution', () => {
    it('should return an object with the resolved storageRef URL as src and type video/mp4 when given a video object with a valid storageRef.key and no blobRef or format specified', () => {
      const videoObject = {
        storageRef: { key: 'mock-storage-key' },
      };

      const result = resolveVideoSource(videoObject);

      expect(result).not.toBeNull();
      expect(result).toEqual({
        src: '/api/media/mock-storage-key',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('priority order', () => {
    it('prefers blobRef over storageRef', () => {
      const result = resolveVideoSource({
        blobRef:
          'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        storageRef: { key: 'video/other.mp4' },
        url: 'https://example.com/video.mp4',
      });

      expect(result?.src).toBe(
        '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      );
    });

    it('prefers storageRef over url', () => {
      const result = resolveVideoSource({
        storageRef: { key: 'video/abc123.mp4' },
        url: 'https://example.com/video.mp4',
      });

      expect(result?.src).toBe('/api/media/video/abc123.mp4');
    });

    it('should prioritize blobRef over storageRef and url when all are defined', () => {
      const videoObject = {
        blobRef: { hash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
        storageRef: { key: 'storage-key' },
        url: 'http://example.com/video.mp4',
      };
      const result = resolveVideoSource(videoObject);
      expect(result?.src).toBe(
        '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      );
    });
  });

  describe('direct HTTP(S) URL resolution', () => {
    it('should return an object with the direct HTTP(S) URL as src and type video/mp4 when given a video object with a url starting with http:// or https:// and no blobRef or storageRef', () => {
      const videoObject = {
        url: 'https://example.com/video.mp4',
      };

      const result = resolveVideoSource(videoObject);

      expect(result).not.toBeNull();
      expect(result).toEqual({
        src: 'https://example.com/video.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('blob reference resolution (without format)', () => {
    it('should return an object with resolved blob URL as src and type video/mp4 when given a video object with valid blobRef and no format', () => {
      const videoObject = {
        blobRef: { hash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
      };

      const result = resolveVideoSource(videoObject);

      expect(result).not.toBeNull();
      expect(result).toEqual({
        src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
        type: 'video/mp4',
        poster: undefined,
      });
    });
  });

  describe('format handling (with blobRef)', () => {
    it('should return an object with the correct type when the video object specifies a format', () => {
      const videoObject = {
        blobRef: { hash: 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789' },
        format: 'webm',
      };
      const result = resolveVideoSource(videoObject);
      expect(result?.type).toBe('video/webm');
    });
  });

  describe('apiBaseUrl integration', () => {
    it('prepends apiBaseUrl to blob paths', () => {
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com'));

      const result = resolveVideoSource({
        blobRef:
          'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      });

      expect(result?.src).toBe(
        'https://api.example.com/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      );
    });

    it('prepends apiBaseUrl to storageRef paths', () => {
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com'));

      const result = resolveVideoSource({
        storageRef: { key: 'video/abc123.mp4' },
      });

      expect(result?.src).toBe('https://api.example.com/api/media/video/abc123.mp4');
    });

    it('returns legacy /api/ paths unchanged when no apiBaseUrl is set (browser resolves relative to domain)', () => {
      // When no apiBaseUrl is set, relative paths are returned as-is for browser resolution
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));

      const result = resolveVideoSource({
        url: '/api/output/video/test-uuid/video.mp4',
      });

      expect(result?.src).toBe('/api/output/video/test-uuid/video.mp4');
    });

    it('prepends apiBaseUrl to legacy /api/ paths when apiBaseUrl is set', () => {
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://example.com'));

      const videoObject = {
        url: '/api/output/video/123/video.mp4',
      };

      const result = resolveVideoSource(videoObject);

      expect(result).not.toBeNull();
      expect(result).toEqual({
        src: 'https://example.com/api/output/video/123/video.mp4',
        type: 'video/mp4',
        poster: undefined,
      });
    });

    it('does not modify absolute https:// URLs', () => {
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com'));

      const result = resolveVideoSource({
        url: 'https://other.example.com/video.mp4',
      });

      expect(result?.src).toBe('https://other.example.com/video.mp4');
    });
  });
});

describe('isMediaRef', () => {
  it.each([
    'promptfoo://blob/hash',
    'storageRef:audio/test.mp3',
    'promptfoo://blob/',
    'storageRef:',
  ])('recognizes the reference prefix in %s', (value) => {
    expect(isMediaRef(value)).toBe(true);
  });

  it.each([
    undefined,
    null,
    123,
    {},
    [],
    '',
    '/api/blobs/hash',
    'data:audio/mp3;base64,YWJj',
    'http://example.com/audio.mp3',
    '//example.com/audio.mp3',
  ])('does not classify %j as a reference', (value) => {
    expect(isMediaRef(value)).toBe(false);
  });
});

describe('resolveBlobUri security', () => {
  it('does not classify deeply encoded filenames in other site paths as legacy media', () => {
    expect(isLegacyMediaPath(`/assets/%${'25'.repeat(20)}file.png`)).toBe(false);
    expect(isLegacyMediaPath(`/api/eval/%${'25'.repeat(20)}id`)).toBe(false);
  });
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));
  });

  it('should NOT pass through external http:// URLs', () => {
    expect(resolveBlobUri('http://example.com/image.png')).toBeUndefined();
  });

  it('should NOT pass through external https:// URLs', () => {
    expect(resolveBlobUri('https://example.com/image.png')).toBeUndefined();
  });

  it('should NOT pass through protocol-relative URLs', () => {
    expect(resolveBlobUri('//example.com/image.png')).toBeUndefined();
  });

  it('should NOT pass through arbitrary root paths', () => {
    expect(resolveBlobUri('/etc/passwd')).toBeUndefined();
    expect(resolveBlobUri('/some/path')).toBeUndefined();
  });

  it('should pass through /api/ paths', () => {
    expect(resolveBlobUri(`/api/blobs/${'a'.repeat(64)}`)).toBe(`/api/blobs/${'a'.repeat(64)}`);
    expect(resolveBlobUri('/api/media/test.png')).toBe('/api/media/test.png');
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
    '/api/%2e/blobs/invalid',
    '/api/./media/%2Fetc',
    '/api/eval/../blobs/invalid',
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
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com/proxy'));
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
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com/proxy'));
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

  it('should pass through data: URIs', () => {
    const dataUri = 'data:image/png;base64,iVBORw0KGgo=';
    expect(resolveBlobUri(dataUri)).toBe(dataUri);
  });

  it.each([
    'promptfoo://blob/',
    'promptfoo://blob//',
    'promptfoo://blob////',
    'storageRef:',
    'storageRef:/',
    'storageRef:////',
  ])('does not resolve an empty reference %s', (value) => {
    expect(resolveBlobUri(value)).toBeUndefined();
  });

  it('should convert promptfoo://blob/ URIs', () => {
    expect(resolveBlobUri(`promptfoo://blob/${'a'.repeat(64)}`)).toBe(
      `/api/blobs/${'a'.repeat(64)}`,
    );
  });

  it('should convert storageRef: URIs', () => {
    expect(resolveBlobUri('storageRef:images/test.png')).toBe('/api/media/images/test.png');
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
      expect(normalizeMediaText(`![media](PROMPTFOO://BLOB/${hash})`)).toBe(
        `![media](${expected})`,
      );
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
});

describe('resolveImageSource security', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));
  });

  it('should NOT return external URLs as image sources', () => {
    expect(resolveImageSource('https://example.com/foo')).toBeUndefined();
    expect(resolveImageSource('http://example.com/foo')).toBeUndefined();
  });

  it('should NOT return URL-like strings in test data as image sources', () => {
    // These are examples from the vulnerability report
    expect(resolveImageSource('https://example.com/foo')).toBeUndefined();
    expect(resolveImageSource('https://example.com/bar is a useful link')).toBeUndefined();
    expect(resolveImageSource('https://attacker.com/leak sensitive data')).toBeUndefined();
  });

  it('should return data: URIs', () => {
    const dataUri = 'data:image/png;base64,iVBORw0KGgo=';
    expect(resolveImageSource(dataUri)).toBe(dataUri);
  });

  it('should return promptfoo blob references', () => {
    expect(resolveImageSource(`promptfoo://blob/${'a'.repeat(64)}`)).toBe(
      `/api/blobs/${'a'.repeat(64)}`,
    );
  });

  it('should return storage references', () => {
    expect(resolveImageSource('storageRef:images/test.png')).toBe('/api/media/images/test.png');
  });

  it('should convert long base64 strings to data URIs', () => {
    const base64 = 'A'.repeat(100); // Long enough to be treated as base64
    expect(resolveImageSource(base64)).toBe(`data:image/png;base64,${base64}`);
  });

  it('should return undefined for short strings that could be session IDs', () => {
    expect(resolveImageSource('abc123')).toBeUndefined();
    expect(resolveImageSource('short-string')).toBeUndefined();
  });

  it('should resolve blobRef from image object', () => {
    const result = resolveImageSource({
      blobRef: 'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    });
    expect(result).toBe(
      '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    );
  });

  it('should resolve data from image object with format', () => {
    const result = resolveImageSource({
      data: 'SGVsbG8gV29ybGQ=',
      format: 'jpeg',
    });
    expect(result).toBe('data:image/jpeg;base64,SGVsbG8gV29ybGQ=');
  });

  it('should resolve data from image object with default png format', () => {
    const result = resolveImageSource({
      data: 'SGVsbG8gV29ybGQ=',
    });
    expect(result).toBe('data:image/png;base64,SGVsbG8gV29ybGQ=');
  });

  it('should pass through data URI from image object', () => {
    const dataUri = 'data:image/webp;base64,UklGRg==';
    const result = resolveImageSource({
      data: dataUri,
    });
    expect(result).toBe(dataUri);
  });

  it('should return undefined for image object with no blobRef or data', () => {
    const result = resolveImageSource({
      format: 'png',
    });
    expect(result).toBeUndefined();
  });
});

describe('resolveAudioSource', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));
  });

  it('should return null for null audio and no fallback', () => {
    expect(resolveAudioSource(null)).toBeNull();
    expect(resolveAudioSource(null, undefined)).toBeNull();
  });

  it('should return null for undefined audio and no fallback', () => {
    expect(resolveAudioSource(undefined)).toBeNull();
    expect(resolveAudioSource(undefined, undefined)).toBeNull();
  });

  it('should return null for empty audio object with no data or blobRef', () => {
    expect(resolveAudioSource({})).toBeNull();
  });

  it('should resolve blobRef and return audio source with type', () => {
    const result = resolveAudioSource({
      blobRef: 'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    });

    expect(result).toEqual({
      src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      type: 'audio/mpeg',
    });
  });

  it('should resolve blobRef with custom format', () => {
    const result = resolveAudioSource({
      blobRef: 'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      format: 'wav',
    });

    expect(result).toEqual({
      src: '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      type: 'audio/wav',
    });
  });

  it('should resolve storageRef from fallbackContent', () => {
    const result = resolveAudioSource(undefined, 'storageRef:audio/test.mp3');

    expect(result).toEqual({
      src: '/api/media/audio/test.mp3',
      type: 'audio/mpeg',
    });
  });

  it('should use data from audio object with base64 encoding', () => {
    const result = resolveAudioSource({
      data: 'SGVsbG8gV29ybGQ=',
    });

    expect(result).toEqual({
      src: 'data:audio/mp3;base64,SGVsbG8gV29ybGQ=',
      type: 'audio/mp3',
    });
  });

  it('should use data from audio object with custom format', () => {
    const result = resolveAudioSource({
      data: 'SGVsbG8gV29ybGQ=',
      format: 'ogg',
    });

    expect(result).toEqual({
      src: 'data:audio/ogg;base64,SGVsbG8gV29ybGQ=',
      type: 'audio/ogg',
    });
  });

  it('should pass through data: URI as-is', () => {
    const dataUri = 'data:audio/wav;base64,UklGRg==';
    const result = resolveAudioSource({
      data: dataUri,
    });

    expect(result).toEqual({
      src: dataUri,
      type: 'audio/mp3',
    });
  });

  it('should use fallbackContent as data when no audio object data', () => {
    const result = resolveAudioSource({}, 'SGVsbG8gV29ybGQ=');

    expect(result).toEqual({
      src: 'data:audio/mp3;base64,SGVsbG8gV29ybGQ=',
      type: 'audio/mp3',
    });
  });

  it('should not treat file:// paths as base64 audio data', () => {
    expect(
      resolveAudioSource({
        data: 'file://assets/Armstrong_Small_Step.mp3',
        format: 'mp3',
        blobRef: 'file://assets/Armstrong_Small_Step.mp3',
      }),
    ).toBeNull();
    expect(resolveAudioSource({}, 'file://assets/Armstrong_Small_Step.mp3')).toBeNull();
  });

  it('should prefer blobRef over data', () => {
    const result = resolveAudioSource({
      blobRef: 'promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
      data: 'SGVsbG8gV29ybGQ=',
    });

    expect(result?.src).toBe(
      '/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    );
  });

  it('should use fallbackContent when audio.data is undefined', () => {
    const result = resolveAudioSource({ format: 'wav' }, 'SGVsbG8gV29ybGQ=');

    expect(result).toEqual({
      src: 'data:audio/wav;base64,SGVsbG8gV29ybGQ=',
      type: 'audio/wav',
    });
  });

  it('should use mp3 as default format', () => {
    const result = resolveAudioSource({
      data: 'SGVsbG8gV29ybGQ=',
    });

    expect(result?.type).toBe('audio/mp3');
  });
});

describe('normalizeMediaText', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState(''));
  });

  it('should replace promptfoo://blob/ URIs with /api/blobs/', () => {
    const text =
      'Check this image: promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const result = normalizeMediaText(text);
    expect(result).toBe(
      'Check this image: /api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    );
  });

  it('should replace multiple promptfoo://blob/ URIs', () => {
    const text =
      'Image 1: promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 and Image 2: promptfoo://blob/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const result = normalizeMediaText(text);
    expect(result).toBe(
      'Image 1: /api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 and Image 2: /api/blobs/fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210',
    );
  });

  it('should replace storageRef: URIs with /api/media/', () => {
    const text = 'Check this file: storageRef:images/photo.png';
    const result = normalizeMediaText(text);
    expect(result).toBe('Check this file: /api/media/images/photo.png');
  });

  it('should replace storageRef:/ URIs with /api/media/', () => {
    const text = 'Check this file: storageRef:/images/photo.png';
    const result = normalizeMediaText(text);
    expect(result).toBe('Check this file: /api/media/images/photo.png');
  });

  it('should replace multiple storageRef: URIs', () => {
    const text = 'File 1: storageRef:images/a.png and File 2: storageRef:videos/b.mp4';
    const result = normalizeMediaText(text);
    expect(result).toBe('File 1: /api/media/images/a.png and File 2: /api/media/videos/b.mp4');
  });

  it('should replace both promptfoo://blob/ and storageRef: URIs in same text', () => {
    const text =
      'Image: promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 and Video: storageRef:videos/test.mp4';
    const result = normalizeMediaText(text);
    expect(result).toBe(
      'Image: /api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789 and Video: /api/media/videos/test.mp4',
    );
  });

  it('should return unchanged text when no URIs to replace', () => {
    const text = 'This is plain text without any URIs';
    const result = normalizeMediaText(text);
    expect(result).toBe(text);
  });

  it('should handle empty string', () => {
    expect(normalizeMediaText('')).toBe('');
  });

  it.each(['.', ',', ':', '!', ';', '?', '...', '?!', ']', '}', '…', '。', '】', '”'])(
    'normalizes an exact blob hash followed by terminal prose punctuation: %s',
    (punctuation) => {
      const hash = 'ABCDEF01'.repeat(8);
      const ref = `promptfoo://blob/${hash}${punctuation}`;
      vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com/proxy'));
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

  it('should prepend apiBaseUrl when configured', () => {
    vi.mocked(useApiConfig.getState).mockReturnValue(mockState('https://api.example.com'));

    const text =
      'Image: promptfoo://blob/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
    const result = normalizeMediaText(text);
    expect(result).toBe(
      'Image: https://api.example.com/api/blobs/abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789',
    );
  });
});

describe('downloadFile', () => {
  let clickSpy: ReturnType<typeof vi.fn>;
  let mockAnchor: Partial<HTMLAnchorElement>;

  beforeEach(() => {
    clickSpy = vi.fn();
    mockAnchor = {
      href: '',
      download: '',
      style: { display: '' } as CSSStyleDeclaration,
      click: clickSpy as () => void,
    };

    // Mock createElement to return a mock anchor element
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'a') {
        return mockAnchor as HTMLAnchorElement;
      }
      return document.createElement(tagName);
    });

    vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
    vi.spyOn(document.body, 'removeChild').mockImplementation((node) => node);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should create anchor element with correct URL and filename', () => {
    const url = 'https://example.com/test.png';
    const filename = 'test.png';

    downloadFile(url, filename);

    expect(document.createElement).toHaveBeenCalledWith('a');
    expect(mockAnchor.href).toBe(url);
    expect(mockAnchor.download).toBe(filename);
  });

  it('should append anchor to body, click it, and remove it', () => {
    downloadFile('https://example.com/test.png', 'test.png');

    expect(document.body.appendChild).toHaveBeenCalledWith(mockAnchor);
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(document.body.removeChild).toHaveBeenCalledWith(mockAnchor);
  });

  it('should set anchor display to none', () => {
    downloadFile('https://example.com/test.png', 'test.png');

    expect(mockAnchor.style?.display).toBe('none');
  });
});

describe('downloadMediaItem', () => {
  let clickSpy: ReturnType<typeof vi.fn>;
  let mockAnchor: Partial<HTMLAnchorElement>;

  beforeEach(() => {
    clickSpy = vi.fn();
    mockAnchor = {
      href: '',
      download: '',
      style: { display: '' } as CSSStyleDeclaration,
      click: clickSpy as () => void,
    };

    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'a') {
        return mockAnchor as HTMLAnchorElement;
      }
      return document.createElement(tagName);
    });

    vi.spyOn(document.body, 'appendChild').mockImplementation((node) => node);
    vi.spyOn(document.body, 'removeChild').mockImplementation((node) => node);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('should generate filename from hash and mimeType', () => {
    downloadMediaItem('https://example.com/test.png', 'abc123def456789012', 'image/png');

    expect(mockAnchor.download).toBe('abc123def456.png');
  });

  it('should call downloadFile with correct URL and generated filename', () => {
    downloadMediaItem('https://example.com/video.mp4', 'xyz789abc123456789', 'video/mp4');

    expect(mockAnchor.href).toBe('https://example.com/video.mp4');
    expect(mockAnchor.download).toBe('xyz789abc123.mp4');
  });

  it('should handle JPEG MIME type mapping to jpg', () => {
    downloadMediaItem('https://example.com/photo.jpg', 'photo123456', 'image/jpeg');

    expect(mockAnchor.download).toBe('photo123456.jpg');
  });
});

describe('formatMediaDate', () => {
  it('should format date string to localized format', () => {
    const dateString = '2024-01-15T10:30:00.000Z';
    const result = formatMediaDate(dateString);

    // The result will vary by locale, but we can verify it's a string
    expect(typeof result).toBe('string');
    expect(result.length).toBeGreaterThan(0);
  });

  it('should format ISO date string', () => {
    const dateString = '2024-12-25T15:45:30Z';
    const result = formatMediaDate(dateString);

    expect(typeof result).toBe('string');
    // Should contain at least year and month
    expect(result).toMatch(/2024/);
  });
});

describe('getKindIcon', () => {
  it('should return ImageIcon for image kind', () => {
    const icon = getKindIcon('image');
    expect(icon).toBeDefined();
  });

  it('should return Video icon for video kind', () => {
    const icon = getKindIcon('video');
    expect(icon).toBeDefined();
  });

  it('should return Music icon for audio kind', () => {
    const icon = getKindIcon('audio');
    expect(icon).toBeDefined();
  });

  it('should return FileIcon for other kind', () => {
    const icon = getKindIcon('other');
    expect(icon).toBeDefined();
  });
});

describe('getKindLabel', () => {
  it('should return "Image" for image kind', () => {
    expect(getKindLabel('image')).toBe('Image');
  });

  it('should return "Video" for video kind', () => {
    expect(getKindLabel('video')).toBe('Video');
  });

  it('should return "Audio" for audio kind', () => {
    expect(getKindLabel('audio')).toBe('Audio');
  });

  it('should return "File" for other kind', () => {
    expect(getKindLabel('other')).toBe('File');
  });
});
