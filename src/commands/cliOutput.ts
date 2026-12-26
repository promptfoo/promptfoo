import { requestsStructuredCodeScanOutput } from '../codeScan/util/structuredOutputDetect';

// Run before importing main so startup and shutdown logs use the same stream.
export function configureCliOutput(argv: readonly string[]): void {
  if (requestsStructuredCodeScanOutput(argv)) {
    Object.assign(process.env, { LOG_LEVEL: 'error', PROMPTFOO_LOG_TO_STDERR: 'true' });
    return;
  }

  if (requestsListJsonOutput(argv)) {
    Object.assign(process.env, { PROMPTFOO_LOG_TO_STDERR: 'true' });
  }
}

export function requestsListJsonOutput(argv: readonly string[]): boolean {
  const positionals: string[] = [];
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    // Commander also accepts grouped flags such as -vn 2.
    if (arg === '--env-file' || arg === '--env-path' || /^-v*n$/.test(arg)) {
      i++;
    } else if (arg === '--json') {
      json = true;
    } else if (!arg.startsWith('-')) {
      positionals.push(arg);
    }
  }

  return (
    json && positionals[0] === 'list' && ['evals', 'prompts', 'datasets'].includes(positionals[1])
  );
}
