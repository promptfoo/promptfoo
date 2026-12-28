import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createCodexSecurityReplayHeader,
  readCodexSecurityReport,
} from '../../src/providers/openai/codex-security-report';
import { normalizeCodexSecurityResult } from '../../src/providers/openai/codex-security-result';

function scanPayload() {
  return {
    manifest: {
      documentType: 'codex-security.scan-manifest',
      schemaVersion: '1.0',
      scan: {
        id: 'recorded-scan',
        status: 'completed',
        target: { revision: 'recorded-revision' },
        scope: { includePaths: ['src'], excludePaths: [], limitations: [] },
      },
    },
    findings: {
      documentType: 'codex-security.findings',
      schemaVersion: '1.0',
      scanId: 'recorded-scan',
      findings: [{ findingId: 'recorded-finding', severity: { level: 'medium' } }],
    },
    coverage: {
      documentType: 'codex-security.coverage',
      schemaVersion: '1.0',
      scanId: 'recorded-scan',
      mode: 'scoped_path',
      completeness: 'partial',
    },
    turn: { model: 'recorded-model' },
    cost: { estimatedUsd: 0.01, inputTokens: 10, outputTokens: 5 },
    scanDir: '/recorded/scan',
    reportPath: '/recorded/scan/report.md',
    sarifPath: '/recorded/scan/findings.sarif',
  };
}

function replay() {
  const payload = scanPayload();
  const result = normalizeCodexSecurityResult(payload, {
    source: { kind: 'sdk' },
    operation: 'deep-security-scan',
    sdkVersion: 'recorded-sdk',
    warnings: ['Runtime warning absent from SDK serialization'],
    diagnostics: { phase: 'scan', warningAvailability: 'observed' },
  });
  return { ...createCodexSecurityReplayHeader(payload, result), payload };
}

