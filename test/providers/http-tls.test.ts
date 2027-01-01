import { verify } from 'node:crypto';
import fs from 'node:fs/promises';
import { createServer, type ServerOptions } from 'node:https';
import path from 'node:path';
import { buffer } from 'node:stream/consumers';
import { gzipSync } from 'node:zlib';
import type { TLSSocket } from 'node:tls';

import { afterEach, expect, it, vi } from 'vitest';
import { VERSION } from '../../src/constants';
import { HttpProvider } from '../../src/providers/http';
import { clientCert, pfx } from '../fixtures/http-client-pfx.json';
import identity from '../fixtures/package-artifact/jks-test-identity.json';
import { createDeferred } from '../util/utils';
import { configDirectory, listen } from './http/receiver';

const { cert, key, password } = identity;
const credentials = { ca: cert, cert: clientCert, key };
const bytes = Buffer.from(pfx, 'base64');

async function endpoint(options: ServerOptions = {}) {
  const server = createServer(
    { cert, key, ca: cert, requestCert: true, ...options },
    async (req, res) => {
      const socket = req.socket as TLSSocket;
      const receipt = {
        client: socket.getPeerCertificate().subject.CN,
        path: req.url,
        servername: socket.servername,
        cipher: socket.getCipher().name,
        protocol: socket.getProtocol(),
        version: req.headers['x-promptfoo-version'],
        authorization: req.headers.authorization,
        body: (await buffer(req)).toString(),
      };
      res.setHeader('Content-Type', 'application/json');
      res.setHeader('Content-Encoding', 'gzip');
      res.end(gzipSync(JSON.stringify(receipt)));
    },
  );
  return listen(server, 'https');
}

async function send(url: string, config: Record<string, unknown>) {
  const provider = new HttpProvider(url, { config: { method: 'GET', maxRetries: 0, ...config } });
  const response = await provider.callApi('test');
  expect(response).toMatchObject({ output: { client: 'promptfoo-mtls-client', version: VERSION } });
  expect(response.output).not.toHaveProperty('authorization');
  return response;
}

afterEach(() => vi.restoreAllMocks());

it('reads all three TLS files concurrently before sending an authenticated request', async () => {
  const url = await endpoint();
  const dir = configDirectory({ 'ca.pem': cert, 'client.pem': clientCert, 'key.pem': key });
  const tls = {
    caPath: path.join(dir, 'ca.pem'),
    certPath: path.join(dir, 'client.pem'),
    keyPath: path.join(dir, 'key.pem'),
  };
  const gate = createDeferred<void>();
  const read = fs.readFile;
  const paths = new Set();
  vi.spyOn(fs, 'readFile').mockImplementation(async (file, options) => {
    paths.add(file);
    await gate.promise;
    return read(file, options);
  });
  const response = send(url, { tls });
  try {
    await vi.waitFor(() => expect(paths).toEqual(new Set(Object.values(tls))));
  } finally {
    gate.resolve();
    await response;
  }
});

it('decodes the response on the HTTP provider’s mutual TLS connection', async () => {
  const { output, metadata } = await send(await endpoint(), {
    tls: { ...credentials, caPath: 'missing-ca', certPath: 'missing-cert', keyPath: 'missing-key' },
    signatureAuth: { privateKey: key, signatureDataTemplate: 'signed bytes' },
    method: 'POST',
    body: { prompt: '{{prompt}}', signature: '{{signature}}' },
  });
  expect(metadata?.http?.headers).not.toHaveProperty('content-encoding');
  const { prompt, signature } = JSON.parse(output.body);
  expect(prompt).toBe('test');
  expect(
    verify('SHA256', Buffer.from('signed bytes'), cert, Buffer.from(signature, 'base64')),
  ).toBe(true);
});

it.each([
  ['file', undefined],
  ['inline base64', pfx],
  ['line-wrapped base64', pfx.replace(/.{1,76}/g, '$&\n')],
  ['unpadded base64', pfx.replace(/=+$/, '')],
  ['inline Buffer', bytes],
] as const)('authenticates using the %s PFX and its passphrase', async (_, value) => {
  const dir = configDirectory(value ? {} : { 'client.pfx': bytes });
  await send(await endpoint(), {
    tls: { ca: cert, pfx: value, pfxPath: path.join(dir, 'client.pfx'), passphrase: password },
  });
});

it('negotiates TLS controls for a raw request', async () => {
  const url = await endpoint();
  const tls = {
    cert: clientCert,
    key,
    rejectUnauthorized: false,
    servername: 'peer.example.com',
    ciphers: 'ECDHE-RSA-AES128-SHA256',
    minVersion: 'TLSv1.2',
    maxVersion: 'TLSv1.2',
  };
  const { output } = await send(url, {
    tls,
    request: 'GET /raw HTTP/1.1\nHost: ' + new URL(url).host,
  });
  expect(output).toMatchObject({
    path: '/raw',
    servername: 'peer.example.com',
    cipher: 'ECDHE-RSA-AES128-SHA256',
    protocol: 'TLSv1.2',
  });
});

it.each([
  [
    'a stray character in the inline PFX',
    { ca: cert, pfx: '!' + pfx, passphrase: password },
    undefined,
  ],
  ['an untrusted certificate', { cert: clientCert, key }, /self.signed/i],
  [
    'a version below the requested minimum',
    { ...credentials, minVersion: 'TLSv1.3' },
    /protocol version/i,
  ],
] as const)('rejects a TLS connection with %s', async (_label, tls, diagnostic) => {
  const url = await endpoint({ maxVersion: 'TLSv1.2' });
  const provider = new HttpProvider(url, { config: { method: 'GET', tls, maxRetries: 0 } });
  await expect(provider.callApi('test')).rejects.toThrow(diagnostic);
});

it('identifies the missing key before sending a certificate', () => {
  expect(
    () =>
      new HttpProvider('https://example.invalid', {
        config: { method: 'GET', tls: { certPath: 'client.pem' } },
      }),
  ).toThrow('Both certificate and key must be provided');
});

it('does not send a saved client identity in server-only mode', async () => {
  const url = await endpoint();
  await send(url, { tls: credentials });
  const tls = { ...credentials, certificateType: 'none' };
  const provider = new HttpProvider(url, { config: { method: 'GET', tls, maxRetries: 0 } });
  expect(provider.config.tls).toEqual({ ca: credentials.ca, rejectUnauthorized: true });
  await expect(provider.callApi('test')).rejects.toThrow();
});

it('ignores stale bundles when the saved editor selects PEM', async () => {
  await send(await endpoint(), {
    tls: { ...credentials, certificateType: 'pem', pfxPath: 'retired.pfx', jksPath: 'retired.jks' },
  });
});

it('ignores disabled TLS overrides including rejectUnauthorized', () => {
  const tls = { enabled: false, rejectUnauthorized: false, jksPath: 'retired.jks' };
  const provider = new HttpProvider('https://example.test', { config: { tls } });
  expect(provider.config.tls).toBeUndefined();
});

it.each(['jks', 'pkcs12', 'pfx', 'pem', 'unknown'])(
  'rejects a missing %s client identity before sending a request',
  (certificateType) => {
    const tls = { certificateType, ca: credentials.ca };
    expect(() => new HttpProvider('https://example.test', { config: { tls } })).toThrow(
      /selected TLS client certificate/,
    );
  },
);
