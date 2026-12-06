import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { disableCache, enableCache, isCacheEnabled } from '../../src/cache';
import cliState from '../../src/cliState';
import { doValidate, doValidateTarget } from '../../src/commands/validate';
import logger from '../../src/logger';
import * as codexProcess from '../../src/providers/openai/codexProcess';
import { createTempDir, removeTempDir } from '../util/utils';

afterEach(() => vi.restoreAllMocks());

function fixture() {
  const dir = createTempDir();
  const exitCode = process.exitCode;
  const base = cliState.basePath;
  const cacheEnabled = isCacheEnabled();
  onTestFinished(() => {
    process.exitCode = exitCode;
    cliState.basePath = base;
    if (cacheEnabled) {
      enableCache();
    } else {
      disableCache();
    }
    removeTempDir(dir);
  });
  return { dir, error: vi.spyOn(logger, 'error') };
}

it('reports the supplied config path verbatim when schema validation fails', async () => {
  const { dir, error } = fixture();
  const file = dir + '\\bad.json';
  fs.writeFileSync(
    path.join(dir, 'bad.json'),
    JSON.stringify({
      prompts: ['hello'],
      providers: ['echo'],
      evaluateOptions: { maxConcurrency: 'invalid' },
    }),
  );
  await doValidate({ config: [file] }, {}, undefined);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Config file path(s): ' + file));
});

it('reports the Codex working directory verbatim when it lacks a Git repository', async () => {
  const { dir, error } = fixture();
  // A checkout may contain the test runner's temp directory.
  vi.spyOn(codexProcess, 'findGitRepositoryRoot').mockReturnValue(undefined);
  const workingDir = path.join(dir, 'workspace\\test');
  fs.mkdirSync(workingDir, { recursive: true });
  const file = path.join(dir, 'target.json');
  fs.writeFileSync(
    file,
    JSON.stringify({
      prompts: ['hello'],
      providers: [{ id: 'openai:codex-sdk', config: { working_dir: workingDir } }],
    }),
  );
  await doValidateTarget({ config: file }, {});
  expect(error).toHaveBeenCalledWith(
    expect.stringContaining('Working directory ' + workingDir + ' is not inside a Git repository.'),
  );
});
