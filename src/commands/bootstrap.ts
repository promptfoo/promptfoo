import { fileURLToPath } from 'node:url';

import { requestsStructuredCodeScanOutput } from '../codeScan/util/structuredOutputDetect';
import { VERSION } from '../version';

export { VERSION };

export function prepareCli(main: URL): boolean {
  const args = process.argv.slice(2);
  if (args.length === 1 && (args[0] === '--version' || args[0] === '-V')) {
    process.stdout.write(`${VERSION}\n`);
    return false;
  }
  if (requestsStructuredCodeScanOutput(args)) {
    Object.assign(process.env, { LOG_LEVEL: 'error', PROMPTFOO_LOG_TO_STDERR: 'true' });
  }
  process.argv[1] = fileURLToPath(main);
  return true;
}
