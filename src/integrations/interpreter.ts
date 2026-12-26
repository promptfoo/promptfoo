import { execFile } from 'child_process';
import { promisify } from 'util';

import cliState from '../cliState';
import { getProcessEnv } from '../envars';
import logger from '../logger';

const execFileAsync = promisify(execFile);

const interpreters = {
  Python: {
    name: 'Python 3',
    detection: 'sys.executable',
    args: ['-c', 'import sys; print(sys.executable)'],
    commands: ['python3', 'python'],
    launchers: ['py', 'py -3'],
    windowsPath: 'C:\\Python39\\python.exe',
    unixPath: '/usr/bin/python3',
    matches: (version: string) => version.startsWith('Python'),
  },
  Ruby: {
    name: 'Ruby',
    detection: 'ruby executable',
    args: ['-e', 'puts RbConfig.ruby'],
    commands: ['ruby'],
    launchers: ['ruby'],
    windowsPath: 'C:\\Ruby32\\bin\\ruby.exe',
    unixPath: '/usr/bin/ruby',
    matches: (version: string) => version.toLowerCase().includes('ruby'),
  },
};

/** Discover an interpreter without sharing results across languages or environments. */
export function createInterpreter(language: keyof typeof interpreters) {
  const interpreter = interpreters[language];
  const command = language.toLowerCase();
  const validations = new WeakMap<object, Map<string, Promise<string>>>();

  async function tryPath(path: string): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(path, ['--version'], {
        env: getProcessEnv(),
        timeout: 2500,
        killSignal: 'SIGKILL',
      });
      return interpreter.matches(stdout.trim()) ? path : null;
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
        // Only Python discovery skips the Microsoft Store stub.
        if (!path.endsWith('.exe') || (language === 'Python' && path.includes('WindowsApps'))) {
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
        logger.warn(`Permission denied when searching for ${language}: ${message}`);
      }
    }
    return null;
  }

  async function tryCommands(commands: string[]): Promise<string | null> {
    for (const cmd of commands) {
      try {
        const { stdout } = await execFileAsync(cmd, interpreter.args, { env: getProcessEnv() });
        const path = stdout.trim();
        if (!path || path === 'None') {
          continue;
        }
        if (
          language === 'Python' &&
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
        if (/Access is denied|EACCES|EPERM/.test(message)) {
          logger.warn(`Permission denied when trying ${language} command "${cmd}": ${message}`);
        }
      }
    }
    return null;
  }

  async function getSysExecutable(): Promise<string | null> {
    if (process.platform !== 'win32') {
      return await tryCommands(interpreter.commands);
    }
    return (
      (await tryWindowsWhere()) ??
      (await tryCommands(interpreter.launchers)) ??
      (await tryPath(command))
    );
  }

  /** Worker restarts always revalidate. Only implicit defaults permit discovery. */
  async function validate(path: string, isExplicit: boolean): Promise<string> {
    const primary = await tryPath(path);
    if (primary) {
      return primary;
    }
    const { name, windowsPath, unixPath, detection } = interpreter;
    const example = process.platform === 'win32' ? windowsPath : unixPath;
    const guidance =
      `Please ensure ${name} is installed and set the PROMPTFOO_${command.toUpperCase()} environment variable ` +
      `to your ${name} executable path (e.g., '${example}').`;
    const failure = `${name} not found. Tried "${path}"`;
    if (isExplicit) {
      throw new Error(`${failure} ${guidance}`);
    }
    const detected = await getSysExecutable();
    if (detected) {
      return detected;
    }
    throw new Error(`${failure}, ${detection} detection, and fallback commands. ${guidance}`);
  }

  /** One-shot calls share validation within one invocation. Failed probes may be retried. */
  function validateInScope(path: string, isExplicit: boolean): Promise<string> {
    const scope = cliState.envScope;
    if (!scope) {
      return validate(path, isExplicit);
    }
    let scoped = validations.get(scope);
    if (!scoped) {
      scoped = new Map();
      validations.set(scope, scoped);
    }
    const key = JSON.stringify([path, isExplicit]);
    let pending = scoped.get(key);
    if (!pending) {
      pending = validate(path, isExplicit).catch((error) => {
        scoped.delete(key);
        throw error;
      });
      scoped.set(key, pending);
    }
    return pending;
  }

  return { tryPath, getSysExecutable, validate, validateInScope };
}
