#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';

// Exercise the real launcher and SDK HTTP client without a model service or credentials.
const mode = process.env.OPENCODE_FIXTURE_MODE;
if (process.env.OPENCODE_FIXTURE_PID) {
  fs.writeFileSync(process.env.OPENCODE_FIXTURE_PID, String(process.pid));
}
if (mode === 'exit-one') {
  process.exit(1);
}
if (mode === 'ignore-term') {
  process.on('SIGTERM', () => {});
}
if (mode === 'descendant') {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'inherit',
  });
  fs.writeFileSync(process.env.OPENCODE_FIXTURE_DESCENDANT_PID, String(child.pid));
}
let outputComplete = Promise.resolve();
const outputBytes = { stdout: 0, stderr: 0 };
let outputFailed = false;
const server = http.createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
  }
  const password = process.env.OPENCODE_SERVER_PASSWORD;
  if (password) {
    const expected = `Basic ${Buffer.from(`${process.env.OPENCODE_SERVER_USERNAME ?? 'opencode'}:${password}`).toString('base64')}`;
    if (request.headers.authorization !== expected) {
      response.writeHead(401).end('fixture authorization failed');
      return;
    }
  }
  if (process.env.OPENCODE_FIXTURE_REQUESTS) {
    fs.appendFileSync(
      process.env.OPENCODE_FIXTURE_REQUESTS,
      `${JSON.stringify({ path: request.url, authenticated: Boolean(request.headers.authorization) })}\n`,
    );
  }
  response.setHeader('Content-Type', 'application/json');
  if (request.url === '/probe') {
    await outputComplete;
    if (outputFailed) {
      response.writeHead(500).end('fixture output failed');
      return;
    }
    response.end(
      JSON.stringify({
        marker: process.env.OPENCODE_FIXTURE_MARKER,
        trace: process.env.OPENCODE_TRACEPARENT,
        pathExt: process.env.PATHEXT,
        args: process.argv.slice(2),
        ...(mode === 'noisy' ? { outputBytes } : {}),
      }),
    );
  } else if (request.method === 'POST' && request.url === '/api/session') {
    response.end(JSON.stringify({ data: { id: 'fixture-session' } }));
  } else if (
    request.method === 'POST' &&
    request.url.includes('/api/session/') &&
    request.url.endsWith('/prompt')
  ) {
    if (body.includes('fixture error')) {
      // Exercise the SDK's existing parse-error path.
      response.end('{');
    } else {
      response.end(
        JSON.stringify({
          data: {
            admittedSeq: 1,
            id: 'fixture-user',
            sessionID: 'fixture-session',
            prompt: { text: body },
            delivery: 'steer',
            timeCreated: 1,
          },
        }),
      );
    }
  } else if (
    request.method === 'POST' &&
    request.url.includes('/api/session/') &&
    request.url.endsWith('/wait')
  ) {
    response.writeHead(204).end();
  } else if (
    request.method === 'POST' &&
    request.url.includes('/api/session/') &&
    request.url.endsWith('/interrupt')
  ) {
    response.writeHead(204).end();
  } else if (
    request.method === 'GET' &&
    request.url.startsWith('/api/session/') &&
    request.url.includes('/message')
  ) {
    response.end(
      JSON.stringify({
        data: [
          { id: 'fixture-user', type: 'user', text: 'hello fixture', time: { created: 1 } },
          {
            id: 'fixture-answer',
            type: 'assistant',
            time: { created: 2 },
            tokens: { input: 3, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
            content: [{ type: 'text', text: 'local SDK fixture response' }],
          },
        ],
        cursor: {},
      }),
    );
  } else if (request.method === 'DELETE' && request.url.startsWith('/api/session/')) {
    response.writeHead(204).end();
  } else if (request.method === 'GET' && request.url.startsWith('/api/model')) {
    response.end(JSON.stringify({ location: { directory: process.cwd() }, data: [] }));
  } else if (
    request.method === 'POST' &&
    request.url.startsWith('/session') &&
    !request.url.includes('/message')
  ) {
    response.end(JSON.stringify({ id: 'fixture-session' }));
  } else if (request.method === 'POST' && request.url.includes('/message')) {
    if (body.includes('fixture error')) {
      // Exercise the SDK's existing parse-error path. HTTP error envelopes are
      // returned as values by this SDK and are outside this launcher fixture.
      response.end('{');
    } else {
      response.end(
        JSON.stringify({
          info: { id: 'fixture-answer', tokens: { input: 3, output: 5 } },
          parts: [{ type: 'text', text: 'local SDK fixture response' }],
        }),
      );
    }
  } else if (request.method === 'GET') {
    response.end('[]');
  } else {
    response.end('true');
  }
});
server.listen(0, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${server.address().port}`;
  if (process.env.OPENCODE_FIXTURE_URL) {
    fs.writeFileSync(process.env.OPENCODE_FIXTURE_URL, url);
  }
  if (mode === 'never-ready' || mode === 'ignore-term') {
    return;
  }
  if (mode === 'stderr-ready') {
    process.stderr.write(`opencode server listening on ${url}\n`);
  } else if (mode === 'malformed') {
    process.stdout.write('opencode server listening without a URL\n');
  } else if (mode === 'long-line') {
    process.stdout.write('x'.repeat(70 * 1024));
  } else if (mode === 'split') {
    const split = url.length - 2;
    process.stdout.write(`opencode server listening on ${url.slice(0, split)}`);
    setTimeout(() => process.stdout.write(`${url.slice(split)}\n`), 20);
  } else {
    process.stdout.write(`opencode server listening on ${url}\n`);
    if (mode === 'noisy') {
      const writes = [];
      for (let index = 0; index < 64; index++) {
        for (const [name, character] of [
          ['stdout', 'o'],
          ['stderr', 'e'],
        ]) {
          writes.push(
            new Promise((resolve) => {
              process[name].write(character.repeat(64 * 1024), (error) => {
                if (error) {
                  outputFailed = true;
                } else {
                  outputBytes[name] += 64 * 1024;
                }
                resolve();
              });
            }),
          );
        }
      }
      outputComplete = Promise.all(writes);
    }
  }
});
