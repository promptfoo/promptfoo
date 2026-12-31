import { createDecipheriv, createECDH, hkdfSync, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';

import opener from 'opener';
import { HOSTED_ORIGIN } from '../globalConfig/hosted';

const CALLBACK = '/promptfoo/callback';
const MAX_BODY = 32 * 1024;
const MANUAL_LOGIN = `For manual sign-in, run promptfoo auth login --host ${HOSTED_ORIGIN}.`;

// The hosted page encrypts the credential for this invocation. A process that
// acquires the port after timeout cannot use a late or replayed browser POST.
function openCredential(form: URLSearchParams, state: string, pair: ReturnType<typeof createECDH>) {
  const peer = Buffer.from(form.get('key') ?? '', 'base64url');
  const iv = Buffer.from(form.get('iv') ?? '', 'base64url');
  const data = Buffer.from(form.get('ciphertext') ?? '', 'base64url');
  if (peer.length !== 65 || peer[0] !== 4 || iv.length !== 12 || data.length <= 16) {
    throw new Error('Invalid credential envelope.');
  }

  const key = hkdfSync(
    'sha256',
    pair.computeSecret(peer),
    Buffer.from(state, 'base64url'),
    'promptfoo-share-v1',
    32,
  );
  const decipher = createDecipheriv('aes-256-gcm', Buffer.from(key), iv);
  decipher.setAuthTag(data.subarray(-16));
  const token = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString(
    'utf8',
  );
  if (!/^sk-promptfoo-cli-[\w.-]+$/.test(token)) {
    throw new Error('Invalid hosted CLI credential.');
  }
  return token;
}

async function readForm(req: IncomingMessage) {
  let body = '';
  req.setEncoding('ascii');
  for await (const chunk of req) {
    body += chunk;
    if (body.length > MAX_BODY) {
      throw new Error('Callback too large.');
    }
  }
  return new URLSearchParams(body);
}

/** Receive one encrypted browser response on an OS-assigned IPv4 loopback port. */
export async function requestShareLogin(onStatus: (message: string) => void): Promise<string> {
  const pair = createECDH('prime256v1');
  const publicKey = pair.generateKeys().toString('base64url');
  const state = randomBytes(32).toString('base64url');
  const server = createServer({ requestTimeout: 10_000, headersTimeout: 10_000 });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    if (!address || typeof address === 'string') {
      throw new Error('Could not start the browser sign-in listener.');
    }
    const url = new URL('/welcome', HOSTED_ORIGIN);
    url.search = new URLSearchParams({
      cliPort: String(address.port),
      cliState: state,
      cliKey: publicKey,
    }).toString();

    return await new Promise<string>((resolve, reject) => {
      let completed = false;
      const timeout = setTimeout(
        () => reject(new Error(`Browser sign-in timed out. ${MANUAL_LOGIN}`)),
        5 * 60_000,
      );
      server.once('close', () => clearTimeout(timeout));
      server.once('error', reject);
      server.on('request', async (req, res) => {
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
        res.setHeader('Connection', 'close');
        if (
          req.method !== 'POST' ||
          req.url !== CALLBACK ||
          req.headers.host !== `127.0.0.1:${address.port}` ||
          req.headers.origin !== HOSTED_ORIGIN ||
          !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
            req.headers['content-type'] ?? '',
          ) ||
          Number(req.headers['content-length']) > MAX_BODY
        ) {
          res.writeHead(403).end('Invalid sign-in request.');
          return;
        }
        try {
          const form = await readForm(req);
          if (completed || form.getAll('state').length !== 1 || form.get('state') !== state) {
            res.writeHead(403).end('Invalid sign-in request.');
            return;
          }
          const cancelled = form.get('error') === 'access_denied';
          const token = cancelled ? null : openCredential(form, state, pair);
          completed = true;
          res.end(
            token
              ? 'Authorization received. Return to your terminal to finish sharing.'
              : 'Sign-in cancelled. You can close this tab.',
            () => (token ? resolve(token) : reject(new Error('Browser sign-in cancelled.'))),
          );
        } catch {
          res.writeHead(400).end('Invalid sign-in response.');
        }
      });

      onStatus(
        `Opening ${HOSTED_ORIGIN} to authorize sharing. Match request ${state.slice(0, 8)} in your browser. If the page only offers Generate CLI Token, press Ctrl+C, run its login command, then retry this share.`,
      );
      opener(url.href, {}, (error) => {
        if (error && !completed) {
          reject(new Error(`Could not open your browser. ${MANUAL_LOGIN}`));
        }
      }).unref();
    });
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
