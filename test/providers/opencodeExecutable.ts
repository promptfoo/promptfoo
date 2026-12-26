import fs from 'node:fs';
import path from 'node:path';

/** Install a real, credential-free OpenCode CLI fixture on the supplied PATH. */
export function createOpenCodeExecutable(directory: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.copyFileSync(
    path.resolve('test/fixtures/package-artifact/coding-sdks/opencode.mjs'),
    path.join(directory, 'server.mjs'),
  );
  fs.writeFileSync(
    path.join(directory, 'opencode'),
    `#!${process.execPath}\nimport './server.mjs';\n`,
    { mode: 0o755 },
  );
  fs.writeFileSync(
    path.join(directory, 'opencode.cmd'),
    `@echo off\r\n"${process.execPath}" "%~dp0server.mjs" %*\r\n`,
  );
}
