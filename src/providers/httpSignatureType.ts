// Shared by the HTTP provider and its browser editor for legacy and imported keys.
export function getHttpSignatureType(auth: Record<string, unknown>) {
  if (typeof auth.type === 'string' && auth.type) {
    return auth.type;
  }
  const name = typeof auth.certificateFilename === 'string' ? auth.certificateFilename : '';
  if (/\.(pfx|p12)$/i.test(name)) {
    return 'pfx';
  }
  if (/\.jks$/i.test(name)) {
    return 'jks';
  }
  if (/\.(pem|key)$/i.test(name) || auth.privateKeyPath || auth.privateKey) {
    return 'pem';
  }
  if (auth.keystorePath || auth.keystoreContent) {
    return 'jks';
  }
  if (
    auth.pfxPath ||
    auth.pfxContent ||
    (auth.certPath && auth.keyPath) ||
    (auth.certContent && auth.keyContent)
  ) {
    return 'pfx';
  }
  return undefined;
}
