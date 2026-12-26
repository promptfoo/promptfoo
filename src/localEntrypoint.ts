/**
 * Development CLI entrypoint used by `npm run local`.
 *
 * Keep the local TypeScript execution path aligned with the shipped entrypoint for
 * structured code-scan output: mute logs before main.ts imports the larger CLI graph,
 * then point argv[1] at main.ts so its existing main-module detection still runs.
 */
import { fileURLToPath } from 'node:url';

import { requestsStructuredCodeScanOutput } from './codeScan/util/structuredOutputDetect';
import { printStandaloneVersion } from './commands/version';

const args = process.argv.slice(2);
if (import.meta.main && !printStandaloneVersion(args)) {
  if (requestsStructuredCodeScanOutput(args)) {
    Object.assign(process.env, { LOG_LEVEL: 'error', PROMPTFOO_LOG_TO_STDERR: 'true' });
  }
  process.argv[1] = fileURLToPath(new URL('./main.ts', import.meta.url));
  await import('./main.js');
}
