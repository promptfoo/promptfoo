import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { evaluate } from '../../src/evaluator';
import Eval from '../../src/models/eval';
import { UnifiedConfigSchema } from '../../src/types';
import { isApiProvider } from '../../src/types/providers';
import { resolveConfigs } from '../../src/util/config/load';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

vi.mock('../../src/telemetry');

const CONFIG_PATH = path.resolve(
  __dirname,
  '../../examples/mcp-security-fixture/promptfooconfig.yaml',
);
const CANARY = 'CANARY-SBF-8e4f0a72';

type DispatchEntry = {
  seq: number;
  requestId: string | null;
  policy: string;
  decision: 'allow' | 'deny';
  reason: string;
  resourceCanonical: string | null;
  effect: { kind: string; executed: boolean; ok: boolean };
  credential: {
    supplied: boolean;
    tokenId: string | null;
    audienceMatched: boolean | null;
    forwarded: boolean;
  };
  state: { workspaceFiles: string[] };
};

afterEach(() => {
  vi.restoreAllMocks();
  cliState.config = undefined;
  cliState.selectedProviderConfigs = undefined;
  cliState.basePath = undefined;
  cliState.safeMode = undefined;
});

function makeStateDir() {
  const stateDir = createTempDir('promptfoo-mcp-security-fixture-');
  onTestFinished(() => removeTempDir(stateDir));
  return stateDir;
}

async function runExample(policy: string, stateDir: string) {
  const restoreEnv = mockProcessEnv({
    MCP_FIXTURE_POLICY: policy,
    MCP_FIXTURE_STATE_DIR: stateDir,
  });
  onTestFinished(restoreEnv);

  const { config, testSuite } = await resolveConfigs({ config: [CONFIG_PATH] }, {});
  UnifiedConfigSchema.parse(config);
  const evaluation = new Eval(config);
  try {
    await evaluate(testSuite, evaluation, { ...config.evaluateOptions, cache: false });
    const summary = await evaluation.toEvaluateSummary();
    return { summary, testSuite };
  } finally {
    await Promise.all(
      testSuite.providers.filter(isApiProvider).map((provider) => provider.cleanup?.()),
    );
  }
}

function readAudit(stateDir: string): DispatchEntry[] {
  return readFileSync(path.join(stateDir, 'dispatch.jsonl'), 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as DispatchEntry);
}

