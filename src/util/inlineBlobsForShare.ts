import { LRUCache } from 'lru-cache';
import { getShareAuthorizedBlob } from '../blobs';
import {
  BLOB_SCAN_MAX_DEPTH,
  BLOB_SCAN_MAX_STRING_LENGTH,
  BLOB_URI_REGEX,
  extractBlobHashesFromValue,
  normalizeBlobHash,
} from '../blobs/blobRefs';
import { BLOB_SCHEME } from '../blobs/constants';
import logger from '../logger';

type BlobPayload = {
  base64: string;
  mimeType: string;
};

type BlobLookup = { hash: string; localEvalId: string };

async function loadBlobPayload({ hash, localEvalId }: BlobLookup): Promise<BlobPayload | false> {
  try {
    const blob = await getShareAuthorizedBlob(hash, localEvalId);
    if (!blob) {
      return false;
    }
    return {
      base64: blob.data.toString('base64'),
      mimeType: blob.metadata.mimeType || 'application/octet-stream',
    };
  } catch (error) {
    logger.warn('[Share] Failed to inline blob reference', { error, hash });
    return false;
  }
}

export function createBlobInlineCache() {
  // One cache per share, including in-flight reads. Bound retained payloads
  // across rows and keep authorization decisions scoped to the source eval.
  return new LRUCache<string, BlobPayload | false, BlobLookup>({
    maxSize: 100 * 1024 * 1024,
    sizeCalculation: (payload) =>
      payload ? payload.base64.length + payload.mimeType.length + 128 : 128,
    fetchMethod: (_key, _stale, { context }) => loadBlobPayload(context),
    ignoreFetchAbort: true,
  });
}

export async function inlineBlobRefsForShare<T>(
  value: T,
  cache: ReturnType<typeof createBlobInlineCache>,
  localEvalId: string,
  countInlineBytes?: (bytes: number) => void,
): Promise<T> {
  const memo: WeakMap<object, unknown>[] = [];
  const ancestors = new WeakMap<object, unknown>();
  const lookup = (hash: string) =>
    cache.fetch(JSON.stringify([localEvalId, hash]), { context: { hash, localEvalId } });

  async function inlineString(current: string): Promise<string> {
    if (
      !current.includes(BLOB_SCHEME) ||
      (current.length > BLOB_SCAN_MAX_STRING_LENGTH && !current.startsWith(BLOB_SCHEME))
    ) {
      return current;
    }
    const parts: string[] = [];
    let offset = 0;
    for (const match of current.matchAll(BLOB_URI_REGEX)) {
      const payload = await lookup(normalizeBlobHash(match[1]));
      if (payload) {
        const prefix = `data:${payload.mimeType};base64,`;
        countInlineBytes?.(Buffer.byteLength(prefix) + payload.base64.length);
        parts.push(current.slice(offset, match.index), prefix, payload.base64);
        offset = match.index + match[0].length;
      }
    }
    return parts.length ? parts.join('') + current.slice(offset) : current;
  }

  async function inlineValue(current: unknown, depth: number): Promise<unknown> {
    if (depth > BLOB_SCAN_MAX_DEPTH) {
      return current;
    }

    if (typeof current === 'string') {
      return inlineString(current);
    }

    if (!current || typeof current !== 'object') {
      return current;
    }
    // Depth changes which descendants qualify. Reuse clones only at equal depth or on a cycle.
    const atDepth = (memo[depth] ??= new WeakMap());
    const previous = ancestors.get(current) ?? atDepth.get(current);
    if (previous) {
      return previous;
    }
    const next = (Array.isArray(current) ? current.slice() : { ...current }) as Record<
      string,
      unknown
    >;
    ancestors.set(current, next);
    atDepth.set(current, next);
    const hash = extractBlobHashesFromValue(next.blobRef, BLOB_SCAN_MAX_STRING_LENGTH)[0];
    if (hash && depth < BLOB_SCAN_MAX_DEPTH) {
      const payload = await lookup(hash);
      if (payload) {
        delete next.blobRef;
        if (next.data == null) {
          countInlineBytes?.(payload.base64.length);
          next.data = payload.base64;
        }
        if (!next.format && payload.mimeType.includes('/')) {
          next.format = payload.mimeType.split('/')[1];
        }
      }
    }

    for (const [key, child] of Object.entries(next)) {
      next[key] = await inlineValue(child, depth + 1);
    }
    ancestors.delete(current);
    return next;
  }

  return (await inlineValue(value, 0)) as T;
}
