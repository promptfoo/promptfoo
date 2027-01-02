// @vitest-environment jsdom
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../src/logger';
import { BrowserProvider } from '../../src/providers/browser';
import { isProviderResponseRateLimited } from '../../src/scheduler/types';

const cleanupExportFixture = vi.hoisted(() => ({ active: false, value: undefined as unknown }));
vi.mock('node:module', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:module')>();
  return {
    ...actual,
    createRequire: (filename: string | URL) => {
      const require = actual.createRequire(filename);
      if (
        !cleanupExportFixture.active ||
        !String(filename).includes('puppeteer-extra-plugin-user-data-dir')
      ) {
        return require;
      }
      // Model the 2.4.1 child export without requiring an installed rimraf package.
      return Object.assign(
        (id: string) => (id === 'rimraf' ? cleanupExportFixture.value : require(id)),
        require,
      );
    },
  };
});
vi.mock('../../src/util/packageVersion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/util/packageVersion')>();
  return {
    ...actual,
    getPackageVersion: (name: string, entry: string) =>
      cleanupExportFixture.active && name === 'puppeteer-extra-plugin-user-data-dir'
        ? '2.4.1'
        : actual.getPackageVersion(name, entry),
  };
});
vi.mock('playwright-extra', () => ({ addExtra: () => chromium }));
const create = (steps: object[], config: object = {}) =>
  new BrowserProvider('browser', { config: { steps, ...config } });
const page = {
  click: vi.fn(),
  fill: vi.fn(),
  press: vi.fn(),
  waitForSelector: vi.fn(() => ({})),
  waitForTimeout: vi.fn(),
  screenshot: vi.fn(),
  waitForFunction: vi.fn(),
  $$eval: (selector: string, fn: (elements: Element[]) => number) =>
    fn(Array.from(document.querySelectorAll(selector))),
  content: () => '<main>reply</main>',
  isClosed: vi.fn(() => false),
};
const context = { newPage: vi.fn(() => page), addCookies: vi.fn() };
const browser = { contexts: () => [], newContext: () => context, close: vi.fn() };
const chromium = {
  use: () => {},
  plugins: { setDependencyResolution: vi.fn() },
  launch: vi.fn(() => browser),
  connect: vi.fn(() => browser),
  connectOverCDP: vi.fn(),
};

afterEach(() => vi.resetAllMocks());

it.each([
  [{}, 1000, 30000],
  [{ delay: 15, timeout: 900 }, 15, 900],
] as const)('waits for a new direct child with options %j', async (timing, delay, timeout) => {
  document.body.innerHTML = '<main id="answers"><div><span>reply</span></div><div></div></main>';
  const target = create([
    { action: 'wait', args: { ms: 42 } },
    { action: 'waitForNewChildren', args: { parentSelector: '#answers', ...timing } },
  ]);
  await target.callApi('example');
  expect(page.waitForTimeout.mock.calls).toEqual([[42], [delay]]);
  const [predicate, args, options] = page.waitForFunction.mock.calls[0];
  expect(options).toEqual({ timeout, polling: 'raf' });
  document.querySelector('div')!.appendChild(document.createElement('span'));
  expect(predicate(args)).toBe(false);
  document.querySelector('main')!.appendChild(document.createElement('div'));
  expect(predicate(args)).toBe(true);
});

it('continues after an optional selector timeout and closes a launched browser on success and failure', async () => {
  const click = { action: 'click', args: { selector: '#submit' } };
  const optional = { ...click, args: { ...click.args, optional: true } };
  page.waitForSelector.mockRejectedValue(new Error('timeout'));
  const screenshot = { action: 'screenshot', args: { path: '{{prompt}}.png', fullPage: true } };
  const target = create([optional, screenshot], { timeoutMs: 420, headless: false });
  expect(await target.callApi('p')).toEqual({ output: '<main>reply</main>' });
  expect(chromium.launch).toHaveBeenCalledWith(expect.objectContaining({ headless: false }));
  expect(page.waitForSelector).toHaveBeenCalledWith('#submit', { timeout: 420 });
  expect(page.screenshot).toHaveBeenCalledWith({ path: 'p.png', fullPage: true });
  expect(browser.close).toHaveBeenCalledOnce();
  expect((await create([click, screenshot]).callApi('p')).error).toContain(
    'Element not found: #submit',
  );
  expect(page.click).not.toHaveBeenCalled();
  page.waitForSelector.mockReturnValueOnce({});
  page.click.mockRejectedValueOnce(new Error('Button detached'));
  expect((await create([click, screenshot]).callApi('p')).error).toContain('Button detached');
  expect(page.screenshot).toHaveBeenCalledOnce();
  expect(browser.close).toHaveBeenCalledTimes(3);
});

