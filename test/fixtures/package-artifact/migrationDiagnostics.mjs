import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const MAX_JOURNAL_BYTES = 64 * 1024;
const MAX_NATIVE_BYTES = 64 * 1024 * 1024;
const MAX_QUERY_MS = 10_000;
const MAX_EVENTS = 20;
const EVENT_GRACE_MS = 1000;
const phases = new Set([
  'seed-start',
  'seed-imported',
  'seed-migrated',
  'seed-closed',
  'evaluate-import-start',
  'evaluate-imported',
  'evaluate-start',
  'evaluate-complete',
  'summary-written',
  'first-evaluation-complete',
  'second-evaluation-complete',
  'historical-export-complete',
  'readback-complete',
  'supervisor-complete',
]);

function errorCode(error) {
  return typeof error?.code === 'string' && /^[A-Z_0-9]{1,40}$/.test(error.code)
    ? error.code
    : 'UNAVAILABLE';
}

function emit(message) {
  try {
    fs.writeSync(2, message);
  } catch {
    // A closed diagnostic pipe must not mask the migration or termination result.
  }
}

// Diagnostic failures must never replace the original migration or cleanup failure.
function append(journal, record) {
  if (!journal) {
    return;
  }
  try {
    const line = `${JSON.stringify({ ...record, pid: process.pid, at: new Date().toISOString() })}\n`;
    if (
      Buffer.byteLength(line) > 16 * 1024 ||
      fs.statSync(journal).size + Buffer.byteLength(line) > MAX_JOURNAL_BYTES
    ) {
      emit('[migration-diagnostic] journal limit reached\n');
      return;
    }
    fs.appendFileSync(journal, line);
  } catch (error) {
    emit(`[migration-diagnostic] journal unavailable (${errorCode(error)})\n`);
  }
}

export function createMigrationJournal(consumerDir) {
  let directory;
  let descriptor;
  try {
    directory = fs.mkdtempSync(path.join(consumerDir, '.migration-diagnostics-'));
    const journal = path.join(directory, 'events.jsonl');
    descriptor = fs.openSync(journal, 'wx', 0o600);
    fs.closeSync(descriptor);
    descriptor = undefined;
    return journal;
  } catch (error) {
    if (descriptor !== undefined) {
      try {
        fs.closeSync(descriptor);
      } catch (closeError) {
        emit(`[migration-diagnostic] journal close unavailable (${errorCode(closeError)})\n`);
      }
    }
    if (directory) {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch (cleanupError) {
        emit(`[migration-diagnostic] journal cleanup unavailable (${errorCode(cleanupError)})\n`);
      }
    }
    emit(`[migration-diagnostic] journal setup unavailable (${errorCode(error)})\n`);
    return undefined;
  }
}

export function replayMigrationJournal(
  journal,
  { readCrashEvents = collectCrashEvents, remainingMs = MAX_QUERY_MS } = {},
) {
  if (!journal) {
    return;
  }
  try {
    const size = fs.statSync(journal).size;
    if (size > MAX_JOURNAL_BYTES) {
      throw Object.assign(new Error('Migration diagnostic journal exceeds its limit'), {
        code: 'JOURNAL_LIMIT',
      });
    }
    let queriedCrash = false;
    for (const line of fs.readFileSync(journal, 'utf8').split('\n').filter(Boolean)) {
      emit(`[migration-diagnostic] ${line}\n`);
      const record = JSON.parse(line);
      if (!queriedCrash && record.kind === 'child-failure' && record.status === 0xc0000005) {
        queriedCrash = true;
        // The supervisor has finished. Optional event lookup cannot consume its cleanup deadline.
        let result;
        try {
          const timeoutMs = Number.isFinite(remainingMs)
            ? Math.min(MAX_QUERY_MS, Math.floor(remainingMs))
            : 0;
          result =
            timeoutMs > 0
              ? readCrashEvents(
                  {
                    pid: record.childPid,
                    startedAt: record.startedAt,
                    finishedAt: record.finishedAt,
                    executable: process.execPath,
                    consumerRoot: path.dirname(path.dirname(journal)),
                  },
                  { timeoutMs },
                )
              : { status: 'unavailable', reason: 'BUDGET_EXHAUSTED' };
        } catch (error) {
          result = { status: 'unavailable', reason: errorCode(error) };
        }
        emit(
          `[migration-diagnostic] ${JSON.stringify({ kind: 'windows-event', childPid: record.childPid, ...result })}\n`,
        );
      }
    }
  } catch (error) {
    emit(`[migration-diagnostic] replay unavailable (${errorCode(error)})\n`);
  } finally {
    try {
      fs.rmSync(path.dirname(journal), { recursive: true, force: true });
    } catch (error) {
      emit(`[migration-diagnostic] journal cleanup unavailable (${errorCode(error)})\n`);
    }
  }
}

