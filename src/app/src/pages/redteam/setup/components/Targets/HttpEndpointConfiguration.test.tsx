import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { renderTarget, savedConfig } from './testutils';
import { importTarget, resetWizard, wizard } from './wizardTestutils';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const url = 'https://example.test/chat';
const target = { id: 'http', config: { url } };
const saved = () => savedConfig().target.config;
const tab = (name: string) => screen.getByRole('tab', { name });
const toggle = (name: string) => screen.getByRole('switch', { name });

it('keeps the newly imported token when changing other headers and testing the target', async () => {
  const token = 'Bearer ' + 'x'.repeat(128);
  resetWizard();
  importTarget({
    id: 'http',
    config: { url: 'https://previous.test', headers: { Authorization: 'Bearer previous' } },
  });
  const { user, replace } = wizard('config');
  importTarget({
    id: 'http',
    label: 'Target',
    config: { url, headers: { Authorization: token, 'X-Old': 'obsolete' } },
  });
  expect(screen.getAllByPlaceholderText('Value')[0]).toHaveValue(token);
  await user.click(screen.getByRole('button', { name: 'Add Header' }));
  await replace(screen.getAllByPlaceholderText('Name')[2], 'X-Trace');
  await replace(screen.getAllByPlaceholderText('Value')[2], '{{request_id}}');
  await user.click(screen.getByRole('button', { name: 'Remove header 2' }));
  const headers = { Authorization: token, 'X-Trace': '{{request_id}}' };
  expect(saved().headers).toEqual(headers);
  const api = mockCallApiRoutes([
    { path: '/providers/test', method: 'POST', response: { testResult: { success: true } } },
  ]);
  await user.click(screen.getByRole('button', { name: 'Test Target' }));
  expect(api).toHaveBeenLastCalledWith(
    '/providers/test',
    expect.objectContaining({ method: 'POST' }),
  );
  expect(JSON.parse(api.mock.lastCall![1]!.body as string).providerOptions.config).toEqual({
    url,
    headers,
  });
});

it('uses the configured token multiplier when enabling estimation, and its default after a reset', async () => {
  const { user } = renderTarget('http', {
    id: 'http',
    config: { tokenEstimation: { multiplier: 2 } },
  });
  await user.click(tab('Token Estimation'));
  const estimation = toggle('Enable token estimation');
  expect(estimation).not.toBeChecked();
  await user.click(estimation);
  expect(estimation).toBeChecked();
  expect(saved().tokenEstimation).toEqual({ enabled: true, multiplier: 2 });
  await user.click(estimation);
  expect(estimation).not.toBeChecked();
  expect(saved().tokenEstimation).toEqual({ enabled: false });
  await user.click(estimation);
  expect(saved().tokenEstimation).toEqual({ enabled: true, multiplier: 1.3 });
  expect(within(screen.getByRole('tabpanel')).getByRole('link', { name: 'docs' })).toHaveAttribute(
    'href',
    'https://www.promptfoo.dev/docs/providers/http/#token-estimation',
  );
});

it('replaces signature credentials as the key format and auth type change', async () => {
  const common = { enabled: true, certificate: 'existing-cert' };
  const { user, select, replace } = renderTarget('http', {
    id: 'http',
    config: { url, signatureAuth: { ...common, certificateType: 'pem', privateKey: 'old-key' } },
  });
  await user.click(tab('Authorization'));
  const format = screen.getByRole('combobox', { name: 'Certificate Type' });
  expect(format).toHaveTextContent('PEM');
  await select(format, 'JKS');
  expect(saved().signatureAuth).toEqual({ ...common, type: 'jks', certificateType: 'jks' });
  const password = '${MY_PASSWORD}';
  await replace(screen.getByLabelText('Keystore Path'), './keys.jks');
  await replace(screen.getByLabelText('Keystore Password'), password);
  await replace(screen.getByLabelText('Key Alias'), 'signer');
  expect(saved().signatureAuth).toEqual({
    ...common,
    type: 'jks',
    certificateType: 'jks',
    keystorePath: './keys.jks',
    keystorePassword: password,
    keyAlias: 'signer',
  });
  await select(format, /PFX/);
  expect(saved().signatureAuth).toEqual({ ...common, type: 'pfx', certificateType: 'pfx' });
  await replace(screen.getByLabelText('PFX File Path'), './next.pfx');
  await replace(screen.getByLabelText('PFX Password'), 'next-password');
  expect(saved().signatureAuth).toEqual({
    ...common,
    type: 'pfx',
    certificateType: 'pfx',
    pfxPath: './next.pfx',
    pfxPassword: 'next-password',
  });
  await select(screen.getByRole('combobox', { name: 'Authentication Type' }), 'File');
  expect(saved()).toEqual({ url, auth: { type: 'file', path: '' } });
  await replace(screen.getByLabelText(/Auth File Path/), './auth/next.ts');
  expect(saved().auth).toEqual({ type: 'file', path: './auth/next.ts' });
});

