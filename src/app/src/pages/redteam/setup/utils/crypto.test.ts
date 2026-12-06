import { generateKeyPairSync } from 'node:crypto';

import { describe, expect, it } from 'vitest';
import { convertStringKeyToPem, validatePrivateKey } from './crypto';

describe('private key inputs', () => {
  it('formats pasted PKCS#8 bytes as the PEM a server can read', async () => {
    const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'secp384r1' });
    const raw = privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64');
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString().trimEnd();
    const pasted = raw.slice(0, 5) + ' \n' + raw.slice(5);
    await expect(convertStringKeyToPem(pasted)).resolves.toBe(pem);
    await expect(validatePrivateKey(raw)).resolves.toBeUndefined();
  });

  it('preserves private key envelopes supported by the server, including curves outside WebCrypto', async () => {
    const ec = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey;
    const rsa = generateKeyPairSync('rsa', { modulusLength: 1024 }).privateKey;
    for (const pem of [
      ec.export({ type: 'pkcs8', format: 'pem' }),
      ec.export({ type: 'sec1', format: 'pem' }),
      rsa.export({ type: 'pkcs1', format: 'pem' }),
    ]) {
      await expect(convertStringKeyToPem('  ' + pem)).resolves.toBe(pem.toString().trim());
      await expect(validatePrivateKey(pem.toString())).resolves.toBeUndefined();
    }
  });

  it('rejects a blank pasted or uploaded key', async () => {
    await expect(convertStringKeyToPem(' \n')).rejects.toThrow('Private key cannot be empty');
    await expect(validatePrivateKey(' \n')).rejects.toThrow('Private key cannot be empty');
  });

  it('rejects base64 with valid characters but an impossible length', async () => {
    await expect(convertStringKeyToPem('AAAAA')).rejects.toThrow(
      /Invalid private key format.*not correctly encoded/,
    );
  });

  it('reports malformed base64 both before and after adding the PEM envelope', async () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nABC!\n-----END PRIVATE KEY-----';
    await expect(convertStringKeyToPem('ABC!')).rejects.toThrow(
      'Invalid base64 encoding in private key',
    );
    await expect(convertStringKeyToPem(pem)).rejects.toThrow(
      'Invalid base64 encoding in private key',
    );
    await expect(validatePrivateKey(pem)).rejects.toThrow('Invalid base64 encoding in private key');
  });
});
