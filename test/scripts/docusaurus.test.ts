import { fileURLToPath } from 'node:url';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mockProcessEnv } from '../util/utils';

// Stand in for the real Docusaurus CLI so no server starts.
vi.mock('@docusaurus/core/bin/docusaurus.mjs', () => ({}));

const scriptPath = fileURLToPath(new URL('../../site/scripts/docusaurus.mjs', import.meta.url));

describe('site/scripts/docusaurus.mjs', () => {
  const originalArgv = process.argv;
  let restoreEnv: () => void;

  beforeEach(() => {
    vi.resetModules();
    restoreEnv = mockProcessEnv({ PORT: undefined });
  });

  afterEach(() => {
    process.argv = originalArgv;
    restoreEnv();
  });

  async function runScript(...args: string[]) {
    process.argv = ['node', 'docusaurus.mjs', ...args];
    await import(scriptPath);
    return process.argv.slice(2);
  }

  describe.each(['start', 'serve'])('%s', (command) => {
    it('uses port 3100 when PORT is not set', async () => {
      expect(await runScript(command)).toEqual([command, '--port', '3100']);
    });

    it('uses port 3100 when PORT is empty', async () => {
      mockProcessEnv({ PORT: '' });
      expect(await runScript(command)).toEqual([command, '--port', '3100']);
    });

    it('uses PORT when it is set', async () => {
      mockProcessEnv({ PORT: '3222' });
      expect(await runScript(command)).toEqual([command, '--port', '3222']);
    });

    it('keeps extra arguments last so an explicit --port wins', async () => {
      expect(await runScript(command, '--no-open', '--port', '3444')).toEqual([
        command,
        '--port',
        '3100',
        '--no-open',
        '--port',
        '3444',
      ]);
    });
  });
});
