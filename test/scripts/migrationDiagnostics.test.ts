import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire, Module } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const helperUrl = pathToFileURL(
  path.resolve(__dirname, '../fixtures/package-artifact/migrationDiagnostics.mjs'),
).href;
const loadHelper = () => import(helperUrl);
let diagnostics: Awaited<ReturnType<typeof loadHelper>>;
const directories: string[] = [];
const cacheEntries: string[] = [];
const requireFixture = createRequire(import.meta.url);

beforeAll(async () => {
  diagnostics = await loadHelper();
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const entry of cacheEntries.splice(0)) {
    delete requireFixture.cache[entry];
  }
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

function temporary() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-diagnostic-test-'));
  directories.push(root);
  return fs.realpathSync(root);
}

function writePackage(root: string, name: string, version: string) {
  const directory = path.join(root, 'node_modules', name);
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, 'package.json'),
    JSON.stringify({
      name,
      version,
      main: 'index.cjs',
      privateMetadata: 'manifest-secret-canary',
    }),
  );
  const entry = path.join(directory, 'index.cjs');
  fs.writeFileSync(entry, 'module.exports = {};');
  return { directory, entry };
}

const request = {
  pid: 42,
  startedAt: '2026-12-04T15:52:36.000Z',
  finishedAt: '2026-12-04T15:52:39.000Z',
  executable: 'C:\\Node\\node.exe',
};
const event = {
  time: '2026-12-04T15:52:38.000Z',
  ProcessId: '0x2a',
  AppPath: 'C:\\Node\\node.exe',
  AppName: 'node.exe',
  AppVersion: '22.22.2.0',
  ModuleName: 'native.node',
  ModuleVersion: '0.5.29.0',
  ExceptionCode: 'c0000005',
  FaultingOffset: '0000ab12',
  ModulePath: 'C:\\private-user\\secret-directory\\native.node',
  Message: 'event-secret-canary',
  Environment: 'key-secret-canary',
};