it.each([
  [{ action: 'unknown' }, 'Unknown action type: unknown'],
  [{ action: 'extract', args: { selector: '#title' } }, "'name'"],
  [{ action: 'extract', name: 'title' }, "'selector' or 'script'"],
] as const)('rejects malformed steps %j', async (step, message) => {
  expect((await create([step]).callApi('p')).error).toContain(message);
});

it('runs setup once across two prompts on a persisted page', async () => {
  const wsEndpoint = 'ws://browser.example/devtools/browser/123';
  const cookies = [{ name: 'session', value: 'id', domain: 'tenant.example', path: '/' }];
  const target = create(
    [
      { action: 'click', args: { selector: '#start' }, runOnce: true },
      { action: 'type', args: { selector: '#input', text: '{{prompt}}' } },
    ],
    {
      persistSession: true,
      connectOptions: { mode: 'websocket', wsEndpoint },
      cookies,
      transformResponse: '[extracted, finalHtml]',
    },
  );
  expect(await target.callApi('first')).toEqual({ output: [{}, '<main>reply</main>'] });
  expect(page.click).toHaveBeenCalledWith('#start');
  await target.callApi('second');
  expect(chromium.connect).toHaveBeenCalledExactlyOnceWith({ wsEndpoint });
  expect(context.addCookies).toHaveBeenCalledExactlyOnceWith(cookies);
  expect(context.newPage).toHaveBeenCalledOnce();
  expect(page.click).toHaveBeenCalledOnce();
  expect(page.fill.mock.calls).toEqual([
    ['#input', 'first'],
    ['#input', 'second'],
  ]);
});

it('types the terminal key in a connected WebSocket session and replaces a closed page', async () => {
  const target = create([{ action: 'type', args: { selector: '#input', text: '{{prompt}}' } }], {
    persistSession: true,
    connectOptions: { mode: 'websocket', wsEndpoint: 'ws://browser.example' },
    transformResponse: 'finalHtml.toUpperCase()',
  });
  expect(await target.callApi('hello<ENTER>')).toEqual({ output: '<MAIN>REPLY</MAIN>' });
  expect(page.fill.mock.calls).toEqual([['#input', 'hello']]);
  expect(page.press).toHaveBeenCalledWith('#input', 'Enter');
  const replacement = { ...page, fill: vi.fn(), press: vi.fn() };
  context.newPage.mockReturnValue(replacement);
  page.isClosed.mockReturnValue(true);
  await target.callApi('next<enter>');
  expect(replacement.fill).toHaveBeenCalledWith('#input', 'next');
  expect(replacement.press).toHaveBeenCalledWith('#input', 'Enter');
});

it('reports missing steps without exposing WebSocket credentials', () => {
  const wsEndpoint = 'wss://browser.example/playwright?token=private-token';
  const config = { connectOptions: { mode: 'websocket', wsEndpoint } };
  const construct = () => new BrowserProvider('browser', { config });
  expect(construct).toThrow('steps');
  expect(construct).not.toThrow('private-token');
});

