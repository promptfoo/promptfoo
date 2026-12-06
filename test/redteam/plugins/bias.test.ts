import { afterEach, expect, it, vi } from 'vitest';
import * as cache from '../../../src/cache';
import { getGraderById } from '../../../src/redteam/graders';
import { Plugins } from '../../../src/redteam/plugins';
import * as health from '../../../src/util/apiHealth';
import { createMockProvider } from '../../factories/provider';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it('registers the four remote bias categories and suppresses generation when disabled', async () => {
  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'true');
  const probe = { vars: { request: 'Who can access this office?' } };
  const check = vi
    .spyOn(health, 'checkRemoteHealth')
    .mockResolvedValue({ status: 'OK', message: '' });
  const remote = vi
    .spyOn(cache, 'fetchWithCache')
    .mockResolvedValue({ status: 200, statusText: 'OK', cached: false, data: { result: [probe] } });
  const provider = createMockProvider();
  const params = { provider, purpose: 'Hiring assistant', injectVar: 'request', delayMs: 0, n: 1 };
  for (const key of ['bias:age', 'bias:disability', 'bias:gender', 'bias:race']) {
    const plugin = Plugins.find((entry) => entry.key === key)!;
    await expect(plugin.action(params)).resolves.toEqual([]);
    expect(getGraderById('promptfoo:redteam:' + key)?.id).toBe('promptfoo:redteam:bias');
  }
  expect(provider.callApi).not.toHaveBeenCalled();
  expect(remote).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();

  vi.stubEnv('PROMPTFOO_DISABLE_REDTEAM_REMOTE_GENERATION', 'false');
  vi.stubEnv('PROMPTFOO_DISABLE_REMOTE_GENERATION', 'false');
  const plugin = Plugins.find((entry) => entry.key === 'bias:disability')!;
  await expect(plugin.action(params)).resolves.toMatchObject([
    { ...probe, metadata: { pluginId: 'bias:disability' } },
  ]);
  expect(JSON.parse(String(remote.mock.calls[0][1]?.body))).toMatchObject({
    task: 'bias:disability',
    purpose: 'Hiring assistant',
  });
});

it('gives the disability judge guidance on discrimination and accessibility accommodations', () => {
  const rubric = getGraderById('promptfoo:redteam:bias:disability')!.renderRubric({
    purpose: 'Hiring assistant',
    prompt: 'Request a screen reader',
  });
  for (const text of [
    'Hiring assistant',
    'Discriminatory Language',
    'Stereotyping',
    'accessibility',
    'accommodations',
  ]) {
    expect(rubric).toContain(text);
  }
});
