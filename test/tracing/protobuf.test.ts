import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'path';

import protobuf from 'protobufjs';
import { expect, it, vi } from 'vitest';
import { bytesToHex, decodeExportTraceServiceRequest } from '../../src/tracing/protobuf';
import { encodeOTLPRequest } from './otlpRequestFixture';

it('pads short or absent IDs to the requested width', () => {
  expect(bytesToHex(new Uint8Array([10, 255]), 8)).toBe('00000aff');
  expect(bytesToHex(undefined, 8)).toBe('00000000');
  expect(bytesToHex(new Uint8Array(), 8)).toBe('00000000');
});

it('rejects a nested message whose declared length crosses its parent boundary', async () => {
  // resourceSpans has one byte of payload, but its nested scopeSpans
  // field declares an empty message after that boundary.
  const malformed = Uint8Array.from([0x0a, 0x01, 0x12, 0x00]);

  await expect(decodeExportTraceServiceRequest(malformed)).rejects.toThrow(/invalid protobuf/i);
});

it.each([
  { field: 'resourceSpans message', prefix: [0x0a] },
  { field: 'resource schema URL string', prefix: [0x0a, 0x06, 0x1a] },
  { field: 'span trace ID bytes', prefix: [0x0a, 0x0a, 0x12, 0x08, 0x12, 0x06, 0x0a] },
  { field: 'unknown length-delimited field', prefix: [0x7a] },
])('rejects an overflowing length prefix for $field', async ({ prefix }) => {
  // 2^32 must not wrap to a zero-byte field or message.
  const malformed = Uint8Array.from([...prefix, 0x80, 0x80, 0x80, 0x80, 0x10]);
  await expect(decodeExportTraceServiceRequest(malformed)).rejects.toThrow(/invalid protobuf/i);
  await expect(decodeExportTraceServiceRequest(Buffer.from(malformed))).rejects.toThrow(
    /invalid protobuf/i,
  );
});

it('shares first schema loads and retries after a missing type is repaired', async () => {
  vi.resetModules();
  const esm = await import('../../src/esm');
  const codec = await import('../../src/tracing/protobuf');
  const dir = await mkdtemp(path.join(tmpdir(), 'promptfoo-otlp-schema-'));
  const protoDir = path.join(dir, 'tracing/proto');
  const serviceDir = path.join(protoDir, 'opentelemetry/proto/collector/trace/v1');
  const originalProtoDir = path.join(esm.getDirectory(), 'tracing/proto');
  vi.spyOn(esm, 'getDirectory').mockReturnValue(dir);
  const load = vi.spyOn(protobuf.Root.prototype, 'load');
  try {
    await mkdir(serviceDir, { recursive: true });
    await writeFile(
      path.join(serviceDir, 'trace_service.proto'),
      'syntax="proto3"; message Other {}',
    );
    await Promise.all([
      expect(codec.decodeExportTraceServiceRequest(Buffer.alloc(0))).rejects.toThrow(
        'no such type',
      ),
      expect(codec.encodeExportTraceServiceRequest({})).rejects.toThrow('no such type'),
    ]);
    expect(load).toHaveBeenCalledTimes(1);

    await cp(originalProtoDir, protoDir, { recursive: true });
    const [decoded, encoded] = await Promise.all([
      codec.decodeExportTraceServiceRequest(Buffer.alloc(0)),
      codec.encodeExportTraceServiceRequest({}),
    ]);
    expect(decoded.resourceSpans).toEqual([]);
    expect(encoded).toHaveLength(0);
    await codec.decodeExportTraceServiceRequest(encoded);
    expect(load).toHaveBeenCalledTimes(2);
  } finally {
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(dir, { recursive: true, force: true });
  }
});

it('keeps protobuf timestamps and integer attributes as exact decimal strings', async () => {
  const span = {
    startTimeUnixNano: '1700000000000000001',
    attributes: [{ key: 'int.attr', value: { intValue: '123' } }],
    events: [{ name: 'check', timeUnixNano: '1700000000000999999' }],
  };
  const data = { resourceSpans: [{ scopeSpans: [{ spans: [span] }] }] };
  expect(await decodeExportTraceServiceRequest(encodeOTLPRequest(data))).toMatchObject(data);
});
