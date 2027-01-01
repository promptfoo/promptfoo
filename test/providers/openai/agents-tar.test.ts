import { createRequire } from 'node:module';

import { describe, expect, it } from 'vitest';

const fromAgents = createRequire(import.meta.resolve('@openai/agents'));
const fromCore = createRequire(fromAgents.resolve('@openai/agents-core'));
const tar = fromCore('tar');

describe('Agents archive dependency', () => {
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
    const bodies: Promise<ArrayBuffer>[] = [];
    await tar.list({
      input: [input],
      onEntry: (entry: { path: string; arrayBuffer: () => Promise<ArrayBuffer> }) => {
        expect(entry.path).toBe(filename);
        bodies.push(entry.arrayBuffer());
      },
    });
    const [body] = await Promise.all(bodies);
    expect(bodies).toHaveLength(1);
    // A regressed reader can return unrelated memory. Never print it in a test diff.
    expect(Buffer.from(body).equals(content)).toBe(true);
  });
});
