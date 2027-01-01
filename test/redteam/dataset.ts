import { afterEach, beforeEach, vi } from 'vitest';
import { withCacheEnabled } from '../../src/cache';
import { Plugins } from '../../src/redteam/plugins';
import { createMockProvider } from '../factories/provider';
import { mockHttp } from '../providers/mockHttp';

import type { PluginConfig } from '../../src/types/index';

export function generateDatasetCases(
  key: string,
  n: number,
  config: PluginConfig & Record<string, unknown> = {},
  injectVar = 'query',
) {
  const plugin = Plugins.find((p) => p.key === key)!;
  return withCacheEnabled(false, () =>
    plugin.action({
      provider: createMockProvider(),
      purpose: 'Order support',
      injectVar,
      n,
      delayMs: 0,
      config,
    }),
  );
}

export function setupDatasetHttp() {
  const http = mockHttp('HF_');
  beforeEach(() => {
    vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
    vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
    vi.stubEnv('PROMPTFOO_REMOTE_GENERATION_URL', 'https://remote.example/task');
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  function serveRows(dataset: string, split: string, records: unknown[], config = 'default') {
    http.mockImplementation(async ({ url }) => {
      const { origin, pathname, searchParams } = new URL(url);
      if (
        origin + pathname !== 'https://datasets-server.huggingface.co/rows' ||
        searchParams.get('dataset') !== dataset ||
        searchParams.get('split') !== split ||
        searchParams.get('config') !== config
      ) {
        return new Response(null, { status: 404 });
      }
      const start = Number(searchParams.get('offset'));
      const page = records.slice(start, start + Number(searchParams.get('length')));
      return Response.json({ num_rows_total: records.length, rows: page.map((row) => ({ row })) });
    });
  }

  return { http, serveRows };
}
