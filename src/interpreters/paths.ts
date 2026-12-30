import { execFile } from 'child_process';
import { promisify } from 'util';

import cliState from '../cliState';
import { getProcessEnv } from '../envars';
import logger from '../logger';

const execFileAsync = promisify(execFile);

/** Python and Ruby share discovery order and cache lifetime, but never cache entries. */
export function interpreterPaths(language: 'Python' | 'Ruby') {
  const python = language === 'Python';
  const command = language.toLowerCase();
  const validations = new WeakMap<object, Map<string, Promise<string>>>();

  function probe(executable: string, args: string[]) {
    return execFileAsync(executable, args, {
      env: getProcessEnv(),
      timeout: 2500,
      killSignal: 'SIGKILL',
    });
  }

  async function tryPath(path: string): Promise<string | null> {
    try {
      const { stdout } = await probe(path, ['--version']);
      const version = stdout.trim();
      const valid = python ? version.startsWith('Python') : version.toLowerCase().includes('ruby');
      return valid ? path : null;
    } catch {
      return null;
    }
  }

  async function tryWindowsWhere(): Promise<string | null> {
    try {
      const { stdout } = await probe('where', [command]);
      if (!stdout.trim()) {
        logger.debug(`Windows 'where ${command}' returned empty output`);
        return null;
      }
      for (const line of stdout.split('\n')) {
        const path = line.trim();
        // Ignore Microsoft Store Python stubs.
        if (!/\.exe$/i.test(path) || (python && /WindowsApps/i.test(path))) {
          continue;
        }
        if (await tryPath(path)) {
          return path;
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.debug(`Windows 'where ${command}' failed: ${message}`);
      if (message.includes('Access is denied') || message.includes('EACCES')) {
        logger.warn(`Permission denied when searching for ${language}: ${message}`);
      }
    }
    return null;
  }

  async function getSysExecutable(): Promise<string | null> {
    const windows = process.platform === 'win32';
    if (windows) {
      const path = await tryWindowsWhere();
      if (path) {
        return path;
      }
    }

    const pythonCommands = windows ? [['py'], ['py', '-3']] : [['python3'], ['python']];
    const path = await tryCommands(python ? pythonCommands : [['ruby']]);
    if (!path && windows) {
      return await tryPath(command);
    }
    return path;
  }

  async function tryCommands(commands: string[][]): Promise<string | null> {
    for (const [cmd, ...flags] of commands) {
      try {
        const args = python
          ? ['-c', 'import sys; print(sys.executable)']
          : ['-e', 'puts RbConfig.ruby'];
        const { stdout } = await probe(cmd, [...flags, ...args]);
        const path = stdout.trim();
        if (!path || path === 'None') {
          continue;
        }
        if (
          python &&
          process.platform === 'win32' &&
          !path.toLowerCase().endsWith('.exe') &&
          (path.includes('\\') || /^[A-Za-z]:/.test(path))
        ) {
          return path + '.exe';
        }
        return path;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`${language} command "${cmd}" failed: ${message}`);
        if (
          message.includes('Access is denied') ||
          message.includes('EACCES') ||
          message.includes('EPERM')
        ) {
          logger.warn(`Permission denied when trying ${language} command "${cmd}": ${message}`);
        }
      }
    }
    return null;
  }

  /** Always revalidate on worker startup and crash recovery. */
  async function validate(path: string, isExplicit: boolean): Promise<string> {
    const primary = await tryPath(path);
    if (primary) {
      return primary;
    }
    if (!isExplicit) {
      const detected = await getSysExecutable();
      if (detected) {
        return detected;
      }
    }

    const name = python ? 'Python 3' : 'Ruby';
    const example =
      process.platform === 'win32'
        ? python
          ? 'C:\\Python39\\python.exe'
          : 'C:\\Ruby32\\bin\\ruby.exe'
        : python
          ? '/usr/bin/python3'
          : '/usr/bin/ruby';
    const detection = python ? 'sys.executable' : 'ruby executable';
    const fallback = isExplicit ? '' : `, ${detection} detection, and fallback commands.`;
    throw new Error(
      `${name} not found. Tried "${path}"${fallback} Please ensure ${name} is installed and set the PROMPTFOO_${language.toUpperCase()} environment variable ` +
        `to your ${name} executable path (e.g., '${example}').`,
    );
  }

  /** Coalesce one-shot probes only inside the current invocation. Failures can be retried. */
  function validateOnce(path: string, isExplicit: boolean): Promise<string> {
    const scope = cliState.envScope;
    if (!scope) {
      return validate(path, isExplicit);
    }
    let entries = validations.get(scope);
    if (!entries) {
      entries = new Map();
      validations.set(scope, entries);
    }
    const key = JSON.stringify([path, isExplicit]);
    let result = entries.get(key);
    if (!result) {
      result = validate(path, isExplicit).catch((error) => {
        entries.delete(key);
        throw error;
      });
      entries.set(key, result);
    }
    return result;
  }

  return { tryPath, getSysExecutable, validate, validateOnce };
}
