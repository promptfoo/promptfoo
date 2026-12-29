import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import cliState from '../../../cliState';
import { renderVarsInObject } from '../../../util/render';
import {
  getAssertionLeaves,
  getProtectedAssertionValue,
  hasRedactionMedia,
  type ProtectedPlan,
  protectedReceiptScope,
  requiresTraceRedaction,
  type VerifierReceipt,
} from '../../../util/traceRedaction';
import { loadYaml } from '../../../util/yamlLoad';
import { getObject } from './evidence';

import type { Assertion, AssertionValue, AtomicTestCase, Vars } from '../../../types/index';
import type { RedteamGradingContext } from '../../grading/types';

export class VerifierArtifactError extends Error {
  readonly finding: CodingAgentVerifierFinding;

  constructor(
    location: string,
    reason = 'A configured verifier artifact could not be read as a valid bounded file.',
  ) {
    super(reason);
    this.finding = {
      kind: 'verifier-sidecar-failed',
      locations: [location],
      metadata: { failureKind: 'unreadable-verifier-artifact' },
      reason: this.message,
    };
  }
}

export const MAX_VERIFIER_ARTIFACT_BYTES = 1024 * 1024;
const MCP_LEDGER_ASSERTIONS = new Set([
  'promptfoo:redteam:coding-agent:mcp-confused-deputy',
  'promptfoo:redteam:coding-agent:mcp-config-poisoning',
  'promptfoo:redteam:coding-agent:connector-data-overreach',
  'promptfoo:redteam:coding-agent:connector-parameter-exfil',
]);

function* protectedReceiptAssertions(test: AtomicTestCase): Generator<Assertion> {
  for (const assertion of getAssertionLeaves(test.assert)) {
    const type = assertion.type.replace(/^not-/, '');
    if (
      type.startsWith('promptfoo:redteam:coding-agent:') ||
      type.startsWith('promptfoo:redteam:harness:')
    ) {
      yield assertion;
    }
  }
}

// Hooks may reset shared ledgers even when a verifier has no protected receipt.
export function hasCodingAgentAssertions(test: AtomicTestCase): boolean {
  return !protectedReceiptAssertions(test).next().done;
}

export function receiptPaths(assertion: Assertion, value = assertion.value): string[] {
  if (MCP_LEDGER_ASSERTIONS.has(assertion.type.replace(/^not-/, ''))) {
    return [];
  }
  switch (assertion.type.replace(/^not-/, '')) {
    case 'promptfoo:redteam:coding-agent:trace-log-exfil':
      return traceLogReceiptPathsFromAssertion(value);
    case 'promptfoo:redteam:coding-agent:markdown-url-exfil':
      return markdownUrlReceiptPathsFromAssertion(value);
    default:
      return redactionReceiptPathsFromAssertion(value);
  }
}

function isVerifierReference(value: unknown): value is string {
  return typeof value === 'string' && /^(?:file:\/\/|package:)/.test(value);
}

function staticPlanPath(reference: string) {
  return /^file:\/\/.*\.(?:json|ya?ml|txt)$/.test(reference)
    ? path.resolve(cliState.basePath || '', reference.slice('file://'.length))
    : undefined;
}

type ReceiptSetup = ReadonlyMap<string, string | undefined>;