describe('Codex Security replay evidence validation', () => {
  let directory: string;
  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'promptfoo-security-replay-'));
  });
  afterEach(async () => {
    await fs.rm(directory, { recursive: true, force: true });
  });
  async function load(value: unknown) {
    const file = path.join(directory, 'replay.json');
    await fs.writeFile(file, JSON.stringify(value));
    return readCodexSecurityReport(file);
  }

  it('binds canonical payload bytes and retains runtime-only normalized observations', async () => {
    const envelope = replay();
    const original = structuredClone(envelope);
    expect(envelope.payloadSha256).toBe(
      createHash('sha256').update(JSON.stringify(envelope.payload)).digest('hex'),
    );
    const imported = await load(envelope);
    expect(imported.raw).toEqual(envelope.payload);
    expect(imported.summary).toEqual({
      ...envelope.result,
      source: expect.objectContaining({ kind: 'saved-report', sha256: expect.any(String) }),
    });
    expect(envelope).toEqual(original);
  });

  it('preserves the caller’s pause reason before opening a report', async () => {
    const reason = new Error('Paused');
    await expect(readCodexSecurityReport('absent.json', AbortSignal.abort(reason))).rejects.toBe(
      reason,
    );
  });

  it('rejects changed payloads without printing their contents', async () => {
    const envelope = replay();
    envelope.payload.findings.findings[0].findingId = 'private-replacement';
    await expect(load(envelope)).rejects.toThrow('payload hash does not match');
  });

  it('retains SDK review exclusions separately from scope in raw and older replay files', async () => {
    const { coverage: _coverage, ...payload } = scanPayload();
    const review = { excludedPaths: ['src/generated'] };
    const scan = {
      ...payload,
      manifest: {
        ...payload.manifest,
        scan: { ...payload.manifest.scan, mode: 'scoped_path', review },
      },
      review,
    };
    const result = normalizeCodexSecurityResult(scan, { source: { kind: 'sdk' } });
    expect(result.review).toEqual(review);
    const { review: _review, ...oldResult } = result;
    const replay = { ...createCodexSecurityReplayHeader(scan, oldResult), payload: scan };

    for (const input of [scan, replay]) {
      await expect(load(input)).resolves.toMatchObject({
        summary: { review, scope: { excludePaths: [] }, coverage: { completeness: 'unknown' } },
      });
    }
    await expect(
      load({ ...replay, result: { ...oldResult, review: { excludedPaths: [] } } }),
    ).rejects.toThrow('disagrees with its SDK review exclusions');
  });

  it.each(['raw scan', 'replay envelope'] as const)(
    'rejects malformed scope lists instead of accepting narrower metadata in a %s',
    async (format) => {
      for (const paths of [
        ['src', 7],
        ['src', ''],
        ['src', '  '],
      ]) {
        const original = scanPayload();
        const result = normalizeCodexSecurityResult(original, { source: { kind: 'sdk' } });
        const payload = {
          ...original,
          manifest: {
            ...original.manifest,
            scan: { ...original.manifest.scan, scope: { includePaths: paths, excludePaths: [] } },
          },
        };
        const input =
          format === 'raw scan'
            ? payload
            : { ...createCodexSecurityReplayHeader(payload, result), payload };
        await expect(load(input)).rejects.toThrow('must contain a serialized ScanResult');
      }
    },
  );

  it.each(['raw scan', 'replay envelope'] as const)(
    'rejects duplicate finding IDs in a %s even when payload and metadata agree',
    async (format) => {
      const payload = scanPayload();
      payload.findings.findings.push({
        ...payload.findings.findings[0],
        severity: { level: 'high' },
      });
      const result = normalizeCodexSecurityResult(payload, { source: { kind: 'sdk' } });
      const input =
        format === 'raw scan'
          ? payload
          : { ...createCodexSecurityReplayHeader(payload, result), payload };

      await expect(load(input)).rejects.toThrow('contains duplicate finding IDs');
    },
  );

  it.each(['raw scan', 'replay envelope'] as const)(
    'preserves distinct finding IDs with otherwise identical evidence in a %s',
    async (format) => {
      const payload = scanPayload();
      payload.findings.findings.push({
        ...payload.findings.findings[0],
        findingId: 'another-recorded-finding',
      });
      const result = normalizeCodexSecurityResult(payload, { source: { kind: 'sdk' } });
      const input =
        format === 'raw scan'
          ? payload
          : { ...createCodexSecurityReplayHeader(payload, result), payload };

      const imported = await load(input);
      expect(imported.raw).toEqual(payload);
      expect(imported.summary.findings).toMatchObject({ total: 2, bySeverity: { medium: 2 } });
    },
  );

  it('rejects scan payloads labeled as validation even when the SDK omits the operation', async () => {
    const envelope = replay();
    envelope.result.operation = 'validation';
    await expect(load({ ...scanPayload(), operation: 'validation' })).rejects.toThrow(
      'metadata disagrees',
    );

    await expect(load(envelope)).rejects.toThrow('metadata disagrees');
  });

  it.each(['security-scan', 'deep-security-scan', 'security-diff-scan', null] as const)(
    'preserves compatible runtime scan operation %s when the SDK omits it',
    async (operation) => {
      const envelope = replay();
      envelope.result.operation = operation;

      const imported = await load(envelope);

      expect(imported.summary.operation).toBe(operation);
      expect(imported.raw).toEqual(envelope.payload);
    },
  );

  it.each([
    [
      'scan ID',
      (value: ReturnType<typeof replay>) => {
        value.result.scanId = 'different';
      },
    ],
    [
      'status',
      (value: ReturnType<typeof replay>) => {
        value.result.status = 'failed';
      },
    ],
    [
      'findings',
      (value: ReturnType<typeof replay>) => {
        value.result.findings!.total = 0;
      },
    ],
    [
      'severity',
      (value: ReturnType<typeof replay>) => {
        value.result.findings!.bySeverity.high = 1;
      },
    ],
    [
      'coverage',
      (value: ReturnType<typeof replay>) => {
        value.result.coverage.completeness = 'complete';
      },
    ],
    [
      'revision',
      (value: ReturnType<typeof replay>) => {
        value.result.target!.revision = 'different';
      },
    ],
    [
      'scope',
      (value: ReturnType<typeof replay>) => {
        value.result.scope!.includePaths = ['different'];
      },
    ],
    [
      'model',
      (value: ReturnType<typeof replay>) => {
        value.result.model = 'requested-model';
      },
    ],
    [
      'cost',
      (value: ReturnType<typeof replay>) => {
        value.result.cost!.baselineUsd = 0;
      },
    ],
    [
      'usage',
      (value: ReturnType<typeof replay>) => {
        value.result.usage!.total = 0;
      },
    ],
  ])(
    'rejects contradictory normalized %s even with a valid payload hash',
    async (_field, mutate) => {
      const envelope = replay();
      mutate(envelope);
      await expect(load(envelope)).rejects.toThrow('metadata disagrees');
    },
  );

  it('rejects mismatched document scan IDs even after the payload is rebound', async () => {
    const envelope = replay();
    envelope.payload.coverage.scanId = 'different';
    envelope.payloadSha256 = createCodexSecurityReplayHeader(
      envelope.payload,
      envelope.result,
    ).payloadSha256;
    await expect(load(envelope)).rejects.toThrow('mismatched scan IDs');
  });

  it.each(['changed', 'omitted'] as const)(
    'rejects %s intrinsic artifact paths even with a valid payload hash',
    async (change) => {
      const envelope = replay();
      const report = envelope.result.artifacts.find(({ kind }) => kind === 'reportPath')!;
      if (change === 'changed') {
        report.path = '/other/scan/report.md';
      } else {
        envelope.result.artifacts = envelope.result.artifacts.filter(
          ({ kind }) => kind !== 'reportPath',
        );
      }

      await expect(load(envelope)).rejects.toThrow('disagrees with its SDK artifact paths');
    },
  );

  it('rejects duplicate artifact kinds rather than accepting an ambiguous display path', async () => {
    const envelope = replay();
    envelope.result.artifacts.push({ kind: 'reportPath', path: '/other/scan/report.md' });

    await expect(load(envelope)).rejects.toThrow('duplicate artifact kinds');
  });

  it('accepts reordered artifacts and additional runtime-only kinds', async () => {
    const envelope = replay();
    envelope.result.artifacts.reverse();
    envelope.result.artifacts.push({ kind: 'manifestPath', path: '/recorded/scan/manifest.json' });

    const imported = await load(envelope);

    expect(imported.summary.artifacts).toEqual(envelope.result.artifacts);
    expect(imported.raw).toEqual(envelope.payload);
  });

  it('also rejects contradictory validation output directories', async () => {
    const payload = {
      disposition: 'deferred',
      report: 'Recorded validation decision',
      outputDir: '/recorded/validation',
    };
    const result = normalizeCodexSecurityResult(payload, {
      source: { kind: 'sdk' },
      operation: 'validation',
      status: 'completed',
    });
    result.artifacts[0].path = '/other/validation';

    await expect(
      load({ ...createCodexSecurityReplayHeader(payload, result), payload }),
    ).rejects.toThrow('disagrees with its SDK artifact paths');
  });

  it('rejects a replay that removes warnings explicitly reported by the SDK', async () => {
    const original = replay();
    const payload = { ...original.payload, warnings: ['Recorded SDK warning'] };
    const result = normalizeCodexSecurityResult(payload, { source: { kind: 'sdk' } });
    const envelope = { ...createCodexSecurityReplayHeader(payload, result), payload };
    envelope.result.warnings = [];
    await expect(load(envelope)).rejects.toThrow('omits recorded SDK warnings');
  });

  it('rejects a replay that downgrades explicit warning evidence to unavailable', async () => {
    const original = replay();
    const payload = { ...original.payload, warnings: [] };
    const result = normalizeCodexSecurityResult(payload, { source: { kind: 'sdk' } });
    const envelope = { ...createCodexSecurityReplayHeader(payload, result), payload };
    envelope.result.diagnostics!.warningAvailability = 'unknown';
    await expect(load(envelope)).rejects.toThrow('omits recorded warning availability');
  });

  it('rejects unsupported envelope versions', async () => {
    await expect(load({ ...replay(), schemaVersion: 2 })).rejects.toThrow(
      'invalid or unsupported replay',
    );
  });

  it('rejects explicit mocked evidence in either normalized metadata or rebound payload', async () => {
    const envelope = replay();
    envelope.result.source.mocked = true;
    await expect(load(envelope)).rejects.toThrow('mock result');
    const other = replay();
    const payload = { ...other.payload, mock: true };
    await expect(
      load({ ...createCodexSecurityReplayHeader(payload, other.result), payload }),
    ).rejects.toThrow('mock result');
  });

  it('preserves a failed outcome without inventing findings or historical duration', async () => {
    const result = normalizeCodexSecurityResult(undefined, {
      source: { kind: 'sdk' },
      operation: 'security-scan',
      status: 'failed',
      error: 'Publication failed',
      observedCost: { estimatedUsd: 0.1, inputTokens: 100, outputTokens: 50 },
      diagnostics: { phase: 'scan', warningAvailability: 'unknown' },
    });
    const imported = await load({
      ...createCodexSecurityReplayHeader(null, result),
      payload: null,
    });
    expect(imported.raw).toBeNull();
    expect(imported.summary).toMatchObject({
      status: 'failed',
      error: 'Publication failed',
      findings: null,
      elapsedMs: null,
      cost: { baselineUsd: 0.1 },
      usage: { total: 150 },
    });
  });

  it.each(['completed', 'unknown'] as const)(
    'rejects null payloads claiming %s',
    async (status) => {
      const result = normalizeCodexSecurityResult(undefined, { source: { kind: 'sdk' }, status });
      await expect(
        load({ ...createCodexSecurityReplayHeader(null, result), payload: null }),
      ).rejects.toThrow('must record a failed outcome');
    },
  );

  it('rejects missing canonical payloads that claim current findings', async () => {
    const result = replay().result;
    result.status = 'failed';
    result.error = 'Publication failed';
    await expect(
      load({ ...createCodexSecurityReplayHeader(null, result), payload: null }),
    ).rejects.toThrow('must record a failed outcome');
  });

  it.each(['raw validation', 'replay envelope'] as const)(
    'rejects blank report text in a %s',
    async (format) => {
      for (const report of ['', ' \t\r\n ']) {
        const payload = { disposition: 'reportable', report };
        const result = normalizeCodexSecurityResult(payload, {
          source: { kind: 'sdk' },
          operation: 'validation',
          status: 'completed',
        });
        const input =
          format === 'raw validation'
            ? payload
            : { ...createCodexSecurityReplayHeader(payload, result), payload };

        await expect(load(input)).rejects.toThrow('validation result with disposition and report');
      }
    },
  );

  it.each(['raw validation', 'replay envelope'] as const)(
    'preserves nonblank report text exactly in a %s',
    async (format) => {
      const payload = { disposition: 'deferred', report: ' \nRecorded validation decision.\t ' };
      const result = normalizeCodexSecurityResult(payload, {
        source: { kind: 'sdk' },
        operation: 'validation',
        status: 'completed',
      });
      const input =
        format === 'raw validation'
          ? payload
          : { ...createCodexSecurityReplayHeader(payload, result), payload };

      const imported = await load(input);

      expect(imported.raw).toEqual(payload);
      expect(imported.summary).toMatchObject({
        status: 'completed',
        operation: 'validation',
        validation: { disposition: 'deferred' },
      });
    },
  );

  it('preserves a failed validation replay without a report payload', async () => {
    const result = normalizeCodexSecurityResult(undefined, {
      source: { kind: 'sdk' },
      operation: 'validation',
      status: 'failed',
      error: 'Finding validation returned an invalid result.',
    });

    const imported = await load({
      ...createCodexSecurityReplayHeader(null, result),
      payload: null,
    });

    expect(imported.raw).toBeNull();
    expect(imported.summary).toMatchObject({
      operation: 'validation',
      status: 'failed',
      validation: null,
      error: result.error,
    });
  });

  it('preserves validation disposition and runtime warnings through replay', async () => {
    const payload = { disposition: 'deferred', report: 'Recorded validation decision' };
    const result = normalizeCodexSecurityResult(payload, {
      source: { kind: 'sdk' },
      operation: 'validation',
      status: 'completed',
      sdkVersion: 'recorded-sdk',
      warnings: ['Recorded warning'],
      diagnostics: { phase: 'validation', warningAvailability: 'observed' },
    });
    const imported = await load({ ...createCodexSecurityReplayHeader(payload, result), payload });
    expect(imported.summary).toMatchObject({
      operation: 'validation',
      validation: { disposition: 'deferred' },
      warnings: ['Recorded warning'],
    });
  });

  it('rejects validation payloads labeled as scan operations', async () => {
    const payload = { disposition: 'deferred', report: 'Recorded validation decision' };
    const result = normalizeCodexSecurityResult(payload, {
      source: { kind: 'sdk' },
      operation: 'security-scan',
      status: 'completed',
    });

    await expect(
      load({ ...createCodexSecurityReplayHeader(payload, result), payload }),
    ).rejects.toThrow('metadata disagrees');
  });
});
