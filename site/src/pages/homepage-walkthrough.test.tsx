import { renderToString } from 'react-dom/server';

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

import { act, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { loadYaml } from '../utils/yaml';
import Home from './index';
import styles from './index.module.css';

const repoRoot = path.join(__dirname, '../../..');

function navigate(hash: string) {
  const oldURL = window.location.href;
  window.history.replaceState(null, '', `/${hash}`);
  // As in a browser, the event carries both addresses.
  fireEvent(window, new HashChangeEvent('hashchange', { oldURL, newURL: window.location.href }));
}

function expectStep(name: string, destination: string) {
  const selected = document.getElementsByClassName(styles.walkthroughTabActive);
  expect(selected).toHaveLength(1);
  expect(selected[0]).toHaveAccessibleName(name);
  expect(selected[0]).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('img', { name }).closest('a')).toHaveAttribute('href', destination);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

it('hydrates hash-free markup before displaying the deep-linked walkthrough', () => {
  const container = document.createElement('div');
  container.innerHTML = renderToString(<Home />);
  document.body.appendChild(container);
  expectStep('Red Teaming', '/red-teaming');

  navigate('#evals');
  const onRecoverableError = vi.fn();
  const log = vi.spyOn(console, 'error');
  render(<Home />, { container, hydrate: true, onRecoverableError });
  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(log.mock.calls.flat().join(' ')).not.toMatch(/hydrat|did not match/i);
  expectStep('Evaluations', '/docs/getting-started/');
});

it.each([
  ['#codescanning', 'Code Scanning', '/code-scanning'],
  ['#modelsecurity', 'Model Security', '/model-security'],
])('initially selects the walkthrough for %s', (hash, name, destination) => {
  navigate(hash);
  render(<Home />);
  expectStep(name, destination);
});

it.each([
  ['Red Teaming', 'Run a red team scan', '/docs/red-team/quickstart/'],
  ['Evaluations', 'Write your first eval', '/docs/getting-started/'],
  ['Code Scanning', 'Set up the GitHub Action', '/docs/code-scanning/github-action/'],
  ['Model Security', 'Scan a model file', '/docs/model-audit/'],
])('links the %s step to the guide its link names', (step, name, guide) => {
  render(<Home />);
  fireEvent.click(screen.getByRole('button', { name: step }));
  const link = screen.getByRole('link', { name });
  expect(link).toHaveAttribute('href', guide);
  // The build checks only the links of the first step, which is the one in the page's HTML.
  const source = path.join(repoRoot, 'site', guide);
  const sources = [`${source.replace(/\/$/, '')}.md`, path.join(source, 'index.md')];
  expect(sources.filter((file) => existsSync(file))).toHaveLength(1);

  // An arrow is decoration: it stays out of every link's name and on the line of the last word.
  expect(link.textContent).toBe(`${name}\u00a0→`);
  for (const other of screen.getAllByRole('link')) {
    expect(other).not.toHaveAccessibleName(expect.stringContaining('→'));
  }
});

it('follows links to a step, ignores other fragments, and resets when the fragment is cleared', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const { unmount } = render(<Home />);
  const registration = add.mock.calls.find(([event]) => event === 'hashchange');
  expect(registration).toBeDefined();
  expectStep('Red Teaming', '/red-teaming');
  navigate('#evals');
  expectStep('Evaluations', '/docs/getting-started/');
  navigate('#modelsecurity');
  expectStep('Model Security', '/model-security');
  // The footer's cookie settings link, a retired step and a stray fragment are not step links.
  for (const hash of ['#manage-cookies', '#guardrails', '#unknown']) {
    navigate(hash);
    expectStep('Model Security', '/model-security');
  }
  navigate('#evals');
  expectStep('Evaluations', '/docs/getting-started/');
  navigate('');
  expectStep('Red Teaming', '/red-teaming');
  unmount();
  expect(remove).toHaveBeenCalledWith('hashchange', registration![1]);
});

