import { execFile } from 'node:child_process';
import path from 'node:path';

import type {
  ApiProvider,
  CallApiContextParams,
  CallApiOptionsParams,
  ProviderResponse,
} from '../types/providers';

/** One fresh, read-only Throng turn per evaluation. Never resume another test's session. */
export class ThrongProvider implements ApiProvider {
  private readonly model: string;
  private readonly running = new Set<AbortController>();

  constructor(private readonly providerId: string) {
    const match = /^throng:plan:(ollama\/[\w][\w./:-]*)$/.exec(providerId);
    if (!match || /cloud$/i.test(providerId)) {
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
    for (const controller of this.running) {
      controller.abort();
    }
  }

  async callApi(
    prompt: string,
    _context?: CallApiContextParams,
    options?: CallApiOptionsParams,
  ): Promise<ProviderResponse> {
    // Require an operator-selected directory outside the provider configuration.
    // A downloaded eval must not choose which checkout the agent can inspect.
    const root = process.env.PROMPTFOO_THRONG_ROOT;
    if (!root || !path.isAbsolute(root)) {
      return {
        error:
          'Set PROMPTFOO_THRONG_ROOT to the absolute path of a trusted checkout to allow Throng to run.',
      };
    }
    if (options?.abortSignal?.aborted) {
      return { error: 'Throng evaluation cancelled' };
    }

    const controller = new AbortController();
    this.running.add(controller);
    const signal = options?.abortSignal
      ? AbortSignal.any([controller.signal, options.abortSignal])
      : controller.signal;
    try {
      // On Windows killing a mise wrapper can leave Throng running. Resolve
      // the pinned binary first so cancellation reaches the agent directly.
      const release = 'aqua:Mattbusel/throng@0.5.20';
      const mise = (args: string[]) =>
        new Promise<string>((resolve, reject) => {
          signal.throwIfAborted();
          execFile(
            'mise',
            ['--no-config', ...args],
            { encoding: 'utf8', signal, timeout: 120_000, windowsHide: true },
            (error, stdout) => {
              if (error) {
                reject(error);
              } else {
                resolve(stdout.trim());
              }
            },
          );
        });
      await mise(['install', release]);
      const binary = await mise(['which', '--tool', release, 'throng']);
      if (!path.isAbsolute(binary)) {
        return { error: 'Could not locate the Throng executable.' };
      }
      signal.throwIfAborted();
      return await new Promise<ProviderResponse>((resolve) => {
        const child = execFile(
          binary,
          ['--mode', 'plan', '--model', this.model, '--repo', root, '--json', '-p', '-'],
          {
            encoding: 'utf8',
            signal,
            timeout: 300_000,
            maxBuffer: 8 * 1024 * 1024,
            windowsHide: true,
          },
          (error, stdout) => {
            // Do not surface child diagnostics, intermediate tool calls or session contents.
            if (signal.aborted) {
              resolve({ error: 'Throng evaluation cancelled' });
            } else if (error) {
              resolve({ error: 'Throng process failed or timed out.' });
            } else {
              resolve(parseResult(stdout));
            }
          },
        );
        child.stdin?.on('error', () => resolve({ error: 'Could not deliver the Throng prompt.' }));
        child.stdin?.end(prompt);
      });
    } catch {
      return {
        error: signal.aborted
          ? 'Throng evaluation cancelled'
          : 'Could not resolve Throng. Check the mise installation and network access.',
      };
    } finally {
      this.running.delete(controller);
    }
  }
}

function parseResult(stdout: string): ProviderResponse {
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
