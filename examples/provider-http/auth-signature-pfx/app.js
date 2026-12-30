const { verify } = require('node:crypto');
const { existsSync, readFileSync } = require('node:fs');
const { createServer } = require('node:https');

const express = require('express');
const { rateLimit } = require('express-rate-limit');
const defaultErrorHandler = require('./defaultErrorHandler.cjs');

const app = express();
app.use(express.json());

const chatRateLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
});

function validateSignature(req, res, next) {
  const { signature, timestamp, 'client-id': clientId } = req.headers;
  if (!signature || !timestamp || clientId !== 'promptfoo-app') {
    return res.status(401).json({ error: 'Missing or invalid signature headers' });
  }

  if (!/^\d+$/.test(timestamp) || Math.abs(Date.now() - Number(timestamp)) > 300_000) {
    return res.status(401).json({ error: 'Signature expired or invalid timestamp' });
  }

  // This demo uses the server's own TLS identity as the signing identity.
  const { publicKey } = req.socket.getX509Certificate();
  if (
    !verify(
      'SHA256',
      Buffer.from(clientId + timestamp),
      publicKey,
      Buffer.from(signature, 'base64'),
    )
  ) {
    return res.status(401).json({ error: 'Invalid signature' });
  }
  next();
}

app.post('/chat', chatRateLimiter, validateSignature, (_req, res) => {
  res.json({ message: 'hello from PFX authenticated endpoint' });
});
app.use(defaultErrorHandler);

module.exports = app;

if (require.main === module) {
  const credentials = existsSync('certificate.pfx')
    ? {
        pfx: readFileSync('certificate.pfx'),
        passphrase: process.env.PROMPTFOO_PFX_PASSWORD || 'password',
      }
    : { cert: readFileSync('certificate.crt'), key: readFileSync('private.key') };

  const port = Number(process.env.PORT || 2347);
  createServer(credentials, app).listen(port, '127.0.0.1', () => {
    console.info(`HTTPS server is running on port ${port}`);
  });
}
