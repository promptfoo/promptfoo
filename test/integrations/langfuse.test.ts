import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import cliState from '../../src/cliState';
import { renderPrompt } from '../../src/evaluatorHelpers';
import { getPrompt } from '../../src/integrations/langfuse';
import { createDeferred } from '../util/utils';

const fetch = vi.fn<typeof globalThis.fetch>();
const host = 'https://configured.test';
const render = (path: string) =>
  renderPrompt({ label: 'prompt', raw: 'langfuse://' + path }, { name: 'Ada' });
function prompt(text: string, type: 'text' | 'chat' = 'text') {
  return Response.json({
    name: 'prompt',
    version: 7,
    type,
    labels: [],
    tags: [],
    config: {},
    prompt: type === 'text' ? text : [{ role: 'user', content: text }],
  });
}
beforeEach(() => {
  vi.stubGlobal('fetch', fetch.mockReset());
  vi.stubEnv('LANGFUSE_PUBLIC_KEY', 'pk');
  vi.stubEnv('LANGFUSE_SECRET_KEY', 'sk');
  vi.stubEnv('LANGFUSE_HOST', host);
  vi.stubEnv('LANGFUSE_BASE_URL', undefined);
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it('resolves concurrent names, versions and labels to separate templates', async () => {
  fetch.mockImplementation(async (url) => {
    const { pathname, search } = new URL(String(url));
    const name = decodeURIComponent(pathname).replace('/api/public/v2/prompts/', '');
    return prompt(name + search);
  });
  const paths = [
    'a',
    'a:1',
    'b:1',
    'a:12',
    'a@12',
    'a:2-stage',
    'a:latest',
    'team:k@domain@user@Blue-stage_2:text',
  ];
  expect(await Promise.all(paths.map(render))).toEqual([
    'a',
    'a?version=1',
    'b?version=1',
    'a?version=12',
    'a?label=12',
    'a?label=2-stage',
    'a?label=latest',
    'team:k@domain@user?label=Blue-stage_2',
  ]);
});

it('isolates a concurrent chat render from a failed text lookup of the same version', async () => {
  fetch
    .mockResolvedValueOnce(Response.json({ message: 'not found' }, { status: 404 }))
    .mockResolvedValueOnce(prompt('Hi {{name}}', 'chat'));
  await Promise.all([
    expect(render('typed:7:text')).rejects.toThrow('not found'),
    expect(render('typed:7:chat')).resolves.toBe(
      JSON.stringify([{ role: 'user', content: 'Hi Ada' }]),
    ),
  ]);
});

it('rejects an unrecognized prompt type before making a request', async () => {
  await expect(render('prompt@staging:video')).rejects.toThrow('Invalid Langfuse prompt type');
  expect(fetch).not.toHaveBeenCalled();
});

it('serializes compiled chat messages with the JSON values supplied by the caller', async () => {
  fetch.mockResolvedValueOnce(prompt('{{item}} {{count}} {{names}}', 'chat'));
  const result = await renderPrompt(
    { raw: 'langfuse://product:3:chat', label: 'product' },
    { item: { ok: true }, count: 0, names: ['A', 'B'] },
  );
  expect(JSON.parse(result)).toEqual([{ role: 'user', content: '{"ok":true} 0 ["A","B"]' }]);
  const url = new URL(String(fetch.mock.calls[0][0]));
  expect(url.pathname).toBe('/api/public/v2/prompts/product');
  expect(url.searchParams.get('version')).toBe('3');
});
it('uses one prompt fetch for concurrent renders, compiling each caller’s own variables', async () => {
  const call = (name: string) =>
    renderPrompt({ raw: 'langfuse://shared', label: 'shared' }, { name });
  fetch.mockResolvedValueOnce(prompt('Hi {{name}}'));
  expect(await Promise.all([call('Ada'), call('Bob')])).toEqual(['Hi Ada', 'Hi Bob']);
  expect(await call('Cy')).toBe('Hi Cy');
  expect(fetch).toHaveBeenCalledOnce();
});
it('re-fetches an expired prompt using the same credentials', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const call = () => getPrompt('refresh', {}, 'text');
    fetch.mockResolvedValueOnce(prompt('first')).mockResolvedValueOnce(prompt('next'));
    expect(await call()).toBe('first');
    vi.setSystemTime(Date.now() + 120000);
    await call();
    // The SDK can return stale data while refreshing in the background.
    await expect.poll(call).toBe('next');
  } finally {
    vi.useRealTimers();
  }
});
it.each([
  [
    'default host',
    { LANGFUSE_HOST: '', LANGFUSE_BASE_URL: '' },
    'https://cloud.langfuse.com',
    'pk:sk',
  ],
  ['public key', { LANGFUSE_PUBLIC_KEY: 'other' }, host, 'other:sk'],
  ['secret key', { LANGFUSE_SECRET_KEY: 'new' }, host, 'pk:new'],
  [
    'host',
    { LANGFUSE_HOST: 'https://suite.test', LANGFUSE_BASE_URL: 'https://ignored.test' },
    'https://suite.test',
    'pk:sk',
  ],
  [
    'base URL',
    { LANGFUSE_HOST: '', LANGFUSE_BASE_URL: 'https://base.test' },
    'https://base.test',
    'pk:sk',
  ],
] as const)(
  'isolates overlapping suites that override the %s',
  async (name, env, destination, basic) => {
    const gate = createDeferred<void>();
    fetch.mockImplementation(async (url, opts) => {
      await gate.promise;
      const authorization = new Headers(opts?.headers).get('Authorization');
      return prompt(new URL(String(url)).origin + ' ' + authorization);
    });
    const load = () => render('rotate-' + name.replaceAll(' ', '-'));
    vi.stubEnv('LANGFUSE_HOST', 'https://shell.test');
    const results = cliState.withEnvFileOverrides({ LANGFUSE_HOST: host }, () =>
      Promise.all([load(), cliState.withEnv(env, load)]),
    );
    // Keep the first response pending while the other suite initializes its SDK.
    await vi.dynamicImportSettled();
    gate.resolve();
    const auth = (key: string) => ' Basic ' + Buffer.from(key).toString('base64');
    expect(await results).toEqual([host + auth('pk:sk'), destination + auth(basic)]);
  },
);
it.each([
  ['missing', '"missing":'],
  ['missing:7', '"missing" version 7:'],
  ['missing@release:chat', '"missing" with label "release":'],
])('shares an actionable failure for %s and retries the next render', async (path, selector) => {
  fetch.mockResolvedValueOnce(Response.json({ message: 'not found' }, { status: 404 }));
  const message = new RegExp('Failed to fetch Langfuse prompt ' + selector + '.*not found', 's');
  await Promise.all([
    expect(render(path)).rejects.toThrow(message),
    expect(render(path)).rejects.toThrow(message),
  ]);
  expect(fetch).toHaveBeenCalledOnce();
  fetch.mockResolvedValueOnce(prompt('recovered'));
  expect(await render(path)).toBe('recovered');
});

it('retries SDK initialization after a transient failure', async () => {
  vi.resetModules();
  const sdk = await vi.importActual<typeof import('@langfuse/client')>('@langfuse/client');
  const err = new Error('client initialization');
  const client = vi.fn(sdk.LangfuseClient).mockImplementationOnce(function () {
    throw err;
  });
  vi.doMock('@langfuse/client', () => ({ LangfuseClient: client }));
  try {
    const fresh = await import('../../src/integrations/langfuse');
    const read = () => fresh.getPrompt('retry', {}, 'text');
    await expect(read()).rejects.toBe(err);
    fetch.mockResolvedValueOnce(prompt('ready'));
    expect(await read()).toBe('ready');
  } finally {
    vi.doUnmock('@langfuse/client');
    vi.resetModules();
  }
});
