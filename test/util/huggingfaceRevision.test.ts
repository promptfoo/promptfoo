import { afterEach, expect, it, vi } from 'vitest';
import { fetchWithCache } from '../../src/cache';
import { getHuggingFaceMetadata, parseHuggingFaceModel } from '../../src/util/huggingfaceMetadata';

vi.mock('../../src/cache', () => ({ fetchWithCache: vi.fn() }));
afterEach(() => vi.resetAllMocks());

it.each([
  ['hf://owner/repo?revision=v1', '/revision/v1'],
  ['hf://owner/repo?other=%ZZ&rev%69sion=a=b', '/revision/a%3Db'],
  ['https://huggingface.co/owner/repo?revision=release%2Fv1', '/revision/release%2Fv1'],
  ['https://hf.co/owner/repo/resolve/v2/model.bin?download=true', '/revision/v2'],
  ['https://huggingface.co/owner/repo/resolve/refs%2Fpr%2F3/model.bin', '/revision/refs%2Fpr%2F3'],
  ['https://huggingface.co/owner/repo?download=true#readme', ''],
  ['hf://owner/repo', ''],
  ['hf://own%65r/repo?revision=v1', '/revision/v1'],
  ['hf://gpt2?revision=v1', '/revision/v1', 'gpt2'],
  ['https://hf.co/gpt2/resolve/v1/config.json', '/revision/v1', 'gpt2'],
  ['https://hf.co/owner/resolve?revision=v1', '/revision/v1', 'owner/resolve'],
  ['hf://owner/repo?revision=release+one', '/revision/release%2Bone'],
  ['hf://owner/repo?revision=v1&revision=v1', '/revision/v1'],
])(
  'fetches metadata for the requested revision: %s',
  async (url, suffix, modelId = 'owner/repo') => {
    vi.mocked(fetchWithCache).mockResolvedValue({
      data: { sha: 'requested-revision', lastModified: '2026-01-01' },
      status: 200,
      statusText: 'OK',
      cached: false,
    });
    const metadata = await getHuggingFaceMetadata(url);
    expect(metadata?.modelId).toBe(modelId);
    expect(vi.mocked(fetchWithCache).mock.calls[0][0]).toBe(
      `https://huggingface.co/api/models/${modelId}${suffix}`,
    );
  },
);

it.each([
  'hf://',
  'hf://owner/repo?revision=',
  'hf://owner/repo?revision=%ZZ',
  'hf://owner/repo?revision=.',
  'hf://owner/repo?revision=release%2F..%2Fmain',
  'hf://owner/repo?revision=%2Fmain',
  'hf://owner/repo?revision=v1%00',
  'https://hf.co/owner/resolve/resolve/v1/file',
  'https://hf.co/owner/repo/resolve/v1',
  'https://hf.co/owner/repo/resolve/%2E%2E/file.bin',
  'hf://owner/repo?revision=a&revision=b',
  'https://hf.co/owner/repo/resolve/%ZZ/model.bin',
])('does not silently look up HEAD for an invalid revision: %s', async (url) => {
  expect(parseHuggingFaceModel(url)).toBeNull();
  expect(await getHuggingFaceMetadata(url)).toBeNull();
  expect(fetchWithCache).not.toHaveBeenCalled();
});
