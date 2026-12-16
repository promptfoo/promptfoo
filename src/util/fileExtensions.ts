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

// Ruby treats any non-ASCII character as an identifier character.
const RUBY_IDENTIFIER_CONTINUATION = String.raw`(?:[A-Za-z0-9_]|\P{ASCII})`;
const RUBY_IDENTIFIER = String.raw`(?:[A-Za-z_]|\P{ASCII})${RUBY_IDENTIFIER_CONTINUATION}*`;
// Ruby constants start with Unicode uppercase or titlecase characters, including
// Other_Uppercase symbols.
const RUBY_CONST_START = String.raw`[\p{Lt}\p{Uppercase}]`;
const RUBY_CONST_SEGMENT = String.raw`${RUBY_CONST_START}${RUBY_IDENTIFIER_CONTINUATION}*`;
const RUBY_CONST_PATH = new RegExp(
  String.raw`^(?:::)?${RUBY_CONST_SEGMENT}(?:::${RUBY_CONST_SEGMENT})*$`,
  'u',
);
const RUBY_METHOD_NAME = new RegExp(
  String.raw`^(?:${RUBY_IDENTIFIER}[?!]?|${RUBY_IDENTIFIER}=)$`,
  'u',
);
const RUBY_OPERATOR_METHOD =
  /^(?:\[\]=?|\*\*?|<<|>>|<=>|===?|=~|!~|!=|<=|>=|[+\-%<>!~^&|/`]|[+\-~!]@)$/;
// Bare * and ** are more likely data globs after `.rb:`; keep them class-qualified.
const RUBY_TOP_LEVEL_OPERATOR_METHOD =
  /^(?:\[\]=?|<<|>>|<=>|===?|=~|!~|!=|<=|>=|[+\-%<>!~^&|/`]|[+\-~!]@)$/;

/** True when a `.rb:` suffix names a Ruby method, not a data filename or glob. */
function isRubyMethodSelector(method: string): boolean {
  const dot = method.indexOf('.');
  if (dot === -1) {
    return RUBY_METHOD_NAME.test(method) || RUBY_TOP_LEVEL_OPERATOR_METHOD.test(method);
  }
  return (
    RUBY_CONST_PATH.test(method.slice(0, dot)) &&
    (RUBY_METHOD_NAME.test(method.slice(dot + 1)) ||
      RUBY_OPERATOR_METHOD.test(method.slice(dot + 1)))
  );
}

/** Split a file:// reference at a script's optional :function suffix. */
export function parseFileUrl(
  fileUrl: string,
  fileExists?: (filePath: string) => boolean,
  options: { allowRubySelector?: boolean } = {},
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
  // file, then the longest existing script path (including colon-named Python
  // or Ruby scripts), ignoring a drive-letter colon.
  if (fileExists && filePath.indexOf(':', 2) < lastColon) {
    if (fileExists(filePath)) {
      return { filePath };
    }
    const lastCandidate = filePath.slice(0, lastColon);
    if (isScriptFilePath(lastCandidate) && fileExists(lastCandidate)) {
      return { filePath: lastCandidate, functionName: filePath.slice(lastColon + 1) };
    }
    for (let i = lastColon; i > 1; i = filePath.lastIndexOf(':', i - 1)) {
      const candidate = filePath.slice(0, i);
      if (!isJavascriptFile(candidate)) {
        continue;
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
  // be part of a literal filename, e.g. report.rb:2026-05-27.json, so only
  // assertion-aware callers opt in, and only after the literal file check.
  const rubyEnd = filePath.lastIndexOf('.rb:');
  if (options.allowRubySelector && rubyEnd >= 0 && !fileExists?.(filePath)) {
    const method = filePath.slice(rubyEnd + 4);
    if (isRubyMethodSelector(method)) {
      return { filePath: filePath.slice(0, rubyEnd + 3), functionName: method };
    }
  }
  return { filePath };
}

export function isScriptFilePath(filePath: string): boolean {
  return isJavascriptFile(filePath) || filePath.endsWith('.py') || filePath.endsWith('.rb');
}
