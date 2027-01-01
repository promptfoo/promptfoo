import type { MediaItem } from './types';

export function mediaItem(hash: string, context: Partial<MediaItem['context']> = {}): MediaItem {
  return {
    hash,
    mimeType: 'image/png',
    sizeBytes: 2048,
    kind: 'image',
    createdAt: '2025-01-01T00:00:00Z',
    url: '/api/blobs/' + hash,
    context: { evalId: 'eval-1', evalDescription: hash, ...context },
  };
}
