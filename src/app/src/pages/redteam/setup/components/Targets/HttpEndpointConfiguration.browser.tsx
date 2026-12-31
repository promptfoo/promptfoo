/// <reference types="@vitest/browser/matchers" />

import '@app/index.css';

import { renderTarget, savedConfig } from '@app/pages/redteam/setup/components/Targets/testutils';
import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { renderWithProviders } from '@app/utils/testutils';
import { cleanup, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import ProviderConfigEditor from './ProviderConfigEditor';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const url = 'https://example.test/chat';
afterEach(cleanup);

it('keeps the raw request, URL and long header controls usable on a phone and inline on desktop', async () => {
  await page.viewport(320, 600);
  const provider = {
    id: 'http',
    config: {
      method: 'POST',
      sessionSource: 'endpoint' as const,
      session: { url: 'https://test.example/auth' },
      headers: { Authorization: 'Bearer ' + 'x'.repeat(128) },
    },
  };
  renderWithProviders(
    <ProviderConfigEditor providerType="http" provider={provider} setProvider={vi.fn()} />,
  );
  const name = screen.getByPlaceholderText('Name');
  const value = screen.getByPlaceholderText('Value');
  const controls = [
    [screen.getByText('Use Raw HTTP Request'), screen.getByRole('button', { name: 'Import' })],
    [
      screen.getByRole('combobox', { name: '' }),
      screen.getByPlaceholderText('https://example.com/api/chat'),
    ],
    [name, value],
    [screen.getByPlaceholderText('Header name'), screen.getByPlaceholderText('Header value')],
  ];
  for (const [first, second] of controls) {
    expect
      .soft(
        first.getBoundingClientRect().bottom,
        second.getAttribute('placeholder') || second.textContent || '',
      )
      .toBeLessThanOrEqual(second.getBoundingClientRect().top);
    expect(second.getBoundingClientRect().right).toBeLessThanOrEqual(window.innerWidth);
  }
  await page.viewport(200, 600);
  expect(name.offsetWidth).toBeGreaterThanOrEqual(100);
  expect(value.offsetWidth).toBeGreaterThanOrEqual(120);

  await page.viewport(1024, 720);
  for (const [first, second] of controls) {
    expect(first.getBoundingClientRect().right).toBeLessThanOrEqual(
      second.getBoundingClientRect().left,
    );
    expect(second.getBoundingClientRect().top).toBeLessThan(first.getBoundingClientRect().bottom);
  }
});

it('keeps advanced tabs reachable and lets a phone user remove previous OAuth credentials', async () => {
  const client = {
    type: 'oauth',
    clientId: 'agent',
    clientSecret: 'synthetic',
    tokenUrl: url + '/token',
  };
  const auth = { ...client, grantType: 'password', username: 'old-user', password: 'old-password' };
  renderTarget('http', { id: 'http', config: { url, auth } });
  const tabs = screen.getAllByRole('tab');
  for (const [width, rows] of [
    [1280, 1],
    [768, 2],
    [375, 3],
  ]) {
    await page.viewport(width, 720);
    const bounds = tabs.map((tab) => tab.getBoundingClientRect());
    expect(new Set(bounds.map((box) => box.top)).size).toBe(rows);
    for (const box of bounds) {
      expect(box.right).toBeLessThanOrEqual(width);
      expect(box.height).toBeGreaterThan(0);
    }
  }
  await page.getByRole('tab', { name: 'Authorization' }).click();
  const password = page.getByLabelText(/^Password/);
  await expect.element(password).toHaveValue('old-password');
  await expect.element(password).toHaveAttribute('type', 'password');
  await page.getByRole('combobox', { name: 'Grant Type' }).click();
  await page.getByRole('option', { name: 'Client Credentials' }).click();
  await page.getByLabelText(/Scopes/).fill('read, write, ');

  const api = mockCallApiRoutes([
    { path: '/providers/test', method: 'POST', repeat: true, response: {} },
  ]);
  const test = page.getByRole('button', { name: 'Test Target' });
  await test.click();
  await page.getByRole('combobox', { name: 'Authentication Type' }).click();
  await page.getByRole('option', { name: 'No Auth' }).click();
  await test.click();
  expect(
    api.mock.calls.map(([path, options]) => {
      expect([path, options?.method]).toEqual(['/providers/test', 'POST']);
      return JSON.parse(String(options?.body)).providerOptions.config;
    }),
  ).toEqual([
    { url, auth: { ...client, grantType: 'client_credentials', scopes: ['read', 'write'] } },
    { url },
  ]);
  expect(savedConfig().target.config).not.toHaveProperty('auth');
});

it('keeps Generate reachable while scrolling to the optional response on a short screen', async () => {
  await page.viewport(375, 568);
  renderTarget('http', { id: 'http', config: { url } });
  await userEvent.click(screen.getByRole('button', { name: 'Import' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Auto-fill from Example' }));
  const generate = page.getByRole('button', { name: 'Generate' });
  const heading = page.getByRole('heading', { name: 'Generate HTTP Configuration' });
  const response = screen.getByText(/Example Response \(optional/);
  await expect.element(generate).toBeInViewport({ ratio: 1 });
  await expect.element(response).not.toBeInViewport();
  response.scrollIntoView({ block: 'center' });
  await expect.element(response).toBeInViewport({ ratio: 1 });
  await expect.element(heading).toBeInViewport({ ratio: 1 });
  await expect.element(generate).toBeInViewport({ ratio: 1 });
});

it('shows imported TLS settings and drops them before testing a replacement raw request', async () => {
  const tls = { jksPath: './client.jks', passphrase: 'test', rejectUnauthorized: false };
  renderTarget('http', { id: 'http', config: { url, tls } });
  await page.getByRole('tab', { name: 'TLS/HTTPS Config' }).click();
  await expect.element(page.getByPlaceholder('/path/to/keystore.jks')).toHaveValue(tls.jksPath);
  await expect
    .element(page.getByLabelText(/Keystore Password/))
    .toHaveAttribute('type', 'password');
  await expect
    .element(page.getByText(/Disabling certificate verification is dangerous/))
    .toBeVisible();
  await expect.element(page.getByLabelText(/Keystore Password/)).toHaveValue(tls.passphrase);
  expect(savedConfig().target.config.tls).toEqual({ ...tls, passphrase: '[Re-enter credential]' });

  await page.getByRole('switch', { name: 'Use Raw HTTP Request' }).click();
  const raw = page.getByPlaceholder(/Enter your HTTP request/);
  await raw.fill('');
  const test = page.getByRole('button', { name: 'Test Target' });
  await expect.element(test).toBeDisabled();
  const request = 'POST / HTTP/1.1\nHost: new.test\n\n{{prompt}}';
  await raw.fill(request);
  const api = mockCallApiRoutes([{ path: '/providers/test', method: 'POST', response: {} }]);
  await test.click();
  expect(JSON.parse(String(api.mock.lastCall?.[1]?.body)).providerOptions.config).toEqual({
    request,
  });
});
