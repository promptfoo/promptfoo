import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertProviderTypeDocumentation,
  runInstalledBinVersion,
} from '../../scripts/testPackageArtifact';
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
    const version = () => runInstalledBinVersion(consumer, configDir, name);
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
    fs.writeFileSync(
      bin,
      `#!/usr/bin/env node\nconsole.error(${JSON.stringify(diagnostic)}); process.exit(7);`,
    );
    expect(version).toThrow(
      expect.objectContaining({
        cause: expect.objectContaining({ status: 7 }),
        message: expect.stringContaining(diagnostic),
      }),
    );
  },
);

const declarationFixture = `export type McpConfigInput = {
  /** Request timeout, default 60000 (60 seconds), configurable by MCP_REQUEST_TIMEOUT_MS. */
  timeout?: number;
  /** Reset the request timeout when progress notifications arrive. */
  resetTimeoutOnProgress?: boolean;
  /** Maximum total request timeout. */
  maxTotalTimeout?: number;
  /** Ping the server on connection. */
  pingOnConnect?: boolean;
  /** @deprecated Use transformResponse instead. */
  responseParser?: string;
};
export type McpConfig = McpConfigInput;
export type McpConfigParsed = McpConfigInput;
export type HttpProviderConfigInput = {
  /** Tools available to the provider. */
  tools?: unknown[];
  /** Select a tool. */
  tool_choice?: string;
  /** Convert the tool format. */
  transformToolsFormat?: string;
  /** Track the provider session. */
  session?: string;
  /** @deprecated Use transformResponse instead. */
  responseParser?: string;
};
`;

describe('installed declaration documentation', () => {
  function declarations(contents = declarationFixture) {
    root = createTempDir('declaration documentation ');
    const dist = path.join(root, 'dist', 'src');
    fs.mkdirSync(dist, { recursive: true });
    for (const name of ['contracts.d.ts', 'contracts.d.cts']) {
      fs.writeFileSync(path.join(dist, name), contents);
    }
    return dist;
  }

  it('uses the native compiler API to inspect ESM and CommonJS documentation', () => {
    declarations();
    expect(() => assertProviderTypeDocumentation(root)).not.toThrow();
  });

  it.each(['contracts.d.ts', 'contracts.d.cts'])(
    'rejects missing JSDoc in %s and can inspect a subsequent valid artifact',
    (declaration) => {
      const dist = declarations();
      const file = path.join(dist, declaration);
      fs.writeFileSync(
        file,
        declarationFixture.replace(
          '  /** Request timeout, default 60000 (60 seconds), configurable by MCP_REQUEST_TIMEOUT_MS. */\n',
          '',
        ),
      );
      expect(() => assertProviderTypeDocumentation(root)).toThrow(
        `Missing JSDoc for McpConfigInput.timeout in ${declaration}`,
      );
      fs.writeFileSync(file, declarationFixture);
      expect(() => assertProviderTypeDocumentation(root)).not.toThrow();
    },
  );

  it.each(['contracts.d.ts', 'contracts.d.cts'])(
    'rejects a missing deprecation tag in %s',
    (declaration) => {
      const dist = declarations();
      fs.writeFileSync(
        path.join(dist, declaration),
        declarationFixture.replace(
          '@deprecated Use transformResponse instead.',
          'Use transformResponse instead.',
        ),
      );
      expect(() => assertProviderTypeDocumentation(root)).toThrow(
        `Missing responseParser deprecation in McpConfigInput in ${declaration}`,
      );
    },
  );
});
