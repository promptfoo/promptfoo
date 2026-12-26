import { BrowserBehavior } from '../../util/server';
import { registerBrowserCommand } from '../browserCommand';
import type { Command } from 'commander';

export function redteamReportCommand(program: Command) {
  registerBrowserCommand(program, {
    command: 'report [directory]',
    description: 'Start browser UI and open to report',
    legacyFilter: true,
    telemetryEvent: 'redteam report',
    browserBehavior: BrowserBehavior.OPEN_TO_REPORT,
  });
}
