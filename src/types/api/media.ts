import { z } from 'zod';
import { GetBlobParamsSchema } from './blobs';

// GET /api/media/:type/:filename

export const MediaParamsSchema = z.object({
  type: z.enum(['audio', 'image', 'video']),
  filename: z.string().regex(/^[A-Fa-f0-9]{12}\.[A-Za-z0-9]+$/, 'Invalid media filename'),
});

export const MediaRouteParamsSchema = z.discriminatedUnion('type', [
  MediaParamsSchema,
  z.object({
    type: z.literal('blob'),
    filename: GetBlobParamsSchema.shape.hash.toLowerCase(),
  }),
]);

export type MediaParams = z.infer<typeof MediaParamsSchema>;

// GET /api/media/stats

export const MediaStatsResponseSchema = z.object({
  success: z.literal(true),
  data: z
    .object({
      providerId: z.string(),
    })
    .passthrough(),
});

export type MediaStatsResponse = z.infer<typeof MediaStatsResponseSchema>;

// GET /api/media/info/:type/:filename

export const MediaInfoResponseSchema = z.object({
  success: z.literal(true),
  data: z.object({
    key: z.string(),
    exists: z.literal(true),
    url: z
      .string()
      .nullable()
      .describe('Provider URL; local file URLs are replaced with the media API URL'),
    apiUrl: z
      .string()
      .optional()
      .describe(
        'Server-relative media path including the Express mount. Prepend only the public prefix that a reverse proxy strips.',
      ),
  }),
});

export type MediaInfoResponse = z.infer<typeof MediaInfoResponseSchema>;

/** Grouped schemas for server-side validation. */
export const MediaSchemas = {
  Stats: {
    Response: MediaStatsResponseSchema,
  },
  Info: {
    Params: MediaParamsSchema,
    Response: MediaInfoResponseSchema,
  },
  Get: {
    Params: MediaParamsSchema,
  },
} as const;
