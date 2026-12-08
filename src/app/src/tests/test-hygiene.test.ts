import { globSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { expect, it } from 'vitest';

const focusedOrSkippedTestPattern =
  /\b(?:describe|it|test|suite)\s*(?:\.\s*\w+\s*)*\.\s*(?:only|skip)\b/;
const directBrowserMockPatterns = [
  {
    pattern: /\bvi\.unstubAllGlobals\s*\(/,
    message: 'vi.unstubAllGlobals() can remove shared setup globals; use browserMocks helpers',
  },
  {
    pattern: /\bglobal(?:This)?\.fetch\s*=/,
    message: 'mock fetch with mockBrowserProperty(globalThis, "fetch", ...)',
  },
  {
    pattern: /\bglobalThis\.atob\s*=/,
    message: 'mock atob with mockBrowserProperty(globalThis, "atob", ...)',
  },
  {
    pattern: /\b(?:global\.)?window\.open\s*=/,
    message: 'mock window.open with mockWindowOpen()',
  },
  {
    pattern: /\bwindow\.matchMedia\s*=/,
    message: 'mock matchMedia with mockMatchMedia() or mockBrowserProperty()',
  },
  {
    pattern: /\bwindow\.IntersectionObserver\s*=/,
    message: 'mock IntersectionObserver with mockIntersectionObserver()',
  },
  {
    pattern:
      /\b(?:global|globalThis|window)\.(?:indexedDB|localStorage|sessionStorage)(?<![=!])\s*=(?!=)/,
    message: 'mock storage globals with mockBrowserProperty()',
  },
  {
    pattern:
      /\bObject\.defineProperty\(\s*window\s*,\s*['"](matchMedia|location|open|IntersectionObserver)['"]/,
    message: 'mock window browser APIs with browserMocks helpers',
  },
  {
    pattern:
      /\bObject\.defineProperty\(\s*(?:global|globalThis|window)\s*,\s*['"](indexedDB|localStorage|sessionStorage)['"]/,
    message: 'mock storage globals with mockBrowserProperty()',
  },
  {
    pattern: /\bObject\.defineProperty\(\s*globalThis\s*,\s*['"](fetch|atob)['"]/,
    message: 'mock global browser APIs with mockBrowserProperty()',
  },
  {
    pattern: /\bObject\.defineProperty\(\s*(?:global\.)?navigator\s*,\s*['"]clipboard['"]/,
    message: 'mock clipboard with mockClipboard()',
  },
  {
    pattern: /\bObject\.assign\(\s*navigator\s*,\s*\{\s*clipboard\b/,
    message: 'mock clipboard with mockClipboard()',
  },
  {
    pattern: /\b(?:global|globalThis)\.URL\.(createObjectURL|revokeObjectURL)\s*=/,
    message:
      'observe downloads with captureDownloads() or override descriptors with mockBrowserProperty()',
  },
  {
    pattern: /\bURL\.(createObjectURL|revokeObjectURL)\s*=/,
    message:
      'observe downloads with captureDownloads() or override descriptors with mockBrowserProperty()',
  },
  {
    pattern: /\bObject\.defineProperty\(\s*URL\s*,\s*['"](createObjectURL|revokeObjectURL)['"]/,
    message:
      'observe downloads with captureDownloads() or override descriptors with mockBrowserProperty()',
  },
  {
    pattern: /\bdocument\.execCommand\s*=/,
    message: 'mock document.execCommand with mockDocumentExecCommand()',
  },
  {
    pattern: /\bObject\.defineProperty\(\s*document\s*,\s*['"]execCommand['"]/,
    message: 'mock document.execCommand with mockDocumentExecCommand()',
  },
];
const directCallApiMockPatterns = [
  {
    pattern:
      /\bvi\.mocked\(\s*(?:api\.)?callApi\s*\)\s*\.\s*mock(?:ResolvedValue|RejectedValue|Implementation|ReturnValue)/,
    message: 'mock callApi with @app/tests/apiMocks helpers',
  },
  {
    pattern:
      /\(\s*callApi\s+as\s+Mock\s*\)\s*\.\s*mock(?:ResolvedValue|RejectedValue|Implementation|ReturnValue)/,
    message: 'mock callApi with @app/tests/apiMocks helpers instead of casting callApi',
  },
];
const directTimerMockPatterns = [
  {
    pattern: /\bvi\.useFakeTimers\s*\(/,
    message: 'use @app/tests/timers useTestTimers()',
  },
  {
    pattern: /\bDate\.now\s*=(?!=)/,
    message: 'mock time with vi.setSystemTime() or @app/tests/timers helpers',
  },
];
const fireEventInteractionPatterns = [
  {
    pattern: /\bfireEvent\s*\./,
    message: 'use @testing-library/user-event for user interactions',
  },
  {
    pattern: /\bimport\s*\{[^}]*\bfireEvent\b[^}]*\}\s*from\s*['"]@testing-library\/react['"]/,
    message: 'import userEvent instead of fireEvent for user interactions',
  },
];

const patterns = [
  { pattern: focusedOrSkippedTestPattern, message: 'remove focused or skipped test' },
  ...directBrowserMockPatterns,
  ...directCallApiMockPatterns,
  ...directTimerMockPatterns,
  ...fireEventInteractionPatterns,
];

function scan(source: string, rules: typeof patterns) {
  const violations: string[] = [];
  for (const rule of rules) {
    const matcher = new RegExp(rule.pattern.source, 'g');
    for (const match of source.matchAll(matcher)) {
      const before = source.slice(0, match.index).split('\n');
      if (
        directTimerMockPatterns.includes(rule) &&
        before[before.length - 1]?.trimStart().startsWith('//')
      ) {
        continue;
      }
      violations.push(`${before.length}: ${rule.message}: ${match[0].replace(/\s+/g, ' ')}`);
    }
  }
  return violations;
}

function toPosixPath(file: string) {
  return file.replace(/\\/g, '/');
}

it('normalizes Windows paths before excluding the hygiene test', () => {
  expect(toPosixPath('tests\\test-hygiene.test.ts')).toBe('tests/test-hygiene.test.ts');
});

it('checks frontend tests for focused tests, unsafe mocks and direct fireEvent usage', () => {
  const cwd = path.resolve(import.meta.dirname, '..');
  const files = globSync('**/*.{test,spec}.{ts,tsx}', { cwd }).map(toPosixPath);
  expect(files).toContain('circularDependencies.test.ts');
  expect(files).toContain('components/PageShell.test.tsx');
  const violations: string[] = [];
  for (const file of files) {
    if (file === 'tests/test-hygiene.test.ts') {
      continue;
    }
    const source = readFileSync(path.join(cwd, file), 'utf8');
    const issues = scan(source, patterns);
    violations.push(...issues.map((issue) => file + ':' + issue));
  }
  expect(violations, violations.join('\n')).toEqual([]);
});

it.each([
  'describe.only("suite")',
  'it.skip("test")',
  'test.concurrent.only("test")',
  'suite.concurrent.sequential.skip("suite")',
  'window.indexedDB = db',
  'globalThis.localStorage = storage',
  'global.sessionStorage = storage',
  'Date.now = timestamp',
  'vi.useFakeTimers()',
  'vi.mocked(api.callApi).mockRejectedValue(error)',
  '(callApi as Mock).mockImplementation(() => response)',
  'fireEvent\n .click(button)',
  'import {\n fireEvent as event, render\n} from "@testing-library/react"',
])('reports the line containing %s', (source) => {
  expect(scan('\n' + source, patterns)).toEqual([expect.stringMatching(/^2:/)]);
});

it('reports both multiline callApi overrides at the start of each call', () => {
  const source = `
vi.mocked(callApi)
  .mockResolvedValue(response);
(callApi as Mock)
  .mockReturnValue(response);`;
  expect(scan(source, directCallApiMockPatterns)).toEqual([
    expect.stringMatching(/^2: .*vi\.mocked\(callApi\) \.mockResolvedValue$/),
    expect.stringMatching(/^4: .*\(callApi as Mock\) \.mockReturnValue$/),
  ]);
});

it('ignores comparisons, scoped helpers and comments about timers', () => {
  const source = `
describe("suite", () => {})
test.concurrent("case", () => {})
const testOnly = true
function skip() {}
window.indexedDB === undefined
window.indexedDB !== undefined
globalThis.localStorage != null
globalThis.localStorage !== undefined
global.sessionStorage == undefined
Date.now === originalDateNow
Date.now == originalDateNow
// Avoid vi.useFakeTimers() here
useTestTimers()
vi.setSystemTime(timestamp)
mockCallApiRoutes([{ path: "/step", response: 1 }])
expect(callApi).toHaveBeenCalledTimes(1)
const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTimeAsync })
await user.click(button)
await user.paste("value")
input.dispatchEvent(new WheelEvent("wheel", { bubbles: true }))
`;
  expect(scan(source, patterns)).toEqual([]);
});
