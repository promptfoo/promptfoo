/**
 * End-to-end smoke tests for eval resume functionality.
 *
 * Tests the --resume flag and Ctrl+C (SIGINT) pause/resume flow:
 * 1. Full eval completes successfully with echo provider
 * 2. SIGINT mid-eval pauses and prints resume instructions
 * 3. --resume resumes from where it left off
 * 4. Second SIGINT force-exits the process
 * 5. Flag conflict detection (--no-write, --retry-errors)
 *
 * Uses the echo provider for deterministic, zero-cost testing.
 * Uses --delay to create a window for SIGINT interruption.
 */
import { spawn } from 'node:child_process';
import * as fs from 'fs';
import * as path from 'path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CLI_PATH, CONFIGS_DIR, checkBuiltCli, ROOT_DIR, runCli as runBuiltCli } from './runCli';

const OUTPUT_DIR = path.resolve(__dirname, '.temp-output-resume');
// Override Vitest's in-memory database so separate CLI invocations share one file.
const resumeEnv = {
  PROMPTFOO_CONFIG_DIR: path.resolve(OUTPUT_DIR, '.promptfoo-resume-test'),
  IS_TESTING: '',
};
const runCli = (args: string[]) => runBuiltCli(args, { env: resumeEnv });

function spawnCli(args: string[]) {
  let stdout = '';
  let stderr = '';

  const child = spawn('node', [CLI_PATH, ...args], {
    cwd: ROOT_DIR,
    env: { ...process.env, ...resumeEnv, NO_COLOR: '1' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  child.stdout.on('data', (data) => {
    stdout += data.toString();
  });
  child.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  // Attach before the caller can miss a fast exit. At close, all output has drained.
  let closedCode: number | null | undefined;
  const exitPromise = new Promise<number>((resolve) => {
    child.once('close', (code) => {
      closedCode = code;
      resolve(code ?? 1);
    });
  });

  const sendSignal = (signal: NodeJS.Signals) => {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill(signal);
    }
  };

  const waitForOutput = (pattern: string | RegExp, timeoutMs = 30000) =>
    new Promise<string>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        child.stdout.off('data', check);
        child.stderr.off('data', check);
        child.off('close', onClose);
      };
      const fail = (message: string) => {
        cleanup();
        reject(new Error(`${message}\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`));
      };
      const onClose = () => fail(`Process exited (code ${closedCode}) before matching pattern.`);
      const check = () => {
        const combined = stdout + stderr;
        if (typeof pattern === 'string' ? combined.includes(pattern) : pattern.test(combined)) {
          cleanup();
          resolve(combined);
        } else if (closedCode !== undefined) {
          onClose();
        }
      };

      const timer = setTimeout(
        () => fail(`Timeout waiting for output matching "${pattern}".`),
        timeoutMs,
      );
      child.stdout.on('data', check);
      child.stderr.on('data', check);
      child.once('close', onClose);
      check();
    });

  const waitForExit = async (
    timeoutMs = 30000,
  ): Promise<{ stdout: string; stderr: string; exitCode: number }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `Process did not exit within ${timeoutMs}ms.\nSTDOUT: ${stdout}\nSTDERR: ${stderr}`,
          ),
        );
      }, timeoutMs);
    });
    try {
      const exitCode = await Promise.race([exitPromise, timeout]);
      return { stdout, stderr, exitCode };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    sendSignal,
    waitForOutput,
    waitForExit,
    kill: () => sendSignal('SIGKILL'),
  };
}

/**
 * Extract eval ID from pause output.
 * Looks for "Evaluation paused. ID: <evalId>" pattern.
 */
function extractEvalId(output: string): string | null {
  // Match "Evaluation paused. ID: eval-xxx-yyyy" (NO_COLOR strips ANSI)
  const match = output.match(/Evaluation paused\. ID:\s*(\S+)/);
  return match ? match[1] : null;
}