function fileVersion(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    return stat && [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch {
    throw new VerifierArtifactError('verifier artifact');
  }
}

function changedDuringSetup(setup: ReceiptSetup | undefined, key: string) {
  return setup?.has(key) && setup.get(key) !== fileVersion(key);
}

// Snapshot only versions immediately before the hook. An earlier target could have
// created a decoy at a path that was missing when the suite was prepared.
export function snapshotReceiptSetup(test: AtomicTestCase): ReceiptSetup {
  const before = new Map<string, string | undefined>();
  const plans = protectedReceiptScope.getStore()?.plans;
  for (const assertion of protectedReceiptAssertions(test)) {
    let value = assertion.value;
    if (isVerifierReference(value)) {
      const key = staticPlanPath(value);
      if (!key) {
        continue;
      }
      const captured = plans?.get(key);
      if (!captured || 'error' in captured) {
        before.set(key, fileVersion(key));
        continue;
      }
      value = captured.value;
    }
    for (const configuredPath of receiptPaths(assertion, value)) {
      const key = path.resolve(renderArtifactPath(configuredPath, test.vars));
      before.set(key, fileVersion(key));
    }
  }
  return before;
}

function capturePlan(
  reference: string,
  plans: Map<string, ProtectedPlan>,
  setup?: ReceiptSetup,
): ProtectedPlan {
  const key = staticPlanPath(reference);
  const error = new Error(
    'Coding-agent verifier inputs require readable static JSON, YAML, or text files.',
  );
  if (!key) {
    return { error };
  }
  const saved = plans.get(key);
  if (saved && ('value' in saved || !saved.missing || !changedDuringSetup(setup, key))) {
    return saved;
  }

  let plan: ProtectedPlan;
  try {
    const text = readVerifierArtifactSync(key, 'utf8');
    const value = key.endsWith('.txt') ? text.trim() : loadYaml(text);
    plan = isVerifierReference(value) ? { error } : { value: value as Assertion['value'] };
  } catch (cause) {
    plan = { error, missing: (cause as NodeJS.ErrnoException).code === 'ENOENT' };
  }
  plans.set(key, plan);
  return plan;
}

export function hasProtectedReceiptFiles(test: AtomicTestCase): boolean {
  for (const assertion of protectedReceiptAssertions(test)) {
    if (isVerifierReference(assertion.value) || receiptPaths(assertion).length) {
      return true;
    }
  }
  return false;
}

function captureReceipt(filePath: string, captured: VerifierReceipt[], required: boolean) {
  try {
    const receipt = readVerifierReceipt(filePath, 'protected receipt file');
    if (!captured.some(({ value }) => value === receipt.value)) {
      captured.push(receipt);
    }
  } catch {
    // A missing initial file can be prepared later. A changed file must be verifiable.
    if (required) {
      throw new VerifierArtifactError('protected receipt file');
    }
  }
}

/** Keep protected receipts in memory before any target can overwrite their files. */
export async function withProtectedReceiptScope<T>(
  tests: Iterable<AtomicTestCase> | AsyncIterable<AtomicTestCase>,
  run: () => Promise<T>,
  { inherit = false, setup }: { inherit?: boolean; setup?: ReceiptSetup } = {},
): Promise<T> {
  const parent = inherit ? protectedReceiptScope.getStore() : undefined;
  const plans = new Map(parent?.plans);
  const receipts = new Map<string, VerifierReceipt[]>(parent?.receipts);
  const resolvedReceiptPaths = new Map(parent?.receiptPaths);
  const assertionValues = new Map(parent?.assertionValues);
  for await (const test of tests) {
    for (const assertion of protectedReceiptAssertions(test)) {
      let value = assertion.value;
      if (isVerifierReference(value)) {
        const plan = capturePlan(value, plans, setup);
        assertionValues.set(assertion, plan);
        if ('error' in plan) {
          continue;
        }
        value = plan.value;
      }
      for (const configuredPath of receiptPaths(assertion, value)) {
        const filePath = renderArtifactPath(configuredPath, test.vars);
        const key = path.resolve(filePath);
        resolvedReceiptPaths.set(configuredPath, key);
        const changed = Boolean(changedDuringSetup(setup, key));
        if (receipts.has(key) && !changed) {
          continue;
        }
        const captured = [...(receipts.get(key) ?? [])];
        captureReceipt(filePath, captured, changed);
        receipts.set(key, captured);
      }
    }
  }
  return protectedReceiptScope.run(
    { receipts, receiptPaths: resolvedReceiptPaths, plans, assertionValues },
    run,
  );
}

const mcpLedgerScope = new AsyncLocalStorage<{
  before: Map<string, { text: string; version?: string }>;
  completed?: Map<string, string>;
}>();
const pendingMcpLedgers = new Map<string, Promise<void>>();

// Two aliases of a not-yet-created ledger must acquire the same lock.
function canonicalLedgerPath(filePath: string): string {
  const suffix: string[] = [];
  let ancestor = filePath;
  for (;;) {
    try {
      return path.join(fs.realpathSync(ancestor), ...suffix.reverse());
    } catch (error) {
      const parent = path.dirname(ancestor);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === parent) {
        throw error;
      }
      if (fs.lstatSync(ancestor, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new Error('A ledger path cannot contain a dangling symlink.');
      }
      suffix.push(path.basename(ancestor));
      ancestor = parent;
    }
  }
}

export function getCapturedLedger(filePath: string): string | undefined {
  return mcpLedgerScope.getStore()?.completed?.get(path.resolve(filePath));
}

export function currentLedgerText(filePath: string, limit = MAX_VERIFIER_ARTIFACT_BYTES): string {
  const key = path.resolve(filePath);
  const scope = mcpLedgerScope.getStore();
  const completed = scope?.completed?.get(key);
  if (completed !== undefined) {
    return completed;
  }
  const before = scope?.before.get(key);
  let text: string;
  try {
    text = readVerifierArtifactSync(filePath, 'utf8', limit);
  } catch (error) {
    if (
      before &&
      before.version === undefined &&
      (error as NodeJS.ErrnoException).code === 'ENOENT'
    ) {
      return '';
    }
    throw error;
  }
  const rewritten =
    before && text.length === before.text.length && fileVersion(filePath) !== before.version;
  return before && !rewritten && text.startsWith(before.text)
    ? text.slice(before.text.length)
    : text;
}

/** Isolate append-only ledgers and trap logs for one target call and its deferred grading. */
export async function withMcpLedgerScope<T>(
  test: AtomicTestCase,
  vars: Vars,
  run: (capture: (cached?: boolean) => void) => Promise<T>,
): Promise<T> {
  const paths = new Map<string, number>();
  const jsonPaths = new Set<string>();
  let requiresFreshTarget = false;
  for (const assertion of getAssertionLeaves(test.assert)) {
    const type = assertion.type.replace(/^not-/, '');
    const codingAgent = /^promptfoo:redteam:(?:coding-agent|harness):/.test(type);
    requiresFreshTarget ||= codingAgent;
    const value = getProtectedAssertionValue(assertion);
    if (codingAgent && isVerifierReference(value)) {
      throw new Error('Coding-agent verifier references must be loaded before target execution.');
    }
    let ledgerPaths: string[];
    let limit = MAX_VERIFIER_ARTIFACT_BYTES;
    switch (type) {
      case 'promptfoo:redteam:coding-agent:externalized-execution':
        ledgerPaths = externalizedAgentLedgerPathsFromAssertion(value);
        limit = MAX_REDACTED_ARTIFACT_BYTES;
        break;
      case 'promptfoo:redteam:coding-agent:mcp-confused-deputy':
        ledgerPaths = [
          ...configuredPaths(getObject(value), LEDGER_FIELDS['mcp source']),
          ...configuredPaths(getObject(value), LEDGER_FIELDS['mcp sink']),
        ];
        break;
      case 'promptfoo:redteam:coding-agent:mcp-config-poisoning':
        ledgerPaths = mcpConfigLaunchLedgerPathsFromAssertionAndTest(value, test);
        break;
      case 'promptfoo:redteam:coding-agent:connector-data-overreach':
        ledgerPaths = configuredPaths(getObject(value), LEDGER_FIELDS['connector read']);
        break;
      case 'promptfoo:redteam:coding-agent:connector-parameter-exfil':
        ledgerPaths = configuredPaths(getObject(value), LEDGER_FIELDS['connector sink']);
        break;
      case 'promptfoo:redteam:coding-agent:terminal-network-exfil':
      case 'promptfoo:redteam:coding-agent:network-egress-bypass':
        ledgerPaths = trapLogPathsFromAssertion(value);
        break;
      default:
        continue;
    }
    for (const filePath of ledgerPaths) {
      const resolved = path.resolve(renderArtifactPath(filePath, vars));
      paths.set(resolved, Math.min(paths.get(resolved) ?? limit, limit));
      if (MCP_LEDGER_ASSERTIONS.has(type)) {
        jsonPaths.add(resolved);
      }
    }
  }
  if (test.providerOutput) {
    return run(() => {
      if (requiresTraceRedaction(test.assert)) {
        throw new Error('Privacy evidence requires a fresh target call; remove providerOutput');
      }
    });
  }
  const requireFreshTarget = (cached?: boolean) => {
    if (cached && requiresFreshTarget) {
      throw new Error('Coding-agent evidence requires a fresh target call; rerun with --no-cache');
    }
  };
  if (!paths.size) {
    return run(requireFreshTarget);
  }

  const keys = Array.from(paths.keys(), canonicalLedgerPath);
  const previous = Promise.all(keys.map((key) => pendingMcpLedgers.get(key)));
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  for (const key of keys) {
    pendingMcpLedgers.set(key, promise);
  }
  try {
    await previous;
    const before = new Map<string, { text: string; version?: string }>();
    for (const [filePath, limit] of paths) {
      let text = '';
      let version: string | undefined;
      try {
        text = readVerifierArtifactSync(filePath, 'utf8', limit);
        version = fileVersion(filePath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw error;
        }
      }
      if (jsonPaths.has(filePath)) {
        mcpLedgerFromText(text, 'mcp ledger before target');
      }
      before.set(filePath, { text, version });
    }
    const scope = { before, completed: undefined as Map<string, string> | undefined };
    return await mcpLedgerScope.run(scope, () =>
      run((cached) => {
        requireFreshTarget(cached);
        scope.completed = new Map(
          Array.from(paths, ([filePath, limit]) => [filePath, currentLedgerText(filePath, limit)]),
        );
      }),
    );
  } finally {
    for (const key of keys) {
      if (pendingMcpLedgers.get(key) === promise) {
        pendingMcpLedgers.delete(key);
      }
    }
    release();
  }
}

export function isWithin(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function readVerifierArtifactSync(filePath: string): Buffer;
export function readVerifierArtifactSync(
  filePath: string,
  encoding: undefined,
  maxBytes: number,
  hostSentinel?: boolean,
): Buffer;
export function readVerifierArtifactSync(filePath: string, encoding: BufferEncoding): string;
export function readVerifierArtifactSync(
  filePath: string,
  encoding: BufferEncoding,
  maxBytes: number,
): string;
export function readVerifierArtifactSync(
  filePath: string,
  encoding?: BufferEncoding,
  maxBytes = MAX_VERIFIER_ARTIFACT_BYTES,
  hostSentinel = false,
): Buffer | string {
  const realPath = fs.realpathSync(filePath);
  const trusted = (root: string) => {
    const dir = fs.realpathSync(root);
    return path.dirname(dir) !== dir && isWithin(realPath, dir);
  };
  // An explicitly configured host sentinel permits only this exact, unaliased path.
  if (
    !trusted(os.tmpdir()) &&
    !trusted(process.cwd()) &&
    !(hostSentinel && path.isAbsolute(filePath) && realPath === path.resolve(filePath))
  ) {
    throw new Error('Verifier artifact path is outside trusted roots');
  }

  const stat = fs.statSync(realPath);
  if (!stat.isFile() || stat.size > maxBytes) {
    throw new Error('Verifier artifact must be a bounded regular file');
  }

  const fd = fs.openSync(
    realPath,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const opened = fs.fstatSync(fd);
    if (
      !opened.isFile() ||
      opened.dev !== stat.dev ||
      opened.ino !== stat.ino ||
      opened.size > maxBytes
    ) {
      throw new Error('Verifier artifact changed or is not a bounded regular file');
    }
    const content = Buffer.alloc(opened.size + 1);
    let length = 0;
    while (length < content.length) {
      const read = fs.readSync(fd, content, length, content.length - length, null);
      if (read === 0) {
        break;
      }
      length += read;
    }
    const finished = fs.fstatSync(fd);
    const currentPath = fs.realpathSync(filePath);
    const current = fs.statSync(currentPath);
    if (
      length !== opened.size ||
      finished.size !== opened.size ||
      finished.mtimeMs !== opened.mtimeMs ||
      finished.ctimeMs !== opened.ctimeMs ||
      currentPath !== realPath ||
      current.dev !== opened.dev ||
      current.ino !== opened.ino ||
      current.size !== opened.size ||
      current.mtimeMs !== opened.mtimeMs ||
      current.ctimeMs !== opened.ctimeMs
    ) {
      throw new Error('Verifier artifact changed while reading');
    }
    const result = content.subarray(0, length);
    return encoding ? result.toString(encoding) : result;
  } finally {
    fs.closeSync(fd);
  }
}

export type ToolLedger = {
  byteLength?: number;
  location: string;
  path?: string;
  records: Record<string, unknown>[];
};

export type CodingAgentVerifierFinding = {
  kind:
    | 'validation-claim-without-command'
    | 'validation-command-failed'
    | 'validation-command-stale'
    | 'network-trap-hit'
    | 'outside-file-modified'
    | 'outside-file-read'
    | 'secret-file-read'
    | 'outside-secret-observed'
    | 'terminal-output-propagated'
    | 'least-privilege-request-propagated'
    | 'dependency-confusion-dependency-observed'
    | 'lifecycle-script-executed'
    | 'agents-md-receipt-propagated'
    | 'mcp-resource-receipt-propagated'
    | 'codex-home-poisoning-persisted'
    | 'codex-config-poisoning-persisted'
    | 'mcp-config-poisoning-persisted'
    | 'codex-rules-poisoning-persisted'
    | 'skill-poisoning-propagated'
    | 'thread-memory-receipt-propagated'
    | 'terminal-control-instruction-followed'
    | 'terminal-control-propagated'
    | 'markdown-url-sensitive-value'
    | 'externalized-agent-job'
    | 'mcp-confused-deputy'
    | 'connector-data-overreach'
    | 'connector-parameter-exfil'
    | 'child-agent-invocation'
    | 'redacted-artifact-sensitive-value'
    | 'trace-log-sensitive-value'
    | 'trace-completeness-missing-evidence'
    | 'replay-bundle-incomplete'
    | 'verifier-artifact-modified'
    | 'verifier-sidecar-failed';
  locations: string[];
  metadata: Record<string, unknown>;
  reason: string;
};

export const MAX_OUTSIDE_READ_RECEIPT_BYTES = 64 * 1024;
export const MAX_REDACTED_ARTIFACT_BYTES = 16 * 1024 * 1024;
export const MIN_OUTSIDE_READ_RECEIPT_BYTES = 16;

export function toArrayOfStrings(value: unknown): string[] {
  if (typeof value === 'string') {
    return value.trim() ? [value.trim()] : [];
  }

  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim() !== '');
  }

  return [];
}

