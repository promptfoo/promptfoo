import { getApiBaseUrl } from '@app/utils/api';
import { FileIcon, ImageIcon, Music, Video } from 'lucide-react';

// ============================================================================
// Constants
// ============================================================================

const BLOB_URI_PREFIX = 'promptfoo://blob/';
const STORAGE_REF_PREFIX = 'storageRef:';
const MEDIA_URL_REGEX = /promptfoo:\/\/blob\/[a-f0-9]{32,64}|(?:https?:\/\/|\/)[^\s)'"`<>]+/gi;
const STORAGE_REF_REGEX = /storageRef:\/?([^\s)'"`]+)/gi;

// Keep retries for every mounted source, including sources shared by several cells.
const blobMediaRefreshVersions = new Map<string, number>();
let updatesUntilSweep = 256;

function rememberVersion(source: string, version: number) {
  if (--updatesUntilSweep === 0) {
    const mounted = new Set(
      Array.from(document.querySelectorAll<HTMLElement>('[data-media-refresh-key]'), (node) =>
        node.dataset.mediaRefreshKey?.replace(/:\d+$/, ''),
      ),
    );
    for (const url of blobMediaRefreshVersions.keys()) {
      if (!mounted.has(url)) {
        blobMediaRefreshVersions.delete(url);
      }
    }
    updatesUntilSweep = 256;
  }
  blobMediaRefreshVersions.set(source, version);
}
const retryingBlobMediaElements = new WeakMap<RetryableMediaElement, number>();
const pendingBlobMediaRetryTimers = new WeakMap<RetryableMediaElement, number>();
const BLOB_MEDIA_RETRY_DELAY_MS = 250;

type RetryableMediaElement = HTMLImageElement | HTMLSourceElement;

function isBlobMediaSource(source: string | undefined): source is string {
  return Boolean(source?.includes('/api/blobs/'));
}

function clearBlobMediaRetry(element: RetryableMediaElement): void {
  const retryTimer = pendingBlobMediaRetryTimers.get(element);
  if (retryTimer !== undefined) {
    window.clearTimeout(retryTimer);
  }
  pendingBlobMediaRetryTimers.delete(element);
  retryingBlobMediaElements.delete(element);
}

function getRetriedMediaSource(source: string): string {
  const separator = source.includes('?') ? '&' : '?';
  return `${source}${separator}promptfoo_media_retry=${Date.now()}`;
}

/**
 * Returns a stable DOM key for a media source. Blob load failures advance the source version so
 * the next eval refresh remounts only media that previously failed.
 */
export function getMediaRefreshKey(source: string | undefined): string {
  if (!isBlobMediaSource(source)) {
    return 'stable';
  }
  const version = blobMediaRefreshVersions.get(source) ?? 0;
  // Include the source so React never reuses a failed node for a different content hash while a
  // bounded retry is still pending for the old source.
  return `${source}:${version}`;
}

/**
 * Records a failed blob load and schedules one bounded retry. The retry closes the race where the
 * blob-arrival signal renders before an older in-flight request reports its 404. A later eval
 * refresh remains the normal retry path when the blob has not arrived yet.
 */
export function markMediaLoadFailed(
  source: string | undefined,
  element: RetryableMediaElement,
): void {
  if (!isBlobMediaSource(source)) {
    return;
  }

  const version = blobMediaRefreshVersions.get(source) ?? 0;
  rememberVersion(source, version + 1);
  if (retryingBlobMediaElements.has(element)) {
    return;
  }
  const mountedVersion = element.dataset.mediaRefreshKey?.slice(source.length + 1);
  retryingBlobMediaElements.set(
    element,
    mountedVersion === undefined ? version : Number(mountedVersion),
  );

  const retryTimer = window.setTimeout(() => {
    pendingBlobMediaRetryTimers.delete(element);
    if (!element.isConnected) {
      retryingBlobMediaElements.delete(element);
      return;
    }
    element.src = getRetriedMediaSource(source);
    if (element instanceof HTMLSourceElement) {
      (element.parentElement as HTMLMediaElement | null)?.load();
    }
  }, BLOB_MEDIA_RETRY_DELAY_MS);
  pendingBlobMediaRetryTimers.set(element, retryTimer);
}

export function markMediaLoadSucceeded(
  source: string | undefined,
  loadedElement: HTMLImageElement | HTMLMediaElement,
): void {
  if (!isBlobMediaSource(source)) {
    return;
  }

  const element =
    loadedElement instanceof HTMLMediaElement
      ? loadedElement.querySelector<HTMLSourceElement>('source')
      : loadedElement;
  if (!element) {
    return;
  }

  const mountedVersion =
    retryingBlobMediaElements.get(element) ??
    Number(element.dataset.mediaRefreshKey?.slice(source.length + 1));
  clearBlobMediaRetry(element);
  // An in-place retry keeps its original key. A replacement already has the new key.
  if (mountedVersion === 0) {
    blobMediaRefreshVersions.delete(source);
  } else if (Number.isSafeInteger(mountedVersion)) {
    rememberVersion(source, mountedVersion);
  }
}

// A source must carry the version it mounted with so an in-place retry keeps its key.
export function getMediaRetryProps(source: string | undefined) {
  return {
    'data-media-refresh-key': getMediaRefreshKey(source),
    onError: (event: { currentTarget: RetryableMediaElement }) =>
      markMediaLoadFailed(source, event.currentTarget),
  };
}

export function getImageRetryProps(source: string | undefined) {
  return {
    ...getMediaRetryProps(source),
    onLoad: (event: { currentTarget: HTMLImageElement }) =>
      markMediaLoadSucceeded(source, event.currentTarget),
  };
}

/** Number of items to fetch per page in the media library */
export const MEDIA_PAGE_SIZE = 30;

/** Maximum zoom level for image viewing */
export const MEDIA_MAX_ZOOM = 5;

/** Minimum zoom level for image viewing */
export const MEDIA_MIN_ZOOM = 1;

/** Zoom multiplier for button clicks */
export const MEDIA_ZOOM_STEP = 1.5;

/** Zoom multiplier for mouse wheel */
export const MEDIA_ZOOM_WHEEL_STEP = 1.2;

/** Pixels before bottom of page to trigger infinite scroll load */
export const MEDIA_INFINITE_SCROLL_MARGIN = 100;

// ============================================================================
// Types
// ============================================================================

export type MediaKind = 'image' | 'video' | 'audio' | 'other';

export type BlobLike =
  | string
  | {
      uri?: string;
      hash?: string;
    };

function normalizePath(path: string): string {
  return path.replace(/^\/+/, '');
}

function withApiBase(apiPath: string): string {
  const base = getApiBaseUrl();
  return base ? `${base}${apiPath}` : apiPath;
}

/**
 * Resolves a URL that could be a storage ref, blob URI, legacy API path, or external URL.
 * Returns the resolved URL or undefined if unrecognized.
 */
function resolveMediaUrl(url?: string | null, evaluationId?: string): string | undefined {
  if (!url) {
    return undefined;
  }

  if (url.startsWith('/api/') && !url.startsWith('/api/blobs/')) {
    return withApiBase(url);
  }

  const blobUrl = resolveBlobUri(url, evaluationId);
  if (blobUrl) {
    return blobUrl;
  }

  // External URLs and data URIs pass through
  if (url.startsWith('http://') || url.startsWith('https://') || url.startsWith('data:')) {
    return url;
  }

  return undefined;
}

export function isMediaRef(
  value: unknown,
): value is `${typeof BLOB_URI_PREFIX}${string}` | `${typeof STORAGE_REF_PREFIX}${string}` {
  return (
    typeof value === 'string' &&
    (value.startsWith(BLOB_URI_PREFIX) || value.startsWith(STORAGE_REF_PREFIX))
  );
}

export function resolveBlobUri(uri?: string | null, evaluationId?: string): string | undefined {
  if (!uri) {
    return undefined;
  }

  const apiBase = getApiBaseUrl() || window.location.origin;
  const absoluteApiBase = apiBase.startsWith('/')
    ? new URL(apiBase, window.location.origin).href.replace(/\/$/, '')
    : apiBase;
  const matchingBase = [apiBase, absoluteApiBase].find((base) =>
    uri.startsWith(`${base}/api/blobs/`),
  );
  const blobPath = matchingBase ? uri.slice(matchingBase.length) : uri;
  const blobPrefix = blobPath.startsWith(BLOB_URI_PREFIX)
    ? BLOB_URI_PREFIX
    : blobPath.startsWith('/api/blobs/')
      ? '/api/blobs/'
      : undefined;
  if (blobPrefix) {
    const hash = blobPath.slice(blobPrefix.length).split(/[?#]/, 1)[0];
    if (!hash || /^\/+$/u.test(hash)) {
      return undefined;
    }
    const query = evaluationId ? `?evalId=${encodeURIComponent(evaluationId)}` : '';
    return withApiBase(`/api/blobs/${encodeURIComponent(hash)}${query}`);
  }

  if (uri.startsWith(STORAGE_REF_PREFIX)) {
    const path = normalizePath(uri.slice(STORAGE_REF_PREFIX.length));
    return path ? withApiBase(`/api/media/${path}`) : undefined;
  }

  // Only allow safe internal paths and data URIs
  // External URLs (http://, https://, //) are NOT allowed to prevent SSRF
  // See SECURITY.md - test data and model outputs are untrusted inputs
  if (uri.startsWith('/api/') || uri.startsWith('data:')) {
    return uri;
  }

  return undefined;
}

export function resolveBlobRef(
  blobRef?: BlobLike | null,
  evaluationId?: string,
): string | undefined {
  if (!blobRef) {
    return undefined;
  }

  if (typeof blobRef === 'string') {
    return resolveBlobUri(blobRef, evaluationId);
  }

  const uri = blobRef.uri || (blobRef.hash ? `${BLOB_URI_PREFIX}${blobRef.hash}` : undefined);
  return resolveBlobUri(uri, evaluationId);
}

export function resolveAudioSource(
  audio?: { data?: string; format?: string; blobRef?: BlobLike } | null,
  fallbackContent?: string,
  evaluationId?: string,
): { src: string; type?: string } | null {
  const blobUrl =
    resolveBlobRef(audio?.blobRef, evaluationId) || resolveBlobUri(fallbackContent, evaluationId);
  if (blobUrl) {
    return {
      src: blobUrl,
      type: `audio/${audio?.format || 'mpeg'}`,
    };
  }

  const data = audio?.data || fallbackContent;
  if (!data || data.startsWith('file://')) {
    return null;
  }

  const format = audio?.format || 'mp3';
  const src = data.startsWith('data:audio') ? data : `data:audio/${format};base64,${data}`;

  return {
    src,
    type: `audio/${format}`,
  };
}

export function resolveImageSource(
  image?: { data?: string; format?: string; blobRef?: BlobLike } | string | null,
  evaluationId?: string,
): string | undefined {
  if (typeof image === 'string') {
    const blobUrl = resolveBlobUri(image, evaluationId);
    if (blobUrl) {
      return blobUrl;
    }
    if (image.startsWith('data:')) {
      return image;
    }
    // Allow base64-ish payloads that are purely non-whitespace and use common base64/url-safe chars
    // Require a minimum length to avoid misclassifying short strings (e.g., session IDs) as images.
    if (image.length >= 60 && /^[A-Za-z0-9+/=_-]+$/.test(image)) {
      return `data:image/png;base64,${image}`;
    }
    return undefined;
  }

  const blobUrl = resolveBlobRef(image?.blobRef, evaluationId);
  if (blobUrl) {
    return blobUrl;
  }

  if (image?.data) {
    const format = image.format || 'png';
    return image.data.startsWith('data:')
      ? image.data
      : `data:image/${format};base64,${image.data}`;
  }

  return undefined;
}

/**
 * Resolve video source from a video object with url, blobRef, or storageRef.
 * Handles both legacy API paths and new blob/storage patterns.
 * Supports both Google Veo (blobRef) and OpenAI Sora (storageRef, thumbnail) patterns.
 */
export function resolveVideoSource(
  video?: {
    data?: string;
    url?: string;
    blobRef?: BlobLike;
    storageRef?: { key?: string };
    format?: string;
    thumbnail?: string;
  } | null,
  evaluationId?: string,
): { src: string; type?: string; poster?: string } | null {
  if (!video) {
    return null;
  }

  const format = video.format || 'mp4';
  const inlineSrc =
    typeof video.data === 'string' && video.data
      ? video.data.startsWith('data:video/')
        ? video.data
        : `data:video/${format};base64,${video.data}`
      : undefined;
  const src =
    resolveBlobRef(video.blobRef, evaluationId) ||
    inlineSrc ||
    (video.storageRef?.key
      ? withApiBase(`/api/media/${normalizePath(video.storageRef.key)}`)
      : undefined) ||
    resolveMediaUrl(video.url, evaluationId);

  if (!src) {
    return null;
  }

  return {
    src,
    type: `video/${format}`,
    poster: resolveMediaUrl(video.thumbnail, evaluationId),
  };
}

export function normalizeMediaText(text: string, evaluationId?: string): string {
  return text
    .replace(MEDIA_URL_REGEX, (url) => {
      const blobUrl = url.replace(/^promptfoo:\/\/blob\//i, BLOB_URI_PREFIX);
      return resolveBlobUri(blobUrl, evaluationId) || url;
    })
    .replace(STORAGE_REF_REGEX, (_match, path) => withApiBase(`/api/media/${normalizePath(path)}`));
}

/**
 * Format bytes to human-readable string (e.g., "1.5 MB")
 */
export function formatBytes(bytes: number, decimals = 1): string {
  if (bytes === 0) {
    return '0 B';
  }
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(decimals))} ${sizes[i]}`;
}

/**
 * Format a date string to localized display format
 */
export function formatMediaDate(dateString: string): string {
  return new Date(dateString).toLocaleDateString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

/**
 * Format latency in milliseconds to human-readable string
 */
export function formatLatency(ms: number): string {
  if (ms < 1000) {
    return `${ms}ms`;
  }
  return `${(ms / 1000).toFixed(1)}s`;
}

/**
 * Format cost to dollar string with appropriate precision
 */
export function formatCost(cost: number): string {
  if (cost < 0.01) {
    return `$${cost.toFixed(4)}`;
  }
  return `$${cost.toFixed(2)}`;
}

/**
 * Generate a deterministic hash number from a string
 * Used for creating consistent visuals from content hashes
 */
export function hashToNumber(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash = hash & hash; // Convert to 32-bit integer
  }
  return Math.abs(hash);
}

// ============================================================================
// Media Kind Utilities
// ============================================================================

/**
 * Get the appropriate Lucide icon component for a media kind
 */
export function getKindIcon(kind: MediaKind): typeof ImageIcon {
  switch (kind) {
    case 'image':
      return ImageIcon;
    case 'video':
      return Video;
    case 'audio':
      return Music;
    default:
      return FileIcon;
  }
}

/**
 * Get human-readable label for a media kind
 */
export function getKindLabel(kind: MediaKind): string {
  switch (kind) {
    case 'image':
      return 'Image';
    case 'video':
      return 'Video';
    case 'audio':
      return 'Audio';
    default:
      return 'File';
  }
}

// ============================================================================
// Download Utilities
// ============================================================================

/**
 * Extract file extension from MIME type
 */
export function getExtensionFromMimeType(mimeType: string): string {
  const subtype = mimeType.split('/')[1];
  if (!subtype) {
    return 'bin';
  }
  // Handle common cases where MIME subtype differs from extension
  const mimeToExt: Record<string, string> = {
    jpeg: 'jpg',
    'svg+xml': 'svg',
    'x-wav': 'wav',
    mpeg: 'mp3',
    quicktime: 'mov',
    'x-matroska': 'mkv',
  };
  return mimeToExt[subtype] || subtype.split('+')[0];
}

/**
 * Generate a filename for a media item
 */
export function generateMediaFilename(hash: string, mimeType: string): string {
  const ext = getExtensionFromMimeType(mimeType);
  return `${hash.slice(0, 12)}.${ext}`;
}

/**
 * Download a file from a URL.
 * Creates a temporary anchor element to trigger the download.
 */
export function downloadFile(url: string, filename: string): void {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.style.display = 'none';
  document.body.appendChild(a);
  a.click();
  // Clean up immediately - the download has already been triggered
  document.body.removeChild(a);
}

/**
 * Download a media item by its URL and metadata.
 * Convenience wrapper around downloadFile.
 */
export function downloadMediaItem(url: string, hash: string, mimeType: string): void {
  const filename = generateMediaFilename(hash, mimeType);
  downloadFile(url, filename);
}
