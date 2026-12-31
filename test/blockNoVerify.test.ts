import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

// Both versions declare the same bin name. Match the explicit CLI paths in .claude/settings.json.
const hookPaths = [
  'node_modules/block-no-verify/dist/cli.js',
  'node_modules/block-no-verify-compat/dist/cli.js',
];

function runHook(path: string, command: string) {
  const hookCli = fileURLToPath(new URL(`../${path}`, import.meta.url));
  // These command strings are input data for the configured hook, never executed by a shell.
  const result = spawnSync(process.execPath, [hookCli], {
    encoding: 'utf8',
    input: JSON.stringify({
      hook_event_name: 'PreToolUse',
      tool_name: 'Bash',
      tool_input: { command },
      session_id: 'hook-regression',
      tool_use_id: 'hook-regression',
      cwd: process.cwd(),
    }),
    timeout: 5_000,
    killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024,
    windowsHide: true,
  });
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect([0, 2]).toContain(result.status);
  return { status: result.status, output: JSON.parse(result.stdout), stderr: result.stderr };
}

function expectBlocked(result: ReturnType<typeof runHook>) {
  expect(result.status).toBe(2);
  expect(result.output).toEqual({
    decision: 'block',
    reason: expect.stringContaining('BLOCKED'),
  });
  expect(result.stderr).toContain('BLOCKED');
}

describe('contributor command hook', () => {
  it('registers each CLI for Bash, independent of which bin npm links', () => {
    const settings = JSON.parse(
      readFileSync(new URL('../.claude/settings.json', import.meta.url), 'utf8'),
    );
    expect(settings.hooks.PreToolUse).toContainEqual({
      matcher: 'Bash',
      hooks: hookPaths.map((path) => ({
        type: 'command',
        command: `node "$CLAUDE_PROJECT_DIR/${path}"`,
      })),
    });
  });

  it('enforces the legacy Husky check in the upgraded CLI alone', () => {
    expectBlocked(runHook(hookPaths[0], 'HUSKY_SKIP_HOOKS=false git commit --dry-run'));
  });

  it.each([
    ['a process priority option', 'nice -n 5 git commit -m "message"'],
    ['a PowerShell comparison', 'if ($x -ne $null) { git commit -m "message" }'],
    ['an earlier PowerShell statement', 'if ($code -ne 0) { exit 1 }\ngit commit -m "message"'],
  ])('allows %s before git in the upgraded CLI', (_description, command) => {
    // The compatibility hook remains for separate bypass coverage; this checks the upgraded CLI.
    const result = runHook(hookPaths[0], command);
    expect(result.status).toBe(0);
    expect(result.output).toEqual({});
  });

  it.each([
    ['a process priority option', 'nice -n 5 git push --no-verify'],
    ['a PowerShell comparison', 'if ($x -ne $null) { git commit -n -m "message" }'],
    ['an earlier PowerShell statement', 'if ($code -ne 0) { exit 1 }\ngit commit -nm "message"'],
  ])('still blocks a git bypass after %s in the upgraded CLI', (_description, command) => {
    expectBlocked(runHook(hookPaths[0], command));
  });

  it.each(['-n', '--no-verify'])('blocks %s read before git and expanded later', (flag) => {
    expectBlocked(
      runHook(hookPaths[0], `read -r option <<< ${flag}\ngit commit -m message $option`),
    );
  });

  it.each([
    ['a command substitution', 'git commit -m "note `HUSKY=0 git commit -m inner`"'],
    // Bash removes the trailing X, leaving the prohibited flag as a separate argument.
    ['a pattern-removal expansion', 'r=--no-verifyX; git commit ${r%[ X]} -m x'],
  ])('blocks a hook bypass inside %s', (_description, command) => {
    // Claude Code stops the tool call if either PreToolUse hook blocks it.
    const results = hookPaths.map((path) => runHook(path, command));
    const result = results.find(({ status }) => status === 2) ?? results[0];

    expectBlocked(result);
  });

  it.each([
    ['an unrelated environment variable', 'OTHER_HUSKY_SKIP_HOOKS=false git commit --dry-run'],
    ['single-quoted command text', "git commit -m 'note `HUSKY=0 git commit -m inner`'"],
    ['single-quoted pattern removal', "git commit -m 'literal ${r%[ X]}'"],
    ['a flag mentioned in a commit message', 'git commit -am "--no-verify"'],
  ])('allows %s in both hooks', (_description, command) => {
    for (const path of hookPaths) {
      const result = runHook(path, command);
      expect(result.status).toBe(0);
      expect(result.output).toEqual({});
    }
  });
});
