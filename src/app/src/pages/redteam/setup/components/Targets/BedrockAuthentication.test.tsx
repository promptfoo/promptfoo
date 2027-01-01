import { act, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';

import type { ProviderOptions } from '../../types';

const http = 'bedrock:responses:openai.gpt-5.6-sol';
const native = 'bedrock:converse:amazon.nova-pro-v1:0';
const method = () => screen.getByLabelText('Authentication');
const saved = () => savedConfig().target.config;

async function settings(config: ProviderOptions['config'], id = http) {
  const view = renderTarget('bedrock', { id, config });
  if (!screen.queryByLabelText('Authentication')) {
    await view.user.click(screen.getByRole('button', { name: /Bedrock Settings/ }));
  }
  return view;
}

it.each([
  [{}, 'default'],
  [{ profile: 'work' }, 'profile'],
  [{ accessKeyId: 'key', secretAccessKey: 'secret' }, 'keys'],
  [{ sessionToken: 'partial-session' }, 'keys'],
  [{ apiKey: 'token' }, 'bearer'],
  [{ apiKey: 'token', profile: 'work' }, 'bearer'],
  [{ apiKey: '', profile: 'work' }, 'profile'],
  [{ apiKey: '{{ env.MISSING }}', profile: 'work' }, 'profile'],
  [{ apiKeyRequired: false, profile: 'unused' }, 'custom'],
  [{ apiKeyRequired: false, apiKey: 'explicit' }, 'bearer'],

  [{ accessKeyId: 'key', profile: 'work' }, 'keys'],
] as const)('infers %j as %s without changing live credentials', async (config, expected) => {
  await settings(config);
  expect(method()).toHaveValue(expected);
  expect(liveTargetConfig()).toEqual(config);
});

it('updates credentials displayed when a saved target replaces the current profile', async () => {
  await settings({ profile: 'work' });
  const config = { apiKey: 'saved-token' };
  act(() => useRedTeamConfig.getState().updateConfig('target', { id: http, config }));
  expect(method()).toHaveValue('bearer');
  expect(screen.getByLabelText('Bedrock Bearer Token')).toHaveValue('saved-token');
  expect(screen.queryByLabelText('AWS Profile')).toBeNull();
  expect(saved().apiKey).toBe('[Re-enter credential]');
  expect(liveTargetConfig()).toEqual(config);
});

it('warns about overriding headers and removes the no-auth flag on an explicit method change', async () => {
  const config = {
    apiKeyRequired: false,
    apiBaseUrl: 'http://localhost:1234',
    headers: { Authorization: 'Bearer custom' },
  };
  const { user } = await settings(config);
  expect(method()).toHaveValue('custom');
  expect(screen.getByText(/explicit authentication headers, which override/)).toBeVisible();
  await user.selectOptions(method(), 'profile');
  expect(liveTargetConfig()).toEqual({
    apiBaseUrl: config.apiBaseUrl,
    headers: config.headers,
    profile: '',
  });
  expect(saved().headers).toEqual({ Authorization: '[Re-enter credential]' });
});

it.each([
  ['profile', { profile: 'work', apiKeyRequired: false }],
  ['keys', { accessKeyId: 'key', secretAccessKey: 'secret' }],
] as const)(
  'warns about the ambient Bedrock token for native %s auth',
  async (expected, config) => {
    await settings(config, native);
    expect(method()).toHaveValue(expected);
    expect(screen.getByText(/Unset AWS_BEARER_TOKEN_BEDROCK/)).toBeVisible();
    expect(screen.queryByText(/Automatic authentication is disabled/)).toBeNull();
  },
);