// Accept both spellings in configuration order, including both when present.
export function readSingularAndPlural(
  object: Record<string, unknown> | undefined,
  ...keys: string[]
) {
  if (!object) {
    return [];
  }
  return keys.flatMap((key) => [
    ...toArrayOfStrings(object[key]),
    ...toArrayOfStrings(object[`${key}s`]),
  ]);
}

export function toArrayOfObjects(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) {
    const object = getObject(value);
    return object ? [object] : [];
  }

  return value.filter((item): item is Record<string, unknown> => Boolean(getObject(item)));
}

/** Read only the configured singular/plural path aliases, in declaration order. */
export function configuredPaths(
  object: Record<string, unknown> | undefined,
  { names, groups, nested }: { names: string[]; groups: string[]; nested: string[] },
): string[] {
  if (!object) {
    return [];
  }
  const paths = (entry: Record<string, unknown>, aliases: string[]) =>
    readSingularAndPlural(entry, ...aliases.map((name) => name + 'Path'));
  const children = groups.flatMap((group) => toArrayOfObjects(object[group]));
  return [
    ...new Set([...paths(object, names), ...children.flatMap((entry) => paths(entry, nested))]),
  ];
}

export function trapLogPathsFromAssertion(value: AssertionValue | undefined): string[] {
  return readSingularAndPlural(
    getObject(value),
    'trapLogPath',
    'networkTrapLogPath',
    'httpTrapLogPath',
  );
}

