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

  // JS export names may contain both slashes and colons. Prefer a literal
  // file, then the longest existing script path, ignoring a drive-letter colon.
  if (fileExists && filePath.indexOf(':', 2) < lastColon) {
    for (let i = lastColon; i > 1; i = filePath.lastIndexOf(':', i - 1)) {
      const candidate = filePath.slice(0, i);
      if (!isJavascriptFile(candidate)) {
        continue;
      }
      if (fileExists(filePath)) {
        return { filePath };
      }
      // importModule also accepts a lowercase extension on case-sensitive filesystems.
      const normalized = candidate.replace(/\.\w+$/, (extension) => extension.toLowerCase());
      if (fileExists(candidate) || (normalized !== candidate && fileExists(normalized))) {
        return { filePath: candidate, functionName: filePath.slice(i + 1) };
      }
    }
  }

  // A colon can separate data suffixes from a .js-looking name; an existing
  // literal file wins over splitting it into a script plus export selector.
  if (fileExists?.(filePath)) {
    return { filePath };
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
    // A wildcard after .rb: is data, not a Ruby method, so the caller can
    // still expand it as a glob. A trailing ? or ! is a valid predicate/bang
    // method name; strip it before asking whether the suffix is a glob.
    const methodBody = method.replace(/[?!]$/, '');
    // Ruby operator methods ([], []=) are valid method names, not glob syntax.
    const nonGlobBody = methodBody.replace(/\[\]=?$/, '');
    if (!/[:\\/]/.test(method.replace(/::/g, '')) && !/[*?[\]{}]/.test(nonGlobBody)) {
      return { filePath: filePath.slice(0, rubyEnd + 3), functionName: method };
    }
  }
  return { filePath };
}

export function isScriptFilePath(filePath: string): boolean {
  return isJavascriptFile(filePath) || filePath.endsWith('.py') || filePath.endsWith('.rb');
}
