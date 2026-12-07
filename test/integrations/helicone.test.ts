import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { renderPrompt } from '../../src/evaluatorHelpers';

const fetch = vi.fn<typeof globalThis.fetch>();
const major = { prompts_versions: { major_version: { equals: 5 } } };
const minor = { prompts_versions: { minor_version: { equals: 0 } } };
const render = (suffix: string) =>
  renderPrompt({ label: 'prompt', raw: 'helicone://summary' + suffix }, { name: 'Ada' });

beforeEach(() => {
  vi.stubEnv('HELICONE_API_KEY', 'shell');
  vi.stubGlobal('fetch', fetch.mockReset());
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const file = { HELICONE_API_KEY: 'file' };
const suite = { HELICONE_API_KEY: 'suite' };
it.each([
  ['', {}, undefined, undefined, 'Bearer shell'],
  [':5', { left: major, operator: 'and', right: 'all' }, file, undefined, 'Bearer file'],
  [':5.0', { left: major, operator: 'and', right: minor }, file, suite, 'Bearer suite'],
] as const)(
  'compiles helicone://summary%s with the selected version and key',
  async (suffix, filter, envFile, env, authorization) => {
    fetch.mockResolvedValueOnce(Response.json({ data: { prompt_compiled: 'compiled' } }));
    const result = await cliState.withEnvFileOverrides(envFile, () =>
      cliState.withEnv(env, () => render(suffix)),
    );
    expect(result).toBe('compiled');
    const [url, opts] = fetch.mock.calls[0];
    expect(String(url)).toBe('https://api.helicone.ai/v1/prompt/summary/compile');
    expect(opts?.method).toBe('POST');
    const headers = new Headers(opts?.headers);
    expect(headers.get('authorization')).toBe(authorization);
    expect(headers.get('content-type')).toBe('application/json');
    expect(JSON.parse(String(opts?.body))).toEqual({ filter, inputs: { name: 'Ada' } });
  },
);

it('surfaces the compile error', async () => {
  fetch.mockResolvedValueOnce(Response.json({ error: 'missing prompt' }, { status: 404 }));
  await expect(render('')).rejects.toThrow('missing prompt');
});
