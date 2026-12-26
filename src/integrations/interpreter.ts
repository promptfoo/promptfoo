import { execFile } from 'child_process';
import { promisify } from 'util';

import cliState from '../cliState';
import { getProcessEnv } from '../envars';
import logger from '../logger';

type Command = [string, ...string[]];

interface Interpreter {
  name: 'Python' | 'Ruby';
  matchesVersion: (version: string) => boolean;
  windowsCommands: Command[];
  unixCommands: Command[];
  printExecutableArgs: string[];
  skipWindowsPath?: (path: string) => boolean;
  normalizeExecutable?: (path: string) => string;
}

export function createInterpreter(interpreter: Interpreter) {
  const execFileAsync = promisify(execFile);
  const { name } = interpreter;
  const command = name.toLowerCase();

  async function tryPath(path: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(path, ['--version'], {
        env: getProcessEnv(),
        timeout: 2500,
        killSignal: 'SIGKILL',
      });
      return interpreter.matchesVersion(stdout.trim()) ? path : null;
    } catch {
      return null;
    }
  }

  async function tryWindowsWhere(): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync('where', [command], { env: getProcessEnv() });
      const output = stdout.trim();
      if (!output) {
        logger.debug(`Windows 'where ${command}' returned empty output`);
        return null;
      }

      for (const line of output.split('\n')) {
        const path = line.trim();
        if (!path.endsWith('.exe') || interpreter.skipWindowsPath?.(path)) {
          continue;
        }
        const validated = await tryPath(path);
        if (validated) {
          return validated;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`Windows 'where ${command}' failed: ${message}`);
      if (message.includes('Access is denied') || message.includes('EACCES')) {
        logger.warn(`Permission denied when searching for ${name}: ${message}`);
      }
    }
    return null;
  }

  async function tryCommands(commands: Command[]): Promise<string | null> {
    for (const [cmd, ...args] of commands) {
      try {
        const { stdout } = await execFileAsync(cmd, [...args, ...interpreter.printExecutableArgs], {
          env: getProcessEnv(),
        });
        const path = stdout.trim();
        if (path && path !== 'None') {
          return interpreter.normalizeExecutable?.(path) ?? path;
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`${name} command "${cmd}" failed: ${message}`);
        if (
          message.includes('Access is denied') ||
          message.includes('EACCES') ||
          message.includes('EPERM')
        ) {
          logger.warn(`Permission denied when trying ${name} command "${cmd}": ${message}`);
        }
      }
    }
    return null;
  }

  async function getSysExecutable(): Promise<string | null> {
    if (process.platform !== 'win32') {
      return await tryCommands(interpreter.unixCommands);
    }
    const installed = await tryWindowsWhere();
    if (installed) {
      return installed;
    }
    const launched = await tryCommands(interpreter.windowsCommands);
    return launched || (await tryPath(command));
  }

  return { execFileAsync, getSysExecutable, tryPath };
}

type Validate = (path: string, isExplicit: boolean) => Promise<string>;

/** Share one-shot probes only within the current invocation. Failures are retryable. */
export function cacheInvocationValidation(validate: Validate): Validate {
  const cache = new WeakMap<object, Map<string, Promise<string>>>();
  return (path, isExplicit) => {
    const scope = cliState.envScope;
    if (!scope) {
      return validate(path, isExplicit);
    }
    let validations = cache.get(scope);
    if (!validations) {
      validations = new Map();
      cache.set(scope, validations);
    }
    const key = JSON.stringify([path, isExplicit]);
    let validation = validations.get(key);
    if (!validation) {
      validation = validate(path, isExplicit).catch((error) => {
        validations.delete(key);
        throw error;
      });
      validations.set(key, validation);
    }
    return validation;
  };
}
