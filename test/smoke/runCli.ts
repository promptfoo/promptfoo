import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterAll, beforeAll, expect } from 'vitest';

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

export function setupOutputDir(dir: string) {
  beforeAll(() => {
    fs.mkdirSync(dir, { recursive: true });
  });
  afterAll(() => {
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

export function runCli(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number } = {},
): { stdout: string; stderr: string; exitCode: number } {
  const result = spawnSync('node', [CLI_PATH, ...args], {
    cwd: options.cwd || ROOT_DIR,
    encoding: 'utf-8',
    env: { ...process.env, ...options.env, NO_COLOR: '1' },
    timeout: options.timeout || 60000,
  });

  return {
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    exitCode: result.status ?? 1,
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
  expect(exitCode).toBe(0);
  for (const message of rejectStderr) {
    expect(stderr).not.toContain(message);
  }
  return JSON.parse(fs.readFileSync(outputPath, 'utf-8'));
}
