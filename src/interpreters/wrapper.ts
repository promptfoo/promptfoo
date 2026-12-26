import fs from 'fs/promises';

import logger from '../logger';
import { safeJsonStringify } from '../util/json';
import {
  createSecureTempDirectory,
  removeSecureTempDirectory,
  writeSecureTempFile,
} from '../util/secureTempFiles';

type Language = 'Python' | 'Ruby';

async function cleanup(directory: string, description: string) {
  try {
    await removeSecureTempDirectory(directory);
  } catch (error) {
    logger.error(`Error removing temporary ${description} directory: ${error}`);
  }
}

export async function runInlineScript<T>(
  language: Language,
  code: string,
  run: (file: string) => Promise<T>,
): Promise<T> {
  let directory: string | undefined;
  try {
    directory = await createSecureTempDirectory(`promptfoo-${language.toLowerCase()}-code-`);
    const file = await writeSecureTempFile(
      directory,
      language === 'Python' ? 'script.py' : 'script.rb',
      code,
    );
    return await run(file);
  } catch (error) {
    logger.error(`Error executing ${language} code: ${error}`);
    throw error;
  } finally {
    if (directory) {
      await cleanup(directory, `${language} code`);
    }
  }
}

/** One-shot wrappers exchange JSON in private files. The child must release the
 * files before execute settles, including on cancellation. */
export async function runScriptWrapper<T>(
  language: Language,
  scriptPath: string,
  method: string,
  args: readonly unknown[],
  signal: AbortSignal | undefined,
  execute: (wrapperArgs: string[]) => Promise<void>,
): Promise<T> {
  let directory: string | undefined;
  try {
    directory = await createSecureTempDirectory(`promptfoo-${language.toLowerCase()}-`);
    const inputPath = await writeSecureTempFile(
      directory,
      'input.json',
      safeJsonStringify(args) as string,
    );
    const outputPath = await writeSecureTempFile(directory, 'output.json', '');
    await execute([scriptPath, method, inputPath, outputPath]);

    const output = await fs.readFile(outputPath, 'utf-8');
    logger.debug(`[${language}] Script returned a result`, { scriptPath });
    let result: { type: string; data: T } | null;
    try {
      result = JSON.parse(output);
    } catch (error) {
      throw new Error(
        `Invalid JSON returned by ${language} script: ${(error as Error).message}\nStack Trace: ${(error as Error).stack}`,
      );
    }
    if (result?.type !== 'final_result') {
      const expected = language === 'Python' ? 'dict' : 'hash';
      throw new Error(
        `The ${language} script \`call_api\` function must return a ${expected} with an \`output\``,
      );
    }
    return result.data;
  } catch (error) {
    // Python remembers the first failure even if cancellation follows it.
    // Ruby's execFile can reject with its own AbortError instead of the signal reason.
    if (signal?.aborted && (language === 'Ruby' || error === signal.reason)) {
      throw signal.reason;
    }
    let stack = (error as Error).stack;
    if (language === 'Python') {
      stack = stack?.replace('--- Python Traceback ---', 'Python Traceback: ');
    }
    const message = `Error running ${language} script: ${(error as Error).message}\nStack Trace: ${stack || `No ${language} traceback available`}`;
    logger.error(message);
    throw new Error(message);
  } finally {
    if (directory) {
      await cleanup(directory, language);
    }
  }
}
