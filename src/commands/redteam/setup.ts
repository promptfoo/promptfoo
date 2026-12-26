import { BrowserBehavior } from '../../util/server';
import { registerBrowserCommand } from '../browserCommand';
import type { Command } from 'commander';

export function redteamSetupCommand(program: Command) {
  registerBrowserCommand(program, {
    command: 'setup [configDirectory]',
    description: 'Start browser UI and open to redteam setup',
    legacyFilter: true,
    telemetryEvent: 'redteam setup',
    browserBehavior: BrowserBehavior.OPEN_TO_REDTEAM_CREATE,
  });
}
