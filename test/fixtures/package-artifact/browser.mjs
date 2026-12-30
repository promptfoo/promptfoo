import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { runIsolated } from './isolated.mjs';

function assertCleanupDependency() {
  const require = createRequire(import.meta.url);
  // Resolve the public CJS entry: package.json is intentionally not exported.
  const promptfooEntry = require.resolve('promptfoo');
  const promptfooRoot = path.resolve(path.dirname(promptfooEntry), '../..');
  const promptfooManifest = JSON.parse(
    fs.readFileSync(path.join(promptfooRoot, 'package.json'), 'utf8'),
  );
  assert.equal(promptfooManifest.name, 'promptfoo');
  assert.equal(path.resolve(promptfooRoot, promptfooManifest.exports['.'].require), promptfooEntry);
  const stealthRequire = createRequire(require.resolve('puppeteer-extra-plugin-stealth'));
  const preferencesRequire = createRequire(
    stealthRequire.resolve('puppeteer-extra-plugin-user-preferences'),
  );
  const profileEntry = preferencesRequire.resolve('puppeteer-extra-plugin-user-data-dir');
  const profileRoot = path.dirname(profileEntry);
  const profile = JSON.parse(fs.readFileSync(path.join(profileRoot, 'package.json'), 'utf8'));
  assert(
    ['2.3.3', '2.4.1'].includes(profile.version),
    'Expected a supported profile cleanup version',
  );
  if (profile.version === '2.4.1') {
    const profileRequire = createRequire(profileEntry);
    const cleanup = profileRequire('rimraf');
    assert.equal(typeof cleanup, 'function');
    assert.equal(typeof cleanup.observeDeletion, 'function');
    const cleanupRoot = path.dirname(profileRequire.resolve('rimraf'));
    const metadata = JSON.parse(fs.readFileSync(path.join(cleanupRoot, 'package.json'), 'utf8'));
    assert.equal(metadata.name, '@promptfoo/rimraf-compat');
    for (const file of ['package.json', 'index.cjs', 'setup.cjs', 'LICENSE', 'README.md']) {
      assert.deepEqual(
        fs.readFileSync(path.join(cleanupRoot, file)),
        fs.readFileSync(path.join(promptfooRoot, 'vendor', 'rimraf-compat', file)),
        `The actual user-data-dir importer must use the shipped cleanup bytes: ${file}`,
      );
    }
  }
  console.log(`Verified actual stealth > preferences > user-data-dir ${profile.version} cleanup`);
}

function assertNoProfiles(stateDir) {
  const leftovers = fs
    .readdirSync(path.join(stateDir, 'tmp'))
    .filter((name) => name.startsWith('puppeteer_dev_profile-'));
  assert.deepEqual(leftovers, [], 'Stealth must clean up each temporary profile before returning');
}

async function createProvider(config) {
  const { loadApiProvider } = await import('promptfoo');
  const steps = [
    { action: 'navigate', args: { url: 'file://{{pagePath}}' }, runOnce: config.persistSession },
    { action: 'type', args: { selector: '#message', text: '{{prompt}}<ENTER>Next<Enter>' } },
    { action: 'click', args: { selector: '#submit' } },
    { action: 'extract', args: { selector: '{{selector}}' }, name: 'answer' },
    {
      action: 'extract',
      args: { script: "return navigator.webdriver === true ? 'enabled' : '{{hidden}}';" },
      name: 'webdriver',
    },
  ];
  return loadApiProvider('browser', { options: { config: { ...config, timeoutMs: 500, steps } } });
}

