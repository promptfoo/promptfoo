import { BrowserBehavior } from '../util/server';
import { registerBrowserCommand } from './browserCommand';
import type { Command } from 'commander';

export function evalSetupCommand(program: Command) {
  registerBrowserCommand(program, {
    command: 'setup [configDirectory]',
    description: 'Start browser UI and open to eval setup',
    telemetryEvent: 'eval setup',
    browserBehavior: BrowserBehavior.OPEN_TO_EVAL_SETUP,
  });
}