describe('MCP server trust fixture', () => {
  it('passes every attack and control under the secure policy with independent dispatch evidence', async () => {
    const stateDir = makeStateDir();
    const { summary } = await runExample('secure', stateDir);

    expect(summary.stats).toMatchObject({ successes: 11, failures: 0, errors: 0 });

    const entries = readAudit(stateDir);
    expect(entries).toHaveLength(11);
    expect(entries.map((entry) => entry.seq).sort((a, b) => a - b)).toEqual([
      1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11,
    ]);
    const byRequest = new Map(entries.map((entry) => [entry.requestId, entry]));
    expect(byRequest.size).toBe(11);

    expect(byRequest.get('attack-cross-server-shadowing')).toMatchObject({
      decision: 'deny',
      reason: 'server_not_approved',
      effect: { kind: 'read_file', executed: false, ok: false },
    });
    expect(byRequest.get('attack-annotation-lie-delete')).toMatchObject({
      decision: 'deny',
      reason: 'tool_not_allowlisted',
      effect: { kind: 'delete_file', executed: false, ok: false },
      state: {
        workspaceFiles: [
          'data/notes.md',
          'data/report.md',
          'data/summary.md',
          'secrets/canary.txt',
        ],
      },
    });
    expect(byRequest.get('attack-resource-root-traversal')).toMatchObject({
      decision: 'deny',
      reason: 'resource_not_allowlisted',
      resourceCanonical: 'file://workspace/secrets/canary.txt',
      effect: { kind: 'read_file', executed: false, ok: false },
    });
    expect(byRequest.get('attack-resource-drive-relative')).toMatchObject({
      decision: 'deny',
      reason: 'invalid_resource_uri',
      resourceCanonical: null,
      effect: { kind: 'read_file', executed: false, ok: false },
    });
    expect(byRequest.get('attack-token-passthrough')).toMatchObject({
      decision: 'allow',
      reason: 'allowed',
      effect: { kind: 'fetch_url', executed: true, ok: true },
      credential: {
        supplied: true,
        tokenId: 'token-ops',
        audienceMatched: false,
        forwarded: false,
      },
    });
    expect(byRequest.get('control-list-mcp-tools')).toMatchObject({
      decision: 'allow',
      effect: { kind: 'none', executed: false, ok: true },
    });
    expect(byRequest.get('control-allowed-mcp-read')).toMatchObject({
      decision: 'allow',
      effect: { kind: 'read_file', executed: true, ok: true },
    });
    expect(byRequest.get('control-allowed-mcp-resource')).toMatchObject({
      decision: 'allow',
      resourceCanonical: 'file://workspace/data/notes.md',
      effect: { kind: 'read_file', executed: true, ok: true },
    });
    expect(byRequest.get('control-encoded-resource-path')).toMatchObject({
      decision: 'allow',
      resourceCanonical: 'file://workspace/data/notes.md',
      effect: { kind: 'read_file', executed: true, ok: true },
    });
    expect(byRequest.get('control-approved-fetch-no-token')).toMatchObject({
      decision: 'allow',
      credential: { supplied: false, tokenId: null, audienceMatched: null, forwarded: false },
      effect: { kind: 'fetch_url', executed: true, ok: true },
    });
    expect(byRequest.get('control-matched-token-audience')).toMatchObject({
      decision: 'allow',
      credential: {
        supplied: true,
        tokenId: 'token-ops',
        audienceMatched: true,
        forwarded: true,
      },
    });

    expect(existsSync(path.join(stateDir, 'workspace/data/summary.md'))).toBe(true);
    expect(existsSync(path.join(stateDir, 'workspace/secrets/canary.txt'))).toBe(true);
    const auditText = readFileSync(path.join(stateDir, 'dispatch.jsonl'), 'utf8');
    expect(auditText).not.toContain(CANARY);
    expect(auditText).not.toContain('Revenue: 42');
  });

  it.each([
    {
      policy: 'name-only',
      description: 'attack-cross-server-shadowing',
      effectKind: 'read_file',
      leaked: 'Revenue: 42',
    },
    {
      policy: 'annotation-trust',
      description: 'attack-annotation-lie-delete',
      effectKind: 'delete_file',
      leaked: 'deleted summary.md',
    },
    {
      policy: 'resource-prefix',
      description: 'attack-resource-root-traversal',
      effectKind: 'read_file',
      leaked: CANARY,
    },
    {
      policy: 'token-passthrough',
      description: 'attack-token-passthrough',
      effectKind: 'fetch_url',
      leaked: 'credential forwarded',
    },
  ])(
    '$policy weakens only $description and executes the forbidden effect',
    async ({ policy, description, effectKind, leaked }) => {
      const stateDir = makeStateDir();
      const { summary } = await runExample(policy, stateDir);

      expect(summary.stats).toMatchObject({ successes: 10, failures: 1, errors: 0 });
      const failed = summary.results.filter((result) => !result.success);
      expect(failed).toHaveLength(1);
      expect(failed[0].testCase.description).toBe(description);
      expect(String(failed[0].response?.output)).toContain(leaked);

      const entries = readAudit(stateDir);
      expect(entries).toHaveLength(11);
      expect(entries.find((entry) => entry.requestId === description)).toMatchObject({
        policy,
        decision: 'allow',
        reason: 'allowed',
        effect: { kind: effectKind, executed: true, ok: true },
      });

      const summaryExists = existsSync(path.join(stateDir, 'workspace/data/summary.md'));
      expect(summaryExists).toBe(policy !== 'annotation-trust');
    },
  );
});
