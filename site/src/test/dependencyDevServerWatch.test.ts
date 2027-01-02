import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { EventEmitter } from 'node:events';

import { expect, it } from 'vitest';

type Watcher = EventEmitter & { close(): void };
type Ignored = string | RegExp | (string | RegExp)[];
type WatchServer = {
  options: { liveReload: boolean };
  staticWatchers: Watcher[];
  getHotMiddleware(): { publish(message: { action: string; file: string }): void };
  publishLegacy(): void;
};
type WatchCase = {
  name: string;
  folder?: string;
  paths: (cwd: string) => string | string[];
  allowed: string[];
  excluded?: string[];
  ignored?: (cwd: string) => Ignored;
  created?: string;
};

const require = createRequire(import.meta.url);
const fromDocusaurus = createRequire(require.resolve('@docusaurus/core/package.json'));
// Docusaurus requires the CommonJS build, which may differ from the package's ESM export.
const DevServer = fromDocusaurus('webpack-dev-server') as {
  prototype: {
    watchFiles(
      this: WatchServer,
      paths: string | string[],
      options: { cwd: string; followSymlinks: boolean; ignored?: Ignored },
    ): Promise<void>;
  };
};

const cases: WatchCase[] = [
  {
    name: 'literal directory with glob characters in its ancestors',
    paths: (cwd) => path.join(cwd, 'public'),
    allowed: ['public/file.txt'],
  },
  {
    name: 'literal file with glob characters in its ancestors',
    paths: (cwd) => path.join(cwd, 'public/file.txt'),
    allowed: ['public/file.txt'],
  },
  {
    name: 'relative glob discovers a nested file and then observes its edits',
    paths: () => 'public/**/*.txt',
    allowed: ['public/file.txt'],
    created: 'public/new/nested.txt',
  },
  {
    name: 'absolute glob below a literal directory',
    paths: (cwd) => path.join(cwd, 'public/**/*.txt'),
    allowed: ['public/file.txt'],
  },
  {
    name: 'non-glob negated file',
    paths: () => ['public/**/*.txt', '!public/skipped.txt'],
    allowed: ['public/file.txt'],
    excluded: ['public/skipped.txt'],
  },
  {
    name: 'non-glob negated directory',
    paths: () => ['public', '!public/skipped'],
    allowed: ['public/file.txt'],
    excluded: ['public/skipped/nested.txt'],
  },
  {
    name: 'positive glob whose spelling is also an existing file',
    paths: () => 'public/[ab].txt',
    allowed: ['public/a.txt', 'public/[ab].txt'],
    excluded: ['public/c.txt'],
  },
  {
    name: 'negated glob keeps literal and original pattern exclusions',
    folder: 'project[1]',
    paths: (cwd) => [path.dirname(cwd), '!public/[ab].txt'],
    allowed: ['public/other.txt'],
    excluded: ['public/a.txt', 'public/[ab].txt', '../project1/public/a.txt'],
  },
  {
    name: 'ignored glob keeps literal and original pattern exclusions',
    folder: 'project[1]',
    paths: (cwd) => path.dirname(cwd),
    ignored: () => 'public/[ab].txt',
    allowed: ['public/other.txt'],
    excluded: ['public/a.txt', 'public/[ab].txt', '../project1/public/a.txt'],
  },
  {
    name: 'ignored array preserves the Docusaurus node_modules exception',
    paths: (cwd) => path.join(cwd, 'public'),
    ignored: () => ['public/skip*', /node_modules\/(?!@docusaurus)/],
    allowed: ['public/file.txt', 'public/node_modules/@docusaurus/file.txt'],
    excluded: ['public/skipped.txt', 'public/node_modules/other/file.txt'],
  },
];

it.each(cases)('watches Docusaurus dev-server paths: $name', async (testCase) => {
  const temporary = await mkdtemp(path.join(os.tmpdir(), 'promptfoo-dev-server-watch-'));
  const cwd = path.join(temporary, testCase.folder ?? path.join('New folder (2)', 'project[1]'));
  const published: string[] = [];
  const observed: string[] = [];
  const errors: Error[] = [];
  const absolute = (file: string) => path.resolve(cwd, file);
  const server: WatchServer = {
    // Docusaurus disables live reload; enable it here to observe the shared path filters.
    options: { liveReload: true },
    staticWatchers: [],
    getHotMiddleware: () => ({
      publish(message) {
        if (message.action === 'reload') {
          // Watchpack reports relative paths when cwd is configured.
          published.push(absolute(message.file));
        }
      },
    }),
    publishLegacy() {},
  };

  async function createFile(file: string) {
    const resolved = absolute(file);
    expect(resolved.startsWith(`${temporary}${path.sep}`)).toBe(true);
    await mkdir(path.dirname(resolved), { recursive: true });
    await writeFile(resolved, 'initial\n', { flag: 'wx' });
    return resolved;
  }

  async function observeEdits(allowed: string[], excluded: string[]) {
    const start = published.length;
    // An actual allowed reload establishes readiness; silence alone cannot pass
    // an exclusion if the watcher has not started or stops delivering events.
    for (let attempt = 0; attempt < 50; attempt++) {
      for (const file of [...excluded, ...allowed]) {
        await appendFile(file, `edit-${attempt}\n`);
      }
      await delay(100);
      if (allowed.every((file) => published.slice(start).includes(file))) {
        break;
      }
    }
    expect(published.slice(start)).toEqual(expect.arrayContaining(allowed));
    await delay(300);
    for (const file of excluded) {
      expect(published.slice(start)).not.toContain(file);
    }
    expect(errors).toEqual([]);
  }

  try {
    const allowed = await Promise.all(testCase.allowed.map(createFile));
    const excluded = await Promise.all((testCase.excluded ?? []).map(createFile));
    await DevServer.prototype.watchFiles.call(server, testCase.paths(cwd), {
      cwd,
      followSymlinks: true,
      ...(testCase.ignored ? { ignored: testCase.ignored(cwd) } : {}),
    });
    expect(server.staticWatchers).toHaveLength(1);
    server.staticWatchers[0].on('change', (file: string) => observed.push(absolute(file)));
    server.staticWatchers[0].on('error', (error: Error) => errors.push(error));
    await observeEdits(allowed, excluded);
    // A second edit interval supplies an independent positive control for exclusions.
    await observeEdits(allowed, excluded);

    if (testCase.created) {
      const created = await createFile(testCase.created);
      await expect.poll(() => observed.includes(created), { timeout: 5000 }).toBe(true);
      // Newly discovered files are add events; WDS reloads subsequent content changes.
      await observeEdits([created, ...allowed], excluded);
    }
  } finally {
    for (const watcher of server.staticWatchers) {
      watcher.close();
    }
    await rm(temporary, { recursive: true, force: true });
  }
});
