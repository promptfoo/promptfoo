import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import cliState from '../../src/cliState';
import { doValidate } from '../../src/commands/validate';
import logger from '../../src/logger';
import { OpenAICodexSDKProvider } from '../../src/providers/openai/codex-sdk';
import * as codexProcess from '../../src/providers/openai/codexProcess';
import { createTempDir, removeTempDir } from '../util/utils';

afterEach(() => vi.restoreAllMocks());

function tempDir() {
  const dir = createTempDir();
  onTestFinished(() => removeTempDir(dir));
  return dir;
}

it('reports the supplied config path verbatim when schema validation fails', async () => {
  const dir = tempDir();
  const file = dir + '\\bad.json';
  fs.writeFileSync(
    path.join(dir, 'bad.json'),
    JSON.stringify({
      prompts: ['hello'],
      providers: ['echo'],
      evaluateOptions: { maxConcurrency: 'invalid' },
    }),
  );
  const exitCode = process.exitCode;
  const base = cliState.basePath;
  onTestFinished(() => {
    process.exitCode = exitCode;
    cliState.basePath = base;
  });
  const error = vi.spyOn(logger, 'error');
  await doValidate({ config: [file] }, {}, undefined);
  expect(error).toHaveBeenCalledWith(expect.stringContaining('Config file path(s): ' + file));
});

it('reports the Codex working directory verbatim when it lacks a Git repository', async () => {
  // A checkout may contain the test runner's temp directory.
  vi.spyOn(codexProcess, 'findGitRepositoryRoot').mockReturnValue(undefined);
  const workingDir = path.join(tempDir(), 'workspace\\test');
  fs.mkdirSync(workingDir, { recursive: true });
  const provider = new OpenAICodexSDKProvider({ config: { working_dir: workingDir } });
  const result = await provider.callApi('hello');
  expect(result.error).toContain(
    'Working directory ' + workingDir + ' is not inside a Git repository.',
  );
});