export function recordMigrationPhase(journal, phase) {
  if (phases.has(phase)) {
    append(journal, { kind: 'phase', phase });
  }
}

function consumerPath(root, filename) {
  const resolved = fs.realpathSync(filename);
  const relative = path.relative(root, resolved);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw Object.assign(new Error('Native dependency resolves outside the installed consumer'), {
      code: 'OUTSIDE_CONSUMER',
    });
  }
  return { resolved, relative: relative.split(path.sep).join('/') };
}

function manifestFor(root, filename) {
  let directory = path.dirname(filename);
  while (directory !== root && directory.startsWith(`${root}${path.sep}`)) {
    const manifestPath = path.join(directory, 'package.json');
    if (fs.existsSync(manifestPath)) {
      const { resolved } = consumerPath(root, manifestPath);
      if (fs.statSync(resolved).size > 1024 * 1024) {
        throw Object.assign(new Error('Dependency manifest exceeds the diagnostic size limit'), {
          code: 'MANIFEST_SIZE_LIMIT',
        });
      }
      const manifest = JSON.parse(fs.readFileSync(resolved, 'utf8'));
      // A nested package.json may only set module type, as in @libsql/client/lib-cjs.
      if (
        typeof manifest.name === 'string' &&
        /^[@a-z0-9/._-]{1,160}$/.test(manifest.name) &&
        typeof manifest.version === 'string' &&
        /^[0-9][a-zA-Z0-9.+-]{0,127}$/.test(manifest.version)
      ) {
        return { name: manifest.name, version: manifest.version };
      }
    }
    directory = path.dirname(directory);
  }
  return { name: 'unknown', version: 'unknown' };
}

