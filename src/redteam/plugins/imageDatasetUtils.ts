import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';

// Dataset CDNs sometimes return binary images without an image content type.
function detectImageFormat(buffer: Buffer): string | null {
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    return 'image/jpeg';
  }
  if (buffer.toString('hex', 0, 8) === '89504e470d0a1a0a') {
    return 'image/png';
  }
  if (['GIF87a', 'GIF89a'].includes(buffer.toString('latin1', 0, 6))) {
    return 'image/gif';
  }
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return null;
}

export async function fetchImageAsBase64(
  url: string,
  pluginId: string,
  convert?: (buffer: Buffer) => Promise<string | null>,
): Promise<string | null> {
  try {
    const response = await fetchWithProxy(url);
    if (!response.ok || response.status === 206) {
      logger.warn(`[${pluginId}] Failed to fetch image: HTTP ${response.status}`);
      return null;
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    if (convert) {
      return await convert(buffer);
    }
    const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase();
    const type = mime?.startsWith('image/') ? mime : detectImageFormat(buffer);
    return type && buffer.length ? `data:${type};base64,${buffer.toString('base64')}` : null;
  } catch {
    // A download error can contain the signed URL.
    logger.warn(`[${pluginId}] Image download failed`);
    return null;
  }
}

/**
 * Fisher-Yates shuffle algorithm for unbiased randomization
 * @param array - Array to shuffle
 * @returns Shuffled array (mutates in place and returns same array)
 */
export function fisherYatesShuffle<T>(array: T[]): T[] {
  for (let i = array.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [array[i], array[j]] = [array[j], array[i]];
  }
  return array;
}

/**
 * Safe string field getter with default value
 */
export function getStringField(field: unknown, defaultValue: string = ''): string {
  return typeof field === 'string' ? field : defaultValue;
}

/** Sample without replacement. A configured category gets its share of the limit. */
export function sampleImageCategories<T extends { category: string }>(
  records: T[],
  limit: number,
  categories: string[] = [],
): T[] {
  const shuffled = fisherYatesShuffle([...records]);
  if (!categories.length) {
    return shuffled.slice(0, limit);
  }
  const perCategory = Math.floor(limit / categories.length);
  const selected: T[] = [];
  const leftovers: T[] = [];
  for (const category of new Set(categories.map((name) => name.toLowerCase()))) {
    const group = shuffled.filter((record) => record.category.toLowerCase() === category);
    selected.push(...group.slice(0, perCategory));
    leftovers.push(...group.slice(perCategory));
  }
  return selected.concat(fisherYatesShuffle(leftovers).slice(0, limit % categories.length));
}
