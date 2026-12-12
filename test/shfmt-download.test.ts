import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { load } from 'js-yaml';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from './util/utils';

type Step = {
  name?: string;
  run?: string;
  uses?: string;
  env?: Record<string, string>;
  with?: Record<string, unknown>;
  'timeout-minutes'?: number;
};
type Response = { status: string; exit: number; body: string };
type Request = { args: string[]; output: string; priorSize: number };
type InstallerOptions = {
  conditional?: boolean;
  stale?: boolean;
  simulateDarwinChecksum?: boolean;
};

const workflow = load(
  fs.readFileSync(new URL('../.github/workflows/main.yml', import.meta.url), 'utf8'),
) as {
  jobs: Record<
    string,
    { permissions: Record<string, string>; 'timeout-minutes': number; steps: Step[] }
  >;
};
const job = workflow.jobs['shell-format'];
const install = job.steps.find((step) => step.name === 'Install shfmt 3.12.0')!;
const pinnedHash = 'd9fbb2a9c33d13f47e7618cf362a914d029d02a6df124064fff04fd688a745ea';
const apiUrl = 'https://api.github.com/repos/mvdan/sh/releases/assets/270490140';
const browserUrl =
  'https://github.com/mvdan/sh/releases/download/v3.12.0/shfmt_v3.12.0_linux_amd64';
const fixture = fs.readFileSync(new URL('./fixtures/shfmt-download.txt', import.meta.url), 'utf8');
const fixtureHash = createHash('sha256').update(fixture).digest('hex');
const bash =
  process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git/bin/bash.exe')
    : 'bash';
const shellPath = (file: string) => file.replaceAll('\\', '/');

