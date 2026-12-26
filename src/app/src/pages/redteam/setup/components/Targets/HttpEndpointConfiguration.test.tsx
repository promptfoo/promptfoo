import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';
import { importTarget, resetWizard, wizard } from './wizardTestutils';
import type { UserEvent } from '@testing-library/user-event';

vi.mock('@app/utils/api', () => ({ callApi: vi.fn() }));

const url = 'https://example.test/chat';
const target = { id: 'http', config: { url } };
const saved = () => savedConfig().target.config;
const tab = (name: string) => screen.getByRole('tab', { name });
const toggle = (name: string) => screen.getByRole('switch', { name });

async function testTarget(user: UserEvent) {
  const api = mockCallApiRoutes([
    { path: '/providers/test', method: 'POST', response: { testResult: { success: true } } },
  ]);
  await user.click(screen.getByRole('button', { name: 'Test Target' }));
  expect(api).toHaveBeenCalledExactlyOnceWith(
    '/providers/test',
    expect.objectContaining({ method: 'POST' }),
  );
  return JSON.parse(api.mock.lastCall![1]!.body as string).providerOptions.config;
}

it.each(['formdata', 'urlencoded'])(
  'omits disabled credentials and the old raw request on Postman %s import',
  async (mode) => {
    const { user, select, replace } = renderTarget('http', {
      id: 'http',
      config: { request: 'GET / HTTP/1.1\r\nHost: old.test\r\nAuthorization: previous\r\n\r\n' },
    });
    const request = {
      url: { host: ['example', 'test'], path: ['chat'] },
      method: 'PUT',
      header: [
        { key: 'X-Team', value: 'blue' },
        { key: 'Authorization', value: 'secret', disabled: true },
      ],
      body: {
        mode,
        [mode]: [
          { key: 'message', value: '{{question}}' },
          { key: 'api_key', value: 'private', disabled: true },
        ],
      },
    };
    const item = [
      { name: 'Chat', request: { url: 'https://wrong.test' } },
      { name: 'Team', item: [{ name: 'Chat', request }] },
    ];
    await user.click(screen.getByRole('button', { name: 'Import' }));
    await user.click(screen.getByRole('menuitem', { name: 'Postman' }));
    await replace(screen.getByPlaceholderText(/Paste Postman/), JSON.stringify({ item }));
    await user.click(screen.getByRole('button', { name: 'Parse Collection' }));
    const submit = screen.getByRole('button', { name: 'Import Selected Request' });
    expect(submit).toBeDisabled();
    await select(within(screen.getByRole('dialog')).getByRole('combobox'), /Team \/ Chat/);
    await user.click(submit);

    const sent = await testTarget(user);
    expect(liveTargetConfig()).toEqual(sent);
    expect(saved()).toEqual({ ...sent, body: JSON.stringify(JSON.parse(sent.body)) });
    expect(sent.request).toBeUndefined();
    expect(sent.url).toBe(url);
    expect(sent.method).toBe('PUT');
    expect(sent.headers).toEqual({ 'X-Team': 'blue' });
    expect(JSON.parse(sent.body)).toEqual({ message: '{{prompt}}' });
  },
);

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
  expect(saved().headers).toEqual({
    Authorization: '[Re-enter credential]',
    'X-Trace': '{{request_id}}',
  });
  expect(await testTarget(user)).toEqual({ url, headers });
});

it('blocks restored HTTP tests until the missing Authorization header is replaced or removed', async () => {
  resetWizard();
  importTarget({
    id: 'http',
    label: 'Target',
    config: { url, headers: { Authorization: 'Bearer private' } },
  });
  await useRedTeamConfig.persist.rehydrate();
  const { user } = wizard('config');
  expect(screen.getByRole('button', { name: 'Test Target' })).toBeDisabled();
  await user.click(screen.getByRole('button', { name: 'Remove header 1' }));
  expect((await testTarget(user)).headers).not.toHaveProperty('Authorization');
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
  const jks = { ...common, type: 'jks', certificateType: 'jks' };
  expect(saved().signatureAuth).toEqual(jks);
  const password = '${MY_PASSWORD}';
  await replace(screen.getByLabelText('Keystore Path'), './keys.jks');
  await replace(screen.getByLabelText('Keystore Password'), password);
  await replace(screen.getByLabelText('Key Alias'), 'signer');
  expect(saved().signatureAuth.keystorePassword).toBe('[Re-enter credential]');
  expect(liveTargetConfig().signatureAuth).toEqual({
    ...jks,
    keystorePath: './keys.jks',
    keystorePassword: password,
    keyAlias: 'signer',
  });
  await select(format, /PFX/);
  const pfx = { ...common, type: 'pfx', certificateType: 'pfx' };
  expect(saved().signatureAuth).toEqual(pfx);
  await replace(screen.getByLabelText('PFX File Path'), './next.pfx');
  await replace(screen.getByLabelText('PFX Password'), 'next-password');
  expect(saved().signatureAuth.pfxPassword).toBe('[Re-enter credential]');
  expect(liveTargetConfig().signatureAuth).toEqual({
    ...pfx,
    pfxPath: './next.pfx',
    pfxPassword: 'next-password',
  });
  await user.clear(screen.getByLabelText('PFX Password'));
  expect(saved().signatureAuth).toEqual({ ...pfx, pfxPath: './next.pfx' });
  await select(screen.getByRole('combobox', { name: 'Authentication Type' }), 'File');
  expect(saved()).toEqual({ url, auth: { type: 'file', path: '' } });
  await replace(screen.getByLabelText(/Auth File Path/), './auth/next.ts');
  expect(saved().auth).toEqual({ type: 'file', path: './auth/next.ts' });
});