it('enables certificate verification by default, warns when disabled and removes TLS on reset', async () => {
  const { user } = renderTarget('http', target);
  await user.click(tab('TLS/HTTPS Config'));
  const enable = toggle('Enable TLS configuration');
  await user.click(enable);
  const verify = toggle('Reject Unauthorized Certificates');
  expect(verify).toBeChecked();
  expect(saved().tls).toEqual({ enabled: true, rejectUnauthorized: true });
  await user.click(verify);
  expect(saved().tls.rejectUnauthorized).toBe(false);
  expect(screen.getByText(/Disabling certificate verification is dangerous/)).toBeVisible();
  await user.click(enable);
  expect(saved()).toEqual({ url });
});

it('sets and resets the minimum and maximum TLS versions independently', async () => {
  const tls = { enabled: true, rejectUnauthorized: true };
  const { user, select } = renderTarget('http', { id: 'http', config: { tls } });
  await user.click(tab('TLS/HTTPS Config'));
  await user.click(screen.getByText('Advanced TLS Options'));
  const version = (label: string) =>
    within(screen.getByText(label).parentElement!).getByRole('combobox');
  const minimum = version('Minimum TLS Version');
  const maximum = version('Maximum TLS Version');
  for (const control of [minimum, maximum]) {
    await user.click(control);
    for (const name of ['Default', 'TLS 1.0', 'TLS 1.1', 'TLS 1.2', 'TLS 1.3']) {
      expect(screen.getByRole('option', { name })).toBeVisible();
    }
    await user.keyboard('{Escape}');
  }
  await select(minimum, 'TLS 1.2');
  await select(maximum, 'TLS 1.3');
  expect(saved().tls).toEqual({ ...tls, minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' });
  await select(minimum, 'Default');
  expect(saved().tls).toEqual({ ...tls, maxVersion: 'TLSv1.3' });
  await select(maximum, 'Default');
  expect(saved().tls).toEqual(tls);
});

it('saves PEM paths, a PFX bundle and a JKS alias in their respective TLS fields', async () => {
  const { user, select, replace } = renderTarget('http', {
    id: 'http',
    config: { tls: { enabled: true } },
  });
  await user.click(tab('TLS/HTTPS Config'));
  const type = within(screen.getByRole('tabpanel')).getByRole('combobox');
  await select(type, /PEM/);
  const paths = screen.getAllByRole('button', { name: 'File Path' });
  await user.click(paths[0]);
  await replace(screen.getByPlaceholderText('/path/to/client-cert.pem'), './cert.pem');
  await user.click(paths[1]);
  await replace(screen.getByPlaceholderText('/path/to/client-key.pem'), './key.pem');
  expect(saved().tls).toMatchObject({
    certificateType: 'pem',
    certPath: './cert.pem',
    keyPath: './key.pem',
  });

  await select(type, /PFX/);
  await user.click(screen.getByRole('button', { name: 'Base64' }));
  await replace(screen.getByPlaceholderText('Base64-encoded PFX content'), 'cGZ4');
  expect(saved().tls).toMatchObject({ certificateType: 'pfx', pfx: 'cGZ4' });
  expect(saved().tls.certPath).toBeUndefined();
  expect(saved().tls.keyPath).toBeUndefined();

  await select(type, /JKS/);
  await user.click(screen.getAllByRole('button', { name: 'File Path' })[0]);
  await replace(screen.getByPlaceholderText('/path/to/keystore.jks'), './client.jks');
  await replace(screen.getByLabelText('Key Alias (Optional)'), 'client');
  expect(saved().tls).toMatchObject({
    certificateType: 'jks',
    jksPath: './client.jks',
    keyAlias: 'client',
  });
  expect(saved().tls.pfx).toBeUndefined();
});

it('shows a failed target test even without suggested changes', async () => {
  const { user } = renderTarget('http', target);
  mockCallApiRoutes([
    {
      path: '/providers/test',
      method: 'POST',
      response: {
        testResult: { success: false, message: 'Provider returned error: Connection timeout' },
      },
    },
  ]);
  await user.click(screen.getByRole('button', { name: 'Test Target' }));
  expect(await screen.findByText('Test Failed')).toBeVisible();
  expect(screen.getByText('Provider returned error: Connection timeout')).toBeVisible();
});
