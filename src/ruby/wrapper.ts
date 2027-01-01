import { runTemporaryScript } from '../integrations/runTemporaryScript';
import { runRuby } from './rubyUtils';

export function runRubyCode<T = unknown>(
  code: string,
  method: string,
  args: (string | object | undefined)[],
): Promise<T> {
  return runTemporaryScript('Ruby', code, (path) => runRuby<T>(path, method, args));
}