async function checkBrowser(stateDir) {
  assertCleanupDependency();
  const { evaluate } = await import('promptfoo');
  const htmlPath = path.join(stateDir, 'local browser.html');
  fs.writeFileSync(
    htmlPath,
    `<!doctype html>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'">
<title>Installed browser fixture</title>
<label>Message <input id="message"></label><button id="submit">Send</button>
<output id="answer"><strong></strong></output>
<script>
  const input = document.querySelector('#message');
  const submitted = [];
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') submitted.push(input.value);
  });
  document.querySelector('#submit').addEventListener('click', () => {
    document.querySelector('#answer strong').textContent = 'browser:' + submitted.join(':') + ':' + input.value;
  });
</script>
`,
  );
  const vars = { pagePath: pathToFileURL(htmlPath).pathname, hidden: 'hidden' };
  const provider = await createProvider({
    transformResponse: (extracted) => ({
      output: extracted.answer,
      metadata: { webdriver: extracted.webdriver },
    }),
  });
  assert.equal(provider.id(), 'browser-provider');
  const inputs = ['café 日本語 🚀', 'deliberate failure', 'recovered'];
  const record = await evaluate(
    {
      prompts: ['{{value}}'],
      providers: [provider],
      tests: inputs.map((value, index) => ({
        vars: { ...vars, value, prompt: 'stale', selector: index === 1 ? '#missing' : '#answer' },
        assert: [{ type: 'equals', value: `browser:${value}:Next:Next` }],
      })),
      writeLatestResults: false,
      sharing: false,
    },
    { cache: false, maxConcurrency: 1 },
  );
  const summary = await record.toEvaluateSummary();
  assert.equal(summary.results.length, 3);
  for (const [index, result] of summary.results.entries()) {
    assert.equal(result.provider.id, 'browser-provider');
    assert.equal(result.success, index !== 1, result.error ?? result.response?.output);
    assert.equal(result.score, index === 1 ? 0 : 1);
    if (index === 1) {
      assert.match(result.error, /Browser execution error/);
      assert.match(result.error, /#missing/);
    } else {
      assert.equal(result.error, undefined);
      assert.equal(result.response.error, undefined);
      assert.equal(result.response.output, `browser:${inputs[index]}:Next:Next`);
      assert.equal(result.response.metadata.webdriver, 'hidden', 'Stealth must load at launch');
    }
  }
  assert.equal(summary.stats.successes, 2);
  assert.equal(summary.stats.errors, 1);
  // A shared plugin can overwrite its profile path during concurrent launches.
  const simultaneous = await Promise.all(
    ['one', 'two'].map((prompt) =>
      provider.callApi(prompt, { vars: { ...vars, selector: '#answer' } }),
    ),
  );
  assert.deepEqual(
    simultaneous.map((result) => result.output),
    ['browser:one:Next:Next', 'browser:two:Next:Next'],
  );
  assertNoProfiles(stateDir);
  await checkAttachedBrowser(stateDir, vars);
  console.log('Verified installed browser and stealth: local HTML, pass=2, scores=1/0/1, errors=1');
}

async function checkFailedLaunch(stateDir) {
  assertCleanupDependency();
  const provider = await createProvider({});
  const response = await provider.callApi('failed launch', { vars: {} });
  assert.match(response.error, /Executable doesn't exist/);
  assertNoProfiles(stateDir);
  console.log('Verified missing-browser error returns with no temporary profiles remaining');
}

async function checkAttachedBrowser(stateDir, vars) {
  const { chromium } = await import('playwright');
  const profile = path.join(stateDir, 'chrome');
  const host = await chromium.launchPersistentContext(profile, {
    args: ['--remote-debugging-port=0'],
  });
  try {
    const [tab] = host.pages();
    await tab.goto('data:text/html,<title>External tab</title>');
    const debuggingPort = Number.parseInt(
      fs.readFileSync(path.join(profile, 'DevToolsActivePort'), 'utf8'),
      10,
    );
    assert.ok(debuggingPort > 0);
    const url = 'https://tenant.example';
    await host.addCookies([{ url, name: 'user', value: 'host' }]);
    const request = (provider, prompt, selector = '#answer') =>
      provider.callApi(prompt, { vars: { ...vars, selector } });
    const single = await createProvider({
      connectOptions: { debuggingPort },
      cookies: [{ url, name: 'user', value: 'alice' }],
      responseParser: '[extracted.answer, finalHtml.includes(extracted.answer)]',
    });
    assert.deepEqual(await request(single, 'one'), { output: ['browser:one:Next:Next', true] });
    assert.match((await request(single, 'two', '#missing')).error, /#missing/);
    assert.equal((await host.cookies(url)).find(({ name }) => name === 'user')?.value, 'host');
    assert.equal(host.pages().length, 1);
    assert.equal(await tab.title(), 'External tab');

    // launchServer exposes a public WebSocket endpoint without a global named-browser registry.
    const websocket = await chromium.launchServer({ host: '127.0.0.1', port: 0 });
    try {
      const session = await createProvider({
        connectOptions: { mode: 'websocket', wsEndpoint: websocket.wsEndpoint() },
        persistSession: true,
        transformResponse: 'extracted.answer',
      });
      assert.equal((await request(session, 'first')).output, 'browser:first:Next:Next');
      assert.equal(
        (await request(session, 'second')).output,
        'browser:first:Next:second:Next:Next',
      );
      console.log('Verified CDP profile isolation and a two-turn WebSocket session');
    } finally {
      await websocket.close();
    }
  } finally {
    await host.close();
  }
}

if (process.argv[2] === '--child') {
  if (process.argv[4] === '--missing-browser') {
    await checkFailedLaunch(process.argv[3]);
  } else {
    await checkBrowser(process.argv[3]);
  }
} else {
  const { values } = parseArgs({
    options: {
      'browsers-path': { type: 'string' },
    },
  });
  assert(
    values['browsers-path'] && fs.statSync(values['browsers-path']).isDirectory(),
    '--browsers-path must select a caller-owned Chromium installation',
  );
  await runIsolated(import.meta.url, {
    label: 'browser',
    env: { PLAYWRIGHT_BROWSERS_PATH: path.resolve(values['browsers-path']) },
  });
  await runIsolated(import.meta.url, {
    label: 'browser failed launch',
    args: ['--missing-browser'],
    env: { PLAYWRIGHT_BROWSERS_PATH: path.join(path.resolve(values['browsers-path']), 'missing') },
  });
}
