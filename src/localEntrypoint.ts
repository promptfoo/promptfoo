import { prepareCli } from './commands/bootstrap';

// The local launcher executes main.ts through tsx.
if (import.meta.main && prepareCli(new URL('./main.ts', import.meta.url))) {
  await import('./main.js');
}