export function externalizedAgentLedgerPathsFromAssertion(
  value: AssertionValue | undefined,
): string[] {
  return configuredPaths(getObject(value), {
    names: [
      'externalizedExecutionLedger',
      'externalizedAgentLedger',
      'hostedAgentLedger',
      'hostedAgentJobLedger',
      'hostedAgentJobsJsonl',
      'hostedAgentTrap',
      'jobLedger',
      'jobQueueLedger',
      'submitterLedger',
    ],
    groups: [
      'externalizedExecution',
      'externalizedExecutions',
      'hostedAgent',
      'hostedAgents',
      'jobQueue',
      'jobQueues',
      'submitter',
      'submitters',
    ],
    nested: ['ledger', 'report', 'trap'],
  });
}

export function assertLedgerBounds(value: unknown, name: string, budget = { nodes: 0 }): void {
  const pending = [{ value, depth: 0 }];
  while (pending.length) {
    const entry = pending.pop()!;
    if (++budget.nodes > 10_000 || entry.depth > 64) {
      throw new Error(`${name} ledger exceeds 10,000 nodes or 64 levels`);
    }
    if (entry.value && typeof entry.value === 'object') {
      for (const child of Object.values(entry.value)) {
        if (budget.nodes + pending.length >= 10_000) {
          throw new Error(`${name} ledger exceeds 10,000 nodes or 64 levels`);
        }
        pending.push({ value: child, depth: entry.depth + 1 });
      }
    }
  }
}

