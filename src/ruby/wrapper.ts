import { runInlineScript } from '../interpreters/wrapper';
import { runRuby } from './rubyUtils';

/**
 * Executes Ruby code by writing it to a temporary file
 * @param {string} code - The Ruby code to execute.
 * @param {string} method - The method name to call in the Ruby script.
 * @param {(string | object | undefined)[]} args - The list of arguments to pass to the Ruby method.
 * @returns {Promise<T>} - The result from executing the Ruby code.
 */
export async function runRubyCode<T = unknown>(
  code: string,
  method: string,
  args: (string | object | undefined)[],
): Promise<T> {
  return runInlineScript('Ruby', code, (file) => runRuby<T>(file, method, args));
}
