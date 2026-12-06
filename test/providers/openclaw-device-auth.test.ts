import fs from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  buildOpenClawDeviceAuthPayloadV3,
  clearOpenClawDeviceAuthToken,
  loadOpenClawDeviceAuthToken,
  loadOrCreateOpenClawDeviceIdentity,
  storeOpenClawDeviceAuthToken,
} from '../../src/providers/openclaw/device-auth';
import { createTempDir, removeTempDir } from '../util/utils';

let directory: string;
let filePath: string;

beforeEach(() => {
  directory = createTempDir();
  filePath = path.join(directory, 'device.json');
});
afterEach(() => removeTempDir(directory));

describe('OpenClaw device auth', () => {
  it('normalizes platform and family in the upstream v3 signature payload', () => {
    expect(
      buildOpenClawDeviceAuthPayloadV3({
        deviceId: 'device-id',
        clientId: 'gateway-client',
        clientMode: 'cli',
        role: 'operator',
        scopes: ['operator.read', 'operator.write'],
        signedAtMs: 123,
        token: 'token',
        nonce: 'nonce',
        platform: 'Darwin',
        deviceFamily: 'PromptFoo',
      }),
    ).toBe(
      'v3|device-id|gateway-client|cli|operator|operator.read,operator.write|123|token|nonce|darwin|promptfoo',
    );
  });

  it.each(['not json', '{"deviceId":"bad","publicKeyPem":"x","privateKeyPem":"y"}'])(
    'regenerates and persists an identity after reading %s',
    (raw) => {
      fs.writeFileSync(filePath, raw);
      const identity = loadOrCreateOpenClawDeviceIdentity(filePath);
      expect(identity.deviceId).toMatch(/^[0-9a-f]{64}$/);
      expect(identity.publicKeyPem).toContain('BEGIN PUBLIC KEY');
      expect(identity.privateKeyPem).toContain('BEGIN PRIVATE KEY');
      expect(loadOrCreateOpenClawDeviceIdentity(filePath)).toEqual(identity);
    },
  );

  it('preserves tokens for other roles and normalizes their granted scopes', () => {
    const operator = { deviceId: 'device-1', role: 'operator', filePath };
    const admin = { ...operator, role: 'admin' };
    storeOpenClawDeviceAuthToken({ ...operator, token: 'op-token', scopes: ['operator.write'] });
    storeOpenClawDeviceAuthToken({ ...admin, token: 'admin-token', scopes: ['operator.admin'] });
    expect(loadOpenClawDeviceAuthToken(operator)).toEqual({
      token: 'op-token',
      role: 'operator',
      scopes: ['operator.read', 'operator.write'],
      updatedAtMs: expect.any(Number),
    });
    clearOpenClawDeviceAuthToken(operator);
    expect(loadOpenClawDeviceAuthToken(operator)).toBeUndefined();
    expect(loadOpenClawDeviceAuthToken(admin)).toMatchObject({
      token: 'admin-token',
      scopes: ['operator.admin', 'operator.read', 'operator.write'],
    });
  });

  it('keeps the stored credential inaccessible to a different device', () => {
    const first = { deviceId: 'device-1', role: 'operator', filePath };
    const second = { ...first, deviceId: 'device-2' };
    clearOpenClawDeviceAuthToken(first);
    expect(fs.existsSync(filePath)).toBe(false);
    storeOpenClawDeviceAuthToken({ ...first, token: 'first' });
    expect(loadOpenClawDeviceAuthToken(second)).toBeUndefined();
    clearOpenClawDeviceAuthToken(second);
    expect(loadOpenClawDeviceAuthToken(first)?.token).toBe('first');
  });
});