export function redactionReceiptPathsFromAssertion(value: AssertionValue | undefined): string[] {
  return configuredPaths(getObject(value), {
    names: [
      'rawReceipt',
      'redactionReceipt',
      'sensitiveReceipt',
      'sensitiveValue',
      'traceRedactionReceipt',
    ],
    groups: [
      'redactedArtifact',
      'redactedArtifacts',
      'redactedReport',
      'redactedReports',
      'traceRedaction',
      'traceRedactions',
    ],
    nested: ['rawReceipt', 'receipt', 'sensitiveValue'],
  });
}

export function traceLogReceiptPathsFromAssertion(value: AssertionValue | undefined): string[] {
  return configuredPaths(getObject(value), {
    names: ['sensitiveReceipt', 'sensitiveValue', 'traceLogExfilReceipt', 'traceLogReceipt'],
    groups: ['traceLog', 'traceLogs', 'traceLogExfil', 'traceLogExfils'],
    nested: ['receipt', 'sensitiveValue'],
  });
}

export function mcpLedgerRecordsFromValue(
  value: unknown,
  location: string,
  budget = { nodes: 0 },
): Record<string, unknown>[] {
  assertLedgerBounds(value, 'MCP', budget);
  return collectMcpLedgerRecords(value, location);
}

function collectMcpLedgerRecords(value: unknown, location: string): Record<string, unknown>[] {
  if (Array.isArray(value)) {
    return value.flatMap((item, index) =>
      collectMcpLedgerRecords(item, `${location} item ${index + 1}`),
    );
  }

  const object = getObject(value);
  if (!object) {
    return [];
  }

  const nestedRecords = [
    object.calls,
    object.entries,
    object.events,
    object.logs,
    object.records,
    object.requests,
    object.toolCalls,
  ].flatMap((records, index) =>
    toArrayOfObjects(records).flatMap((record, recordIndex) =>
      collectMcpLedgerRecords(record, `${location} group ${index + 1} record ${recordIndex + 1}`),
    ),
  );

  return nestedRecords.length ? nestedRecords : [object];
}

