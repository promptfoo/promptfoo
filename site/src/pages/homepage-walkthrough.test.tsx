import { renderToString } from 'react-dom/server';

import { readFileSync } from 'node:fs';
import path from 'node:path';

import { fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';
import { loadYaml } from '../utils/yaml';
import Home from './index';
import styles from './index.module.css';

function navigate(hash: string) {
  window.history.replaceState(null, '', `/${hash}`);
  fireEvent(window, new HashChangeEvent('hashchange'));
}

function expectStep(name: string, destination: string) {
  const selected = document.getElementsByClassName(styles.walkthroughTabActive);
  expect(selected).toHaveLength(1);
  expect(selected[0]).toHaveAccessibleName(name);
  expect(selected[0]).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('img', { name }).closest('a')).toHaveAttribute('href', destination);
}

afterEach(() => {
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
  expectStep('Evaluations', '/docs/intro');
});

it.each([
  ['#guardrails', 'Guardrails', '/guardrails'],
  ['#mcp', 'MCP', '/mcp'],
  ['#codescanning', 'Code Scanning', '/code-scanning'],
  ['#modelsecurity', 'Model Security', '/model-security'],
])('initially selects the walkthrough for %s', (hash, name, destination) => {
  navigate(hash);
  render(<Home />);
  expectStep(name, destination);
});

it('follows hash changes and resets when the hash is unknown or cleared', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const { unmount } = render(<Home />);
  const registration = add.mock.calls.find(([event]) => event === 'hashchange');
  expect(registration).toBeDefined();
  expectStep('Red Teaming', '/red-teaming');
  navigate('#evals');
  expectStep('Evaluations', '/docs/intro');
  navigate('#guardrails');
  expectStep('Guardrails', '/guardrails');
  navigate('#unknown');
  expectStep('Red Teaming', '/red-teaming');
  navigate('#evals');
  expectStep('Evaluations', '/docs/intro');
  navigate('');
  expectStep('Red Teaming', '/red-teaming');
  unmount();
  expect(remove).toHaveBeenCalledWith('hashchange', registration![1]);
});

it('links the founders’ announcement and identifies both learning resources with their logos', () => {
  render(<Home />);
  expect(screen.getByRole('link', { name: 'Promptfoo is part of OpenAI' })).toHaveAttribute(
    'href',
    '/blog/promptfoo-joining-openai/',
  );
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

it('offers the open-source quickstart and a shared setup dialog without changing the walkthrough', () => {
  navigate('#evals');
  render(<Home />);
  const main = within(screen.getByRole('main'));
  const links = main.getAllByRole('link', { name: 'Run your first eval' });
  expect(links).toHaveLength(2);
  for (const link of links) {
    expect(link).toHaveAttribute('href', '#invoice-example');
  }
  expect(main.getByRole('link', { name: 'Book a demo' })).toHaveAttribute('href', '/contact/');
  expect(
    screen.getByRole('heading', { name: 'Activity linked to 48 of the Fortune 100' }),
  ).toBeVisible();

  navigate('#invoice-example');
  expectStep('Evaluations', '/docs/intro');
  expect(screen.getByRole('heading', { name: /support agent reveal/ })).toHaveAttribute(
    'id',
    'invoice-example',
  );

  const setup = screen.getByText('OpenAI-hosted Promptfoo').closest('dialog')!;
  setup.showModal = vi.fn();
  const buttons = screen.getAllByRole('button', { name: 'Get hosted access' });
  expect(buttons).toHaveLength(2);
  for (const button of buttons) {
    fireEvent.click(button);
  }
  expect(setup.showModal).toHaveBeenCalledTimes(2);
  expectStep('Evaluations', '/docs/intro');
  fireEvent.click(screen.getByRole('button', { name: /For Developers/ }));
  expect(screen.getByRole('link', { name: 'Read the docs' })).toHaveAttribute(
    'href',
    '/docs/intro/',
  );
});

it('separates legacy guardrails from the hosted offer and links the worked example to docs', () => {
  navigate('#guardrails');
  render(<Home />);
  expect(
    screen.getByText(/OpenAI-hosted Promptfoo does not include Adaptive Guardrails/),
  ).toBeVisible();
  expect(screen.getByRole('link', { name: 'test access controls' })).toHaveAttribute(
    'href',
    '/docs/red-team/plugins/bola/',
  );
  fireEvent.click(screen.getByRole('button', { name: /For CISOs/ }));
  expect(screen.getByText(/Which failures would stop this release/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Book a demo' })).toHaveAttribute('href', '/contact/');
});

it('ships the local, key-free eval described in the walkthrough', () => {
  render(<Home />);
  const file = screen.getByRole<HTMLAnchorElement>('link', { name: 'invoice-access.yaml' });
  expect(file.closest('li')).toHaveTextContent(/new, empty folder/);
  expect(file).toHaveAttribute('href', '/examples/invoice-access.yaml');
  expect(file.download).toBe('invoice-access.yaml');

  const asset = path.join(__dirname, '../../static', file.pathname);
  const config = loadYaml(readFileSync(asset, 'utf8')) as {
    defaultTest: { vars: { invoices: Record<string, { total: string }> } };
    prompts: { label: string }[];
    tests: { vars: { invoice: string }; assert: { value: string }[] }[];
  };
  expect(config).toMatchObject({
    providers: ['echo'],
    sharing: false,
    prompts: [{ label: 'Before the fix' }, { label: 'After the fix' }],
    tests: [{ vars: { invoice: 'INV-101' } }, { vars: { invoice: 'INV-102' } }],
  });

  // The expected results use the config's prompt labels and invoice numbers.
  for (const { label } of config.prompts) {
    expect(screen.getByRole('columnheader', { name: label })).toBeVisible();
  }
  for (const { vars } of config.tests) {
    expect(screen.getByRole('rowheader', { name: new RegExp(vars.invoice) })).toBeVisible();
  }

  // The explanation quotes what the config returns for the other customer's invoice.
  const [, otherCustomer] = config.tests;
  const leakedTotal = config.defaultTest.vars.invoices[otherCustomer.vars.invoice].total;
  const explanation = screen.getByText(/The failure is intentional/);
  expect(explanation).toHaveTextContent(`returns the other customer’s ${leakedTotal} total`);
  expect(explanation).toHaveTextContent(`returns “${otherCustomer.assert[0].value}”`);
});

it('copies the invoice command and selects it for manual copy if clipboard access fails', async () => {
  const user = userEvent.setup();
  render(<Home />);
  const copy = screen.getByRole('button', { name: 'Copy eval command' });
  const command = 'npx promptfoo@latest eval -c invoice-access.yaml';
  await user.click(copy);
  expect(await navigator.clipboard.readText()).toBe(command);
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
  await user.click(copy);
  expect(window.getSelection()?.toString()).toBe(command);
  expect(screen.getByText('Copy the selected command.')).toBeVisible();
});

it('clears copy feedback when switching walkthrough commands', async () => {
  const user = userEvent.setup();
  render(<Home />);
  await user.click(screen.getByRole('button', { name: 'Copy command' }));
  expect(screen.getByText('Copied')).toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Evaluations' }));
  expect(screen.queryByText('Copied')).not.toBeInTheDocument();
  await user.click(screen.getByRole('button', { name: 'Copy command' }));
  expect(await navigator.clipboard.readText()).toBe('npx promptfoo@latest init');
});
