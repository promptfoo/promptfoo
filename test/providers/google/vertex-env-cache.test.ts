import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { clearCache, withCacheEnabled } from '../../../src/cache';
import cliState from '../../../src/cliState';
import { getEnvString } from '../../../src/envars';
import { VertexChatProvider } from '../../../src/providers/google/vertex';
import { mockProcessEnv } from '../../util/utils';

afterEach(() => vi.restoreAllMocks());

describe('Vertex scoped credential cache ownership', () => {
  it('partitions requests when the SDK resolves different projects from GCLOUD_PROJECT', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'promptfoo-vertex-project-cache-'));
    const adc = path.join(dir, 'adc.json');
    fs.writeFileSync(
      adc,
      JSON.stringify({
        type: 'authorized_user',
        client_id: 'fixture-id',
        client_secret: 'fixture-secret',
        refresh_token: 'fixture-refresh-token',
      }),
    );
    const restore = mockProcessEnv({
      VERTEX_PROJECT_ID: undefined,
      GOOGLE_PROJECT_ID: undefined,
      GOOGLE_CLOUD_PROJECT: undefined,
      GCLOUD_PROJECT: 'initial-project',
    });
    try {
      const provider = new VertexChatProvider('gemini-2.5-flash', {
        config: { expressMode: false },
        env: { GOOGLE_APPLICATION_CREDENTIALS: adc },
      });
      const request = vi.fn(async ({ url }: { url: string }) => ({
        data: {
          candidates: [
            {
              content: { parts: [{ text: new URL(url).pathname.split('/')[3] }], role: 'model' },
              finishReason: 'STOP',
            },
          ],
        },
      }));
      vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue({ request });
      await cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'memory' }, () =>
        withCacheEnabled(true, async () => {
          expect(await provider.callApi('same prompt')).toMatchObject({
            output: 'initial-project',
          });
          mockProcessEnv({ GCLOUD_PROJECT: 'new-project' });
          expect(await provider.callApi('same prompt')).toMatchObject({
            output: 'new-project',
          });
          expect(request).toHaveBeenCalledTimes(2);
        }),
      );
    } finally {
      restore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps same-instance reuse while separating SDK owners and respecting bypass and clear', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'));
    await cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'memory' }, () =>
      withCacheEnabled(true, async () => {
        const requests = vi.fn();
        const makeProvider = (label: string, projectId = 'same-project', keyFilename?: string) => {
          const provider = new VertexChatProvider('gemini-2.5-flash', {
            config: { region: 'us-central1', expressMode: false, keyFilename },
            env: {
              GOOGLE_APPLICATION_CREDENTIALS: `${label}.json`,
              GOOGLE_CLOUD_PROJECT: projectId,
            },
          });
          vi.spyOn(provider, 'getProjectId').mockResolvedValue(projectId);
          vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue({
            request: async () => {
              requests(label);
              return {
                data: {
                  candidates: [
                    { content: { parts: [{ text: label }], role: 'model' }, finishReason: 'STOP' },
                  ],
                  usageMetadata: {
                    promptTokenCount: 1,
                    candidatesTokenCount: 1,
                    totalTokenCount: 2,
                  },
                },
              };
            },
          });
          return provider;
        };
        const first = makeProvider('first');
        expect(await first.callApi('same prompt')).toMatchObject({ output: 'first' });
        expect(await first.callApi('same prompt')).toMatchObject({ output: 'first', cached: true });
        expect(requests).toHaveBeenCalledTimes(1);
        expect(await makeProvider('second').callApi('same prompt')).toMatchObject({
          output: 'second',
        });
        expect(requests).toHaveBeenCalledTimes(2);
        await withCacheEnabled(false, () => first.callApi('same prompt'));
        expect(requests).toHaveBeenCalledTimes(3);
        await clearCache();
        await first.callApi('same prompt');
        expect(requests).toHaveBeenCalledTimes(4);
        await makeProvider('first', 'other-project').callApi('same prompt');
        const explicit = makeProvider('first', 'same-project', 'fixture.json');
        await explicit.callApi('same prompt');
        await explicit.callApi('same prompt');
        expect(requests).toHaveBeenCalledTimes(7);
      }),
    );
  });
  it('separates invocations when the same provider resolves ADC for each request', async () => {
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network access'));
    const provider = new VertexChatProvider('gemini-2.5-flash', {
      config: { projectId: 'same-project', expressMode: false },
    });
    const request = vi.fn(async () => ({
      data: {
        candidates: [
          {
            content: {
              parts: [{ text: getEnvString('GOOGLE_APPLICATION_CREDENTIALS') }],
              role: 'model',
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 },
      },
    }));
    vi.spyOn(provider, 'getProjectId').mockResolvedValue('same-project');
    vi.spyOn(provider, 'getClientWithCredentials').mockResolvedValue({ request });
    await withCacheEnabled(true, async () => {
      for (const filename of ['first.json', 'second.json']) {
        await cliState.withEnvFileOverrides({ GOOGLE_APPLICATION_CREDENTIALS: filename }, () =>
          cliState.withEnv({ PROMPTFOO_CACHE_TYPE: 'memory' }, async () => {
            expect(await provider.callApi('same prompt')).toMatchObject({ output: filename });
            expect(await provider.callApi('same prompt')).toMatchObject({
              output: filename,
              cached: true,
            });
          }),
        );
      }
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
});