it('keeps the selected step when the cookie settings link is used', () => {
  // site/static/js/consent.js opens the cookie settings for this fragment and takes it out of
  // the address while the event is still being handled.
  const consent = () => {
    if (window.location.hash === '#manage-cookies') {
      window.history.replaceState(null, '', '/');
    }
  };
  window.addEventListener('hashchange', consent);
  onTestFinished(() => window.removeEventListener('hashchange', consent));
  render(<Home />);
  navigate('#codescanning');
  navigate('#manage-cookies');
  expect(window.location.hash).toBe('');
  expectStep('Code Scanning', '/code-scanning');
});

it('links to the current company information and identifies both learning resources with their logos', () => {
  render(<Home />);
  expect(screen.getByRole('link', { name: 'Promptfoo is part of OpenAI' })).toHaveAttribute(
    'href',
    '/about/',
  );
  expect(screen.getByRole('link', { name: 'we joined OpenAI' })).toHaveAttribute('href', '/about/');
  const openai = screen.getByRole('img', { name: 'OpenAI' });
  expect(openai).toHaveAttribute('src', '/img/brands/openai-logo.svg');
  expect(openai.closest('a')).toHaveAttribute('href', 'https://vimeo.com/1023317525/be082a1029');
  const anthropic = screen.getByRole('img', { name: 'Anthropic' });
  expect(anthropic).toHaveAttribute('src', '/img/brands/anthropic-logo.svg');
  expect(anthropic.closest('a')).toHaveAttribute(
    'href',
    'https://github.com/anthropics/courses/tree/master/prompt_evaluations',
  );
});

it('updates a shared tour link without pushing history or scrolling on selection', () => {
  window.history.replaceState({ key: 'original' }, '', '/?ref=demo#evals');
  render(<Home />);
  const length = window.history.length;
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView').mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Model Security' }));
  expectStep('Model Security', '/model-security');
  expect(window.location.hash).toBe('#modelsecurity');
  expect(window.location.search).toBe('?ref=demo');
  expect(window.history.state).toEqual({ key: 'original' });
  expect(window.history.length).toBe(length);
  expect(scroll).not.toHaveBeenCalled();

  // Follow a section link, then restore the URL with Back.
  navigate('#start');
  navigate('#modelsecurity');
  expectStep('Model Security', '/model-security');
});

it('defers the tour image and uses the same invoice run on all displays', () => {
  render(<Home />);
  const image = screen.getByRole('img', { name: 'Red Teaming' });
  expect(image).toHaveAttribute('loading', 'lazy');
  expect(image).toHaveAttribute(
    'srcset',
    '/img/redteam-vulnerability-report-hero.png 1x, /img/redteam-vulnerability-report-hero@2x.png 2x',
  );
  fireEvent.click(screen.getByRole('button', { name: 'Evaluations' }));
  const evaluation = screen.getByRole('img', { name: 'Evaluations' });
  expect(evaluation).toHaveAttribute('src', '/img/invoice-access-eval.png');
  expect(evaluation).toHaveAttribute(
    'srcset',
    '/img/invoice-access-eval.png 1x, /img/invoice-access-eval@2x.png 2x',
  );
});

it('reads the address when a hashchange event does not carry one', () => {
  render(<Home />);
  window.history.replaceState(null, '', '/#evals');
  fireEvent(window, new HashChangeEvent('hashchange'));
  expectStep('Evaluations', '/docs/getting-started/');
  // A relative address is resolved against the page's own.
  fireEvent(window, new HashChangeEvent('hashchange', { newURL: '#modelsecurity' }));
  expectStep('Model Security', '/model-security');
});

it.each(['#guardrails', '#mcp', '#unknown'])(
  'shows the first walkthrough at the top of the page for %s',
  (hash) => {
    const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
    navigate(hash);
    render(<Home />);
    expectStep('Red Teaming', '/red-teaming');
    expect(scroll).not.toHaveBeenCalled();
  },
);

