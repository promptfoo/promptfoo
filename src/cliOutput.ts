// The launchers need to reserve stdout before the logger loads. Keep this
// dependency-free and skip the global options that consume a value.
export function requestsComparisonJson(argv: readonly string[]): boolean {
  let command: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      break;
    }
    if (arg === '--env-file' || arg === '--env-path') {
      i++;
    } else if (arg === '--json' && command === 'compare') {
      return true;
    } else if (!arg.startsWith('-')) {
      command ??= arg;
    }
  }
  return false;
}
