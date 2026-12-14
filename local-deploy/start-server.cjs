const fs = require('node:fs');
const { get } = require('node:http');
const path = require('node:path');
const net = require('node:net');
const { spawn } = require('node:child_process');
const { json } = require('node:stream/consumers');
const { pathToFileURL } = require('node:url');

const root = path.resolve(__dirname, '..');
const logDir = path.join(root, '.local', 'logs');
const pidFile = path.join(root, '.local', 'server-process.json');
const url = 'http://127.0.0.1:15500';
const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;

async function healthy() {
  try {
    const response = await new Promise((resolve, reject) => {
      get(`${url}/health`, { agent: false, signal: AbortSignal.timeout(2000) }, resolve).once(
        'error',
        reject,
      );
    });
    if (response.statusCode < 200 || response.statusCode >= 300) {
      response.resume();
      return false;
    }
    const body = await json(response);
    return body.status === 'OK' && body.version === version;
  } catch {
    return false;
  }
}

async function main() {
  if (fs.existsSync(pidFile)) {
    const previous = JSON.parse(fs.readFileSync(pidFile, 'utf8').replace(/^\uFEFF/, ''));
    let running = false;
    try {
      process.kill(previous.pid, 0);
      running = true;
    } catch {}
    if (running && (await healthy())) {
      console.log(`Promptfoo is already running: ${url}`);
      return;
    }
    if (running) {
      throw new Error(
        'The recorded process is running but is not healthy. Inspect the server logs.',
      );
    }
  }

  // Refuse to replace another service using the chosen port.
  await new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once('error', reject);
    probe.listen(15500, '127.0.0.1', () => probe.close(resolve));
  });

  fs.mkdirSync(logDir, { recursive: true });
  const entrypoint = path.join(root, 'dist', 'src', 'entrypoint.js');
  const preload = pathToFileURL(path.join(__dirname, 'loopback-only.mjs')).href;
  const args = ['--import', preload, entrypoint, 'view', '--port', '15500', '--no'];
  const envFile = path.join(root, '.env');
  if (fs.existsSync(envFile)) {
    args.push('--env-file', envFile);
  }
  const stdout = fs.openSync(path.join(logDir, 'server.stdout.log'), 'a');
  const stderr = fs.openSync(path.join(logDir, 'server.stderr.log'), 'a');
  const child = spawn(process.execPath, args, {
    cwd: root,
    env: process.env,
    detached: true,
    windowsHide: true,
    stdio: ['ignore', stdout, stderr],
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  fs.closeSync(stdout);
  fs.closeSync(stderr);
  fs.writeFileSync(
    pidFile,
    JSON.stringify({ pid: child.pid, started: new Date().toISOString(), url }, null, 2),
  );
  child.unref();

  for (let attempt = 0; attempt < 40; attempt++) {
    if (await healthy()) {
      console.log(`Promptfoo is running: ${url} (PID ${child.pid})`);
      return;
    }
    try {
      process.kill(child.pid, 0);
    } catch {
      throw new Error('Promptfoo exited. Inspect .local/logs/server.stderr.log.');
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('Promptfoo did not become ready. Inspect .local/logs.');
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
