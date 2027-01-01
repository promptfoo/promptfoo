import fs from 'fs/promises';
import path from 'path';

import { getEnvString, getProcessEnv } from '../envars';
import { getWrapperDir } from '../esm';
import { cacheInvocationValidation, createInterpreter } from '../integrations/interpreter';
import logger from '../logger';
import { safeJsonStringify } from '../util/json';
import {
  createSecureTempDirectory,
  removeSecureTempDirectory,
  writeSecureTempFile,
} from '../util/secureTempFiles';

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

const { execFileAsync, getSysExecutable, tryPath } = createInterpreter({
  name: 'Ruby',
  matchesVersion: (version) => version.toLowerCase().includes('ruby'),
  windowsCommands: [['ruby']],
  unixCommands: [['ruby']],
  printExecutableArgs: ['-e', 'puts RbConfig.ruby'],
});

export { getSysExecutable, tryPath };

const validateForInvocation = cacheInvocationValidation(validateExecutable);

export async function validateRubyPath(rubyPath: string, isExplicit: boolean): Promise<string> {
  return validateForInvocation(rubyPath, isExplicit);
}

async function validateExecutable(rubyPath: string, isExplicit: boolean): Promise<string> {
  const primaryPath = await tryPath(rubyPath);
  if (primaryPath) {
    return primaryPath;
  }

  const guidance =
    `Please ensure Ruby is installed and set the PROMPTFOO_RUBY environment variable ` +
    `to your Ruby executable path (e.g., '${process.platform === 'win32' ? 'C:\\Ruby32\\bin\\ruby.exe' : '/usr/bin/ruby'}').`;

  if (isExplicit) {
    throw new Error(`Ruby not found. Tried "${rubyPath}" ${guidance}`);
  }

  const detectedPath = await getSysExecutable();
  if (detectedPath) {
    return detectedPath;
  }

  throw new Error(
    `Ruby not found. Tried "${rubyPath}", ruby executable detection, and fallback commands. ${guidance}`,
  );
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
  let tempDirectory: string | undefined;

  rubyPath = await validateRubyPath(rubyPath, typeof customPath === 'string');
  options.abortSignal?.throwIfAborted();

  const wrapperPath = path.join(getWrapperDir('ruby'), 'wrapper.rb');

  try {
    tempDirectory = await createSecureTempDirectory('promptfoo-ruby-');
    const tempJsonPath = await writeSecureTempFile(
      tempDirectory,
      'input.json',
      safeJsonStringify(args) as string,
    );
    const outputPath = await writeSecureTempFile(tempDirectory, 'output.json', '');
    logger.debug('[Ruby] Running script', { scriptPath: absPath, method });

    options.abortSignal?.throwIfAborted();
    const execution = execFileAsync(
      rubyPath,
      [wrapperPath, absPath, method, tempJsonPath, outputPath],
      {
        env: getProcessEnv(),
        maxBuffer: 100_000_000, // Bytes per stream; Node stops the script at 1 MiB by default
        ...(options.abortSignal ? { signal: options.abortSignal } : {}),
      },
    );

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

    const output = await fs.readFile(outputPath, 'utf-8');
    logger.debug('[Ruby] Script returned a result', { scriptPath: absPath });

    let result: { type: 'final_result'; data: T } | undefined;
    try {
      result = JSON.parse(output);
    } catch (error) {
      throw new Error(
        `Invalid JSON returned by Ruby script: ${(error as Error).message}\nStack Trace: ${
          (error as Error).stack
        }`,
      );
    }
    if (result?.type !== 'final_result') {
      throw new Error('The Ruby script `call_api` function must return a hash with an `output`');
    }

    return result.data;
  } catch (error) {
    options.abortSignal?.throwIfAborted();
    logger.error(
      `Error running Ruby script: ${(error as Error).message}\nStack Trace: ${
        (error as Error).stack || 'No Ruby traceback available'
      }`,
    );
    throw new Error(
      `Error running Ruby script: ${(error as Error).message}\nStack Trace: ${
        (error as Error).stack || 'No Ruby traceback available'
      }`,
    );
  } finally {
    if (tempDirectory) {
      try {
        await removeSecureTempDirectory(tempDirectory);
      } catch (error) {
        logger.error(`Error removing temporary Ruby directory: ${error}`);
      }
    }
  }
}
