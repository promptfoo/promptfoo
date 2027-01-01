# provider-http/auth-signature-pfx (HTTPS with signed requests)

This local example uses a test certificate to authenticate an HTTPS server and
verify request signatures. The client can sign with a PFX (PKCS#12) archive or
a separate PEM key. You need [a supported version of Node.js](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support)
and the OpenSSL command-line tool.

```bash
npx promptfoo@latest init --example provider-http/auth-signature-pfx
cd provider-http/auth-signature-pfx
npm install
```

## Create a local test identity

Generate a key and a short-lived certificate valid for `localhost`. Keep
`certificate.crt` for both configurations. The HTTP provider uses `tls.caPath`
to trust this certificate while checking the server's hostname.

```bash
umask 077
openssl req -x509 -newkey rsa:2048 -nodes -days 7 \
  -subj "/CN=localhost" -addext "subjectAltName=DNS:localhost,IP:127.0.0.1" \
  -keyout private.key -out certificate.crt
```

For the PFX example, bundle the same key and certificate. The password below
is public and only for this local test.

```bash
openssl pkcs12 -export -out certificate.pfx -inkey private.key -in certificate.crt \
  -passout pass:password
```

## Run the example

Start the server from this directory. It loads `certificate.pfx` if present
and otherwise uses `certificate.crt` and `private.key`.

```bash
npm start
```

In another terminal, run either configuration from the same directory. Disable
caching so each request reaches the server.

```bash
# Sign with certificate.pfx
npx promptfoo eval --no-cache

# Sign with private.key
npx promptfoo eval -c promptfooconfig-crt-key.yaml --no-cache
```

When finished, stop the server and delete the test keys and certificates. Do
not commit them.

## What the signature covers

Promptfoo signs the client ID and timestamp with SHA-256. The server reads the
public key from its own TLS certificate, verifies the signature and allows up
to five minutes of clock skew. The body is unsigned and requests can be
replayed within that window. In production, use separate client and server
keys, sign the request contents and reject replays.
