import crypto from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../../src/cliState';
import logger from '../../../src/logger';
import { runCommand } from '../../../src/util/runCommand';
import identity from '../../fixtures/package-artifact/jks-test-identity.json';
import { createTempDir, mockProcessEnv, removeTempDir } from '../../util/utils';
import { call, provider } from './setup';

const { toPem } = vi.hoisted(() => ({ toPem: vi.fn() }));
vi.mock('../../../src/util/runCommand', () => ({ runCommand: vi.fn() }));
vi.mock('jks-js', () => ({ toPem }));

function context(vars: Record<string, string>) {
  return { prompt: { raw: 'test', label: 'test' }, vars };
}

const keyContent = Buffer.from(identity.key).toString('base64');
const certContent = Buffer.from(identity.cert).toString('base64');
const conflictingUpload = { certificateContent: certContent, certificatePassword: 'wrong' };

const other = crypto.generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});

function keyDirectory() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

function signed(signatureAuth: Record<string, unknown>) {
  return provider({
    method: 'GET',
    headers: {
      'x-request': '{{prompt}}',
      'x-signature': '{{signature}}',
      'x-timestamp': '{{signatureTimestamp}}',
    },
    signatureAuth,
  });
}

function expectSigned(
  prompt: string,
  timestamp = 1000,
  { key = identity.cert, data = String(timestamp), algorithm = 'SHA256' } = {},
) {
  const headers = vi
    .mocked(fetch)
    .mock.calls.map(([, options]) => new Headers(options?.headers))
    .find((headers) => headers.get('x-request') === prompt);
  expect(headers?.get('x-timestamp')).toBe(String(timestamp));
  const signature = Buffer.from(headers!.get('x-signature')!, 'base64');
  expect(crypto.verify(algorithm, Buffer.from(data), key, signature)).toBe(true);
}

afterEach(() => {
  vi.resetAllMocks();
});

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(1000);
});

it('isolates concurrent signatures and reuses an in-flight or cached signature only for its own key', async () => {
  const client = signed({ ...conflictingUpload, privateKey: '{{key}}' });
  const firstKey = context({ key: identity.key });
  const first = call(client, 'first', firstKey);
  vi.mocked(Date.now).mockReturnValue(2000);
  const same = call(client, 'in flight', firstKey);
  const second = call(client, 'other', context({ key: other.privateKey }));
  await Promise.all([first, same, second]);
  await call(client, 'cached', firstKey);

  expectSigned('first', 1000);
  expectSigned('in flight', 1000);
  expectSigned('other', 2000, { key: other.publicKey });
  expectSigned('cached', 1000);
});

it('retries after replacing an unusable signing key in the provider base directory', async () => {
  const dir = keyDirectory();
  const keyPath = path.join(dir, 'client.pem');
  writeFileSync(keyPath, '-----BEGIN PRIVATE KEY-----\ninvalid\n-----END PRIVATE KEY-----');
  const client = signed({
    privateKeyPath: 'client.pem',
    signatureAlgorithm: 'SHA512',
    signatureDataTemplate: 'custom\\n{{signatureTimestamp}}',
  });
  await cliState.withBasePath(dir, async () => {
    await expect(call(client, 'first')).rejects.toMatchObject({
      message: expect.stringContaining('Failed to generate signature'),
      cause: { code: expect.stringMatching(/^ERR_OSSL_/) },
    });
    expect(fetch).not.toHaveBeenCalled();
    writeFileSync(keyPath, identity.key);
    await call(client, 'retry');
  });
  expectSigned('retry', 1000, { algorithm: 'SHA512', data: 'custom\n1000' });
});

it.each([
  [{ certificateFilename: 'client.pem', signatureValidityMs: 2000 }, 2800],
  [{ certificateFilename: 'client.key', signatureRefreshBufferMs: 0 }, 301000],
])('refreshes the uploaded key’s signature at the boundary for %j', async (input, boundary) => {
  const client = signed({ certificateContent: keyContent, ...input });
  await call(client, 'start');
  vi.mocked(Date.now).mockReturnValue(boundary - 1);
  await call(client, 'before');
  vi.mocked(Date.now).mockReturnValue(boundary);
  await call(client, 'boundary');
  expectSigned('before', 1000);
  expectSigned('boundary', boundary);
});

it.each(['signature', 'signatureTimestamp'])(
  'warns when replacing the caller’s %s',
  async (key) => {
    const warn = vi.spyOn(logger, 'warn');
    const client = signed({ privateKey: identity.key });
    await call(client, 'signed', context({ [key]: 'old' }));
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('`' + key + '` is already defined'));
    expectSigned('signed');
  },
);

