import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../util/utils';

it('preserves existing requests, OpenSSL configs, and serial files when generating TLS fixtures', () => {
  const cwd = createTempDir();
  onTestFinished(() => removeTempDir(cwd));
  const certs = path.join(cwd, 'certs');
  fs.mkdirSync(certs);
  const existing = ['unrelated.csr', 'server.cnf', 'ca-cert.srl'];
  for (const file of existing) {
    fs.writeFileSync(path.join(certs, file), '1234\n');
  }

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
    input: fs.readFileSync(script, 'utf8').replaceAll('\r\n', '\n'),
    stdio: 'pipe',
  });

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
