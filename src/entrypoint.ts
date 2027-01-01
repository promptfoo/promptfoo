/**
 * Entry point for the promptfoo CLI.
 *
 * This file intentionally has NO dependencies to ensure the Node.js version
 * check runs before any module loading that might fail on older versions.
 *
 * Some dependencies (like string-width via ora) use modern language features (e.g., RegExp /v flag)
 * that cause cryptic syntax errors on unsupported Node.js versions. By checking the version first,
 * we can provide a helpful error message instead.
 */
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { requestsComparisonJson } from './cliOutput';
import { requestsStructuredCodeScanOutput } from './codeScan/util/structuredOutputDetect';
import { onlineCaptureArgs } from './commands/online/captureArgs';

type NodeEngineComparatorOperator = '=' | '>' | '>=' | '<' | '<=';
type NodeEngineVersionTuple = [number, number, number];
type NodeEngineComparator = {
  operator: '' | NodeEngineComparatorOperator;
  version: string;
};
type ParseNodeEngineVersionOptions = {
  allowPrerelease?: boolean;
};

// Build-time constants injected by tsdown from package.json engines field
declare const __PROMPTFOO_NODE_ENGINE_RANGE__: string | undefined;
declare const __PROMPTFOO_NODE_ENGINE_COMPARATOR_SETS__: NodeEngineComparator[][] | undefined;

const fallbackNodeEngineRange = '^22.22.2 || ^24.15.0 || >=26';
const fallbackNodeEngineComparatorSets: NodeEngineComparator[][] = [
  [
    { operator: '>=', version: '22.22.2' },
    { operator: '<', version: '23.0.0' },
  ],
  [
    { operator: '>=', version: '24.15.0' },
    { operator: '<', version: '25.0.0' },
  ],
  [{ operator: '>=', version: '26.0.0' }],
];

const nodeEngineRange =
  typeof __PROMPTFOO_NODE_ENGINE_RANGE__ === 'undefined'
    ? fallbackNodeEngineRange
    : __PROMPTFOO_NODE_ENGINE_RANGE__;
const nodeEngineComparatorSets =
  typeof __PROMPTFOO_NODE_ENGINE_COMPARATOR_SETS__ === 'undefined'
    ? fallbackNodeEngineComparatorSets
    : __PROMPTFOO_NODE_ENGINE_COMPARATOR_SETS__;
function parseNodeEngineVersion(
  version: string,
  options: ParseNodeEngineVersionOptions = {},
): NodeEngineVersionTuple | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version);
  if (!match) {
    return null;
  }
  if (!options.allowPrerelease && match[4]) {
    return null;
  }

  return [
    Number.parseInt(match[1], 10),
    Number.parseInt(match[2], 10),
    Number.parseInt(match[3], 10),
  ];
}

function compareNodeEngineVersion(
  left: NodeEngineVersionTuple,
  right: NodeEngineVersionTuple,
): number {
  const index = left.findIndex((part, index) => part !== right[index]);
  return index === -1 ? 0 : left[index] > right[index] ? 1 : -1;
}

function satisfiesNodeEngineComparator(
  currentVersion: NodeEngineVersionTuple,
  comparator: NodeEngineComparator,
): boolean {
  const comparatorVersion = parseNodeEngineVersion(comparator.version, { allowPrerelease: true });
  if (!comparatorVersion) {
    return false;
  }

  const comparison = compareNodeEngineVersion(currentVersion, comparatorVersion);
  switch (comparator.operator || '=') {
    case '=':
      return comparison === 0;
    case '>':
      return comparison > 0;
    case '>=':
      return comparison >= 0;
    case '<':
      return comparison < 0;
    case '<=':
      return comparison <= 0;
    default:
      return false;
  }
}

function isSupportedNodeEngineVersion(currentVersion: string): boolean | null {
  const parsedCurrentVersion = parseNodeEngineVersion(currentVersion);
  if (!parsedCurrentVersion) {
    return null;
  }

  return nodeEngineComparatorSets.some((comparatorSet) =>
    comparatorSet.every((comparator) =>
      satisfiesNodeEngineComparator(parsedCurrentVersion, comparator),
    ),
  );
}

function formatUnsupportedNodeVersionMessage(currentVersion: string): string {
  return [
    '\x1b[33mpromptfoo requires a supported Node.js runtime.',
    '',
    `Detected: ${currentVersion}`,
    `Required: ${nodeEngineRange}`,
    '',
    'Install a supported Node.js version and try again.\x1b[0m',
  ].join('\n');
}

function formatMalformedNodeVersionMessage(currentVersion: string): string {
  return [
    `\x1b[33mUnable to parse the current Node.js version: ${currentVersion}`,
    `Required: ${nodeEngineRange}`,
    '',
    'Install a supported Node.js version and try again.\x1b[0m',
  ].join('\n');
}

// Skip version check for alternative runtimes (Bun, Deno) - they support modern JS features
const isBun = typeof (globalThis as Record<string, unknown>).Bun !== 'undefined';
const isDeno = typeof (globalThis as Record<string, unknown>).Deno !== 'undefined';

if (!isBun && !isDeno) {
  const isSupportedVersion = isSupportedNodeEngineVersion(process.version);
  if (isSupportedVersion === null) {
    console.error(formatMalformedNodeVersionMessage(process.version));
    process.exit(1);
  }
  if (!isSupportedVersion) {
    console.error(formatUnsupportedNodeVersionMessage(process.version));
    process.exit(1);
  }
}

// Only mutate global state when this file is the actual CLI entry point. Test runners
// that import this module (e.g. to exercise version checks) keep `process.argv` from the
// runner itself, which would otherwise leak `LOG_LEVEL=error` into the test process.
const entryUrl = fileURLToPath(import.meta.url);
const invokedAsCli =
  typeof process.argv[1] === 'string' && path.resolve(process.argv[1]) === entryUrl;

// Structured code-scan modes reserve stdout for the payload. This has to happen
// before importing main.ts because some startup modules log while they initialize.
if (invokedAsCli && requestsStructuredCodeScanOutput(process.argv.slice(2))) {
  // Reserve stdout for the SARIF/JSON payload: quiet the logger and route
  // whatever it still emits to stderr so it cannot corrupt that payload.
  Object.assign(process.env, { LOG_LEVEL: 'error', PROMPTFOO_LOG_TO_STDERR: 'true' });
} else if ((invokedAsCli || import.meta.main) && requestsComparisonJson(process.argv.slice(2))) {
  Object.assign(process.env, { PROMPTFOO_LOG_TO_STDERR: 'true' });
}

// Update argv[1] so isMainModule() in main.ts correctly detects CLI execution.
// Trade-off: This permanently changes argv[1] for the process lifetime.
// Any code reading argv[1] will see the synthetic main.js path, not entrypoint.js.
// Hook capture must not load project configuration, dotenv, telemetry or the database.
const captureArgs = onlineCaptureArgs(process.argv.slice(2));
if (captureArgs) {
  const { runCapture } = await import('./commands/online/capture.js');
  await runCapture(captureArgs);
} else {
  process.argv[1] = fileURLToPath(new URL('./main.js', import.meta.url));
  await import('./main.js');
}

// Required for top-level await - makes this file an ES module
export {};
