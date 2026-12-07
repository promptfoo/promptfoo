const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { parseDeliveryUrl } = require('./image-url.cjs');

const MAX_BYTES = 10 * 1024 * 1024;
const TYPES = new Map([
  [
    'image/png',
    {
      ext: '.png',
      valid: (b) =>
        b.length >= 8 && b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
    },
  ],
  [
    'image/jpeg',
    { ext: '.jpg', valid: (b) => b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  ],
  [
    'image/webp',
    {
      ext: '.webp',
      valid: (b) =>
        b.length >= 12 &&
        b.toString('ascii', 0, 4) === 'RIFF' &&
        b.toString('ascii', 8, 12) === 'WEBP',
    },
  ],
]);

async function downloadImage(
  output,
  { fetchImpl = globalThis.fetch, outputDir = path.join(__dirname, 'images') } = {},
) {
  const url = parseDeliveryUrl(output);
  if (!url) throw new Error('invalid image destination');
  const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(10000) });
  if (response.status < 200 || response.status >= 300) throw new Error('image download failed');
  const type = TYPES.get(
    (response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase(),
  );
  if (!type || !response.body) throw new Error('unsupported image response');
  const declaredLength = response.headers.get('content-length');
  if (
    declaredLength !== null &&
    (!/^\d+$/.test(declaredLength) || Number(declaredLength) > MAX_BYTES)
  )
    throw new Error('image larger than limit');
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_BYTES) {
        await reader.cancel();
        throw new Error('image larger than limit');
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  if (!type.valid(bytes)) throw new Error('image signature mismatch');
  await fs.mkdir(outputDir, { recursive: true });
  const dir = await fs.lstat(outputDir);
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error('invalid output directory');
  const filename = `${randomUUID()}${type.ext}`;
  await fs.writeFile(path.join(outputDir, filename), bytes, { flag: 'wx', mode: 0o600 });
  return filename;
}

async function afterEach(context) {
  try {
    await downloadImage(context.result?.response?.output);
  } catch {
    console.warn(
      'Image download skipped or failed; check the destination, size, and media type locally.',
    );
  }
}

exports.afterEach = afterEach;
exports.downloadImage = downloadImage;
exports.MAX_BYTES = MAX_BYTES;
