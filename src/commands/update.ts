import type { Command } from 'commander';

export function updateCommand(
  program: Command,
  update: (options: { check?: boolean; force?: boolean }) => Promise<void>,
) {
  return program
    .command('update')
    .description('Update a global npm installation of Promptfoo')
    .option('--check', 'Check for updates without installing')
    .option('--force', 'Update even if update checks are disabled')
    .action((options) => update(options));
}
