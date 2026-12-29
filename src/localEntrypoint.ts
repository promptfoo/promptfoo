import { launchCli } from './entrypoint';

if (import.meta.main) {
  await launchCli('main.ts');
}
