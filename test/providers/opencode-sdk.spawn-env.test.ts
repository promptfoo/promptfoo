import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { spawnWithServerEnv } from '../../src/providers/opencode-sdk';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';

const sdk = '@opencode-ai/sdk/v2';
const hasSdk = fs.existsSync(path.resolve('node_modules/@opencode-ai/sdk/package.json'));
const canSpawnStub = process.platform !== 'win32';
const describeSpawnContract = hasSdk && canSpawnStub ? describe : describe.skip;

describeSpawnContract('OpenCode SDK process environment', () => {
  it('delivers the computed environment to the real child and restores its parent synchronously', async ({
    onTestFinished,
  }) => {
    const bin = createTempDir();
    onTestFinished(() => removeTempDir(bin));
    fs.writeFileSync(
      path.join(bin, 'opencode'),
      '#!/bin/sh\necho "opencode server listening on http://127.0.0.1:4096/$OPENCODE_TRACEPARENT/$PROMPTFOO_SPAWN_MARKER"\nread -r wait\n',
      { mode: 0o755 },
    );

    const { createOpencode } = await import(/* @vite-ignore */ sdk);
    onTestFinished(
      mockProcessEnv({
        PATH: '/nonexistent',
        OPENCODE_TRACEPARENT: 'ambient',
        PROMPTFOO_SPAWN_MARKER: undefined,
      }),
    );
    const trace = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const env = { PATH: bin, OPENCODE_TRACEPARENT: trace, PROMPTFOO_SPAWN_MARKER: 'child' };
    const pending = spawnWithServerEnv<{ server: { url: string; close(): void } }>(env, () =>
      createOpencode({ env, timeout: 15000 }),
    );
    const parentTrace = process.env.OPENCODE_TRACEPARENT;
    const parentMarker = process.env.PROMPTFOO_SPAWN_MARKER;
    const { server } = await pending;
    server.close();
    expect(parentTrace).toBe('ambient');
    expect(parentMarker).toBeUndefined();
    expect(new URL(server.url).pathname).toBe('/' + trace + '/child');
  });
});