const publicKey = crypto
  .createPublicKey(identity.key)
  .export({ type: 'spki', format: 'pem' })
  .toString();
const notPrivate = 'it is a public key, not a private key';

it.each([
  ['it is empty', ' \t\n '],
  ['it is a certificate, not a private key', identity.cert],
  [notPrivate, publicKey],
  ['it is truncated (no "-----END ... PRIVATE KEY-----" line)', identity.key.slice(0, 120)],
  ['it is not PEM-encoded (no "-----BEGIN ... PRIVATE KEY-----" header)', 'not a key'],
])('explains why the configured key cannot sign: %s', async (reason, privateKey) => {
  await expect(call(signed({ privateKey }))).rejects.toMatchObject({
    message:
      'Failed to generate signature: Private key from the configured privateKey cannot be used: ' +
      reason,
    cause: expect.any(Error),
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['pkcs1', 'pkcs8'] as const)('identifies a passphrase-protected %s key', async (type) => {
  const privateKey = crypto.createPrivateKey(identity.key).export({
    type,
    format: 'pem',
    cipher: 'aes-128-cbc',
    passphrase: 'secret',
  });
  await expect(call(signed({ privateKey }))).rejects.toThrow(
    'it is passphrase-protected; decrypt it first or supply an unencrypted key',
  );
});

it.each([
  ['it is empty', ''],
  [notPrivate, publicKey],
])('names the offending key file when %s', async (reason, content) => {
  const privateKeyPath = path.join(keyDirectory(), 'key.pem');
  writeFileSync(privateKeyPath, content);
  await expect(call(signed({ privateKeyPath }))).rejects.toThrow(
    'Private key from privateKeyPath ' + privateKeyPath + ' cannot be used: ' + reason,
  );
});

it.each([
  [{ type: 'pem' }, /PEM private key is required/],
  [{ type: 'jks', keystorePassword: 'password' }, /JKS keystore content or path is required/],
  [{ type: 'pfx', pfxPassword: 'password' }, /PFX type requires either pfxPath/],
  [
    { keystorePath: 'store.jks' },
    /JKS keystore password is required.*keystorePassword.*PROMPTFOO_JKS_PASSWORD/,
  ],
  [
    { pfxContent: '/wAB' },
    /PFX certificate password is required.*pfxPassword.*PROMPTFOO_PFX_PASSWORD/,
  ],
] as const)('identifies the missing credential for %j before dispatch', async (input, message) => {
  onTestFinished(
    mockProcessEnv({ PROMPTFOO_JKS_PASSWORD: undefined, PROMPTFOO_PFX_PASSWORD: undefined }),
  );
  await expect(call(signed(input))).rejects.toThrow(message);
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['client.pem', keyContent, { type: 'pem', certificatePassword: 'password' }],
  ['store.JkS', identity.keystore, { type: 'jks' }],
  ['bundle.p12', '/wAB', { type: 'pfx' }],
] as const)(
  'identifies upload %s in the provider config',
  (certificateFilename, certificateContent, metadata) => {
    const { config } = signed({
      certificateFilename,
      certificateContent,
      certificatePassword: 'password',
    });
    expect(config.signatureAuth).toMatchObject({ certificateFilename, ...metadata });
  },
);

it.each([
  [{ type: 'unknown', certificateFilename: 'key.pem' }, 'Unknown certificate type: unknown'],
  [{ certificateFilename: 'key.txt' }, 'Cannot determine certificate type from filename: key.txt'],
] as const)('rejects an unknown upload format for %j', (metadata, message) => {
  expect(() => signed({ ...metadata, certificateContent: keyContent })).toThrow(message);
});

it('rejects a null signing config', () => {
  expect(() => provider({ method: 'GET', signatureAuth: null })).toThrow(/signatureAuth/);
});

it.each([
  ['relative file with password from environment', { keystorePath: 'store.jks' }, 'env-password'],
  [
    'a JKS file with conflicting upload name and environment password',
    {
      type: 'jks',
      certificateFilename: 'bundle.pfx',
      keystorePath: 'store.jks',
      keystorePassword: 'configured',
    },
    'configured',
  ],
  [
    'stored credentials with a conflicting upload',
    {
      ...conflictingUpload,
      keystoreContent: identity.keystore,
      keystorePassword: 'configured',
    },
    'configured',
  ],
  [
    'uploaded store',
    {
      certificateFilename: 'store.JkS',
      certificateContent: identity.keystore,
      certificatePassword: 'uploaded',
    },
    'uploaded',
  ],
] as const)('signs with the named JKS key from %s', async (_, credentials, password) => {
  toPem.mockReturnValue({ other: { key: other.privateKey }, client: { key: identity.key } });
  const store = Buffer.from(identity.keystore, 'base64');
  const dir = keyDirectory();
  writeFileSync(path.join(dir, 'store.jks'), store);
  onTestFinished(mockProcessEnv({ PROMPTFOO_JKS_PASSWORD: 'env-password' }));
  const client = signed({ ...credentials, keyAlias: 'client' });
  await cliState.withBasePath(dir, () => call(client, 'jks'));
  expect(toPem).toHaveBeenCalledWith(store, password);
  expectSigned('jks');
});

it.each([
  [
    'uploaded PFX and password',
    {
      certificateFilename: 'bundle.PFX',
      certificateContent: '/wAB',
      certificatePassword: 'uploaded',
    },
    'uploaded',
  ],
  [
    'uploaded P12 with password from environment',
    {
      certificateFilename: 'bundle.p12',
      certificateContent: '/wAB',
    },
    'env-password',
  ],
  [
    'specific bundle and password over upload',
    {
      ...conflictingUpload,
      pfxContent: '/wAB',
      pfxPassword: 'configured',
    },
    'configured',
  ],
] as const)('signs with the key extracted from %s', async (_, credentials, password) => {
  let bundle: Buffer | undefined;
  vi.mocked(runCommand).mockImplementation(async (_binary, args) => {
    bundle = readFileSync(args[2]);
    return { stdout: identity.key, stderr: '' };
  });
  onTestFinished(mockProcessEnv({ PROMPTFOO_PFX_PASSWORD: 'env-password' }));
  await call(signed(credentials), 'pfx');
  expect(bundle).toEqual(Buffer.from([0xff, 0, 1]));
  expect(vi.mocked(runCommand).mock.calls[0][2]?.input).toBe(password + '\n');
  expectSigned('pfx');
});

it.each([
  [undefined, path.resolve('missing.p12')],
  [path.resolve('config'), path.resolve('config/missing.p12')],
] as const)('resolves a missing relative PFX bundle with base path %s', async (dir, pfxPath) => {
  const client = signed({ pfxPath: 'missing.p12', pfxPassword: 'password' });
  await expect(cliState.withBasePath(dir, () => call(client))).rejects.toThrow(
    'PFX file not found: ' + pfxPath,
  );
  expect(runCommand).not.toHaveBeenCalled();
});

it('identifies a missing separate key file and signs after it is supplied', async () => {
  const dir = keyDirectory();
  const certPath = path.join(dir, 'client.crt');
  const keyPath = path.join(dir, 'client.key');
  writeFileSync(certPath, identity.cert);
  const client = signed({ certPath, keyPath });
  await expect(call(client, 'test')).rejects.toThrow('Key file not found: ' + keyPath);
  writeFileSync(keyPath, identity.key);
  await call(client, 'pair');
  expectSigned('pair');
});

it('signs with the stored key from a separate certificate and key pair', async () => {
  await call(signed({ type: 'pfx', certContent, keyContent }), 'stored');
  expectSigned('stored');
});

it('names the stored key field when it contains a public key', async () => {
  const storedPublicKey = Buffer.from(publicKey).toString('base64');
  const client = signed({ type: 'pfx', certContent, keyContent: storedPublicKey });
  await expect(call(client, 'test')).rejects.toThrow(
    'Private key from keyContent cannot be used: ' + notPrivate,
  );
});

it.each([{ jksContent: identity.keystore, keyAlias: 'client' }, { jksPath: 'store.jks' }])(
  'loads a mutual TLS identity, skipping certificate-only aliases by default',
  async (source) => {
    const dir = keyDirectory();
    const data = Buffer.from(identity.keystore, 'base64');
    writeFileSync(path.join(dir, 'store.jks'), data);
    toPem.mockReturnValue({ other: {}, client: { cert: identity.cert, key: identity.key } });
    const tls = { ...source, passphrase: 'password', pfxPath: 'retired.pfx' };
    const client = provider({ method: 'GET', tls }, 'https://example.com');
    await cliState.withBasePath(dir, () => call(client));
    expect(toPem).toHaveBeenCalledWith(data, 'password');
    expect(fetch).toHaveBeenCalledOnce();
  },
);

it('ignores a previous JKS upload on a saved server-only target', async () => {
  const tls = { certificateType: 'none', jksContent: identity.keystore };
  await call(provider({ method: 'GET', tls }, 'https://example.com'));
  expect(fetch).toHaveBeenCalledOnce();
  expect(toPem).not.toHaveBeenCalled();
});

it('does not load signing credentials when signature auth is disabled', async () => {
  const client = signed({ enabled: false, type: 'jks', keystorePath: 'retired.jks' });
  expect(client.config.signatureAuth).toBeUndefined();
  await call(client);
  expect(fetch).toHaveBeenCalledOnce();
});
