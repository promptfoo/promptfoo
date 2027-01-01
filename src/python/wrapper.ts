import { runTemporaryScript } from '../integrations/runTemporaryScript';
import { runPython } from './pythonUtils';

export function runPythonCode<T = unknown>(
  code: string,
  method: string,
  args: (string | object | undefined)[],
): Promise<T> {
  return runTemporaryScript('Python', code, (path) => runPython<T>(path, method, args));
}