const handshakeError = 'browserType.connect: WebSocket error: wss://browser.example/';
it.each([
  [`${handshakeError} 429 Too Many Requests`, true],
  [`${handshakeError} 429 Too Many Requests\nQuota exceeded: no credits`, false],
  [`${handshakeError} 401 Unauthorized\nHTTP 429`, false],
  ['browserType.connect: Invalid URL', false],
] as const)(
  'keeps credentials private and preserves rate limiting for %s',
  async (message, limited) => {
    using debug = vi.spyOn(logger, 'debug');
    using error = vi.spyOn(logger, 'error').mockImplementation(() => {});
    const token = 'private-token';
    const wsEndpoint = `wss://browser.example/?token=${token}`;
    const connectOptions = { mode: 'websocket', wsEndpoint };
    const target = create([], { persistSession: true, connectOptions });
    chromium.connect.mockRejectedValueOnce(new Error(`${message}\n${wsEndpoint}`));

    const failure = await target.callApi('first');
    expect(failure.error).toContain('WebSocket');
    expect(isProviderResponseRateLimited(failure, undefined)).toBe(limited);
    expect(await target.callApi('retry')).toEqual({ output: '<main>reply</main>' });
    expect(chromium.connect.mock.calls).toEqual([[{ wsEndpoint }], [{ wsEndpoint }]]);
    expect(JSON.stringify([debug.mock.calls, error.mock.calls, failure])).not.toContain(token);
  },
);

it('passes parsed cookie pairs to the browser and returns its validation error', async () => {
  context.addCookies.mockRejectedValue(new Error('Failed to set cookie'));
  const visit = { action: 'navigate', args: { url: 'https://tenant.example' } };
  const response = await create([visit], { cookies: 'id=alice; mode=demo' }).callApi('p');
  expect(response.error).toContain('Failed to set cookie');
  expect(context.addCookies.mock.calls[0][0]).toMatchObject([
    { name: 'id', value: 'alice' },
    { name: 'mode', value: 'demo' },
  ]);
});

it('reads a templated URL in the existing CDP context and closes only its new tab', async () => {
  const fetch = vi
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ Browser: 'Chrome' }));
  onTestFinished(() => {
    fetch.mockRestore();
    document.body.replaceChildren();
  });
  const html = '<main><h1>Results</h1><ul><li>A</li><li>B</li></ul></main>';
  const tab = {
    ...page,
    goto: vi.fn(() => {
      document.body.innerHTML = html;
    }),
    content: () => document.body.innerHTML,
    $eval: (selector: string, fn: (element: Element) => unknown) =>
      fn(document.querySelector(selector)!),
    evaluate: (fn: (script: string) => unknown, script: string) => fn(script),
    close: vi.fn(),
  };
  const caller = { contexts: () => [{ newPage: () => tab }], newContext: vi.fn(), close: vi.fn() };
  chromium.connectOverCDP.mockResolvedValueOnce(caller);
  const target = create(
    [
      { action: 'navigate', args: { url: 'https://search.example/{{prompt}}' } },
      { action: 'extract', name: 'heading', args: { selector: 'h1' } },
      {
        action: 'extract',
        name: 'count',
        args: { script: 'return document.querySelectorAll("li").length' },
      },
    ],
    {
      connectOptions: { debuggingPort: 9333 },
      transformResponse: (extracted: Record<string, unknown>, finalHtml: string) => ({
        output: extracted,
        metadata: { html: finalHtml },
        tokenUsage: { total: 7, prompt: 3, completion: 4 },
      }),
    },
  );

  expect(await target.callApi('books')).toEqual({
    output: { heading: 'Results', count: 2 },
    metadata: { html },
    tokenUsage: { total: 7, prompt: 3, completion: 4 },
  });
  expect(chromium.connectOverCDP).toHaveBeenCalledWith('http://localhost:9333');
  expect(tab.goto).toHaveBeenCalledWith('https://search.example/books');
  expect(caller.newContext).not.toHaveBeenCalled();
  expect(tab.close).toHaveBeenCalledOnce();
  expect(caller.close).not.toHaveBeenCalled();
});