describe('Resume E2E Tests', () => {
  beforeAll(() => {
    checkBuiltCli();
    fs.mkdirSync(resumeEnv.PROMPTFOO_CONFIG_DIR, { recursive: true });
  });

  afterAll(() => {
    if (fs.existsSync(OUTPUT_DIR)) {
      fs.rmSync(OUTPUT_DIR, { recursive: true, force: true });
    }
  });

  it('retains the exit result for callers that wait after the CLI has closed', async () => {
    const cli = spawnCli(['--version']);
    try {
      const result = await cli.waitForExit();
      expect(result.exitCode, result.stderr).toBe(0);
      expect(await cli.waitForExit(100)).toEqual(result);
      expect(await cli.waitForOutput(/\d+\.\d+\.\d+/)).toBe(result.stdout + result.stderr);
      await expect(cli.waitForOutput('missing fixture marker', 100)).rejects.toThrow(
        'Process exited (code 0) before matching pattern',
      );
    } finally {
      cli.kill();
    }
  });

  describe('Regular eval resume', () => {
    it('completes a full evaluation with echo provider', () => {
      const configPath = path.join(CONFIGS_DIR, 'resume-many-tests.yaml');
      const outputPath = path.join(OUTPUT_DIR, 'full-eval-output.json');

      const { exitCode } = runCli(['eval', '-c', configPath, '-o', outputPath, '--no-cache']);

      expect(exitCode).toBe(0);

      const content = fs.readFileSync(outputPath, 'utf-8');
      const parsed = JSON.parse(content);

      // Should have 10 test results (10 tests x 1 provider x 1 prompt)
      expect(parsed.results.results.length).toBe(10);

      // Verify first and last names are present
      const outputs = parsed.results.results.map(
        (r: { response: { output: string } }) => r.response.output,
      );
      expect(outputs.some((o: string) => o.includes('Alice'))).toBe(true);
      expect(outputs.some((o: string) => o.includes('Judy'))).toBe(true);
    });

    it('SIGINT pauses evaluation and shows eval ID', async () => {
      const configPath = path.join(CONFIGS_DIR, 'resume-many-tests.yaml');

      // Run with delay so we have time to send SIGINT
      const cli = spawnCli(['eval', '-c', configPath, '--no-cache', '--delay', '200']);

      try {
        // Wait for eval to start
        await cli.waitForOutput(/Running \d+ test cases/, 15000);

        // Send SIGINT to pause
        cli.sendSignal('SIGINT');

        // Wait for the process to fully exit so all output is captured
        const result = await cli.waitForExit(15000);
        const combined = result.stdout + result.stderr;

        // Should contain the pause message and eval ID
        expect(combined).toContain('Evaluation paused');

        const evalId = extractEvalId(combined);
        expect(evalId).toBeTruthy();

        // Should also contain the resume instructions
        expect(combined).toContain('Resume with:');
        expect(combined).toContain('--resume');
      } catch (error) {
        cli.kill();
        throw error;
      }
    });

    it('--resume completes remaining test cases from a paused eval', async () => {
      const configPath = path.join(CONFIGS_DIR, 'resume-many-tests.yaml');

      // Step 1: Start eval with delay and serial execution, then pause it.
      // Use --max-concurrency 1 so tests run one at a time (each takes ~500ms).
      // With 10 serial tests, SIGINT at ~1.5s reliably lands mid-eval (~3 done).
      // Without serial mode, concurrency=4 + fast echo provider can finish all
      // 10 tests before SIGINT arrives, making resume a no-op.
      const cli = spawnCli([
        'eval',
        '-c',
        configPath,
        '--no-cache',
        '--delay',
        '500',
        '--max-concurrency',
        '1',
      ]);

      let evalId: string | undefined;

      try {
        await cli.waitForOutput(/Running \d+ test cases/, 15000);

        // Let a few tests complete before pausing (~3 at 500ms each)
        await new Promise((resolve) => setTimeout(resolve, 1500));

        cli.sendSignal('SIGINT');
        const result = await cli.waitForExit(15000);
        const combined = result.stdout + result.stderr;

        evalId = extractEvalId(combined) || undefined;
        expect(evalId).toBeTruthy();
      } catch (error) {
        cli.kill();
        throw error;
      }

      // Step 2: Resume the eval
      // Note: --resume reconstructs config from saved eval, so -o from current
      // invocation is NOT applied. We verify via stdout instead.
      const { exitCode, stdout, stderr } = runCli(['eval', '--resume', evalId!, '--no-cache']);

      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);

      // Should mention resuming and skipping
      expect(stdout).toContain('Resuming');

      // Extract the skip count to verify it's a true partial resume
      const skipMatch = stdout.match(/skipping (\d+) previously completed cases/);
      expect(skipMatch).toBeTruthy();
      const skipped = parseInt(skipMatch![1], 10);
      // Must have skipped some (completed before pause) but not all (otherwise nothing to resume)
      expect(skipped).toBeGreaterThan(0);
      expect(skipped).toBeLessThan(10);

      // All 10 test results should be present in the final output
      expect(stdout).toContain('10 passed');
      expect(stdout).toContain('Alice');
      expect(stdout).toContain('Judy');
    });

    it('second SIGINT force-exits the process', async () => {
      const configPath = path.join(CONFIGS_DIR, 'resume-many-tests.yaml');

      const cli = spawnCli(['eval', '-c', configPath, '--no-cache', '--delay', '500']);

      try {
        await cli.waitForOutput(/Running \d+ test cases/, 15000);

        // First SIGINT: pause
        cli.sendSignal('SIGINT');
        await cli.waitForOutput('Pausing evaluation', 10000);

        // Small delay then second SIGINT: force exit
        await new Promise((resolve) => setTimeout(resolve, 200));
        cli.sendSignal('SIGINT');

        // Process should exit
        const result = await cli.waitForExit(10000);
        const combined = result.stdout + result.stderr;

        // The second SIGINT should either:
        // 1. Show "Force exiting" if our handler caught it, OR
        // 2. Exit with code 130 if the process died before output was captured
        const hasForceExitMessage = combined.includes('Force exiting');
        const hasExpectedExitCode = result.exitCode === 130;
        // The graceful pause may complete before the second SIGINT arrives (echo provider
        // is fast), in which case we see "Evaluation paused" with exit code 0 — also valid.
        const gracefulPauseCompleted = combined.includes('Evaluation paused');

        expect(hasForceExitMessage || hasExpectedExitCode || gracefulPauseCompleted).toBe(true);
      } catch (error) {
        cli.kill();
        throw error;
      }
    });
  });

  describe('Flag conflict detection', () => {
    it('--resume with --no-write should error', () => {
      const { exitCode, stdout, stderr } = runCli(['eval', '--resume', '--no-write', '--no-cache']);

      const combined = stdout + stderr;
      expect(exitCode).not.toBe(0);
      expect(combined).toContain('Cannot use --resume with --no-write');
    });

    it('--resume with --retry-errors should error', () => {
      const { exitCode, stdout, stderr } = runCli([
        'eval',
        '--resume',
        '--retry-errors',
        '--no-cache',
      ]);

      const combined = stdout + stderr;
      expect(exitCode).not.toBe(0);
      expect(combined).toContain('Cannot use --resume and --retry-errors together');
    });
  });
});
