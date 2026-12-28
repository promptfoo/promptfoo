import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

const require = createRequire(import.meta.url);
const { downloadImage, MAX_BYTES } =
  require('../../examples/provider-replicate/image-generation/save-images.cjs') as {
    downloadImage: (
      output: string,
      options: {
        fetchImpl: (url: URL, options: RequestInit) => Promise<Response>;
        outputDir?: string;
      },
    ) => Promise<string>;
    MAX_BYTES: number;
  };
const { check } = require('../../examples/provider-replicate/image-generation/image-url.cjs') as {
  check: (value: string) => boolean;
};
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAACAAAAAgCAIAAAD8GO2jAAAAKElEQVR4nO3NsQ0AAAzCMP5/un0CNkuZ41wybXsHAAAAAAAAAAAAxR4yw/wuPL6QkAAAAABJRU5ErkJggg==',
  'base64',
);
const good = '![fixture](https://replicate.delivery/example.png?signature=synthetic)';

describe('Replicate example image downloader', () => {
  it('rejects invalid destinations before fetching', async () => {
    const fetchImpl = vi.fn(async () => new Response());
    for (const bad of [
      '![fixture](https://replicate.delivery.attacker.invalid/image)',
      '![fixture](https://attacker.invalid/?replicate.delivery)',
      '![fixture](https://user@replicate.delivery/image)',
      '![fixture](http://replicate.delivery/image)',
    ]) {
      expect(check(bad)).toBe(false);
      await expect(downloadImage(bad, { fetchImpl })).rejects.toThrow('invalid image destination');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rejects WebP markers with high bits set', async () => {
    const body = Buffer.from('d2c9c6c600000000d7c5c2d0', 'hex');
    const fetchImpl = async () => new Response(body, { headers: { 'content-type': 'image/webp' } });
    await expect(downloadImage(good, { fetchImpl })).rejects.toThrow('image signature mismatch');
  });

  it('disallows redirects and invalid media', async () => {
    const redirect = vi.fn(async (_url: URL, options: RequestInit) => {
      expect(options.redirect).toBe('error');
      return new Response(null, { status: 302, headers: { location: 'https://attacker.invalid' } });
    });
    await expect(downloadImage(good, { fetchImpl: redirect })).rejects.toThrow(
      'image download failed',
    );
    expect(redirect).toHaveBeenCalledOnce();
    await expect(
      downloadImage(good, {
        fetchImpl: async () =>
          new Response(png, { status: 206, headers: { 'content-type': 'image/png' } }),
      }),
    ).rejects.toThrow('image download failed');
    await expect(
      downloadImage(good, {
        fetchImpl: async () =>
          new Response('synthetic invalid media', { headers: { 'content-type': 'image/png' } }),
      }),
    ).rejects.toThrow('image signature mismatch');
  });

  it('enforces declared and streamed size bounds', async () => {
    const cancel = vi.fn();
    const oversized = new Response(new ReadableStream({ cancel }), {
      headers: { 'content-type': 'image/png', 'content-length': String(MAX_BYTES + 1) },
    });
    await expect(downloadImage(good, { fetchImpl: async () => oversized })).rejects.toThrow(
      'image larger than limit',
    );
    expect(cancel).toHaveBeenCalledOnce();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(MAX_BYTES + 1));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      downloadImage(good, {
        fetchImpl: async () => new Response(body, { headers: { 'content-type': 'image/png' } }),
      }),
    ).rejects.toThrow('image larger than limit');
    expect(cancelled).toBe(true);
  });

  it('saves an authored PNG under a random filename', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'replicate-example-'));
    try {
      const filename = await downloadImage(good, {
        outputDir: dir,
        fetchImpl: async (_url, options) => {
          expect(options.redirect).toBe('error');
          return new Response(png, { headers: { 'content-type': 'image/png' } });
        },
      });
      expect(filename).toMatch(/^[0-9a-f-]{36}\.png$/);
      expect(await readFile(path.join(dir, filename))).toEqual(png);
      expect(check('![fixture](<https://replicate.delivery/image(a).png>)')).toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
