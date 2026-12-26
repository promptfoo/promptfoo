import fs from 'node:fs';

type LaunchOptions = { userDataDir?: string; [key: string]: unknown };
type ProfilePlugin = {
  opts: { deleteTemporary: boolean; deleteExisting: boolean };
  beforeLaunch(options: LaunchOptions): Promise<unknown>;
  onDisconnected(): Promise<void>;
};
type ProfileFactory = (options?: Record<string, unknown>) => ProfilePlugin;
type ObserveDeletion = (directory: string) => { completion: Promise<void>; dispose(): void };

/** One controller belongs to one fresh Playwright-extra wrapper and owned launch. */
export function createBrowserProfileCleanup<Factory extends ProfileFactory>(
  originalFactory: Factory,
  observeDeletion?: ObserveDeletion,
) {
  let owned:
    | {
        plugin: ProfilePlugin;
        directory: string;
        temporary: boolean;
        disconnect: () => Promise<void>;
      }
    | undefined;
  let completion: Promise<void> | undefined;

  function cleanup(): Promise<void> {
    if (!owned) {
      return Promise.resolve();
    }
    if (completion) {
      return completion;
    }
    const { plugin, directory, temporary, disconnect } = owned;
    completion = (async () => {
      if (!((temporary && plugin.opts.deleteTemporary) || plugin.opts.deleteExisting)) {
        return;
      }
      // Subscribe before the original hook starts callback-based deletion.
      const observer = observeDeletion?.(directory);
      try {
        await disconnect.call(plugin);
        await observer?.completion;
        // The legacy 2.3.3 hook catches fs.rmSync errors; still surface a leftover.
        if (fs.lstatSync(directory, { throwIfNoEntry: false })) {
          throw new Error('Browser temporary profile was not removed');
        }
      } finally {
        observer?.dispose();
      }
    })();
    completion.catch(() => {});
    return completion;
  }

  return {
    cleanup,
    factory(options?: Record<string, unknown>) {
      // Decoration preserves the original plugin's other public capabilities.
      const plugin = originalFactory(options) as ReturnType<Factory>;
      const beforeLaunch = plugin.beforeLaunch;
      const disconnect = plugin.onDisconnected;
      plugin.beforeLaunch = async function (launchOptions) {
        const temporary = !launchOptions.userDataDir;
        try {
          return await beforeLaunch.call(this, launchOptions);
        } finally {
          // Playwright-extra deletes userDataDir after this hook. Never use private fields.
          if (launchOptions.userDataDir) {
            if (owned && owned.directory !== launchOptions.userDataDir) {
              throw new Error('A browser cleanup controller cannot own multiple launches');
            }
            owned = { plugin: this, directory: launchOptions.userDataDir, temporary, disconnect };
          }
        }
      };
      // The public dispatcher recognizes async hooks but does not await them.
      plugin.onDisconnected = async function () {
        if (owned?.plugin === this) {
          await cleanup();
        }
      };
      return plugin;
    },
  };
}
