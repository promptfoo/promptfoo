import fs from 'fs';
import os from 'os';
import path from 'path';

import { afterEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import logger from '../../src/logger';
import { runPythonCode } from '../../src/python/wrapper';
import { mockProcessEnv } from '../util/utils';

afterEach(() => {
  vi.restoreAllMocks();
});

it.each(['success', 'failure'])(
  'runs the supplied function once and removes its private files after %s',
  async (outcome) => {
    const debug = vi.spyOn(logger, 'debug');
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'inline-python-test-'));
    const record = path.join(directory, 'calls.jsonl');
    const code = `
import json
import os
import sys

def render(product, record, outcome):
    files = [__file__, *sys.argv[-2:]]
    with open(record, "a", encoding="utf-8") as calls:
        print(json.dumps(files), file=calls)
    if os.name != "nt":
        for file in files:
            assert os.stat(file).st_mode & 0o777 == 0o600
            assert os.stat(os.path.dirname(file)).st_mode & 0o777 == 0o700
    if outcome == "failure":
        raise ValueError("inline function failed")
    return product.replace("input", "result")
`;
    try {
      const result = runPythonCode(code, 'render', ['Product® secret-input', record, outcome]);
      if (outcome === 'success') {
        await expect(result).resolves.toBe('Product® secret-result');
      } else {
        await expect(result).rejects.toThrow('inline function failed');
      }
      expect(JSON.stringify(debug.mock.calls)).not.toMatch(/secret-input|secret-result/);
      const calls = fs.readFileSync(record, 'utf8').trim().split(/\r?\n/);
      expect(calls).toHaveLength(1);
      const files = JSON.parse(calls[0]);
      expect(files).toHaveLength(3);
      for (const file of files) {
        expect(fs.existsSync(path.dirname(file))).toBe(false);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  },
);

it('passes a scoped environment variable to the child and routes its stderr by severity', async () => {
  const restore = mockProcessEnv({ PROMPTFOO_REVIEW_ENV_PROBE: 'host' });
  const info = vi.spyOn(logger, 'info');
  const warn = vi.spyOn(logger, 'warn');
  const error = vi.spyOn(logger, 'error');
  const code = `
import os
import sys

def report():
    print("INFO: loaded", file=sys.stderr)
    print("WARNING: slow", file=sys.stderr, end="")
    return os.environ["PROMPTFOO_REVIEW_ENV_PROBE"]
`;
  try {
    const result = await cliState.withEnvFileOverrides({ PROMPTFOO_REVIEW_ENV_PROBE: 'file' }, () =>
      runPythonCode(code, 'report', []),
    );
    expect(result).toBe('file');
    expect(process.env.PROMPTFOO_REVIEW_ENV_PROBE).toBe('host');
    expect(info).toHaveBeenCalledWith('INFO: loaded');
    expect(warn).toHaveBeenCalledWith('WARNING: slow');
    expect(error).not.toHaveBeenCalled();
  } finally {
    restore();
  }
});
