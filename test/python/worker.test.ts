import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { MAX_STDERR_BUFFER_LENGTH, PythonStderrLogger } from '../../src/python/stderr';
import { PythonWorker } from '../../src/python/worker';
import { createTempDir, removeTempDir } from '../util/utils';

vi.mock('../../src/logger', () => ({
  default: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
afterEach(() => vi.clearAllMocks());

describe('Python stderr stream', () => {
  const traceback = 'Traceback (most recent call last):';
  it('routes complete logging records by severity across partial headers, UTF-8 and carriage returns', () => {
    const stream = new PythonStderrLogger();
    const text = Buffer.from('FO:root:error in café');
    stream.handleData('IN');
    stream.handleData(text.subarray(0, -1));
    expect(logger.info).not.toHaveBeenCalled();
    stream.handleData(text.subarray(-1));
    stream.handleData(
      '\rDEBUG:error budget\rWARNING:urllib3:pool full\nERROR:one-line error\n  progress\r',
    );
    stream.flush();
    expect(logger.info).toHaveBeenCalledExactlyOnceWith('INFO:root:error in café');
    expect(logger.debug).toHaveBeenCalledExactlyOnceWith('DEBUG:error budget');
    expect(logger.error).toHaveBeenCalledExactlyOnceWith('ERROR:one-line error');
    expect(vi.mocked(logger.warn).mock.calls).toEqual([
      ['WARNING:urllib3:pool full'],
      ['  progress'],
    ]);
  });

  it('preserves traceback severity across split CRLF, chained errors and an indented log-like source line', () => {
    const stream = new PythonStderrLogger();
    const chain = 'During handling of the above exception, another exception occurred:';
    stream.handleData(traceback + '\r');
    stream.handleData(
      '\n  File "x", line 1\r\n    INFO: source\nValueError: inner\n\n' +
        chain +
        '\n\n' +
        traceback +
        '\nRuntimeError: outer\n',
    );
    stream.handleData('progress from the next call\n');
    expect(vi.mocked(logger.error).mock.calls.map(([line]) => line)).toEqual([
      traceback,
      '  File "x", line 1',
      '    INFO: source',
      'ValueError: inner',
      chain,
      traceback,
      'RuntimeError: outer',
    ]);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('progress from the next call');
  });

  it('flushes an unterminated traceback and starts the next stream with fresh state', () => {
    const stream = new PythonStderrLogger();
    stream.handleData(traceback + '\n  final frame');
    stream.flush();
    stream.handleData('  next process\n');
    expect(logger.error).toHaveBeenCalledWith('  final frame');
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith('  next process');
  });

  it('bounds an unterminated line before the process exits', () => {
    const stream = new PythonStderrLogger();
    const limit = 'x'.repeat(MAX_STDERR_BUFFER_LENGTH);
    stream.handleData(limit);
    expect(logger.warn).toHaveBeenCalledExactlyOnceWith(limit);
    stream.handleData('tail\r');
    stream.flush();
    expect(logger.warn).toHaveBeenLastCalledWith('tail');
  });
});

describe('persistent Python worker', () => {
  let directory: string;
  const workers: PythonWorker[] = [];
  beforeEach(() => {
    directory = createTempDir();
  });
  afterEach(async () => {
    await Promise.all(workers.splice(0).map((w) => w.shutdown()));
    removeTempDir(directory);
    vi.unstubAllEnvs();
  });
  async function start(body: string, timeout = 5000) {
    const file = path.join(directory, 'provider' + workers.length + '.py');
    writeFileSync(file, body);
    const worker = new PythonWorker(file, 'call_api', undefined, timeout);
    workers.push(worker);
    await worker.initialize();
    return worker;
  }

  it('finishes cleanup when the validated interpreter is no longer available', async () => {
    const missing = path.join(directory, 'missing-python');
    const worker = new PythonWorker('unused.py', 'call_api', missing);
    workers.push(worker);
    await expect(worker.initialize(missing)).rejects.toThrow(/ENOENT/);
    await worker.shutdown();
    expect(worker.isReady()).toBe(false);
  });

  it('routes real Python logging and flushes the final buffered line when the worker closes', async () => {
    const worker = await start(`import logging,sys
logging.basicConfig(level=logging.INFO)
def call_api():
    logging.info("starting")
    logging.warning("retry")
    sys.stderr.write("DEBUG:last line")
    return "response"
`);
    expect(await worker.call('call_api', [])).toBe('response');
    await worker.shutdown();
    expect(logger.info).toHaveBeenCalledWith(expect.stringContaining('INFO:root:starting'));
    expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining('WARNING:root:retry'));
    expect(logger.debug).toHaveBeenCalledWith(expect.stringContaining('DEBUG:last line'));
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('keeps file defaults separate for concurrent Python workers', async () => {
    const key = 'PROMPTFOO_TEST_SOURCE';
    vi.stubEnv(key, 'host');
    const outputs = await Promise.all(
      ['one', 'two'].map((value) =>
        cliState.withEnvFileOverrides({ [key]: value }, async () => {
          const worker = await start(
            'import os\ndef call_api():\n    return os.environ["PROMPTFOO_TEST_SOURCE"]',
          );
          return worker.call('call_api', []);
        }),
      ),
    );
    expect(outputs).toEqual(['one', 'two']);
    expect(process.env[key]).toBe('host');
  });

  it('fails startup promptly for an unimportable script', async () => {
    await expect(start('raise RuntimeError("invalid module")')).rejects.toThrow(
      /before becoming ready.*exit code 1/,
    );
  });

  it('settles an interrupted dispatch and rejects later calls after shutdown', async () => {
    const worker = await start('def call_api():\n    return 1');
    const dispatched = worker.call('call_api', []);
    const stopped = worker.shutdown();
    await expect(dispatched).rejects.toThrow(/shutting down/);
    await stopped;
    expect(worker.isReady()).toBe(false);
    await expect(worker.call('call_api', [])).rejects.toThrow(/shutting down/);
  });

  it('waits for a timed-out worker ignoring interrupts to die before shutdown resolves', async () => {
    const worker = await start(
      `import signal, os, time
from pathlib import Path
signal.signal(signal.SIGINT, signal.SIG_IGN)
signal.signal(signal.SIGTERM, signal.SIG_IGN)
Path(__file__).with_name("worker.pid").write_text(str(os.getpid()))
def call_api():
    time.sleep(60)
`,
      1000,
    );
    const pid = Number(readFileSync(path.join(directory, 'worker.pid'), 'utf8'));
    expect(pid).toBeGreaterThan(0);
    await expect(worker.call('call_api', [])).rejects.toThrow(/timed out/);
    await worker.shutdown();
    expect(() => process.kill(pid, 0)).toThrow();
  });
});
