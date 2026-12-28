// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { BrowserProvider } from '../../src/providers/browser';
import { providerRegistry } from '../../src/providers/providerRegistry';
import { createDeferred } from '../util/utils';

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
  goto: vi.fn(),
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
const context = { newPage: vi.fn(() => page), close: vi.fn(), addCookies: vi.fn() };
const browser = { contexts: () => [], newContext: () => context, close: vi.fn() };
const chromium = {
  use: () => {},
  plugins: { setDependencyResolution: vi.fn() },
  launch: vi.fn((): object => browser),
  connect: vi.fn((): object => browser),
  connectOverCDP: vi.fn(),
};

afterEach(async () => {
  await providerRegistry.shutdownAll();
  vi.resetAllMocks();
});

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
  expect(caller.close).toHaveBeenCalledOnce();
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

const createNavigateStep = () => ({
  action: 'navigate',
  args: { url: 'https://example.com' },
});

const createPromptTypingStep = () => ({
  action: 'type',
  args: { selector: '#input', text: '{{prompt}}' },
});

describe('BrowserProvider lifecycle', () => {
  const persistent = (
    steps: object[] = [{ ...createNavigateStep(), runOnce: true }],
    options = {},
  ) => create(steps, { persistSession: true, ...options });
  const connectOptions = { mode: 'websocket', wsEndpoint: 'ws://localhost:9222' };
  const makePage = () => ({
    goto: vi.fn(),
    fill: vi.fn(),
    waitForSelector: vi.fn().mockResolvedValue({}),
    content: vi.fn().mockResolvedValue('<html>session</html>'),
    close: vi.fn((): void => {
      mockPage.isClosed.mockReturnValue(true);
    }),
    isClosed: vi.fn().mockReturnValue(false),
  });

  let mockPage: ReturnType<typeof makePage>;
  const close = async () => {
    await mockPage.close();
  };
  const mockBrowser = {
    newContext: vi.fn(async () => ({
      newPage: vi.fn(async () => mockPage),
      addCookies: vi.fn(),
      close: vi.fn(close),
    })),
    close: vi.fn(close),
  };
  beforeEach(() => {
    mockPage = makePage();
    chromium.launch.mockImplementation(() => mockBrowser);
  });

  it('cleans up after an evaluation and reruns initialization on reuse', async () => {
    const provider = persistent();
    await providerRegistry.withEvaluation(async () => {
      expect((await provider.callApi('one')).error).toBeUndefined();
      expect((await provider.callApi('two')).error).toBeUndefined();
      expect(mockBrowser.close).not.toHaveBeenCalled();
      expect(mockPage.goto).toHaveBeenCalledOnce();
    });
    expect(mockBrowser.close).toHaveBeenCalledOnce();
    expect(mockPage.isClosed()).toBe(true);
    expect(providerRegistry.has(provider)).toBe(false);

    mockPage = makePage();
    await providerRegistry.withEvaluation(async () => {
      expect((await provider.callApi('new eval')).error).toBeUndefined();
      expect(mockPage.goto).toHaveBeenCalledOnce();
    });
    expect(mockBrowser.close).toHaveBeenCalledTimes(2);
  });

  it('serializes overlapping first turns without a cancelled waiter releasing the page', async () => {
    const provider = persistent();
    const started = createDeferred<void>();
    const resume = createDeferred<void>();
    mockPage.content.mockImplementationOnce(async () => {
      started.resolve();
      await resume.promise;
      return 'first';
    });
    const controller = new AbortController();
    const first = provider.callApi('first');
    const cancelled = provider.callApi('cancel', undefined, { abortSignal: controller.signal });
    const second = provider.callApi('second');
    try {
      await started.promise;
      controller.abort();
      await expect(cancelled).rejects.toBe(controller.signal.reason);
      expect(mockPage.content).toHaveBeenCalledOnce();
      resume.resolve();
      expect((await first).output).toBe('first');
      expect((await second).error).toBeUndefined();
      expect(mockBrowser.newContext).toHaveBeenCalledOnce();
      expect(mockPage.goto).toHaveBeenCalledOnce();
      expect(mockPage.content).toHaveBeenCalledTimes(2);
    } finally {
      resume.resolve();
      await Promise.allSettled([first, second, cancelled]);
      await provider.cleanup();
    }
  });

  it('retains a reused session between turns in overlapping evaluation scopes', async () => {
    const provider = persistent();
    const firstReady = createDeferred<void>();
    const secondReady = createDeferred<void>();
    const finishFirst = createDeferred<void>();
    const resumeSecond = createDeferred<void>();
    const first = providerRegistry.withEvaluation(async () => {
      expect((await provider.callApi('first')).error).toBeUndefined();
      firstReady.resolve();
      await finishFirst.promise;
    });
    let second: Promise<void> | undefined;
    try {
      await firstReady.promise;
      second = providerRegistry.withEvaluation(async () => {
        expect((await provider.callApi('second')).error).toBeUndefined();
        secondReady.resolve();
        await resumeSecond.promise;
        expect(mockPage.isClosed()).toBe(false);
        expect((await provider.callApi('second again')).error).toBeUndefined();
      });
      await secondReady.promise;
      finishFirst.resolve();
      await first;
      expect(mockBrowser.close).not.toHaveBeenCalled();
      resumeSecond.resolve();
      await second;
      expect(mockBrowser.newContext).toHaveBeenCalledOnce();
      expect(mockPage.goto).toHaveBeenCalledOnce();
      expect(mockBrowser.close).toHaveBeenCalledOnce();
    } finally {
      finishFirst.resolve();
      resumeSecond.resolve();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      await provider.cleanup();
    }
  });

  it('keeps an active direct call alive when a concurrent evaluation ends', async () => {
    const provider = persistent([]);
    const ready = createDeferred<void>();
    const finishEvaluation = createDeferred<void>();
    const directStarted = createDeferred<void>();
    const finishDirect = createDeferred<void>();
    const evaluation = providerRegistry.withEvaluation(async () => {
      expect((await provider.callApi('evaluation')).error).toBeUndefined();
      ready.resolve();
      await finishEvaluation.promise;
    });
    let direct: ReturnType<typeof provider.callApi> | undefined;
    try {
      await ready.promise;
      const page = mockPage;
      page.content.mockImplementationOnce(async () => {
        directStarted.resolve();
        await finishDirect.promise;
        if (page.isClosed()) {
          throw new Error('Page closed during direct call');
        }
        return '<html>direct result</html>';
      });
      direct = provider.callApi('direct');
      await directStarted.promise;
      finishEvaluation.resolve();
      await evaluation;
      expect(page.isClosed()).toBe(false);
      expect(mockBrowser.close).not.toHaveBeenCalled();
      finishDirect.resolve();
      expect(await direct).toEqual({ output: '<html>direct result</html>' });
      await vi.waitFor(() => expect(mockBrowser.close).toHaveBeenCalledOnce());
    } finally {
      finishEvaluation.resolve();
      finishDirect.resolve();
      await Promise.allSettled([evaluation, ...(direct ? [direct] : [])]);
      await provider.cleanup();
    }
  });

  it('does not create a replacement session after concurrent cleanup', async () => {
    const provider = persistent([]);
    expect((await provider.callApi('seed')).error).toBeUndefined();
    mockPage.isClosed.mockReturnValue(true);
    const replacement = provider.callApi('replacement');
    const cleanup = provider.cleanup();
    expect((await replacement).error).toContain('Browser session was closed during cleanup');
    await cleanup;
    expect(mockBrowser.newContext).toHaveBeenCalledOnce();
    expect(mockBrowser.close).toHaveBeenCalledOnce();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('does not start another action once manual cleanup has begun', async () => {
    const provider = new BrowserProvider('test', {
      config: {
        persistSession: true,
        steps: [createNavigateStep(), createPromptTypingStep()],
      },
    });
    const navigating = createDeferred<void>();
    const resume = createDeferred<null>();
    const closing = createDeferred<void>();
    mockPage.goto.mockImplementationOnce(() => {
      navigating.resolve();
      return resume.promise;
    });
    const close = mockBrowser.close.getMockImplementation()!;
    mockBrowser.close.mockImplementationOnce(async () => {
      await closing.promise;
      await close();
    });

    const turn = provider.callApi('test');
    await navigating.promise;
    const cleanup = provider.cleanup();
    resume.resolve(null);
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(mockPage.fill).not.toHaveBeenCalled();
      closing.resolve();
      expect((await turn).error).toContain('Browser session was closed during cleanup');
    } finally {
      closing.resolve();
      await Promise.allSettled([cleanup, turn]);
    }
  });

  it('leaves no registered resource when a new session fails before launch', async () => {
    const step = createNavigateStep();
    const provider = new BrowserProvider('test', {
      config: { cookies: 'session=test', persistSession: true, steps: [step] },
    });
    expect((await provider.callApi('seed')).error).toBeUndefined();
    await provider.cleanup();

    step.args.url = 'https://example.com/{{';
    expect((await provider.callApi('broken')).error).toContain('Browser execution error');
    expect(mockBrowser.newContext).toHaveBeenCalledOnce();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('waits for every session teardown before reporting a cleanup failure', async () => {
    const sessions = [makePage(), makePage()].map((page) => ({
      page,
      browser: {
        newContext: vi.fn(async () => ({ newPage: vi.fn(async () => page) })),
        close: vi.fn(async () => {
          page.isClosed.mockReturnValue(true);
        }),
      },
    }));
    const finishLaunch = createDeferred<void>();
    for (const { browser } of sessions) {
      chromium.launch.mockReturnValueOnce(finishLaunch.promise.then(() => browser));
    }
    const provider = new BrowserProvider('test', { config: { steps: [] } });
    const calls = Promise.all([provider.callApi('first'), provider.callApi('second')]);
    await vi.waitFor(() => expect(chromium.launch).toHaveBeenCalledTimes(2));
    const failure = new Error('First browser could not close');
    sessions[0].browser.close.mockRejectedValueOnce(failure);
    const finishSecond = createDeferred<void>();
    sessions[1].browser.close.mockImplementationOnce(async () => {
      await finishSecond.promise;
      sessions[1].page.isClosed.mockReturnValue(true);
    });
    let settled = false;
    let reportedError: unknown;
    const cleanup = provider.cleanup();
    finishLaunch.resolve();
    const observed = cleanup.then(
      () => {
        settled = true;
      },
      (error) => {
        settled = true;
        reportedError = error;
      },
    );
    try {
      await vi.waitFor(() => expect(sessions[1].browser.close).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
      expect(sessions[1].page.isClosed()).toBe(false);

      finishSecond.resolve();
      await observed;
      expect(reportedError).toBe(failure);
      expect(sessions[1].page.isClosed()).toBe(true);
    } finally {
      finishSecond.resolve();
      await Promise.allSettled([cleanup, observed, calls]);
      await provider.cleanup();
    }
    expect(sessions[0].page.isClosed()).toBe(true);
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it.each(['direct', 'evaluation', 'owned evaluation'] as const)(
    'rejects cancelled %s calls before manual cleanup finishes',
    async (mode) => {
      const provider = persistent([]);
      expect((await provider.callApi('seed')).error).toBeUndefined();
      const closing = createDeferred<void>();
      const originalClose = mockBrowser.close.getMockImplementation()!;
      mockBrowser.close.mockImplementationOnce(async () => {
        await closing.promise;
        await originalClose();
      });
      let cleanupFinished = false;
      const cleanup = provider.cleanup().then(() => {
        cleanupFinished = true;
      });
      const controller = new AbortController();
      const reason = new DOMException('Cancelled while cleanup was pending', 'AbortError');
      const run = () =>
        provider.callApi('cancelled', undefined, { abortSignal: controller.signal });
      const pending =
        mode === 'direct'
          ? run()
          : providerRegistry.withEvaluation(async () => {
              if (mode === 'owned evaluation') {
                await providerRegistry.cleanupWhenIdle([provider]);
                await providerRegistry.useProvider(provider, controller.signal);
              }
              return run();
            });
      const rejected = vi.fn();
      void pending.catch(rejected);
      try {
        controller.abort(reason);
        await vi.waitFor(() => expect(rejected).toHaveBeenCalledWith(reason));
        expect(cleanupFinished).toBe(false);
        expect(mockPage.isClosed()).toBe(false);
        expect(mockBrowser.newContext).toHaveBeenCalledOnce();
      } finally {
        closing.resolve();
        await Promise.allSettled([cleanup, pending]);
        await provider.cleanup();
      }
      expect(cleanupFinished).toBe(true);
      expect(mockBrowser.newContext).toHaveBeenCalledOnce();
      expect(providerRegistry.has(provider)).toBe(false);
    },
  );

  it.each(['first turn', 'reused turn'])(
    'resets the session after a %s action error',
    async (turn) => {
      const provider = new BrowserProvider('test', {
        config: {
          persistSession: true,
          steps: [{ ...createNavigateStep(), runOnce: true }, createPromptTypingStep()],
        },
      });
      if (turn === 'reused turn') {
        expect((await provider.callApi('one')).error).toBeUndefined();
      }
      mockPage.fill.mockRejectedValueOnce(new Error('Page action failed'));
      const failed = await provider.callApi('broken');
      expect(failed.error).toContain('Page action failed');
      expect(mockBrowser.close).toHaveBeenCalledOnce();
      expect(mockPage.isClosed()).toBe(true);

      mockPage = makePage();
      expect((await provider.callApi('retry')).error).toBeUndefined();
      expect(mockPage.goto).toHaveBeenCalledOnce();
      expect(mockPage.fill).toHaveBeenCalledWith('#input', 'retry');
    },
  );

  it('resets the session when the response transform returns an error', async () => {
    const transformResponse = vi
      .fn()
      .mockReturnValueOnce({ error: 'Response was rejected' })
      .mockReturnValueOnce({ output: 'recovered' });
    const provider = new BrowserProvider('test', {
      config: {
        persistSession: true,
        steps: [{ ...createNavigateStep(), runOnce: true }],
        transformResponse,
      },
    });
    expect(await provider.callApi('one')).toEqual({ error: 'Response was rejected' });
    expect(mockBrowser.close).toHaveBeenCalledOnce();
    mockPage = makePage();
    expect(await provider.callApi('two')).toEqual({ output: 'recovered' });
    expect(mockPage.goto).toHaveBeenCalledOnce();
  });

  it('preserves a transformed error response when connected context cleanup fails', async () => {
    const context = await mockBrowser.newContext();
    context.close.mockRejectedValueOnce(new Error('Browser closed during context cleanup'));
    const connected = {
      contexts: vi.fn(() => []),
      newContext: vi.fn().mockResolvedValue(context),
      close: vi.fn().mockResolvedValue(undefined),
    };
    chromium.connect.mockReturnValueOnce(connected);
    const response = { error: 'Original target error', metadata: { target: 'evidence' } };
    const provider = new BrowserProvider('test', {
      config: {
        persistSession: true,
        connectOptions,
        steps: [],
        transformResponse: () => response,
      },
    });
    try {
      expect(await provider.callApi('test')).toEqual({
        ...response,
        error: expect.stringMatching(
          /Original target error.*Browser closed during context cleanup/,
        ),
      });
      expect(context.close).toHaveBeenCalled();
      expect(connected.close).toHaveBeenCalled();
    } finally {
      await provider.cleanup();
    }
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('includes a just-started call in immediate cleanup', async () => {
    const provider = persistent([]);
    const pending = provider.callApi('test');
    await provider.cleanup();
    expect((await pending).error).toContain('Browser session was closed during initialization');
    expect(chromium.launch).not.toHaveBeenCalled();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('closes a browser that finishes launching during cleanup', async () => {
    const launch = createDeferred<typeof mockBrowser>();
    chromium.launch.mockReturnValueOnce(launch.promise);
    const provider = persistent([]);
    const pending = provider.callApi('test');
    await vi.waitFor(() => expect(chromium.launch).toHaveBeenCalled());
    expect(providerRegistry.has(provider)).toBe(true);
    const cleanup = provider.cleanup();
    launch.resolve(mockBrowser);
    await cleanup;
    expect((await pending).error).toContain('Browser session was closed during initialization');
    expect(mockBrowser.close).toHaveBeenCalledOnce();
    expect(mockBrowser.newContext).not.toHaveBeenCalled();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('closes an owned context when page creation fails in a connected browser', async () => {
    const context = await mockBrowser.newContext();
    context.newPage.mockRejectedValueOnce(new Error('Cannot create page'));
    const connected = {
      contexts: vi.fn(() => []),
      newContext: vi.fn().mockResolvedValue(context),
      close: vi.fn(),
    };
    chromium.connect.mockReturnValueOnce(connected);
    const provider = persistent([], { connectOptions });
    expect((await provider.callApi('test')).error).toContain('Cannot create page');
    expect(context.close).toHaveBeenCalledOnce();
    expect(connected.close).toHaveBeenCalledOnce();
    expect(providerRegistry.has(provider)).toBe(false);
  });

  it('isolates two cookie jars from a connected browser profile', async () => {
    const borrowed = await mockBrowser.newContext();
    const connected = { ...mockBrowser, contexts: () => [borrowed] };
    const providers = ['A', 'B'].map((value) =>
      create([createNavigateStep()], {
        persistSession: true,
        cookies: `user=${value}`,
        connectOptions: { mode: 'websocket', wsEndpoint: 'ws://localhost:9222' },
      }),
    );
    for (const provider of providers) {
      chromium.connect.mockResolvedValueOnce(connected);
      expect((await provider.callApi('one')).error).toBeUndefined();
    }
    const contexts = await Promise.all(
      mockBrowser.newContext.mock.results.slice(-2).map((call) => call.value),
    );
    expect(contexts.map((ctx) => ctx.addCookies.mock.calls[0][0][0].value)).toEqual(['A', 'B']);
    await Promise.all(providers.map((provider) => provider.cleanup()));
    expect(borrowed.addCookies).not.toHaveBeenCalled();
    expect(borrowed.close).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'cleans up only owned resources in a connected browser (existing context: %s)',
    async (existing) => {
      const context = await mockBrowser.newContext();
      mockBrowser.newContext.mockClear();
      const connected = {
        contexts: vi.fn(() => (existing ? [context] : [])),
        newContext: vi.fn().mockResolvedValue(context),
        close: vi.fn(),
      };
      chromium.connect.mockReturnValueOnce(connected);
      const provider = persistent([], { connectOptions });
      expect((await provider.callApi('one')).error).toBeUndefined();
      await provider.cleanup();
      expect(connected.close).toHaveBeenCalledOnce();
      expect(context.close).toHaveBeenCalledTimes(existing ? 0 : 1);
      expect(mockPage.close).toHaveBeenCalledOnce();
      expect(mockPage.isClosed()).toBe(true);
    },
  );
});

it('isolates supplied cookies from the shared context and renders the first navigation once', async () => {
  const borrowed = { addCookies: vi.fn() };
  const route = { path: 'chat' };
  chromium.connect.mockReturnValueOnce({ ...browser, contexts: () => [borrowed] });
  context.addCookies.mockImplementationOnce(() => {
    route.path = 'other';
  });
  const target = create(
    [{ action: 'navigate', args: { url: 'https://app.example/{{route.path}}/start?preview#tab' } }],
    {
      connectOptions: { mode: 'websocket', wsEndpoint: 'ws://browser.example' },
      cookies: 'session=abc==;mode=compact;',
    },
  );
  const result = await target.callApi('p', { prompt: { raw: '', label: '' }, vars: { route } });
  expect(result.error).toBeUndefined();
  expect(borrowed.addCookies).not.toHaveBeenCalled();
  expect(context.addCookies).toHaveBeenCalledExactlyOnceWith([
    { name: 'session', value: 'abc==', url: 'https://app.example/chat/start' },
    { name: 'mode', value: 'compact', url: 'https://app.example/chat/start' },
  ]);
  expect(page.goto).toHaveBeenCalledWith('https://app.example/chat/start?preview#tab');
  expect(context.close).toHaveBeenCalledOnce();
});

it.each([undefined, '/relative', 'ftp://host', 'data:text/plain,test', 'https://{{prompt}}/chat'])(
  'refuses to install string cookies for %s',
  async (url) => {
    const result = await create(url ? [{ action: 'navigate', args: { url } }] : [], {
      cookies: 'secret=value',
    }).callApi('tenant.example');
    expect(result.error).toContain('fixed origin');
    expect(result.error).not.toContain('secret');
    expect(context.addCookies).not.toHaveBeenCalled();
    expect(context.newPage).not.toHaveBeenCalled();
  },
);

it.each(['missing-value', '=secret', 'bad name=secret', 'key=secret\r\nnext'])(
  'rejects malformed pairs without exposing contents',
  async (cookies) => {
    const result = await create([createNavigateStep()], { cookies }).callApi('p');
    expect(result.error).toContain('expected name=value');
    expect(result.error).not.toContain(cookies);
  },
);
