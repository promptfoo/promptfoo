import {
  isAudioFile,
  isImageFile,
  isJavascriptFile,
  isVideoFile,
  JAVASCRIPT_EXTENSIONS,
} from '../validation/fileExtensions';

export { isAudioFile, isImageFile, isJavascriptFile, isVideoFile, JAVASCRIPT_EXTENSIONS };

// A canonical file:///C:/ URL has an extra slash on Windows.
function normalizeFilePath(filePath: string): string {
  return process.platform === 'win32' && /^\/[A-Za-z]:[\\/]/.test(filePath)
    ? filePath.slice(1)
    : filePath;
}

/** Split a file:// reference at a script's optional :function suffix. */
export function parseFileUrl(
  fileUrl: string,
  fileExists?: (filePath: string) => boolean,
): { filePath: string; functionName?: string } {
  if (!fileUrl.startsWith('file://')) {
    throw new Error('URL must start with file://');
  }

  const filePath = normalizeFilePath(fileUrl.slice('file://'.length));
  const lastColon = filePath.lastIndexOf(':');
  if (lastColon <= 1) {
    return { filePath };
  }

  const directoryEnd = Math.max(
    filePath.lastIndexOf('/', lastColon),
    filePath.lastIndexOf('\\', lastColon),
  );
  const firstColon = filePath.indexOf(':', directoryEnd + 1);
  // A string-named JS export may contain colons. Prefer the literal file,
  // then the longest existing JS filename, e.g. checks.mjs:grade.js:v2.
  if (fileExists && firstColon < lastColon) {
    for (let i = lastColon; i >= firstColon && i > 1; i = filePath.lastIndexOf(':', i - 1)) {
      const candidate = filePath.slice(0, i);
      if (!isJavascriptFile(candidate)) {
        continue;
      }
      if (fileExists(filePath)) {
        return { filePath };
      }
      if (fileExists(candidate)) {
        return { filePath: candidate, functionName: filePath.slice(i + 1) };
      }
    }
  }

  const candidate = filePath.slice(0, lastColon);
  const functionName = filePath.slice(lastColon + 1);
  if (isJavascriptFile(candidate) || candidate.endsWith('.py')) {
    return { filePath: candidate, functionName };
  }

  // Ruby namespace separators belong to the method. On POSIX the colon can also
  // be part of a literal filename, e.g. report.rb:2026-05-27.json.
  const rubyEnd = filePath.lastIndexOf('.rb:');
  if (rubyEnd >= 0 && !fileExists?.(filePath)) {
    const method = filePath.slice(rubyEnd + 4);
    if (!/[\\/]/.test(method) && (!method.includes(':') || method.includes('::'))) {
      return { filePath: filePath.slice(0, rubyEnd + 3), functionName: method };
    }
  }
  return { filePath };
}

export function isScriptFilePath(filePath: string): boolean {
  return isJavascriptFile(filePath) || filePath.endsWith('.py') || filePath.endsWith('.rb');
}
