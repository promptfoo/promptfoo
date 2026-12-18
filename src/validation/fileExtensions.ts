/** Supported JavaScript and TypeScript extensions. */
export const JAVASCRIPT_EXTENSIONS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'];

/** Matches JavaScript and TypeScript extensions case-insensitively. */
export function isJavascriptFile(filePath: string): boolean {
  return new RegExp(`\\.(${JAVASCRIPT_EXTENSIONS.join('|')})$`, 'i').test(filePath);
}

const extension = (filePath: string) => filePath.split('.').pop()?.toLowerCase() || '';

/** Recognizes a non-exhaustive set of image extensions. */
export function isImageFile(filePath: string): boolean {
  return /^(?:jpg|jpeg|png|gif|bmp|webp|svg|heic|heif|avif|tif|tiff)$/.test(extension(filePath));
}

/** Recognizes a non-exhaustive set of video extensions. */
export function isVideoFile(filePath: string): boolean {
  return /^(?:mp4|mpeg|mpg|webm|ogg|mov|avi|flv|wmv|mkv|m4v|3gp|3gpp)$/.test(extension(filePath));
}

/** Recognizes a non-exhaustive set of audio extensions. */
export function isAudioFile(filePath: string): boolean {
  return /^(?:wav|mp3|ogg|aac|m4a|flac|wma|aif|aiff|aifc|opus)$/.test(extension(filePath));
}
