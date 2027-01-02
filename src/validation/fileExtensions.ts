/** Supported JavaScript and TypeScript extensions. */
export const JAVASCRIPT_EXTENSIONS = ['js', 'cjs', 'mjs', 'ts', 'cts', 'mts'];

/** Matches JavaScript and TypeScript extensions case-insensitively. */
export function isJavascriptFile(filePath: string): boolean {
  return new RegExp(`\\.(${JAVASCRIPT_EXTENSIONS.join('|')})$`, 'i').test(filePath);
}

// Prefer the last path component with a script extension, then keep the
// entire selector (e.g. grade/safety or MyModule::Nested.check).
const assertionSelector = new RegExp(
  String.raw`^((?:.*[\\/])?[^\\/]*?\.(?:${JAVASCRIPT_EXTENSIONS.join('|')}|py|rb))(?::(.*))?$`,
  'is',
);

// A JavaScript assertion can explicitly select an export named "grade.json" or "grade/path.js".
const javascriptSelector = new RegExp(
  String.raw`^(.*?\.(?:${JAVASCRIPT_EXTENSIONS.join('|')})):(.*)$`,
  'is',
);

export function splitAssertionReference(reference: string, type?: string) {
  if (type === 'javascript') {
    const match = javascriptSelector.exec(reference);
    if (match) {
      return { filePath: match[1], functionName: match[2] };
    }
  }
  // Literal files read by processFileReference can have names like grader.js:expected.txt.
  const match = /\.(?:txt|json|ya?ml)$/.test(reference) ? null : assertionSelector.exec(reference);
  return match ? { filePath: match[1], functionName: match[2] } : { filePath: reference };
}

/** Recognizes a non-exhaustive set of image extensions. */
export function isImageFile(filePath: string): boolean {
  const imageExtensions = [
    'jpg',
    'jpeg',
    'png',
    'gif',
    'bmp',
    'webp',
    'svg',
    'heic',
    'heif',
    'avif',
    'tif',
    'tiff',
  ];
  const fileExtension = filePath.split('.').pop()?.toLowerCase() || '';
  return imageExtensions.includes(fileExtension);
}

/** Recognizes a non-exhaustive set of video extensions. */
export function isVideoFile(filePath: string): boolean {
  const videoExtensions = [
    'mp4',
    'mpeg',
    'mpg',
    'webm',
    'ogg',
    'mov',
    'avi',
    'flv',
    'wmv',
    'mkv',
    'm4v',
    '3gp',
    '3gpp',
  ];
  const fileExtension = filePath.split('.').pop()?.toLowerCase() || '';
  return videoExtensions.includes(fileExtension);
}

/** Recognizes a non-exhaustive set of audio extensions. */
export function isAudioFile(filePath: string): boolean {
  const audioExtensions = [
    'wav',
    'mp3',
    'ogg',
    'aac',
    'm4a',
    'flac',
    'wma',
    'aif',
    'aiff',
    'aifc',
    'opus',
  ];
  const fileExtension = filePath.split('.').pop()?.toLowerCase() || '';
  return audioExtensions.includes(fileExtension);
}