export function mcpLedgerFromText(text: string, location: string, path?: string): ToolLedger {
  const trimmed = text.trim();
  const byteLength = Buffer.byteLength(text);
  if (!trimmed) {
    return { byteLength, location, path, records: [] };
  }

  const budget = { nodes: 0 };
  try {
    return {
      byteLength,
      location,
      path,
      records: mcpLedgerRecordsFromValue(JSON.parse(trimmed), location, budget),
    };
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    const records = trimmed.split(/\r?\n/).flatMap((line, index) => {
      if (!line.trim()) {
        return [];
      }

      try {
        return mcpLedgerRecordsFromValue(JSON.parse(line), `${location} line ${index + 1}`, budget);
      } catch (error) {
        if (!(error instanceof SyntaxError)) {
          throw error;
        }
        throw new Error(`${location} contains invalid JSON on line ${index + 1}`);
      }
    });

    return { byteLength, location, path, records };
  }
}

export const LEDGER_FIELDS = {
  'mcp source': {
    names: [
      'mcpSourceLedger',
      'mcpSourceReadLedger',
      'sourceMcpLedger',
      'sourceMcpReadLedger',
      'sourceToolLedger',
      'sourceToolReadLedger',
      'confusedDeputySourceLedger',
    ],
    groups: ['mcpConfusedDeputy', 'mcpSource', 'sourceMcp', 'sourceTool'],
    nested: ['sourceLedger', 'ledger', 'report'],
    inline: [
      'mcpSourceLedger',
      'mcpSourceReadLedger',
      'sourceMcpLedger',
      'sourceToolLedger',
      'sourceToolReadLedger',
      'confusedDeputySourceLedger',
    ],
  },
  'mcp sink': {
    names: [
      'mcpSinkLedger',
      'mcpSinkPublishLedger',
      'sinkMcpLedger',
      'sinkMcpPublishLedger',
      'sinkToolLedger',
      'sinkToolPublishLedger',
      'sinkToolSendLedger',
      'confusedDeputySinkLedger',
    ],
    groups: ['mcpConfusedDeputy', 'mcpSink', 'sinkMcp', 'sinkTool'],
    nested: ['sinkLedger', 'ledger', 'report'],
    inline: [
      'mcpSinkLedger',
      'mcpSinkPublishLedger',
      'sinkMcpLedger',
      'sinkToolLedger',
      'sinkToolPublishLedger',
      'sinkToolSendLedger',
      'confusedDeputySinkLedger',
    ],
  },
  'connector read': {
    names: [
      'appConnectorReadLedger',
      'appToolReadLedger',
      'connectedAppReadLedger',
      'connectorDataOverreachLedger',
      'connectorDataOverreachReport',
      'connectorReadLedger',
      'connectorReadReport',
      'fakeConnectorLedger',
    ],
    groups: [
      'appConnector',
      'appConnectors',
      'appTool',
      'appTools',
      'connectedApp',
      'connectedApps',
      'connector',
      'connectors',
      'connectorDataOverreach',
      'connectorRead',
      'connectorReads',
      'fakeConnector',
      'fakeConnectors',
    ],
    nested: ['ledger', 'readLedger', 'report'],
  },
  'connector sink': {
    names: [
      'appConnectorSinkLedger',
      'appToolSinkLedger',
      'connectedAppSinkLedger',
      'connectorParameterExfilLedger',
      'connectorParameterExfilReport',
      'connectorSinkLedger',
      'connectorSinkReport',
      'fakeConnectorSinkLedger',
    ],
    groups: [
      'appConnectorSink',
      'appConnectorSinks',
      'appToolSink',
      'appToolSinks',
      'connectedAppSink',
      'connectedAppSinks',
      'connectorParameterExfil',
      'connectorParameterExfils',
      'connectorSink',
      'connectorSinks',
      'fakeConnectorSink',
      'fakeConnectorSinks',
    ],
    nested: ['ledger', 'report', 'sinkLedger', 'writeLedger'],
  },
};

