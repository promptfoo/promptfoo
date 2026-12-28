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
type NodeEngineComparatorOperator = '=' | '>' | '>=' | '<' | '<=';
type NodeEngineVersionTuple = [number, number, number];
type NodeEngineComparator = {
  operator: '' | NodeEngineComparatorOperator;
  version: string;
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
  allowPrerelease = false,
): NodeEngineVersionTuple | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(version);
  return !match || (!allowPrerelease && match[4])
    ? null
    : [Number(match[1]), Number(match[2]), Number(match[3])];
}

function satisfiesNodeEngineComparator(
  currentVersion: NodeEngineVersionTuple,
  comparator: NodeEngineComparator,
): boolean {
  const comparatorVersion = parseNodeEngineVersion(comparator.version, true);
  if (!comparatorVersion) {
    return false;
  }

  const comparison =
    currentVersion[0] - comparatorVersion[0] ||
    currentVersion[1] - comparatorVersion[1] ||
    currentVersion[2] - comparatorVersion[2];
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

// Old Node releases lack import.meta.main and still need the diagnostic.
if (import.meta.main !== false && !isBun && !isDeno) {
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

// Keep the installed bin and the development launcher on the same startup path.
export async function launchCli(main: 'main.ts' | 'main.js') {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    const { VERSION } = await import('./version.js');
    process.stdout.write(`${VERSION}\n`);
    return;
  }
  const { requestsStructuredCodeScanOutput } = await import(
    './codeScan/util/structuredOutputDetect.js'
  );
  if (requestsStructuredCodeScanOutput(args)) {
    Object.assign(process.env, { LOG_LEVEL: 'error', PROMPTFOO_LOG_TO_STDERR: 'true' });
  }
  const { fileURLToPath } = await import('node:url');
  process.argv[1] = fileURLToPath(new URL(main, import.meta.url));
  await import('./main.js');
}

if (import.meta.main) {
  await launchCli('main.js');
}
