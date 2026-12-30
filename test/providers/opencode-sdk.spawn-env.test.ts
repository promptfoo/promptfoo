import childProcess from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { startOpenCodeServer } from '../../src/providers/opencodeLauncher';
import { createTempDir, mockProcessEnv, removeTempDir } from '../util/utils';
import { createOpenCodeExecutable } from './opencodeExecutable';

afterEach(() => vi.restoreAllMocks());

it('starts the actual CLI under a spaced path with only its computed environment', async ({
  onTestFinished,
}) => {
  const bin = createTempDir('opencode space ');
  onTestFinished(() => removeTempDir(bin));
  createOpenCodeExecutable(bin);
  onTestFinished(
    mockProcessEnv({ OPENCODE_FIXTURE_MARKER: 'parent', OPENCODE_TRACEPARENT: 'ambient' }),
  );
  const pidFile = path.join(bin, 'pid');
  const pending = startOpenCodeServer({
    hostname: '127.0.0.1',
    port: 0,
    timeout: 15000,
    env: {
      ...process.env,
      PATH: bin,
      OPENCODE_FIXTURE_PID: pidFile,
      OPENCODE_FIXTURE_MARKER: 'child',
      OPENCODE_TRACEPARENT: undefined,
    },
  });
  expect(process.env.OPENCODE_FIXTURE_MARKER).toBe('parent');
  expect(process.env.OPENCODE_TRACEPARENT).toBe('ambient');
  const server = await pending;
  onTestFinished(() => server.close());
  const probe = await (await fetch(`${server.url}/probe`)).json();
  expect(probe).toMatchObject({
    marker: 'child',
    args: ['serve', '--hostname=127.0.0.1', '--port=0'],
  });
  expect(probe.trace).toBeUndefined();
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  await server.close();
  expect(() => process.kill(pid, 0)).toThrow();
  await expect(server.close()).resolves.toBeUndefined();
});

it.runIf(process.platform === 'win32')(
  'preserves effective ComSpec and empty PATHEXT without overlaying credentials',
  async ({ onTestFinished }) => {
    const bin = createTempDir('opencode win space ');
    onTestFinished(() => removeTempDir(bin));
    createOpenCodeExecutable(bin);
    const comspecKey =
      Object.keys(process.env).find((key) => key.toUpperCase() === 'COMSPEC') ?? 'ComSpec';
    const original = Object.entries(process.env).filter(([key]) =>
      ['COMSPEC', 'PATHEXT'].includes(key.toUpperCase()),
    );
    const interpreter = process.env[comspecKey]!;
    onTestFinished(mockProcessEnv({ PATHEXT: '.XYZ', OPENCODE_FIXTURE_MARKER: 'parent' }));
    const env = Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !['COMSPEC', 'PATHEXT'].includes(key.toUpperCase()),
      ),
    );
    const childEnv = {
      ...env,
      PATH: bin,
      cOmSpEc: interpreter,
      pAtHeXt: '',
      OPENCODE_FIXTURE_MARKER: 'child',
    };
    // cmd.exe may initialize an empty PATHEXT. Compare its native behavior while
    // separately enforcing the exact parser and child-spawn inputs below.
    const nativeOutput = childProcess.execFileSync(
      interpreter,
      ['/d', '/q', '/e:on', '/v:off', '/s', '/c', 'set PATHEXT'],
      { env: childEnv, encoding: 'utf8', windowsHide: true, timeout: 5000 },
    );
    const nativePathExt = nativeOutput
      .split(/\r?\n/)
      .map((line) => line.match(/^PATHEXT=(.*)$/i))
      .filter((match) => match !== null);
    expect(nativePathExt).toHaveLength(1);
    const actualSpawn = childProcess.spawn;
    const boundary = vi.spyOn(childProcess, 'spawn').mockImplementation((...args) => {
      expect(process.env.OPENCODE_FIXTURE_MARKER).toBe('parent');
      expect(process.env.PATHEXT).toBe('');
      expect(args[0].toLowerCase()).toBe(interpreter.toLowerCase());
      expect(
        Object.entries(args[2]?.env ?? {}).filter(([key]) => key.toUpperCase() === 'PATHEXT'),
      ).toEqual([['pAtHeXt', '']]);
      return actualSpawn(...args);
    });
    const server = await startOpenCodeServer({
      hostname: '127.0.0.1',
      port: 0,
      timeout: 15000,
      env: childEnv,
    });
    onTestFinished(() => server.close());
    expect(boundary).toHaveBeenCalledOnce();
    expect(process.env.PATHEXT).toBe('.XYZ');
    expect(Object.entries(process.env).filter(([key]) => key.toUpperCase() === 'COMSPEC')).toEqual(
      original.filter(([key]) => key.toUpperCase() === 'COMSPEC'),
    );
    expect(await (await fetch(`${server.url}/probe`)).json()).toMatchObject({
      marker: 'child',
      pathExt: nativePathExt[0][1],
    });
    boundary.mockRestore();
    await server.close();
  },
);

it.runIf(process.platform === 'win32')(
  'restores parser inputs after an unsafe path throws synchronously',
  async ({ onTestFinished }) => {
    const bin = createTempDir('opencode%unsafe ');
    onTestFinished(() => removeTempDir(bin));
    createOpenCodeExecutable(bin);
    onTestFinished(mockProcessEnv({ PATHEXT: '.XYZ', OPENCODE_FIXTURE_MARKER: 'parent' }));
    await expect(
      startOpenCodeServer({
        hostname: '127.0.0.1',
        port: 0,
        timeout: 15000,
        env: { ...process.env, PATH: bin, PATHEXT: '', OPENCODE_FIXTURE_MARKER: 'child' },
      }),
    ).rejects.toMatchObject({ code: 'ERR_INVALID_ARG_VALUE' });
    expect(process.env.PATHEXT).toBe('.XYZ');
    expect(process.env.OPENCODE_FIXTURE_MARKER).toBe('parent');
  },
);

it.runIf(process.platform === 'win32')(
  'terminates the actual owned Windows process tree',
  async ({ onTestFinished }) => {
    const bin = createTempDir('opencode tree ');
    onTestFinished(() => removeTempDir(bin));
    createOpenCodeExecutable(bin);
    const pidFile = path.join(bin, 'child-pid');
    const server = await startOpenCodeServer({
      hostname: '127.0.0.1',
      port: 0,
      timeout: 15000,
      env: {
        ...process.env,
        PATH: bin,
        OPENCODE_FIXTURE_MODE: 'descendant',
        OPENCODE_FIXTURE_DESCENDANT_PID: pidFile,
      },
    });
    onTestFinished(() => server.close());
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    await server.close();
    expect(() => process.kill(pid, 0)).toThrow();
  },
);
