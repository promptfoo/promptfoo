import logger from '../../logger';
import { fetchWithProxy } from '../../util/fetch/index';

/**
 * Detect image format from buffer
 */
function detectImageFormat(buffer: Buffer): string {
  // Check JPEG signature
  if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    return 'image/jpeg';
  }
  // Check PNG signature
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }
  // Check GIF signature
  if (
    buffer.length >= 6 &&
    ((buffer[0] === 0x47 &&
      buffer[1] === 0x49 &&
      buffer[2] === 0x46 &&
      buffer[3] === 0x38 &&
      buffer[4] === 0x37 &&
      buffer[5] === 0x61) ||
      (buffer[0] === 0x47 &&
        buffer[1] === 0x49 &&
        buffer[2] === 0x46 &&
        buffer[3] === 0x38 &&
        buffer[4] === 0x39 &&
        buffer[5] === 0x61))
  ) {
    return 'image/gif';
  }
  // Check WebP signature
  if (
    buffer.length >= 12 &&
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return 'image/webp';
  }
  // Default to JPEG for unknown formats
  return 'image/jpeg';
}

/**
 * Fetches an image from a URL and converts it to base64
 * @param url - The URL of the image to fetch
 * @param pluginId - The plugin ID for logging purposes
 * @returns Base64 encoded image with data URI prefix, or null on failure
 */
export async function fetchImageAsBase64(url: string, pluginId: string): Promise<string | null> {
  try {
    logger.debug(`[${pluginId}] Fetching image from URL`);
    const response = await fetchWithProxy(url);

    if (!response.ok) {
      logger.warn(`[${pluginId}] Failed to fetch image: ${response.statusText}`);
      return null;
    }

    // Get image as array buffer
    const arrayBuffer = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuffer);

    // Convert to base64
    const base64 = buffer.toString('base64');

    // Determine MIME type from response headers or detect from buffer
    let contentType = response.headers.get('content-type');
    if (!buffer.length || contentType?.startsWith('text/html')) {
      return null;
    }
    if (!contentType || !contentType.startsWith('image/')) {
      contentType = detectImageFormat(buffer);
    }

    return `data:${contentType};base64,${base64}`;
  } catch (error) {
    logger.error(
      `[${pluginId}] Error fetching image: ${error instanceof Error ? error.message : String(error)}`,
    );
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