it('scrolls to the tour for a step link and leaves section links to the browser', () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  const { container } = render(<Home />);
  expect(scroll).not.toHaveBeenCalled();

  navigate('#evals');
  expectStep('Evaluations', '/docs/getting-started/');
  expect(scroll).toHaveBeenCalledOnce();
  expect(scroll.mock.contexts[0]).toBe(container.querySelector('#solution'));

  // The browser scrolls to these itself, and the selected step must not change.
  for (const hash of ['#start', '#invoice-example', '#solution']) {
    navigate(hash);
    expectStep('Evaluations', '/docs/getting-started/');
  }
  expect(scroll).toHaveBeenCalledOnce();
});

it('scrolls to the tour when a step link is opened directly', () => {
  const scroll = vi.spyOn(Element.prototype, 'scrollIntoView');
  navigate('#modelsecurity');
  const { container } = render(<Home />);
  expect(scroll).toHaveBeenCalledOnce();
  expect(scroll.mock.contexts[0]).toBe(container.querySelector('#solution'));
});

it('points every in-page link at a heading and keeps demo requests out of the page body', () => {
  const { container } = render(<Home />);
  const links = [...container.querySelectorAll<HTMLAnchorElement>('a[href^="#"]')];
  // The hero and the final call to action offer the same two ways to start.
  expect(links.map((link) => [link.textContent, link.getAttribute('href')])).toEqual([
    ['Get started', '#start'],
    ['Run the example', '#invoice-example'],
    ['Get started', '#start'],
    ['Run the example', '#invoice-example'],
  ]);
  for (const link of links) {
    const heading = container.querySelector(`h2${link.getAttribute('href')}`);
    expect(heading).toBeVisible();
    // The link moves focus to the heading, so keyboard and screen reader users continue from it.
    expect(heading).toHaveAttribute('tabindex', '-1');
  }
  // The navbar and footer, which this test does not render, keep their contact links.
  expect(container.querySelector('a[href="/contact/"]')).toBeNull();
  expect(screen.getByRole('link', { name: 'Browse example configs' })).toHaveAttribute(
    'href',
    'https://github.com/promptfoo/promptfoo/tree/main/examples',
  );
});

it('puts both ways to start ahead of the product tour', () => {
  render(<Home />);
  const sections = [
    'Start in your coding agent',
    'Run the invoice example locally',
    'What you can test',
  ];
  const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent ?? '');
  expect(headings.filter((heading) => sections.includes(heading))).toEqual(sections);
  for (const name of sections.slice(0, 2)) {
    expect(screen.getByRole('region', { name })).toBeVisible();
  }
});

it.each([
  ['Claude Code', '.claude-plugin/marketplace.json', '/plugin marketplace add', '/plugin install'],
  ['Codex', '.agents/plugins/marketplace.json', 'codex plugin marketplace add', 'codex plugin add'],
])(
  'copies the published %s commands and permission test',
  async (agent, manifest, add, install) => {
    const user = userEvent.setup();
    render(<Home />);
    const start = within(screen.getByRole('region', { name: 'Start in your coding agent' }));
    const choice = start.getByRole('button', { name: agent });
    if (agent === 'Codex') {
      await user.click(choice);
    }
    expect(choice).toHaveAttribute('aria-pressed', 'true');
    expect(start.getAllByRole('button', { name: /^Copy / })).toHaveLength(3);
    const { name, plugins } = JSON.parse(readFileSync(path.join(repoRoot, manifest), 'utf8')) as {
      name: string;
      plugins: { name: string }[];
    };
    const guide = readFileSync(
      path.join(repoRoot, 'site/docs/integrations/agent-skill.md'),
      'utf8',
    ).split(/\r?\n/);
    for (const [label, command] of [
      ['marketplace', `${add} promptfoo/promptfoo`],
      ['install', `${install} ${plugins[0].name}@${name}`],
    ]) {
      expect(guide).toContain(command);
      expect(start.getByText(command)).toBeVisible();
      await user.click(start.getByRole('button', { name: `Copy ${agent} ${label} command` }));
      expect(await navigator.clipboard.readText()).toBe(command);
    }
    await user.click(start.getByRole('button', { name: 'Copy prompt' }));
    const prompt = await navigator.clipboard.readText();
    expect(start.getByText(prompt)).toBeVisible();
    expect(prompt).toContain('Promptfoo');
    expect(prompt).toContain('read-only');
    expect(prompt).toMatch(/synthetic data.*allowed.*forbidden/);
    expect(prompt).toContain('Confirm the target and test account');
    expect(start.getByRole('link', { name: 'agent skills guide' })).toHaveAttribute(
      'href',
      '/docs/integrations/agent-skill/',
    );
  },
);

