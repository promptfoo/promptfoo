import { AsyncLocalStorage } from 'node:async_hooks';

import cliState from '../cliState';
import type { RequestHandler } from 'express';

const scriptsDisabled = new AsyncLocalStorage<'over HTTP' | 'for cloud configurations'>();

function scriptRestriction() {
  // A resumed run or deferred grader can outlive the original cloud request.
  const source = cliState.config?.metadata?.__promptfoo;
  return source?.cloudOrigin === true || source?.inlinePrompts === true
    ? 'for cloud configurations'
    : scriptsDisabled.getStore();
}

export function withoutExecutableScripts<T>(run: () => T): T {
  return scriptsDisabled.run(scriptsDisabled.getStore() ?? 'over HTTP', run);
}

export function withCloudScriptPolicy<T>(run: () => T): T {
  return scriptsDisabled.run('for cloud configurations', run);
}

export function requireLocalScriptProvider(): void {
  if (scriptRestriction() === 'for cloud configurations') {
    throw new Error('Local script providers are disabled for cloud configurations');
  }
}

export const blockExecutableScripts: RequestHandler = (_req, _res, next) =>
  withoutExecutableScripts(next);

export function requireLocalCommand(command: string): void {
  const restriction = scriptRestriction();
  if (restriction) {
    throw new Error(`Executable prompts and exec providers are disabled ${restriction}`);
  }
  if (!command) {
    throw new Error('No command found in script path');
  }
}
