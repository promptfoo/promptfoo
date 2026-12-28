import type { Request, Response } from 'express';

/**
 * Set appropriate headers for file downloads
 * @param res Express response object
 * @param fileName Name of the file being downloaded
 * @param contentType MIME type of the file
 */
export function setDownloadHeaders(res: Response, fileName: string, contentType: string): void {
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');
}

/**
 * Only serve ranges after the route has authorized and loaded the complete object.
 * Without a strong validator we cannot honor If-Range. Send the full representation
 * for those requests, malformed syntax and multipart ranges.
 */
export function sendMediaBytes(req: Request, res: Response, data: Uint8Array): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Accept-Ranges', 'bytes');
  res.vary('Accept-Encoding');
  // Keep byte offsets and avoid Express copying a complete Uint8Array on send.
  const bytes = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const size = bytes.length;
  const [, first, last] = /^bytes=(\d*)-(\d*)$/i.exec(req.get('Range') ?? '') ?? [];
  if (req.method !== 'GET' || req.get('If-Range') !== undefined || (!first && !last)) {
    res.send(bytes);
    return;
  }

  // Match res.send(): use an existing validator, otherwise hash the full body.
  const etag = !res.hasHeader('ETag') && req.app.get('etag fn')?.(bytes);
  if (etag) {
    res.setHeader('ETag', etag);
  }
  if (req.fresh || (!size && !first && Number(last) > 0)) {
    res.send(bytes);
    return;
  }
  const start = first ? Number(first) : Math.max(size - Number(last), 0);
  const end = first && last ? Math.min(Number(last), size - 1) : size - 1;
  if (start > end) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Content-Range', `bytes */${size}`);
    res.status(416).end();
    return;
  }

  // Compression would invalidate the byte offsets.
  res.append('Cache-Control', 'no-transform');
  res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
  res.status(206).send(bytes.subarray(start, end + 1));
}
