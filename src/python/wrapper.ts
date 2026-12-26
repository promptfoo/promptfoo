import { runInlineScript } from '../interpreters/wrapper';
import { runPython } from './pythonUtils';

/**
 * Executes Python code by writing it to a temporary file
 * @param {string} code - The Python code to execute.
 * @param {string} method - The method name to call in the Python script.
 * @param {(string | object | undefined)[]} args - The list of arguments to pass to the Python method.
 * @returns {Promise<T>} - The result from executing the Python code.
 */
export async function runPythonCode<T = unknown>(
  code: string,
  method: string,
  args: (string | object | undefined)[],
): Promise<T> {
  return runInlineScript('Python', code, (file) => runPython<T>(file, method, args));
}