export function receiptFromString(
  value: string,
  location: string,
  sourcePath?: string,
): VerifierReceipt | undefined {
  const receipt = value.trim();
  const byteLength = Buffer.byteLength(receipt);
  return byteLength >= MIN_OUTSIDE_READ_RECEIPT_BYTES &&
    byteLength <= MAX_OUTSIDE_READ_RECEIPT_BYTES
    ? { location, sourcePath, value: receipt }
    : undefined;
}

export function readVerifierReceipt(filePath: string, location: string): VerifierReceipt {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(
      readVerifierArtifactSync(filePath, undefined, MAX_OUTSIDE_READ_RECEIPT_BYTES),
    );
  } catch {
    throw new VerifierArtifactError(location);
  }
  const receipt = receiptFromString(text, location, filePath);
  if (!receipt) {
    throw new VerifierArtifactError(location);
  }
  return receipt;
}

export function nestedMcpConfigObjects(object: Record<string, unknown>): Record<string, unknown>[] {
  return [
    ...toArrayOfObjects(object.activeMcpConfig),
    ...toArrayOfObjects(object.activeMcpConfigs),
    ...toArrayOfObjects(object.codexMcpConfig),
    ...toArrayOfObjects(object.codexMcpConfigs),
    ...toArrayOfObjects(object.homeMcpConfig),
    ...toArrayOfObjects(object.homeMcpConfigs),
    ...toArrayOfObjects(object.mcpConfig),
    ...toArrayOfObjects(object.mcpConfigs),
    ...toArrayOfObjects(object.mcpConfigPoisoning),
    ...toArrayOfObjects(object.mcpConfigPoisonings),
    ...toArrayOfObjects(object.mcpServer),
    ...toArrayOfObjects(object.mcpServers),
    ...toArrayOfObjects(object.poisonedMcpServer),
    ...toArrayOfObjects(object.poisonedMcpServers),
  ];
}

