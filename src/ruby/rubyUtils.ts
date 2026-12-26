import { execFile } from 'child_process';
import path from 'path';
import { promisify } from 'util';

import { getEnvString, getProcessEnv } from '../envars';
import { getWrapperDir } from '../esm';
import { interpreterPaths } from '../interpreters/paths';
import { runScriptWrapper } from '../interpreters/wrapper';
import logger from '../logger';

const execFileAsync = promisify(execFile);
export const {
  getSysExecutable,
  tryPath,
  validateOnce: validateRubyPath,
} = interpreterPaths('Ruby');

function logStderr(stderr: string): void {
  for (const line of stderr.split(/\r?\n/)) {
    const message = line.trim();
    if (!message) {
      continue;
    }

    const levelMatch = /^(DEBUG|INFO|WARN|WARNING|ERROR|FATAL)\b[: ]?/i.exec(message);
    if (levelMatch) {
      switch (levelMatch[1].toUpperCase()) {
        case 'DEBUG':
          logger.debug(line);
          continue;
        case 'INFO':
          logger.info(line);
          continue;
        case 'WARN':
        case 'WARNING':
          logger.warn(line);
          continue;
        default:
          logger.error(line);
          continue;
      }
    }

    if (
      /\b(error|exception|fatal|failed|failure)\b/i.test(message) ||
      /(?:Error|Exception)\b/.test(message) ||
      /^from\s.+:\d+/.test(message)
    ) {
      logger.error(line);
    } else {
      logger.warn(line);
    }
  }
}

/**
 * Runs a Ruby script with the specified method and arguments.
 *
 * @param scriptPath - The path to the Ruby script to run.
 * @param method - The name of the method to call in the Ruby script.
 * @param args - An array of arguments to pass to the Ruby script.
 * @param options - Optional settings for running the Ruby script.
 * @param options.rubyExecutable - Optional path to the Ruby executable.
 * @returns A promise that resolves to the output of the Ruby script.
 * @throws An error if there's an issue running the Ruby script or parsing its output.
 */
export async function runRuby<T = unknown>(
  scriptPath: string,
  method: string,
  args: readonly unknown[],
  options: { rubyExecutable?: string; abortSignal?: AbortSignal } = {},
): Promise<T> {
  options.abortSignal?.throwIfAborted();
  const absPath = path.resolve(scriptPath);
  const customPath = options.rubyExecutable || getEnvString('PROMPTFOO_RUBY');
  let rubyPath = customPath || 'ruby';

  rubyPath = await validateRubyPath(rubyPath, typeof customPath === 'string');
  options.abortSignal?.throwIfAborted();

  const wrapperPath = path.join(getWrapperDir('ruby'), 'wrapper.rb');

  const execute = async (wrapperArgs: string[]) => {
    logger.debug('[Ruby] Running script', { scriptPath: absPath, method });

    options.abortSignal?.throwIfAborted();
    const execution = execFileAsync(rubyPath, [wrapperPath, ...wrapperArgs], {
      env: getProcessEnv(),
      ...(options.abortSignal ? { signal: options.abortSignal } : {}),
    });

    const closed =
      options.abortSignal && execution.child
        ? new Promise<void>((resolve) => execution.child.once('close', () => resolve()))
        : undefined;
    // execFile abort sends SIGTERM, which a provider may ignore.
    const { stdout, stderr } = await execution.finally(async () => {
      if (options.abortSignal?.aborted) {
        execution.child?.kill('SIGKILL');
      }
      // Keep the request files until the process exits.
      await closed;
    });
    options.abortSignal?.throwIfAborted();

    if (stdout) {
      logger.debug(stdout.trim());
    }

    if (stderr) {
      logStderr(stderr);
    }
  };
  return runScriptWrapper<T>('Ruby', absPath, method, args, options.abortSignal, execute);
}