describe('installed migration diagnostics', () => {
  it('records only correlated Windows crash metadata and rejects unrelated or malformed events', () => {
    const result = diagnostics.selectCrashEvents(
      [
        { ...event, ProcessId: '43' },
        { ...event, ProcessId: '4.2e1' },
        { ...event, time: '2026-12-04T15:52:35.999Z' },
        { ...event, time: '2026-12-04T15:52:40.001Z' },
        { ...event, time: 'invalid' },
        { ...event, AppPath: 'C:\\Other\\node.exe' },
        event,
      ],
      request,
    );
    expect(result).toEqual([
      {
        time: event.time,
        processId: 42,
        application: 'node.exe',
        applicationVersion: '22.22.2.0',
        module: 'native.node',
        moduleVersion: '0.5.29.0',
        exceptionCode: 'c0000005',
        faultOffset: '0000ab12',
      },
    ]);
    expect(JSON.stringify(result)).not.toMatch(
      /secret|private-user|ModulePath|Environment|Message/,
    );
    expect(diagnostics.selectCrashEvents([event], { ...request, pid: undefined })).toEqual([]);
    expect(diagnostics.selectCrashEvents([event], { ...request, finishedAt: 'invalid' })).toEqual(
      [],
    );
    const rooted = String.raw`\Node\node.exe`;
    expect(
      diagnostics.selectCrashEvents([{ ...event, AppPath: rooted }], {
        ...request,
        executable: rooted,
      }),
    ).toEqual([]);
    const unsafeModule = diagnostics.selectCrashEvents(
      [{ ...event, ModuleName: 'secret\nforged log' }],
      request,
    );
    expect(unsafeModule[0].module).toBeUndefined();
    const nativeEvent = diagnostics.selectCrashEvents(
      [{ ...event, ModulePath: 'C:\\consumer\\node_modules\\@libsql\\win32-x64-msvc\\index.node' }],
      { ...request, consumerRoot: 'C:\\consumer' },
    );
    expect(nativeEvent[0].modulePath).toBe('node_modules/@libsql/win32-x64-msvc/index.node');
    const outsideEvent = diagnostics.selectCrashEvents([event], {
      ...request,
      consumerRoot: 'C:\\consumer',
    });
    expect(outsideEvent[0]).not.toHaveProperty('modulePath');
    for (const ModulePath of [
      String.raw`\consumer\node_modules\binding.node`,
      'node_modules\\binding.node',
      'C:node_modules\\binding.node',
      'C:\\consumer\\..\\private\\binding.node',
      'C:\\consumer\\node_modules\\forged\nline.node',
    ]) {
      const rejected = diagnostics.selectCrashEvents([{ ...event, ModulePath }], {
        ...request,
        consumerRoot: 'C:\\consumer',
      });
      expect(rejected[0]).not.toHaveProperty('modulePath');
    }
  });

  const nativeXml = (text: string) => Buffer.from(text, 'utf16le');
  const applicationError = `<Event xmlns="http://schemas.microsoft.com/win/2004/08/events/event">
    <System>
      <Provider Name="Application Error" />
      <EventID Qualifiers="0">1000</EventID>
      <TimeCreated SystemTime="2026-12-04T15:52:38.0000000Z" />
    </System>
    <EventData>
      <Data Name="ProcessId">0x2a</Data>
      <Data Name="AppPath">C:\\Node\\node.exe</Data>
      <Data Name="ModuleName">native.node</Data>
      <Data Name="ExceptionCode">c0000005</Data>
      <Data Name="Message">secret-canary</Data>
      <Data Name="__proto__">secret-canary</Data>
    </EventData>
  </Event>`;

  it('bounds the native query and keeps paths, credentials and event text out of diagnostics', () => {
    const xml = applicationError.replace('Node', 'Æ&amp;B');
    const local = { ...request, executable: 'C:\\Æ&B\\node.exe', consumerRoot: 'C:\\private' };
    const execute = vi.fn(() => nativeXml('\uFEFF<Events>' + applicationError + xml + '</Events>'));
    const options = { platform: 'win32', systemRoot: 'C:\\Windows', execute };
    const result = diagnostics.collectCrashEvents(local, options);
    expect(result.status).toBe('matched');
    expect(result.events).toHaveLength(1);
    expect(result.events[0]).toMatchObject({
      time: event.time,
      processId: 42,
      module: 'native.node',
      exceptionCode: 'c0000005',
    });
    expect(JSON.stringify(result)).not.toMatch(/secret-canary|Æ&B|private/);
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      'C:\\Windows\\System32\\wevtutil.exe',
      [
        'qe',
        'Application',
        "/q:*[System[Provider[@Name='Application Error'] and EventID=1000 and TimeCreated[@SystemTime >= '2026-12-04T15:52:36.000Z' and @SystemTime <= '2026-12-04T15:52:40.000Z']]]",
        '/rd:true',
        '/c:20',
        '/f:xml',
        '/e:Events',
        '/uni:true',
      ],
      {
        cwd: 'C:\\Windows\\System32',
        env: { SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
    );
    expect(diagnostics.collectCrashEvents({ ...request, pid: -1 }, options)).toEqual({
      status: 'unavailable',
      reason: 'CHILD_IDENTITY',
    });
    expect(
      diagnostics.collectCrashEvents(request, { ...options, systemRoot: '\\\\remote\\share' }),
    ).toEqual({
      status: 'unavailable',
      reason: 'SYSTEM_ROOT',
    });
    expect(execute).toHaveBeenCalledOnce();
  });

  const changedEvent = (from: string, to: string) =>
    `<Events>${applicationError.replace(from, to)}</Events>`;

  it.each([
    ['no event', '<Events/>', 'no-match'],
    ['another process', changedEvent('0x2a', '99'), 'no-match'],
    ['another source', changedEvent('Application Error', 'Other'), 'no-match'],
    ['another event', changedEvent('1000</EventID>', '1001</EventID>'), 'no-match'],
    ['query error', '<Error>secret-canary</Error>', 'unavailable'],
    ['malformed XML', '<Events><Event></Events>', 'unavailable'],
    ['doctype', '<!DOCTYPE Events><Events/>', 'unavailable'],
    ['split identities', changedEvent('</System>', '</System><System/>'), 'unavailable'],
    [
      'conflicting identities',
      changedEvent('<System>', '<System><Provider Name="Other"/>'),
      'unavailable',
    ],
  ])('keeps %s distinct from a matched native crash', (_name, response, expected) => {
    const result = diagnostics.collectCrashEvents(request, {
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execute: () => nativeXml(response),
    });
    expect(result.status).toBe(expected);
    expect(JSON.stringify(result)).not.toContain('secret-canary');
  });

  it('preserves a bounded explicit query failure without exposing utility stderr', () => {
    const result = diagnostics.collectCrashEvents(request, {
      platform: 'win32',
      systemRoot: 'C:\\Windows',
      execute: () => {
        throw Object.assign(new Error('secret utility stderr'), {
          code: 'ETIMEDOUT',
          stderr: 'secret environment',
        });
      },
    });
    expect(result).toEqual({ status: 'unavailable', reason: 'ETIMEDOUT' });
  });

  it('uses only the remaining fixture budget and refuses an exhausted or unbounded query', () => {
    const execute = vi.fn(() => nativeXml('<Events/>'));
    const options = { platform: 'win32', systemRoot: 'C:\\Windows', execute };
    expect(diagnostics.collectCrashEvents(request, { ...options, timeoutMs: 1234 })).toEqual({
      status: 'no-match',
      events: [],
    });
    expect(execute).toHaveBeenCalledWith(
      expect.any(String),
      expect.any(Array),
      expect.objectContaining({ timeout: 1234 }),
    );
    for (const timeoutMs of [0, -1, Number.NaN, Infinity, 10_001]) {
      expect(diagnostics.collectCrashEvents(request, { ...options, timeoutMs })).toEqual({
        status: 'unavailable',
        reason: 'BUDGET_EXHAUSTED',
      });
    }
    expect(execute).toHaveBeenCalledOnce();
  });

  it('does not forward a real failed reader stderr outside the allowlisted result', () => {
    const failedReader =
      "process.stderr.write('reader-secret-canary', () => { process.exitCode = 1; });";
    const run = (omitExplicitPipes: boolean) =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
import { execFileSync } from 'node:child_process';
const { collectCrashEvents } = await import(${JSON.stringify(helperUrl)});
const result = collectCrashEvents(${JSON.stringify(request)}, {
  platform: 'win32', systemRoot: 'C:\\\\Windows',
  execute: (_file, _args, options) => execFileSync(process.execPath,
    ['-e', ${JSON.stringify(failedReader)}],
    {...options, cwd: process.cwd(), stdio: ${omitExplicitPipes ? 'undefined' : 'options.stdio'}}),
});
console.log(JSON.stringify(result));
`,
        ],
        { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    const result = run(false);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ status: 'unavailable', reason: 'UNAVAILABLE' });
    expect(result.stderr).not.toContain('reader-secret-canary');
    const priorBehavior = run(true);
    expect(priorBehavior.status).toBe(0);
    expect(priorBehavior.stderr).toContain('reader-secret-canary');
  });

  it('resolves nested installed versions and hashes only native entries inside the consumer', () => {
    const root = temporary();
    const promptfoo = writePackage(root, 'promptfoo', '0.127.0');
    const client = writePackage(promptfoo.directory, '@libsql/client', '0.18.0');
    fs.mkdirSync(path.join(client.directory, 'lib-cjs'));
    fs.writeFileSync(path.join(client.directory, 'lib-cjs', 'package.json'), '{"type":"commonjs"}');
    fs.writeFileSync(path.join(client.directory, 'lib-cjs', 'node.cjs'), 'module.exports = {};');
    fs.writeFileSync(
      path.join(client.directory, 'package.json'),
      JSON.stringify({
        name: '@libsql/client',
        version: '0.18.0',
        main: './lib-cjs/node.cjs',
      }),
    );
    const drizzle = writePackage(promptfoo.directory, 'drizzle-orm', '0.45.4');
    fs.writeFileSync(path.join(drizzle.directory, 'libsql.js'), 'module.exports = {};');
    // Drizzle's actual export-heavy manifest exceeds 170 KiB.
    fs.writeFileSync(
      path.join(drizzle.directory, 'package.json'),
      JSON.stringify({
        name: 'drizzle-orm',
        version: '0.45.4',
        exportMetadata: 'x'.repeat(180_000),
      }),
    );
    writePackage(root, 'libsql', '0.5.1');
    const native = writePackage(client.directory, 'libsql', '0.5.29');
    const nativeFile = path.join(native.directory, 'binding.node');
    const bytes = Buffer.from('synthetic native bytes for hash verification');
    fs.writeFileSync(nativeFile, bytes);
    requireFixture.cache[nativeFile] = new Module(nativeFile);
    cacheEntries.push(nativeFile);
    const outside = path.join(temporary(), 'outside.node');
    fs.writeFileSync(outside, 'outside-secret-canary');
    requireFixture.cache[outside] = new Module(outside);
    cacheEntries.push(outside);
    const journal = diagnostics.createMigrationJournal(root);
    diagnostics.recordMigrationProvenance(journal, root, promptfoo.entry);
    const content = fs.readFileSync(journal, 'utf8');
    const record = JSON.parse(content);
    expect(record.packages).toContainEqual(
      expect.objectContaining({
        specifier: '@libsql/client',
        name: '@libsql/client',
        version: '0.18.0',
      }),
    );
    expect(record.packages).toContainEqual(
      expect.objectContaining({
        specifier: 'drizzle-orm/libsql',
        name: 'drizzle-orm',
        version: '0.45.4',
      }),
    );
    expect(record.packages).toContainEqual(
      expect.objectContaining({ specifier: 'libsql', version: '0.5.29' }),
    );
    expect(record.loadedNatives).toContainEqual({
      path: path.relative(root, nativeFile).split(path.sep).join('/'),
      name: 'libsql',
      version: '0.5.29',
      bytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    expect(record.loadedNatives).toContainEqual({ unavailable: 'OUTSIDE_CONSUMER' });
    expect(content).not.toContain(root);
    expect(content).not.toContain(outside);
    expect(content).not.toContain('secret-canary');
  });

  it.each(['mkdir', 'open', 'close'] as const)(
    'keeps journal %s failure optional and cleans only its partial setup',
    (stage) => {
      const root = temporary();
      const sibling = path.join(root, 'preserve.txt');
      fs.writeFileSync(sibling, 'preserve');
      const output: string[] = [];
      vi.spyOn(fs, 'writeSync').mockImplementation((_fd, message) => {
        output.push(String(message));
        return String(message).length;
      });
      const cleanup = vi.spyOn(fs, 'rmSync');
      const close = vi.spyOn(fs, 'closeSync');
      const fail = () => {
        throw Object.assign(new Error('private setup failure'), { code: 'EACCES' });
      };
      if (stage === 'mkdir') {
        vi.spyOn(fs, 'mkdtempSync').mockImplementationOnce(fail);
      } else if (stage === 'open') {
        vi.spyOn(fs, 'openSync').mockImplementationOnce(fail);
      } else {
        close.mockImplementationOnce(fail);
      }

      expect(diagnostics.createMigrationJournal(root)).toBeUndefined();
      if (stage === 'close') {
        // The first close failed before releasing the descriptor; cleanup closes it.
        expect(close).toHaveBeenCalledTimes(2);
      }
      expect(fs.readdirSync(root)).toEqual(['preserve.txt']);
      expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve');
      expect(output.join('')).toBe('[migration-diagnostic] journal setup unavailable (EACCES)\n');
      if (stage === 'mkdir') {
        expect(cleanup).not.toHaveBeenCalled();
      } else {
        expect(cleanup).toHaveBeenCalledOnce();
        const directory = String(cleanup.mock.calls[0][0]);
        expect(path.dirname(directory)).toBe(root);
        expect(path.basename(directory)).toMatch(/^\.migration-diagnostics-/);
      }
    },
  );

  it('does not let failed setup cleanup or a closed diagnostic pipe stop migrations', () => {
    const root = temporary();
    const sibling = path.join(root, 'preserve.txt');
    fs.writeFileSync(sibling, 'preserve');
    vi.spyOn(fs, 'openSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('private journal failure'), { code: 'EACCES' });
    });
    vi.spyOn(fs, 'rmSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('private cleanup failure'), { code: 'EACCES' });
    });
    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('closed diagnostic pipe');
    });
    expect(diagnostics.createMigrationJournal(root)).toBeUndefined();
    expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve');
    expect(
      fs.readdirSync(root).filter((name) => name.startsWith('.migration-diagnostics-')),
    ).toHaveLength(1);
  });

  it('skips filesystem, provenance and crash lookup work when there is no journal', () => {
    const stat = vi.spyOn(fs, 'statSync');
    const realpath = vi.spyOn(fs, 'realpathSync');
    const cleanup = vi.spyOn(fs, 'rmSync');
    const output = vi.spyOn(fs, 'writeSync');
    const readCrashEvents = vi.fn();
    expect(() => {
      diagnostics.recordMigrationPhase(undefined, 'seed-start');
      diagnostics.recordMigrationFailure(undefined, { status: 0xc0000005 }, request.startedAt);
      diagnostics.recordMigrationProvenance(undefined, 'absent-consumer', 'absent-entry');
      diagnostics.replayMigrationJournal(undefined, { readCrashEvents });
    }).not.toThrow();
    expect(stat).not.toHaveBeenCalled();
    expect(realpath).not.toHaveBeenCalled();
    expect(cleanup).not.toHaveBeenCalled();
    expect(output).not.toHaveBeenCalled();
    expect(readCrashEvents).not.toHaveBeenCalled();
  });

  it('bounds journals, replays failure evidence and removes only its owned diagnostic directory', () => {
    const root = temporary();
    const journal = diagnostics.createMigrationJournal(root);
    const sibling = path.join(root, 'preserve.txt');
    fs.writeFileSync(sibling, 'preserve');
    const output: string[] = [];
    vi.spyOn(fs, 'writeSync').mockImplementation((_fd, message) => {
      output.push(String(message));
      return String(message).length;
    });
    diagnostics.recordMigrationPhase(journal, 'seed-start');
    diagnostics.recordMigrationFailure(
      journal,
      { status: 7, pid: 42, message: 'secret error payload', stderr: 'secret stderr' },
      request.startedAt,
    );
    for (let index = 0; index < 1000; index++) {
      diagnostics.recordMigrationPhase(journal, 'seed-closed');
    }
    expect(fs.statSync(journal).size).toBeLessThanOrEqual(64 * 1024);
    diagnostics.replayMigrationJournal(journal);
    expect(output.join('')).toContain('"kind":"child-failure"');
    expect(output.join('')).toContain('"statusHex":"0x00000007"');
    expect(output.join('')).toContain('journal limit reached');
    expect(output.join('')).not.toContain('secret');
    expect(fs.existsSync(path.dirname(journal))).toBe(false);
    expect(fs.readFileSync(sibling, 'utf8')).toBe('preserve');
  });

  it('does not throw from diagnostic filesystem or closed-pipe failures', () => {
    const journal = path.join(temporary(), 'absent', 'events.jsonl');
    vi.spyOn(fs, 'writeSync').mockImplementation(() => {
      throw new Error('closed diagnostic pipe');
    });
    expect(() =>
      diagnostics.recordMigrationFailure(journal, { status: 7 }, request.startedAt),
    ).not.toThrow();
    expect(() => diagnostics.replayMigrationJournal(journal)).not.toThrow();
  });

  it('persists native exit identity before optional event lookup and queries only during outer replay', () => {
    const journal = diagnostics.createMigrationJournal(temporary());
    diagnostics.recordMigrationFailure(journal, { status: 0xc0000005, pid: 42 }, request.startedAt);
    const persisted = JSON.parse(fs.readFileSync(journal, 'utf8'));
    expect(persisted).toMatchObject({
      kind: 'child-failure',
      childPid: 42,
      statusHex: '0xc0000005',
    });
    const output: string[] = [];
    vi.spyOn(fs, 'writeSync').mockImplementation((_fd, message) => {
      output.push(String(message));
      return String(message).length;
    });
    const readCrashEvents = vi.fn(() => {
      expect(output.join('')).toContain('"statusHex":"0xc0000005"');
      throw Object.assign(new Error('private event-reader failure'), { code: 'ETIMEDOUT' });
    });
    expect(() => diagnostics.replayMigrationJournal(journal, { readCrashEvents })).not.toThrow();
    expect(readCrashEvents).toHaveBeenCalledOnce();
    expect(output.join('')).toContain('"reason":"ETIMEDOUT"');
    expect(output.join('')).not.toContain('private event-reader failure');
  });

  it('preserves late native failures without spending the remaining harness cleanup budget', () => {
    const output: string[] = [];
    vi.spyOn(fs, 'writeSync').mockImplementation((_fd, message) => {
      output.push(String(message));
      return String(message).length;
    });
    const readCrashEvents = vi.fn(() => ({ status: 'no-match', events: [] }));
    for (const remainingMs of [0, -100, Number.NaN, Infinity]) {
      const journal = diagnostics.createMigrationJournal(temporary());
      // execFileSync can report the Windows exception as a signed 32-bit value.
      diagnostics.recordMigrationFailure(
        journal,
        { status: -1073741819, pid: 42 },
        request.startedAt,
      );
      diagnostics.replayMigrationJournal(journal, { readCrashEvents, remainingMs });
      expect(fs.existsSync(path.dirname(journal))).toBe(false);
    }
    expect(readCrashEvents).not.toHaveBeenCalled();
    expect(output.join('')).toContain('"statusHex":"0xc0000005"');
    expect(output.join('')).toContain('"reason":"BUDGET_EXHAUSTED"');
    expect(output.join('')).not.toContain('"status":"no-match"');

    const journal = diagnostics.createMigrationJournal(temporary());
    diagnostics.recordMigrationFailure(journal, { status: 0xc0000005, pid: 42 }, request.startedAt);
    diagnostics.replayMigrationJournal(journal, { readCrashEvents, remainingMs: 1234.5 });
    expect(readCrashEvents).toHaveBeenCalledWith(expect.objectContaining({ pid: 42 }), {
      timeoutMs: 1234,
    });
  });

  it.runIf(process.platform === 'win32')(
    'can query the hosted Windows Application log without requesting a dump',
    () => {
      const finishedAt = new Date().toISOString();
      const result = diagnostics.collectCrashEvents({
        pid: process.pid,
        startedAt: new Date(Date.now() - 1000).toISOString(),
        finishedAt,
        executable: process.execPath,
      });
      expect(result, JSON.stringify(result)).toMatchObject({ status: 'no-match', events: [] });
    },
  );
});

import { spawnSync } from 'node:child_process';
