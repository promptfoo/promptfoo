import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';
import { createBrowserProfileCleanup } from '../../src/providers/browserProfileCleanup';

const require = createRequire(import.meta.url);
const shim = require('../../vendor/rimraf-compat/index.cjs');
const directories: string[] = [];
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'profile-cleanup-'));
  directories.push(root);
  return root;
}

// Exercise the controller's public hook contract with the actual first-party shim.
// Published 2.3.3/2.4.1 plugin integration is covered by the installed browser fixture.
function factory(options: Record<string, unknown> = {}) {
  const parent = typeof options.folderPath === 'string' ? options.folderPath : fixture();
  let directory: string;
  return {
    opts: {
      deleteTemporary: options.deleteTemporary !== false,
      deleteExisting: options.deleteExisting === true,
    },
    async beforeLaunch(launchOptions: { userDataDir?: string }) {
      directory = launchOptions.userDataDir ?? fs.mkdtempSync(path.join(parent, 'profile-'));
      launchOptions.userDataDir = directory;
    },
    async onDisconnected() {
      shim(directory, { maxBusyTries: 4 }, () => {});
    },
  };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of directories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});

it('awaits callback cleanup and deduplicates event and explicit owned cleanup', async () => {
  const controller = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const plugin = controller.factory({ folderPath: fixture() });
  const options: { userDataDir?: string } = {};
  await plugin.beforeLaunch(options);
  expect(fs.existsSync(options.userDataDir!)).toBe(true);
  // A factory instantiated but discarded by duplicate-name filtering acquires no ownership.
  controller.factory({ folderPath: fixture() });
  const calls = vi.spyOn(fs, 'rm');
  await Promise.all([plugin.onDisconnected(), controller.cleanup(), controller.cleanup()]);
  expect(calls).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(options.userDataDir!)).toBe(false);
});

it('preserves an existing profile by default and applies the full public deletion predicate', async () => {
  const existing = path.join(fixture(), 'existing');
  fs.mkdirSync(existing);
  const borrowed = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const borrowedPlugin = borrowed.factory();
  await borrowedPlugin.beforeLaunch({ userDataDir: existing });
  await borrowed.cleanup();
  expect(fs.existsSync(existing)).toBe(true);
  const explicitlyDeleted = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const plugin = explicitlyDeleted.factory({
    folderPath: fixture(),
    deleteTemporary: false,
    deleteExisting: true,
  });
  const options: { userDataDir?: string } = {};
  await plugin.beforeLaunch(options);
  await explicitlyDeleted.cleanup();
  expect(fs.existsSync(options.userDataDir!)).toBe(false);
});

it('does not acquire deletion rights from a borrowed connection without beforeLaunch', async () => {
  const controller = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const plugin = controller.factory({ deleteExisting: true });
  const calls = vi.spyOn(fs, 'rm');
  await plugin.onDisconnected();
  await controller.cleanup();
  expect(calls).not.toHaveBeenCalled();
});

it('keeps concurrent wrapper profiles isolated and cleans a profile after failed launch preparation', async () => {
  const first = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const second = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const a: { userDataDir?: string } = {};
  const b: { userDataDir?: string } = {};
  await Promise.all([
    first.factory({ folderPath: fixture() }).beforeLaunch(a),
    second.factory({ folderPath: fixture() }).beforeLaunch(b),
  ]);
  await first.cleanup();
  expect(fs.existsSync(a.userDataDir!)).toBe(false);
  expect(fs.existsSync(b.userDataDir!)).toBe(true);
  await second.cleanup();
  const brokenFactory = (config?: Record<string, unknown>) => {
    const plugin = factory(config);
    const launch = plugin.beforeLaunch;
    plugin.beforeLaunch = async function (options: { userDataDir?: string }) {
      await launch.call(this, options);
      throw new Error('launch preparation failed');
    };
    return plugin;
  };
  const failed = createBrowserProfileCleanup(brokenFactory, shim.observeDeletion);
  const options: { userDataDir?: string } = {};
  await expect(failed.factory({ folderPath: fixture() }).beforeLaunch(options)).rejects.toThrow(
    'launch preparation failed',
  );
  await failed.cleanup();
  expect(fs.existsSync(options.userDataDir!)).toBe(false);
});

it('reports permanent callback cleanup failure instead of returning before completion', async () => {
  const controller = createBrowserProfileCleanup(factory, shim.observeDeletion);
  const plugin = controller.factory({ folderPath: fixture() });
  await plugin.beforeLaunch({});
  const error = Object.assign(new Error('profile is locked'), { code: 'EPERM' });
  vi.spyOn(fs, 'rm').mockImplementation((_target, _options, callback) => callback(error));
  await expect(plugin.onDisconnected()).rejects.toBe(error);
  await expect(controller.cleanup()).rejects.toBe(error);
});

it('awaits legacy synchronous cleanup and reports a leftover after a swallowed error', async () => {
  const directory = path.join(fixture(), 'legacy-profile');
  fs.mkdirSync(directory);
  const disconnect = vi.fn(async () => {
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const legacy = createBrowserProfileCleanup(() => ({
    opts: { deleteTemporary: true, deleteExisting: false },
    async beforeLaunch(options) {
      options.userDataDir = directory;
    },
    onDisconnected: disconnect,
  }));
  await legacy.factory().beforeLaunch({});
  await legacy.cleanup();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(fs.existsSync(directory)).toBe(false);
  fs.mkdirSync(directory);
  const swallowed = createBrowserProfileCleanup(() => ({
    opts: { deleteTemporary: true, deleteExisting: false },
    async beforeLaunch(options) {
      options.userDataDir = directory;
    },
    async onDisconnected() {},
  }));
  await swallowed.factory().beforeLaunch({});
  await expect(swallowed.cleanup()).rejects.toThrow('profile was not removed');
});

it('reports a dangling legacy profile link after a swallowed unlink error', async () => {
  const root = fixture();
  const target = path.join(root, 'target');
  const directory = path.join(root, 'profile-link');
  fs.mkdirSync(target);
  fs.symlinkSync(target, directory, 'junction');
  fs.rmSync(target, { recursive: true });
  expect(fs.existsSync(directory)).toBe(false);
  const remove = fs.rmSync;
  vi.spyOn(fs, 'rmSync').mockImplementation((file, options) => {
    if (file === directory) {
      throw Object.assign(new Error('profile cannot be unlinked'), { code: 'EACCES' });
    }
    return remove(file, options);
  });
  const legacy = createBrowserProfileCleanup(() => ({
    opts: { deleteTemporary: true, deleteExisting: false },
    async beforeLaunch(options) {
      options.userDataDir = directory;
    },
    async onDisconnected() {
      try {
        fs.rmSync(directory, { recursive: true, force: true });
      } catch {
        // The legacy plugin catches its synchronous removal error.
      }
    },
  }));
  await legacy.factory().beforeLaunch({});
  await expect(legacy.cleanup()).rejects.toThrow('profile was not removed');
  expect(fs.lstatSync(directory).isSymbolicLink()).toBe(true);
});