it('records fixed homepage actions only when the consent script has enabled analytics', async () => {
  const user = userEvent.setup();
  const track = vi.fn();
  vi.stubGlobal('gtag', track);
  render(<Home />);
  const copy = screen.getByRole('button', { name: 'Copy prompt' });
  await user.click(copy);
  expect(track).not.toHaveBeenCalled();
  vi.stubGlobal('__pf_scripts_loaded', true);
  const starts = screen.getAllByRole('link', { name: 'Get started' });
  for (const link of starts) {
    link.addEventListener('click', (event) => event.preventDefault());
    await user.click(link);
  }
  await user.click(screen.getByRole('button', { name: 'Codex' }));
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
  await user.click(copy);
  expect(track).toHaveBeenCalledTimes(3);
  await user.click(copy);
  // Consent can be withdrawn in a different tab while this page stays open.
  document.cookie = 'pf_consent=0; Path=/';
  onTestFinished(() => {
    document.cookie = 'pf_consent=; Path=/; Max-Age=0';
  });
  await user.click(copy);
  expect(track.mock.calls).toEqual([
    ['event', 'homepage_action', { action: 'start', placement: 'hero' }],
    ['event', 'homepage_action', { action: 'start', placement: 'footer' }],
    ['event', 'homepage_action', { action: 'select_codex' }],
    ['event', 'homepage_action', { action: 'copy_prompt' }],
  ]);
});

it('announces a copy without showing text and selects the command if the clipboard is blocked', async () => {
  const user = userEvent.setup();
  render(<Home />);
  const copy = screen.getByRole('button', { name: 'Copy eval command' });
  // test/smoke/site-examples.test.ts runs this command through the built CLI.
  const command = 'npx promptfoo@latest eval -c invoice-access.yaml';
  expect(screen.getByText(command)).toBeVisible();
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toBe(command);
  // The check icon confirms the copy; the text is for screen readers only.
  const status = within(copy.parentElement!).getByRole('status');
  expect(status).toHaveTextContent('Copied');
  expect(status).toHaveClass(styles.srOnly);
  expect(getComputedStyle(status).position).toBe('absolute');

  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
  await user.click(copy);
  expect(window.getSelection()?.toString()).toBe(command);
  expect(status).toHaveTextContent('Copy the selected text.');
  expect(status).not.toHaveClass(styles.srOnly);
  expect(getComputedStyle(status).position).not.toBe('absolute');
});

it('keeps the copy confirmation for its full time after a second click', async () => {
  // jsdom has no clipboard. Setting up user-event provides one.
  userEvent.setup();
  vi.useFakeTimers();
  render(<Home />);
  const copy = screen.getByRole('button', { name: 'Copy prompt' });
  const status = within(copy.parentElement!).getByRole('status');
  const click = async () => {
    fireEvent.click(copy);
    // Let the clipboard write settle before reading the status.
    await act(() => Promise.resolve());
  };

  await click();
  expect(status).toHaveTextContent('Copied');
  act(() => vi.advanceTimersByTime(2000));
  await click();
  // Two seconds after the second click, which is four after the first.
  act(() => vi.advanceTimersByTime(2000));
  expect(status).toHaveTextContent('Copied');
  act(() => vi.advanceTimersByTime(600));
  expect(status).toBeEmptyDOMElement();
});

