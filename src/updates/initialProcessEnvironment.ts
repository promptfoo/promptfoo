export function getRequestedCommand(argv: string[]): string | undefined {
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--') {
      const command = argv[index + 1];
      // Commander dispatches an action after --, but a bare group only displays help.
      return command === 'code-scans' && !argv[index + 2] ? undefined : command;
    }
    if (arg === '--env-file' || arg === '--env-path') {
      index++;
    } else if (
      !/^-v+$/.test(arg) &&
      arg !== '--verbose' &&
      !arg.startsWith('--env-file=') &&
      !arg.startsWith('--env-path=')
    ) {
      return arg;
    }
  }
  return undefined;
}

// Capture before configuration can load project files. Other commands and
// library users do not need a persistent copy of the launch environment.
const initialProcessEnvironment =
  getRequestedCommand(process.argv.slice(2)) === 'update' ? { ...process.env } : {};

export function getInitialProcessEnvironment(): NodeJS.ProcessEnv {
  return { ...initialProcessEnvironment };
}