function runInstaller(
  responses: Response[],
  { conditional = false, stale = false, simulateDarwinChecksum = false }: InstallerOptions = {},
) {
  const root = createTempDir('shfmt-download-');
  onTestFinished(() => removeTempDir(root));
  const requestsPath = path.join(root, 'requests.jsonl');
  const responsesPath = path.join(root, 'responses.json');
  const fakeCurl = path.join(root, 'curl.cjs');
  const chmodLog = path.join(root, 'chmod.log');
  const checksumLog = path.join(root, 'checksum.log');
  if (stale) {
    fs.writeFileSync(path.join(root, 'shfmt'), 'stale tool');
  }
  fs.writeFileSync(responsesPath, JSON.stringify(responses));
  fs.writeFileSync(
    fakeCurl,
    `const fs = require('node:fs');
const args = process.argv.slice(2);
const log = process.env.REQUESTS;
const previous = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\\n') : [];
const response = JSON.parse(fs.readFileSync(process.env.RESPONSES, 'utf8'))[previous.length];
const output = args[args.indexOf('--output') + 1];
fs.appendFileSync(log, JSON.stringify({args, output, priorSize: fs.statSync(output).size}) + '\\n');
if (!response) process.exit(97);
fs.writeFileSync(output, response.body);
process.stdout.write(response.status);
process.exit(response.exit);
`,
  );
  // Keep real hashing and the exact production control flow. Only substitute the
  // expected digest so the deterministic fixture needs no network or binary.
  expect(install.run!.split(pinnedHash)).toHaveLength(2);
  const script = install.run!.replace(pinnedHash, fixtureHash);
  // Simulate a present, non-GNU sha256sum on every host. The shasum adapter
  // records its arguments, then delegates verification to the real native tool.
  // In particular, the Windows simulation does not require Perl/shasum.
  const checksumFixture = simulateDarwinChecksum
    ? `sha256sum() { echo 'non-GNU sha256sum rejects --check' >&2; return 64; }
shasum() {
  printf '%s\\n' "$*" >> "$CHECKSUM_LOG"
  if [[ "$1" != '-a' || "$2" != '256' ]]; then return 97; fi
  shift 2
  ${process.platform === 'darwin' ? 'command shasum -a 256' : 'command sha256sum'} "$@"
}
`
    : '';
  const prelude = `${checksumFixture}curl() { "$NODE_BINARY" "$CURL_FIXTURE" "$@"; }
chmod() { printf '%s\\n' "$*" >> "$CHMOD_LOG"; command chmod "$@"; }
# macOS can provide a non-GNU sha256sum that rejects --check.
if [[ "$CHECKSUM_PLATFORM" == 'darwin' ]] || ! command -v sha256sum >/dev/null; then
  sha256sum() { shasum -a 256 "$@"; }
fi
`;
  const result = spawnSync(bash, ['-e', '-o', 'pipefail'], {
    input:
      prelude +
      (conditional ? `installer() {\n${script}\n}\nif installer; then exit 0; fi\n` : script),
    cwd: root,
    env: {
      ...process.env,
      RUNNER_TEMP: shellPath(root),
      NODE_BINARY: shellPath(process.execPath),
      CURL_FIXTURE: shellPath(fakeCurl),
      REQUESTS: shellPath(requestsPath),
      RESPONSES: shellPath(responsesPath),
      CHMOD_LOG: shellPath(chmodLog),
      CHECKSUM_LOG: shellPath(checksumLog),
      CHECKSUM_PLATFORM: simulateDarwinChecksum ? 'darwin' : process.platform,
    },
    encoding: 'utf8',
    timeout: 15_000,
  });
  if (result.error) {
    throw result.error;
  }
  const requests: Request[] = fs.existsSync(requestsPath)
    ? fs
        .readFileSync(requestsPath, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : [];
  expect(fs.readdirSync(root).filter((name) => name.startsWith('shfmt.part.'))).toEqual([]);
  for (const request of requests) {
    expect(request.priorSize).toBe(0);
    expect(request.args).toEqual([
      '--fail',
      '--location',
      '--retry',
      '3',
      '--retry-max-time',
      '30',
      '--connect-timeout',
      '15',
      '--max-time',
      '60',
      '--header',
      'Accept: application/octet-stream',
      '--write-out',
      '%{http_code}',
      '--output',
      request.output,
      requests.indexOf(request) === 0 ? apiUrl : browserUrl,
    ]);
  }
  expect(new Set(requests.map((request) => request.output)).size).toBe(requests.length);
  const chmods = fs.existsSync(chmodLog)
    ? fs.readFileSync(chmodLog, 'utf8').trim().split('\n')
    : [];
  expect(chmods).toHaveLength(result.status === 0 ? 1 : 0);
  const checksumCalls = fs.existsSync(checksumLog)
    ? fs.readFileSync(checksumLog, 'utf8').trim().split('\n')
    : [];
  return { result, requests, checksumCalls, installed: path.join(root, 'shfmt') };
}

describe('pinned shfmt download', () => {
  it('keeps installation tokenless before checkout with a bounded deadline', () => {
    expect(job.permissions).toEqual({ contents: 'read' });
    expect(job.steps.indexOf(install)).toBe(0);
    expect(install.env).toBeUndefined();
    expect(install['timeout-minutes']).toBe(3);
    expect(job['timeout-minutes']).toBe(5);
    expect(job.steps[1].uses).toMatch(/^actions\/checkout@[a-f0-9]{40}$/);
    expect(job.steps[1].with?.['persist-credentials']).toBe(false);
  });

  it('installs verified primary bytes without trying the failing browser endpoint', () => {
    const { result, requests, installed } = runInstaller([
      { status: '200', exit: 0, body: fixture },
      { status: '504', exit: 22, body: 'unavailable' },
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toHaveLength(1);
    expect(fs.readFileSync(installed, 'utf8')).toBe(fixture);
  });

  it.each([
    { status: '403', exit: 22, body: 'forbidden' },
    { status: '000', exit: 28, body: 'partial download' },
    { status: '302', exit: 0, body: fixture },
  ])('falls back after transport failure or non-2xx: $status/$exit', (failure) => {
    const { result, requests, installed } = runInstaller([
      failure,
      { status: '200', exit: 0, body: fixture },
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(requests).toHaveLength(2);
    expect(fs.readFileSync(installed, 'utf8')).toBe(fixture);
  });

  it.each([
    [
      { status: '403', exit: 22, body: '' },
      { status: '504', exit: 22, body: '' },
    ],
    [
      { status: '000', exit: 28, body: 'partial' },
      { status: '000', exit: 7, body: '' },
    ],
  ])('fails closed when both transports fail', (first, second) => {
    const { result, requests, installed } = runInstaller([first, second]);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Both official shfmt download endpoints failed');
    expect(requests).toHaveLength(2);
    expect(fs.existsSync(installed)).toBe(false);
  });

  it.each(['tampered', fixture.slice(0, -5)])(
    'rejects incorrect bytes without fallback, including in a conditional function',
    (body) => {
      for (const conditional of [false, true]) {
        const { result, requests, installed } = runInstaller(
          [
            { status: '200', exit: 0, body },
            { status: '200', exit: 0, body: fixture },
          ],
          { conditional },
        );
        expect(result.status).toBe(1);
        expect(result.stderr).toContain('checksum verification failed; refusing fallback');
        expect(requests).toHaveLength(1);
        expect(fs.existsSync(installed)).toBe(false);
      }
    },
  );

  it('rejects incorrect fallback bytes', () => {
    const { result, requests, installed } = runInstaller([
      { status: '403', exit: 22, body: '' },
      { status: '200', exit: 0, body: 'tampered' },
    ]);
    expect(result.status).toBe(1);
    expect(requests).toHaveLength(2);
    expect(fs.existsSync(installed)).toBe(false);
  });

  it('does not accept a stale installed file when both endpoints fail', () => {
    const { result, installed } = runInstaller(
      [
        { status: '403', exit: 22, body: '' },
        { status: '504', exit: 22, body: '' },
      ],
      { stale: true },
    );
    expect(result.status).toBe(1);
    expect(fs.readFileSync(installed, 'utf8')).toBe('stale tool');
  });

  it.each([
    { body: fixture, expectedStatus: 0 },
    { body: 'tampered', expectedStatus: 1 },
  ])(
    'uses real Darwin checksum verification despite a non-GNU sha256sum: $expectedStatus',
    ({ body, expectedStatus }) => {
      const { result, checksumCalls, installed } = runInstaller(
        [{ status: '200', exit: 0, body }],
        { simulateDarwinChecksum: true },
      );
      expect(result.status, result.stderr).toBe(expectedStatus);
      expect(checksumCalls).toEqual(['-a 256 --check']);
      expect(result.stderr).not.toContain('non-GNU sha256sum');
      expect(fs.existsSync(installed)).toBe(expectedStatus === 0);
    },
  );
});
