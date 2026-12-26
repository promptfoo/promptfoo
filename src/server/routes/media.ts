/**
 * Media serving routes for the local web UI.
 *
 * Serves media files stored in the local filesystem storage.
 */

import express from 'express';
import { isSafeInlineBlobMimeType } from '../../blobs';
import logger from '../../logger';
import { getMediaStorage, mediaExists, retrieveMedia } from '../../storage';
import { MediaRouteParamsSchema, MediaSchemas } from '../../types/api/media';
import { replyValidationError } from '../utils/errors';
import type { Request, RequestHandler, Response } from 'express';

export const MEDIA_API_PATH = '/api/media';
export const mediaRouter = express.Router();

export const setPrivateMediaCache: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'private, no-store');
  next();
};

// Keep standalone and prefixed router mounts private too.
mediaRouter.use(setPrivateMediaCache);

function isLocalFileUrl(url: string): boolean {
  // Mirror browser URL preprocessing and strip leading Unicode whitespace as well.
  return /^file:/i.test(url.replace(/[\t\n\r]/g, '').replace(/^[\s\u0000-\u0020]+/, ''));
}

/**
 * Get storage stats
 * Must be defined BEFORE wildcard routes
 */
mediaRouter.get('/stats', async (_req: Request, res: Response): Promise<void> => {
  try {
    const storage = getMediaStorage();

    // Only LocalFileSystemProvider exposes getStats; other providers report providerId only.
    const extraStats =
      'getStats' in storage && typeof storage.getStats === 'function'
        ? await storage.getStats()
        : {};

    res.json(
      MediaSchemas.Stats.Response.parse({
        success: true,
        data: { providerId: storage.providerId, ...extraStats },
      }),
    );
  } catch (error) {
    logger.error('[Media API] Error getting storage stats', { error });
    res.status(500).json({ error: 'Failed to get storage stats' });
  }
});

/**
 * Get info about a media file
 * Path format: /info/audio/abc123.mp3
 */
mediaRouter.get('/info/:type/:filename', async (req: Request, res: Response): Promise<void> => {
  const paramsResult = (
    req.params.type === 'blob' ? MediaRouteParamsSchema : MediaSchemas.Info.Params
  ).safeParse(req.params);
  if (!paramsResult.success) {
    replyValidationError(res, paramsResult.error);
    return;
  }

  try {
    const { type, filename } = paramsResult.data;
    const key = `${type}/${filename}`;

    const exists = await mediaExists(key);
    if (!exists) {
      res.status(404).json({ error: 'Media not found' });
      return;
    }

    const storage = getMediaStorage();
    const apiUrl = `${req.baseUrl || MEDIA_API_PATH}/${key}`;
    let url: string | null = null;
    try {
      url = await storage.getUrl(key);
    } catch (error) {
      logger.warn('[Media API] Failed to generate provider URL', { error, key });
    }
    if (url && isLocalFileUrl(url)) {
      url = apiUrl;
    }

    res.json(
      MediaSchemas.Info.Response.parse({
        success: true,
        data: {
          key,
          exists: true,
          url,
          apiUrl,
        },
      }),
    );
  } catch (error) {
    logger.error('[Media API] Error getting media info', { error });
    res.status(500).json({ error: 'Failed to get media info' });
  }
});

/**
 * Serve a media file by key
 *
 * GET /api/media/:type/:filename
 *
 * The key is constructed from type + filename, e.g., "audio/abc123.mp3"
 */
mediaRouter.get('/:type/:filename', async (req: Request, res: Response): Promise<void> => {
  const paramsResult = (
    req.params.type === 'blob' ? MediaRouteParamsSchema : MediaSchemas.Get.Params
  ).safeParse(req.params);
  if (!paramsResult.success) {
    replyValidationError(res, paramsResult.error);
    return;
  }

  try {
    const { type, filename } = paramsResult.data;
    const key = `${type}/${filename}`;

    logger.debug(`[Media API] Serving media: ${key}`);

    const exists = await mediaExists(key);
    if (!exists) {
      res.status(404).json({ error: 'Media not found' });
      return;
    }

    if (type === 'blob') {
      const storage = getMediaStorage();
      const { data, contentType } = storage.retrieveWithMetadata
        ? await storage.retrieveWithMetadata(key)
        : { data: await storage.retrieve(key), contentType: undefined };
      const mimeType =
        typeof contentType === 'string' && /^[a-z]+\/[a-z0-9_+-]+$/i.test(contentType)
          ? contentType
          : 'application/octet-stream';
      res.setHeader('Content-Type', mimeType);
      if (!isSafeInlineBlobMimeType(mimeType)) {
        res.setHeader('Content-Disposition', 'attachment');
      }
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Length', data.length);
      res.setHeader(
        'Cache-Control',
        mimeType === 'application/octet-stream'
          ? 'private, no-store'
          : 'private, max-age=31536000, immutable',
      );
      res.send(data);
      return;
    }

    const data = await retrieveMedia(key);

    // Determine content type from filename
    const extension = filename.split('.').pop()?.toLowerCase() || '';
    const contentTypes: Record<string, string> = {
      wav: 'audio/wav',
      mp3: 'audio/mpeg',
      ogg: 'audio/ogg',
      webm: 'audio/webm',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      gif: 'image/gif',
      webp: 'image/webp',
      mp4: 'video/mp4',
      ogv: 'video/ogg',
    };

    const contentType = contentTypes[extension] || 'application/octet-stream';

    res.setHeader('Content-Type', contentType);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Length', data.length);
    res.setHeader('Cache-Control', 'private, max-age=31536000, immutable'); // 1 year cache (content-addressed)
    res.send(data);
  } catch (error) {
    logger.error('[Media API] Error serving media', { error });
    res.status(500).json({ error: 'Failed to serve media' });
  }
});

mediaRouter.use((_req: Request, res: Response): void => {
  res.status(404).json({ error: 'Media route not found' });
});
