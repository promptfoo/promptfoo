import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { runInstalledBin } from '../../scripts/testPackageArtifact';
import { createTempDir, removeTempDir } from '../util/utils';

const platform = process.platform;
const diagnostic = 'could not load its SQLite dependency\nRequired package: @libsql/win32-x64-msvc';
const script = `console.log(JSON.stringify({
  args: process.argv.slice(2),
  cwd: process.cwd(),
  configDir: process.env.PROMPTFOO_CONFIG_DIR,
}));`;

let root: string;
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
  removeTempDir(root);
});

it.each(['promptfoo', 'pf'] as const)(
  'runs the installed %s and reports missing binaries and failed Windows shims',
  (name) => {
    root = createTempDir();
    const consumer = path.join(root, '%PATH% & (package test)');
    const configDir = path.join(root, 'config');
    const bin = path.join(consumer, 'node_modules', '.bin', name);
    const version = () => runInstalledBin(consumer, configDir, name, ['--version']);
    expect(version).toThrow(`Missing installed ${name} bin`);

    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, '#!/usr/bin/env node\n' + script, { mode: 0o755 });
    fs.writeFileSync(bin + '.cmd', `@"${process.execPath}" "%~dp0${name}" %*\r\n`);
    const output = JSON.parse(version());
    expect(output.args).toEqual(['--version']);
    expect(fs.realpathSync(output.cwd)).toBe(fs.realpathSync(consumer));
    expect(output.configDir).toBe(configDir);

    if (platform !== 'win32') {
      // Capture the arguments delivered to the command interpreter on a POSIX host.
      vi.stubEnv('ComSpec', bin);
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const { args } = JSON.parse(version());
      expect(args).toContain('/d');
      expect(args).toContain(`.\\node_modules\\.bin\\${name}.cmd`);
    }
    const listEvals = () => runInstalledBin(consumer, configDir, name, ['list', 'evals']);
    expect(JSON.parse(listEvals()).args.slice(-2)).toEqual(['list', 'evals']);
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node\nconsole.error(${JSON.stringify(diagnostic)}); process.exit(7);`,
    );
    expect(listEvals).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ status: 7 }),
        message: expect.stringContaining(diagnostic),
      }),
    );
  },
);
