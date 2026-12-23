import { readdir, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';

import { describe, expect, it, onTestFinished } from 'vitest';
import { createTempDir, removeTempDir } from '../../util/utils';

const fromAgents = createRequire(import.meta.resolve('@openai/agents'));
const fromCore = createRequire(fromAgents.resolve('@openai/agents-core'));
const tar = fromCore('tar');

describe('Agents archive dependency', () => {
  // Package-boundary regression for GHSA-hjrx-998g-jwmr. Agents uses Header/Pax
  // encoding, not extraction; this does not assert an exposed Agents attack path.
  it.each(['sparse-extended.tar', 'sparse-control.tar'])(
    'does not interpret sparse data as another archive entry: %s',
    async (fixture) => {
      const input = await readFile(path.resolve('test/fixtures/agents-tar', fixture));
      const entries: string[] = [];
      await tar.list({
        input: [input],
        onEntry: (entry: { path: string }) => entries.push(entry.path),
      });
      expect(entries).toEqual(['sp', 'x']);

      const destination = createTempDir();
      onTestFinished(() => removeTempDir(destination));
      await tar.extract({ input: [input], cwd: destination });
      expect(await readdir(destination)).toEqual(['x']);
    },
  );

  it('preserves long Unicode names through the Header/Pax API used by Docker copies', async () => {
    const filename = `unicode-δ/${'a'.repeat(160)}/note.txt`;
    const content = Buffer.from('Agents archive compatibility');
    const header = new tar.Header({
      path: filename,
      type: 'File',
      mode: 0o644,
      size: content.length,
      mtime: new Date(0),
    });
    expect(header.encode()).toBe(true);
    const input = Buffer.concat([
      Buffer.from(new tar.Pax(header).encode()),
      Buffer.from(header.block),
      content,
      Buffer.alloc((512 - (content.length % 512)) % 512),
      Buffer.alloc(1024),
    ]);
    const entries: Promise<{ path: string; content: string }>[] = [];
    await tar.list({
      input: [input],
      onEntry: (entry: { path: string; text: () => Promise<string> }) => {
        entries.push(entry.text().then((text) => ({ path: entry.path, content: text })));
      },
    });
    expect(await Promise.all(entries)).toEqual([{ path: filename, content: content.toString() }]);
  });
});
