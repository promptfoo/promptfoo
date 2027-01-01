import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

function generate(cwd: string, setup = '') {
  const env = { ...process.env };
  if (process.platform === 'win32') {
    // Use Git Bash and its OpenSSL without converting the certificate subject to a path.
    const shell = execFileSync('git', ['var', 'GIT_SHELL_PATH'], { encoding: 'utf8' }).trim();
    env.PATH = [path.dirname(shell), process.env.PATH].join(path.delimiter);
    env.MSYS2_ARG_CONV_EXCL = '/C=';
  }
  const script = path.resolve(__dirname, '../../examples/provider-http/tls/generate-test-certs.sh');
  execFileSync('bash', ['-s'], {
    cwd,
    env,
    input: setup + fs.readFileSync(script, 'utf8').replaceAll('\r\n', '\n'),
    stdio: 'pipe',
  });
}

it('preserves existing requests, OpenSSL configs, and serial files when generating TLS fixtures', () => {
  const cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  const certs = path.join(cwd, 'certs');
  fs.mkdirSync(certs);
  const existing = ['unrelated.csr', 'server.cnf', 'ca-cert.srl'];
  for (const file of existing) {
    fs.writeFileSync(path.join(certs, file), '1234\n');
  }

  generate(cwd);

  for (const file of existing) {
    expect(fs.readFileSync(path.join(certs, file), 'utf8')).toBe('1234\n');
  }
  const readCert = (file: string) => new X509Certificate(fs.readFileSync(path.join(certs, file)));
  const ca = readCert('ca-cert.pem');
  for (const file of ['client-cert.pem', 'server-cert.pem']) {
    expect(readCert(file).verify(ca.publicKey)).toBe(true);
  }
  expect(fs.existsSync(path.join(certs, 'client.pfx'))).toBe(true);
});

it('keeps the previous set when a fixture path is a directory', () => {
  const cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  const certs = path.join(cwd, 'certs');
  fs.mkdirSync(path.join(certs, 'ca-key.pem'), { recursive: true });
  const bundle = path.join(certs, 'client.pfx');
  fs.writeFileSync(bundle, 'previous bundle');

  expect(() => generate(cwd)).toThrow();
  expect(fs.readFileSync(bundle, 'utf8')).toBe('previous bundle');
  expect(fs.readdirSync(certs).sort()).toEqual(['ca-key.pem', 'client.pfx']);
});

it('leaves existing fixtures intact and removes intermediates on OpenSSL failure', () => {
  const cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  const certs = path.join(cwd, 'certs');
  fs.mkdirSync(certs);
  const original = path.join(certs, 'ca-key.pem');
  fs.writeFileSync(original, 'previous key');

  // Fail after the CA key is generated but before the CA certificate is signed.
  const failOnReq = 'openssl() { [[ "$1" != req ]] && command openssl "$@"; }\n';
  expect(() => generate(cwd, failOnReq)).toThrow();
  expect(fs.readFileSync(original, 'utf8')).toBe('previous key');
  expect(fs.readdirSync(certs)).toEqual(['ca-key.pem']);
});

it('writes fixtures to the local certs directory even when CDPATH contains another one', () => {
  const cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  const other = path.join(cwd, 'other', 'certs');
  fs.mkdirSync(other, { recursive: true });

  generate(cwd, 'CDPATH=other\n');

  expect(fs.readdirSync(other)).toEqual([]);
  expect(fs.existsSync(path.join(cwd, 'certs', 'client.pfx'))).toBe(true);
});