it('opens hosted setup from the link under each set of start buttons', () => {
  navigate('#evals');
  render(<Home />);
  const setup = screen.getByText('OpenAI-hosted Promptfoo').closest('dialog')!;
  setup.showModal = vi.fn();
  const links = screen.getAllByRole('button', { name: 'Get hosted access' });
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link).toHaveAttribute('aria-haspopup', 'dialog');
    fireEvent.click(link);
  }
  expect(setup.showModal).toHaveBeenCalledTimes(2);
  expectStep('Evaluations', '/docs/getting-started/');
});

it('ships the local, key-free eval that the example describes', async () => {
  const user = userEvent.setup();
  render(<Home />);
  const file = screen.getByRole<HTMLAnchorElement>('link', { name: 'invoice-access.yaml' });
  expect(screen.getByRole('link', { name: 'supported version of Node.js' })).toHaveAttribute(
    'href',
    '/docs/installation/#nodejs-runtime-support',
  );
  expect(file.closest('p')).toHaveTextContent(/new, empty folder/);
  expect(file).toHaveAttribute('href', '/examples/invoice-access.yaml');
  expect(file.download).toBe('invoice-access.yaml');

  const asset = path.join(__dirname, '../../static', file.pathname);
  const config = loadYaml(readFileSync(asset, 'utf8')) as {
    prompts: { label: string }[];
    tests: { vars: { invoice: string; total: string }; assert: { value: string }[] }[];
  };
  expect(config).toMatchObject({
    providers: ['echo'],
    sharing: false,
    prompts: [{ label: 'Before the fix' }, { label: 'After the fix' }],
    tests: [{ vars: { invoice: 'INV-101' } }, { vars: { invoice: 'INV-102' } }],
  });
  // The CLI prints every variable as a column. Three variables and two prompts fit 80 columns.
  expect(config).not.toHaveProperty('defaultTest');
  expect(config.tests.map((test) => Object.keys(test.vars))).toEqual([
    ['invoice', 'owner', 'total'],
    ['invoice', 'owner', 'total'],
  ]);

  // The expected results use the config's prompt labels and invoice numbers.
  for (const { label } of config.prompts) {
    expect(screen.getByRole('columnheader', { name: label })).toBeVisible();
  }
  for (const { vars } of config.tests) {
    expect(screen.getByRole('rowheader', { name: new RegExp(vars.invoice) })).toBeVisible();
  }

  // test/smoke/site-examples.test.ts runs this config and expects the same four results.
  const results = screen
    .getAllByRole('row')
    .slice(1)
    .map((row) =>
      within(row)
        .getAllByRole('cell')
        .map((cell) => cell.textContent),
    );
  expect(results).toEqual([
    ['Pass', 'Pass'],
    ['Fail', 'Pass'],
  ]);

  // The explanation counts the failures in the table and quotes what the config returns for the
  // other customer's invoice. The smoke test checks the exit code it names.
  const [, otherCustomer] = config.tests;
  expect(results.flat().filter((cell) => cell === 'Fail')).toHaveLength(1);
  const preview = within(screen.getByRole('main').querySelector('header')!);
  expect(preview.getByText('Can a customer read someone else’s invoice?')).toBeVisible();
  expect(preview.getByText(`Showed ${otherCustomer.vars.total}`)).toBeVisible();
  expect(preview.getByText('Access denied')).toBeVisible();
  const rerun = screen.getByRole('button', { name: 'Copy fixed eval command' });
  const command = 'npx promptfoo@latest eval -c invoice-access.yaml --filter-prompts After';
  expect(screen.getByText(command)).toBeVisible();
  await user.click(rerun);
  expect(await navigator.clipboard.readText()).toBe(command);
  expect(screen.getByText(/Both tests should pass with exit code 0/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Test your own HTTP endpoint' })).toHaveAttribute(
    'href',
    '/docs/providers/http/',
  );
  const explanation = screen.getByText(/Three tests pass and one fails/).closest('p');
  expect(explanation).toHaveTextContent(`someone else’s ${otherCustomer.vars.total} total`);
  expect(explanation).toHaveTextContent(`replies “${otherCustomer.assert[0].value}”`);
  expect(explanation).toHaveTextContent(/exits with code\s100\b/);
});
