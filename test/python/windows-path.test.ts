import fs from 'fs/promises';
import os from 'os';
import path from 'path';

import { expect, it, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { PythonProvider } from '../../src/providers/pythonCompletion';

it(
  'delivers each queued Unicode response through IPC paths containing a colon and spaces',
  async () => {
    // Windows supplies the drive colon. Exercise the same delimiter conflict on POSIX (#6262).
    const prefix = process.platform === 'win32' ? 'provider files-' : 'provider: files-';
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const config = { basePath: directory, workers: 1 };
    const provider = new PythonProvider('provider.py', { config });
    const tempRoot = vi.spyOn(os, 'tmpdir').mockReturnValue(directory);
    try {
      await fs.writeFile(
        path.join(directory, 'provider.py'),
        `
def call_api(prompt, options, context):
    product = context["vars"]["product"] if context is not None else None
    return {
        "output": f"Processed: {prompt}",
        "metadata": {"name": product},
        "nested": {"products": [{"name": product, "price": "€100"}]},
    }
`,
      );
      const requests = [
        { prompt: 'Product® Plus', product: 'Product® Plus™' },
        { prompt: '中文', product: '25°C' },
        { prompt: '🎉', product: null },
      ];
      const results = await withCacheEnabled(false, () =>
        Promise.all(
          requests.map(({ prompt, product }) => {
            const context =
              product === null
                ? undefined
                : { prompt: { raw: prompt, label: 'test' }, vars: { product } };
            return provider.callApi(prompt, context);
          }),
        ),
      );
      expect(results).toEqual(
        requests.map(({ prompt, product }) => ({
          output: `Processed: ${prompt}`,
          metadata: { name: product },
          nested: { products: [{ name: product, price: '€100' }] },
          cached: false,
        })),
      );
    } finally {
      tempRoot.mockRestore();
      await provider.shutdown();
      await fs.rm(directory, { recursive: true, force: true });
    }
  },
  process.platform === 'win32' ? 90000 : 15000,
);