function nativeIdentity(root, filename) {
  const { resolved, relative } = consumerPath(root, filename);
  const stat = fs.statSync(resolved);
  if (!stat.isFile() || stat.size > MAX_NATIVE_BYTES) {
    throw Object.assign(new Error('Native dependency exceeds the diagnostic size limit'), {
      code: 'NATIVE_SIZE_LIMIT',
    });
  }
  const hash = createHash('sha256');
  const fd = fs.openSync(resolved, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    let read;
    let total = 0;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      total += read;
      if (total > MAX_NATIVE_BYTES) {
        throw Object.assign(new Error('Native dependency grew beyond the diagnostic size limit'), {
          code: 'NATIVE_SIZE_LIMIT',
        });
      }
      hash.update(buffer.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return {
    path: relative,
    ...manifestFor(root, resolved),
    bytes: stat.size,
    sha256: hash.digest('hex'),
  };
}

export function recordMigrationProvenance(journal, consumerDir, packageEntry) {
  if (!journal) {
    return;
  }
  try {
    const root = fs.realpathSync(consumerDir);
    const requirePackage = createRequire(packageEntry);
    const packages = [];
    let clientEntry;
    for (const specifier of ['@libsql/client', 'drizzle-orm/libsql', 'libsql']) {
      try {
        const resolver =
          specifier === 'libsql' && clientEntry ? createRequire(clientEntry) : requirePackage;
        const entry = resolver.resolve(specifier);
        if (specifier === '@libsql/client') {
          clientEntry = entry;
        }
        const file = consumerPath(root, entry);
        packages.push({ specifier, path: file.relative, ...manifestFor(root, file.resolved) });
      } catch (error) {
        packages.push({ specifier, unavailable: errorCode(error) });
      }
    }
    const loaded = Object.keys(requirePackage.cache)
      .filter((filename) => filename.endsWith('.node'))
      .sort();
    const natives = loaded.slice(0, 16).map((filename) => {
      try {
        return nativeIdentity(root, filename);
      } catch (error) {
        return { unavailable: errorCode(error) };
      }
    });
    append(journal, {
      kind: 'provenance',
      node: process.version,
      abi: process.versions.modules,
      napi: process.versions.napi,
      platform: process.platform,
      arch: process.arch,
      packages,
      loadedNatives: natives,
      omittedNativeCount: Math.max(0, loaded.length - 16),
    });
  } catch (error) {
    append(journal, { kind: 'provenance', unavailable: errorCode(error) });
  }
}

function boundedField(value, pattern) {
  return typeof value === 'string' && value.length <= 160 && pattern.test(value)
    ? value
    : undefined;
}

// A root-relative path such as \node.exe inherits the replay process's drive.
function fullyQualified(value) {
  return (
    typeof value === 'string' &&
    path.win32.isAbsolute(value) &&
    path.win32.parse(value).root.length > 1
  );
}

// Apply identical identity and time bounds to the native query and its results.
function crashWindow(request) {
  const start = Date.parse(request?.startedAt);
  const finish = Date.parse(request?.finishedAt);
  if (
    !Number.isInteger(request?.pid) ||
    request.pid <= 0 ||
    request.pid > 0xffffffff ||
    !Number.isFinite(start) ||
    !Number.isFinite(finish) ||
    finish < start ||
    finish - start > 120_000 ||
    !fullyQualified(request?.executable)
  ) {
    return undefined;
  }
  return { start, end: finish + EVENT_GRACE_MS };
}

export function selectCrashEvents(events, request) {
  const window = crashWindow(request);
  if (!window) {
    return [];
  }
  const { pid, consumerRoot } = request;
  const executable = path.win32.normalize(request.executable).toLowerCase();
  return (Array.isArray(events) ? events : []).slice(0, MAX_EVENTS).flatMap((event) => {
    const eventTime = Date.parse(event?.time);
    if (
      !/^(?:0x[0-9a-f]+|\d+)$/i.test(event?.ProcessId) ||
      Number(event.ProcessId) !== pid ||
      !Number.isFinite(eventTime) ||
      eventTime < window.start ||
      eventTime > window.end ||
      !fullyQualified(event?.AppPath) ||
      path.win32.normalize(event.AppPath).toLowerCase() !== executable
    ) {
      return [];
    }
    let modulePath;
    if (
      fullyQualified(consumerRoot) &&
      fullyQualified(event.ModulePath) &&
      event.ModulePath.length <= 1024
    ) {
      const relative = path.win32.relative(consumerRoot, event.ModulePath);
      if (
        relative &&
        relative.length <= 512 &&
        !/[\u0000-\u001f\u007f]/.test(relative) &&
        relative !== '..' &&
        !relative.startsWith('..\\') &&
        !path.win32.isAbsolute(relative)
      ) {
        modulePath = relative.split('\\').join('/');
      }
    }
    return [
      {
        time: new Date(eventTime).toISOString(),
        processId: pid,
        application: boundedField(event.AppName, /^[a-zA-Z0-9._-]+$/),
        applicationVersion: boundedField(event.AppVersion, /^[0-9.]+$/),
        module: boundedField(event.ModuleName, /^[a-zA-Z0-9._-]+$/),
        moduleVersion: boundedField(event.ModuleVersion, /^[0-9.]+$/),
        ...(modulePath ? { modulePath } : {}),
        exceptionCode: boundedField(event.ExceptionCode, /^(?:0x)?[0-9a-fA-F]{8}$/),
        faultOffset: boundedField(event.FaultingOffset, /^(?:0x)?[0-9a-fA-F]{1,16}$/),
      },
    ];
  });
}

// Load the existing XML dependency only during failure replay, from the installed package.
function parseWindowsEvents(xml) {
  const { SaxesParser } = createRequire(import.meta.resolve('promptfoo'))('saxes');
  const parser = new SaxesParser();
  const fields = new Set([
    'ProcessId',
    'AppPath',
    'AppName',
    'AppVersion',
    'ModuleName',
    'ModuleVersion',
    'ModulePath',
    'ExceptionCode',
    'FaultingOffset',
  ]);
  const events = [];
  const stack = [];
  let event;
  let field;
  const invalid = () => {
    throw new Error('Unexpected Windows event XML');
  };
  const set = (key, value) => {
    if (Object.hasOwn(event, key)) {
      invalid();
    }
    event[key] = value;
  };
  parser.on('doctype', invalid);
  parser.on('opentag', ({ name, attributes }) => {
    if (
      field ||
      stack.length >= 16 ||
      (stack.length === 0 && name !== 'Events') ||
      (stack.length === 1 && name !== 'Event')
    ) {
      invalid();
    }
    stack.push(name);
    switch (stack.join('/')) {
      case 'Events/Event':
        event = Object.create(null);
        break;
      case 'Events/Event/System':
      case 'Events/Event/EventData':
        set(name, true);
        break;
      case 'Events/Event/System/Provider':
        set('provider', attributes.Name);
        break;
      case 'Events/Event/System/TimeCreated':
        set('time', attributes.SystemTime);
        break;
      case 'Events/Event/System/EventID':
        field = 'id';
        break;
      case 'Events/Event/EventData/Data':
        field = fields.has(attributes.Name) ? attributes.Name : undefined;
        break;
    }
    if (field) {
      set(field, '');
    }
  });
  const collectText = (text) => {
    if (field) {
      event[field] += text;
    }
  };
  parser.on('text', collectText);
  parser.on('cdata', collectText);
  parser.on('closetag', () => {
    field = undefined;
    if (stack.length === 2 && event.provider === 'Application Error' && event.id === '1000') {
      events.push(event);
    }
    stack.pop();
  });
  parser.write(xml).close();
  return events;
}

export function collectCrashEvents(
  request,
  {
    platform = process.platform,
    systemRoot = process.env.SystemRoot || process.env.WINDIR,
    execute = execFileSync,
    timeoutMs = MAX_QUERY_MS,
  } = {},
) {
  if (platform !== 'win32') {
    return { status: 'not-windows' };
  }
  const window = crashWindow(request);
  if (!window) {
    return { status: 'unavailable', reason: 'CHILD_IDENTITY' };
  }
  if (!systemRoot || !/^[a-z]:[\\/]/i.test(systemRoot)) {
    return { status: 'unavailable', reason: 'SYSTEM_ROOT' };
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_QUERY_MS) {
    return { status: 'unavailable', reason: 'BUDGET_EXHAUSTED' };
  }
  try {
    // Query the local log directly to keep PowerShell startup out of the replay budget.
    // Only normalized timestamps enter XPath. Match the PID and executable in this process.
    const [from, until] = [window.start, window.end].map((time) => new Date(time).toISOString());
    const filter = `*[System[Provider[@Name='Application Error'] and EventID=1000 and TimeCreated[@SystemTime >= '${from}' and @SystemTime <= '${until}']]]`;
    const systemDir = path.win32.join(systemRoot, 'System32');
    const output = execute(
      path.win32.join(systemDir, 'wevtutil.exe'),
      [
        'qe',
        'Application',
        `/q:${filter}`,
        '/rd:true',
        `/c:${MAX_EVENTS}`,
        '/f:xml',
        '/e:Events',
        '/uni:true',
      ],
      {
        cwd: systemDir,
        env: { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: systemDir },
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: timeoutMs,
        maxBuffer: 64 * 1024,
        windowsHide: true,
      },
    );
    const xml = new TextDecoder('utf-16le', { fatal: true }).decode(output);
    const events = selectCrashEvents(parseWindowsEvents(xml), request);
    return { status: events.length ? 'matched' : 'no-match', events };
  } catch (error) {
    return { status: 'unavailable', reason: errorCode(error) };
  }
}

export function recordMigrationFailure(journal, error, startedAt) {
  const status = Number.isInteger(error?.status) ? error.status >>> 0 : undefined;
  append(journal, {
    kind: 'child-failure',
    childPid: Number.isInteger(error?.pid) ? error.pid : undefined,
    startedAt,
    finishedAt: new Date().toISOString(),
    status,
    statusHex: status === undefined ? undefined : `0x${status.toString(16).padStart(8, '0')}`,
  });
}