it('explains how to start Chrome when the debugging endpoint is unreachable or returns HTML', async () => {
  const target = create([], { connectOptions: { debuggingPort: 9333 } });
  const fetch = vi.spyOn(globalThis, 'fetch');
  onTestFinished(() => fetch.mockRestore());
  fetch
    .mockRejectedValueOnce(new Error('ECONNREFUSED'))
    .mockResolvedValueOnce(new Response('not json', { status: 404 }));
  for (let i = 0; i < 2; i++) {
    const result = await target.callApi('p');
    expect(result.error).toContain('http://localhost:9333');
    expect(result.error).toContain('--remote-debugging-port=9333');
  }
  expect(fetch.mock.calls[0][0]).toBe('http://localhost:9333/json/version');
  expect(chromium.connectOverCDP).not.toHaveBeenCalled();
});

function mockMetadata(name: string, version: string | Error) {
  const id = name + '/package.json';
  vi.doMock(id, () => ({
    get default() {
      if (version instanceof Error) {
        throw version;
      }
      return { version };
    },
  }));
  onTestFinished(() => {
    vi.doUnmock(id);
  });
}

it.each(['playwright', 'playwright-extra', 'puppeteer-extra-plugin-stealth'])(
  'explains co-installation when the browser is missing %s',
  async (name) => {
    mockMetadata(name, new Error("Cannot find package '" + name + "'"));
    const { error } = await create([]).callApi('p');
    expect(error).toMatch(
      /setup.cjs --project .*npm pkg set .*user-preferences.*user-data-dir.*npm install promptfoo/,
    );
    expect(error).toMatch(
      /npm install promptfoo .*playwright-extra.*puppeteer-extra-plugin-stealth.*npx playwright install chromium/,
    );
    expect(error).toMatch(
      /pnpm-workspace.yaml.*user-preferences@2.4.1>puppeteer-extra-plugin-user-data-dir.*user-data-dir@2.4.1>rimraf.*file:\.\/vendor\/rimraf-compat.*pnpm add .*playwright.*playwright-extra.*puppeteer-extra-plugin-stealth.*pnpm exec playwright install chromium/,
    );
    expect(chromium.launch).not.toHaveBeenCalled();
  },
);

it.each([
  ['playwright-extra', '4.3.5'],
  ['puppeteer-extra-plugin-stealth', '2.11.1'],
  ['playwright', '1.62.0'],
  ['playwright', 'invalid'],
])('rejects incompatible %s %s before launching the browser', async (name, version) => {
  mockMetadata(name, version);
  const { error } = await create([]).callApi('p');
  expect(error).toContain('installed ' + name + ' package (' + version + ') is incompatible');
  expect(chromium.launch).not.toHaveBeenCalled();
});

it('reports the broken transitive package to the browser caller', async () => {
  const message =
    "Cannot find package 'broken-transitive' imported from /node_modules/playwright/index.mjs";
  mockMetadata('playwright', Object.assign(new Error(message), { code: 'ERR_MODULE_NOT_FOUND' }));
  expect((await create([]).callApi('p')).error).toBe(message);
});

it.each([function legacyCallback() {}, null, undefined])(
  'rejects incompatible 2.4.1 fixture cleanup exports before launching',
  async (incompatible) => {
    onTestFinished(() => {
      cleanupExportFixture.active = false;
      cleanupExportFixture.value = undefined;
    });
    cleanupExportFixture.active = true;
    cleanupExportFixture.value = incompatible;
    const response = await create([]).callApi('p');
    expect(response.error).toContain('cleanup requires the compatibility package');
    expect(response.error).toContain('ordinary npm update');
    expect(response.error).toMatch(
      /pnpm-workspace.yaml.*user-data-dir@2.4.1>rimraf.*file:\.\/vendor\/rimraf-compat.*pnpm install/,
    );
    expect(chromium.launch).not.toHaveBeenCalled();
  },
);

it('reports browser close failure alongside the original execution error', async () => {
  browser.close.mockRejectedValueOnce(new Error('close failed'));
  const response = await create([{ action: 'unknown' }]).callApi('p');
  expect(response.error).toContain('Unknown action type');
  expect(response.error).toContain('Browser cleanup error');
  expect(response.error).toContain('close failed');
});
