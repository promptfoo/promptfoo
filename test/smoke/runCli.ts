import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { beforeAll, expect } from 'vitest';

export const ROOT_DIR = path.resolve(__dirname, '../..');
export const CLI_PATH = path.join(ROOT_DIR, 'dist/src/main.js');
export const ENTRYPOINT_PATH = path.join(ROOT_DIR, 'dist/src/entrypoint.js');
export const FIXTURES_DIR = path.join(__dirname, 'fixtures');
export const CONFIGS_DIR = path.join(FIXTURES_DIR, 'configs');

export function checkBuiltCli() {
  if (!fs.existsSync(CLI_PATH)) {
    throw new Error(`Built CLI not found at ${CLI_PATH}. Run 'npm run build' first.`);
  }
}

export function setupOutputDir() {
  const dir = path.join(__dirname, `.temp-output-${randomUUID()}`);
  beforeAll(() => {
    checkBuiltCli();
    fs.mkdirSync(dir);
    return () => fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

export function runCli(
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeout?: number;
    nodeExecutable?: string;
    entrypoint?: boolean;
  } = {},
): { stdout: string; stderr: string; exitCode: number } {
  const script = options.entrypoint ? ENTRYPOINT_PATH : CLI_PATH;
  const result = spawnSync(options.nodeExecutable ?? process.execPath, [script, ...args], {
    cwd: options.cwd ?? ROOT_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ...options.env, NO_COLOR: '1' },
    timeout: options.timeout ?? 60000,
  });

  if (result.status === null || result.error) {
    throw result.error ?? new Error(`CLI terminated by ${result.signal}`);
  }
  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: result.status,
  };
}

export function runEvalFixture(
  configFile: string,
  outputPath: string,
  {
    cwd,
    flags = [],
    rejectStderr = [],
  }: { cwd?: string; flags?: string[]; rejectStderr?: string[] } = {},
) {
  const config = path.join(CONFIGS_DIR, configFile);
  const args = ['eval', '-c', config, ...flags, '-o', outputPath, '--no-cache'];
  const { exitCode, stderr } = runCli(args, { cwd });
  expect(exitCode, stderr).toBe(0);
  for (const message of rejectStderr) {
    expect(stderr).not.toContain(message);
  }
  return JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
}
