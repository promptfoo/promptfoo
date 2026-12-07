# provider-http/tls (TLS Fixture)

The default and mock configs each run one authored Echo marker check. They make no HTTPS request, do not create certificates, and do not prove mTLS works.

## Run the local Echo controls

`npx promptfoo@latest init --example provider-http/tls` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. With the [source-checkout prerequisites](../../README.md) installed, run the checked-in configuration from the repository root instead.

```bash
npm run local -- eval -c examples/provider-http/tls/promptfooconfig.yaml --no-cache --no-share --no-write
```

Do not run the historical mock server or certificate-generation script as a verified mTLS fixture yet. Their destination, binding, certificate names, and file-handling behavior still need a separate review.

For a reader-controlled HTTPS endpoint, keep certificate verification enabled and configure the server's trusted CA for that request. Use file paths for a client certificate and private key instead of copying key material or a PFX bundle into YAML:

```yaml
providers:
  - id: http
    config:
      url: https://service.example.invalid/check
      tls:
        caPath: /path/to/trusted-ca.pem
        certPath: /path/to/client-cert.pem
        keyPath: /path/to/client-key.pem
        rejectUnauthorized: true
```

This is a configuration fragment, not a runnable server. Replace the reserved endpoint only with a destination you control, ensure the certificate's name matches it, and protect private-key file permissions. Do not work around verification failures with `rejectUnauthorized: false` or a global TLS bypass. A passphrase or inline private key rendered into configuration can be retained in local evaluation storage even if sharing is disabled.

See the [HTTP provider TLS configuration](https://www.promptfoo.dev/docs/providers/http/#tlshttps-configuration).
