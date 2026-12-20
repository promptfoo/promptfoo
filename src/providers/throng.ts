import { execFile } from 'node:child_process';
import path from 'node:path';

import { providerRegistry } from './providerRegistry';

type PlanResult = { output: string; error?: never } | { error: string; output?: never };

/** One fresh, read-only Throng turn per evaluation. Never resume another test's session. */
export class ThrongProvider {
  private readonly model: string;
  private readonly running = new Map<AbortController, Promise<void>>();

  constructor(
    providerPath: string,
    private readonly approvedRoot: string | undefined,
    private readonly getProcessEnv: () => NodeJS.ProcessEnv,
    private readonly providerId: string = providerPath,
  ) {
    const match = /^throng:plan:(ollama\/[\w][\w./:-]*)$/.exec(providerPath);
    if (!match || /cloud$/i.test(providerPath)) {
      throw new Error(
        'Expected throng:plan:ollama/<local-model> (including an optional model tag)',
      );
    }
    this.model = match[1];
  }

  id() {
    return this.providerId;
  }

  cleanup() {
    for (const controller of this.running.keys()) {
      controller.abort();
    }
  }

  async shutdown() {
    this.cleanup();
    await Promise.all(this.running.values());
  }

  async callApi(
    prompt: string,
    _context?: unknown,
    options?: { abortSignal?: AbortSignal },
  ): Promise<PlanResult> {
    // Require an operator-selected directory outside the provider configuration.
    // A downloaded eval must not choose which checkout the agent can inspect.
    const caller = options?.abortSignal;
    caller?.throwIfAborted();
    const root = this.approvedRoot;
    if (!root || !path.isAbsolute(root)) {
      return {
        error:
          'Set PROMPTFOO_THRONG_ROOT to the absolute path of a trusted checkout to allow Throng to run.',
      };
    }

    const controller = new AbortController();
    const signal = caller ? AbortSignal.any([controller.signal, caller]) : controller.signal;
    let finish!: () => void;
    this.running.set(
      controller,
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    providerRegistry.register(this);
    let failure = 'Could not resolve Throng. Check the mise installation and network access.';
    try {
      // Resolve invocation-local tool settings per call, independently of checkout consent.
      const env = this.getProcessEnv();
      // Resolve the binary so cancelling on Windows stops the agent, not just a wrapper.
      const release = 'aqua:Mattbusel/throng@0.5.20';
      const mise = (args: string[]) => run('mise', ['--no-config', ...args], signal, env);
      await mise(['install', release]);
      const binary = (await mise(['which', '--tool', release, 'throng'])).trim();
      if (!path.isAbsolute(binary)) {
        return { error: 'Could not locate the Throng executable.' };
      }

      failure = 'Throng process failed or timed out.';
      const output = await run(
        binary,
        ['--mode', 'plan', '--model', this.model, '--repo', root, '--json', '-p', '-'],
        signal,
        env,
        prompt,
      );
      signal.throwIfAborted();
      return parseResult(output);
    } catch (error) {
      // A paused evaluation must stay resumable instead of recording a provider error.
      caller?.throwIfAborted();
      if (controller.signal.aborted) {
        return { error: 'Throng evaluation cancelled' };
      }
      return {
        error:
          error instanceof PromptDeliveryError ? 'Could not deliver the Throng prompt.' : failure,
      };
    } finally {
      this.running.delete(controller);
      finish();
      if (this.running.size === 0) {
        providerRegistry.unregister(this);
      }
    }
  }
}

class PromptDeliveryError extends Error {}

function run(
  command: string,
  args: string[],
  signal: AbortSignal,
  env: NodeJS.ProcessEnv,
  prompt?: string,
): Promise<string> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let deliveryFailed = false;
    // execFile's built-in abort reports AbortError before close. Kill explicitly
    // and let the close callback settle the call so cleanup still owns the child.
    const stop = () => child.kill('SIGKILL');
    const child = execFile(
      command,
      args,
      {
        env,
        encoding: 'utf8',
        timeout: prompt === undefined ? 120_000 : 300_000,
        killSignal: 'SIGKILL',
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout) => {
        signal.removeEventListener('abort', stop);
        if (deliveryFailed) {
          reject(new PromptDeliveryError());
        } else if (error) {
          reject(error);
        } else {
          resolve(stdout);
        }
      },
    );
    signal.addEventListener('abort', stop, { once: true });
    if (prompt !== undefined) {
      child.stdin?.on('error', () => {
        deliveryFailed = true;
        stop();
      });
      child.stdin?.end(prompt);
    }
  });
}

function parseResult(stdout: string): PlanResult {
  const lines = stdout.trimEnd();
  try {
    const result = JSON.parse(lines.slice(lines.lastIndexOf('\n') + 1));
    const text = result?.outcome?.text;
    if (
      result?.type === 'result' &&
      result.exit_code === 0 &&
      !result.outcome?.stopped &&
      typeof text === 'string' &&
      text.trim()
    ) {
      return { output: text };
    }
  } catch {
    // The CLI may have terminated before writing its final JSONL record.
  }
  return { error: 'Throng returned no complete plan.' };
}