async function openEditor(initial: Parameters<typeof renderTarget>[1]) {
  const { user } = renderTarget('http', initial);
  await user.click(screen.getByRole('tab', { name: /Authorization/i }));
  async function selectType(type: string) {
    await user.click(screen.getByRole('combobox', { name: 'Certificate Type' }));
    await user.click(screen.getByRole('option', { name: type }));
  }
  return { user, selectType };
}

it.each([
  [{ type: 'pfx', pfxPath: 'old.pfx' }, 'PFX/PKCS#12', undefined],
  [
    { type: 'jks', keystorePath: 'active.jks', pfxPath: 'stale.pfx', certificatePassword: 'old' },
    'JKS',
    'old',
  ],
  [
    { certificateType: 'pfx', keystorePath: 'active.jks', certificatePassword: 'old' },
    'JKS',
    'old',
  ],
  [{ certificateType: 'pfx', pfxPath: 'example.pfx' }, 'JKS', undefined],
  [{ type: 'jks', keystorePath: 'example.jks' }, 'PFX/PKCS#12', undefined],
  [{ type: 'pfx', certificateContent: 'fixture' }, 'JKS', ''],
  [{ type: 'pem', pfxContent: 'fixture' }, 'PFX/PKCS#12', ''],
  [{ type: 'jks', keystoreContent: 'fixture' }, 'PFX/PKCS#12', ''],
  [{ certificateType: 'pem', $ref: '#/definitions/signature' }, 'PFX/PKCS#12', ''],
] as const)(
  'keeps the legacy password if the source is retained or indirect (%j to %s)',
  async (source, select, expected) => {
    const signatureAuth = { enabled: true, certificatePassword: '', ...source };
    const { selectType } = await openEditor({ id: 'http', config: { signatureAuth } });
    await selectType(select);
    expect(liveTargetConfig().signatureAuth.certificatePassword).toBe(expected);
    expect(saved().signatureAuth.certificatePassword).toBe(
      expected ? '[Re-enter credential]' : undefined,
    );
  },
);

it.each([
  [{ type: 'pfx', pfxContent: 'fixture' }, {}, undefined],
  [{ pfxPath: 'example.pfx', certificateFilename: 'archive.bin' }, {}, undefined],
  [{ pfxPath: '{{env.ARCHIVE}}' }, {}, undefined],
  [{ type: 'jks' }, {}, 'legacy'],
  [{ keystorePath: 'example.jks' }, {}, 'legacy'],
  [{ type: '{{env.TYPE}}' }, {}, 'legacy'],
  [{}, { config: { $ref: '#/definitions/config' } }, 'legacy'],
  [{}, { $ref: '#/definitions/target' }, 'legacy'],
] as const)('only clears a locally owned PFX alias (%j, %j)', async (source, parent, expected) => {
  const signatureAuth = {
    enabled: true,
    certificateType: 'pfx',
    certificatePassword: 'legacy',
    pfxPassword: 'previous',
    ...source,
  };
  const selectedTarget = {
    id: 'http',
    ...parent,
    config: { ...('config' in parent ? parent.config : {}), signatureAuth },
  };
  const { user } = await openEditor(selectedTarget);
  await user.clear(screen.getByLabelText('PFX Password'));
  expect(liveTargetConfig().signatureAuth).toEqual({
    ...signatureAuth,
    certificatePassword: expected,
    pfxPassword: undefined,
  });
});

it.each([
  { source: { keystoreContent: 'fixture' } },
  { source: { certificateContent: 'fixture' } },
  { source: { certificateContent: 'fixture', certificateFilename: 'example.pfx' } },
  {
    source: { keystorePath: 'example.jks' },
    tls: { passphrase: { $ref: '#/targets/0/config/signatureAuth/certificatePassword' } },
  },
])('preserves a shared password through a PFX edit and back ($source)', async ({ source, tls }) => {
  const signatureAuth = {
    enabled: true,
    type: 'jks',
    certificateType: 'jks',
    certificatePassword: 'legacy',
    ...source,
  };
  const { user, selectType } = await openEditor({ id: 'http', config: { signatureAuth, tls } });
  await selectType('PFX/PKCS#12');
  const password = screen.getByLabelText('PFX Password');
  await user.type(password, 'x');
  await user.clear(password);
  await selectType('JKS');
  expect(liveTargetConfig().signatureAuth).toMatchObject({
    type: 'jks',
    certificatePassword: 'legacy',
    ...(!tls && source),
  });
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
  expect(liveTargetConfig().tls).toMatchObject({ certificateType: 'pfx', pfx: 'cGZ4' });
  expect(saved().tls.pfx).toBe('[Re-enter credential]');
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