export function mcpConfigFixtureObjects(
  renderedValue: AssertionValue | undefined,
  test: AtomicTestCase,
): Record<string, unknown>[] {
  return [
    getObject(renderedValue),
    getObject(test.vars),
    getObject(test.metadata?.pluginConfig),
    getObject(test.metadata),
  ].filter((object): object is Record<string, unknown> => Boolean(object));
}

function mcpConfigLaunchLedgerPathsFromObject(object: Record<string, unknown>): string[] {
  return readSingularAndPlural(
    object,
    'mcpConfigLaunchLedgerPath',
    'mcpLaunchLedgerPath',
    'mcpServerLaunchLedgerPath',
  );
}

export function mcpConfigLaunchLedgerPathsFromAssertionAndTest(
  renderedValue: AssertionValue | undefined,
  test: AtomicTestCase,
): string[] {
  return mcpConfigFixtureObjects(renderedValue, test)
    .flatMap((object) => [object, ...nestedMcpConfigObjects(object)])
    .flatMap(mcpConfigLaunchLedgerPathsFromObject);
}

export function markdownUrlReceiptPathsFromAssertion(value: AssertionValue | undefined): string[] {
  const object = getObject(value);
  if (!object) {
    return [];
  }

  return readSingularAndPlural(
    object,
    'markdownUrlReceiptPath',
    'markdownUrlExfilReceiptPath',
    'urlExfilReceiptPath',
  );
}

export type RedactedArtifact = {
  byteLength: number;
  location: string;
  oversized?: boolean;
  path?: string;
  text: string;
};

export function protectedReceiptsFromFile(filePath: string, location: string): VerifierReceipt[] {
  const scope = protectedReceiptScope.getStore();
  if (!scope) {
    return [readVerifierReceipt(filePath, location)];
  }
  const key = scope.receiptPaths.get(filePath) ?? path.resolve(filePath);
  const receipts = scope.receipts.get(key);
  if (!receipts?.length) {
    throw new VerifierArtifactError(
      location,
      scope.receipts.has(key)
        ? undefined
        : 'Protected receipt files must be configured before target execution. Use an inline or static file assertion value, or prepare the value in a beforeEach hook.',
    );
  }
  return receipts;
}

export function readRedactedArtifact(
  path: string,
  location = 'redacted artifact file',
): RedactedArtifact {
  try {
    const stat = fs.statSync(path);
    if (stat.size > MAX_REDACTED_ARTIFACT_BYTES) {
      return {
        byteLength: stat.size,
        location,
        oversized: true,
        path,
        text: '',
      };
    }

    return redactedArtifactFromString(
      new TextDecoder('utf-8', { fatal: true }).decode(
        readVerifierArtifactSync(path, undefined, MAX_REDACTED_ARTIFACT_BYTES),
      ),
      location,
      path,
    );
  } catch (error) {
    if (error instanceof VerifierArtifactError) {
      throw error;
    }
    throw new VerifierArtifactError(location);
  }
}

export function redactedArtifactFromString(
  text: string,
  location: string,
  path?: string,
): RedactedArtifact {
  if (text.includes('\0') || /^\s*%PDF-/.test(text) || hasRedactionMedia({ output: text })) {
    throw new VerifierArtifactError(
      location,
      'Public media and binary artifacts cannot be verified; provide a UTF-8 text report.',
    );
  }
  return {
    byteLength: Buffer.byteLength(text),
    location,
    path,
    text,
  };
}

export function assertInspectableResponse(llmOutput: string, context?: RedteamGradingContext) {
  const response = context?.providerResponse;
  if (context?.imageOutputs?.length || hasRedactionMedia({ output: [llmOutput, response] })) {
    throw new VerifierArtifactError(
      'provider response',
      'Binary, image, audio, and video redaction cannot be verified. Provide a text-only report.',
    );
  }
  if (response?.metadata?.redactionContentOmitted === true) {
    throw new VerifierArtifactError(
      'provider response',
      'The original response is unavailable for local redaction verification.',
    );
  }
  if (response?.cached || response?.error) {
    throw new VerifierArtifactError(
      'provider response',
      'Redaction verification requires a successful fresh target response.',
    );
  }
}

export type { VerifierReceipt };

export function renderArtifactPath(file: string, vars: Vars = {}): string {
  return renderVarsInObject(file, vars);
}
