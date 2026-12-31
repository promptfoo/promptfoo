import { screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { liveTargetConfig, renderTarget, savedConfig } from './testutils';

const url = 'https://agent.test/a2a';
const target = { id: 'a2a', config: { url } };
const saved = () => savedConfig().target.config;
const auth = () => liveTargetConfig().auth;
const authType = () => screen.getByLabelText('Authentication Type');
const format = () => screen.getByRole('button', { name: /Format/ });
const editor = () => screen.getByPlaceholderText(/protocolVersion/);
const next = () => screen.getByRole('button', { name: /Next/ });
const token = '{{A2A_API_KEY}}';
const field = (name: RegExp) => screen.getByLabelText(name, { selector: 'input' });

it('saves the shorthand and discovery settings separately from advanced JSON', async () => {
  const { user, replace } = renderTarget('a2a', {
    id: 'a2a',
    config: { agentCardUrl: 'https://old.test/card', mode: 'send' },
  });
  expect(editor()).toHaveValue('{\n  "mode": "send"\n}');
  const card = screen.getByLabelText('Agent Card URL');
  const endpoint = screen.getByLabelText('A2A Endpoint URL');
  // Discovery is the primary setup route.
  await user.click(card);
  await user.tab();
  expect(endpoint).toHaveFocus();
  const agentCardUrl = 'https://agent.test/.well-known/agent-card.json';
  const id = 'a2a:https://agent.test/v1';
  await replace(field(/Provider ID/), id);
  await replace(card, agentCardUrl);
  await replace(endpoint, url);
  expect(savedConfig().target).toMatchObject({ id, config: { url, agentCardUrl, mode: 'send' } });
  await user.click(screen.getByRole('button', { name: /Examples/ }));
  expect(screen.getByText(/Endpoint shorthand/i)).toBeVisible();
  expect(screen.getByText(/JSON Config Example/i)).toBeVisible();
  const example = JSON.parse(editor().getAttribute('placeholder')!);
  expect(example.transformResponse).toBe(
    'result.output || result.message || JSON.stringify(result.raw)',
  );
});

it('keeps structured endpoint and credentials authoritative through advanced edits and formatting', async () => {
  const credentials = { type: 'bearer', token };
  const structured = { url, agentCardUrl: 'https://agent.test/card', auth: credentials };
  const { user, replace } = renderTarget('a2a', {
    id: 'a2a',
    config: { ...structured, old: 'remove' },
  });
  const fields = {
    tenant: 'team',
    mode: 'stream',
    polling: { enabled: false, intervalMs: 2000, timeoutMs: 120000 },
    protocolVersion: '1.0',
    headers: { 'X-Trace': '{{trace}}' },
    transformResponse: 'text',
  };
  const conflicting = {
    ...fields,
    url: 'https://other.test',
    agentCardUrl: 'https://other.test/card',
    auth: { type: 'bearer', token: 'wrong' },
  };
  await replace(editor(), JSON.stringify(conflicting));
  expect(saved()).toEqual({ ...fields, ...structured });
  await user.click(format());
  expect(editor()).toHaveValue(JSON.stringify(conflicting, null, 2));
  expect(saved()).toEqual({ ...fields, ...structured });
});

it.each([
  ['[]', 'Advanced configuration must be a JSON object'],
  ['{', 'Invalid JSON configuration'],
])('blocks continuing with an invalid draft %s until corrected', async (invalid, error) => {
  const config = { url, tenant: 'team' };
  const { user, replace, onNext } = renderTarget('a2a', { id: 'a2a', config });
  await replace(editor(), invalid);
  expect(screen.getByText(error)).toBeVisible();
  expect(format()).toBeDisabled();
  expect(saved()).toEqual(config);
  await user.click(next());
  expect(onNext).not.toHaveBeenCalled();
  await replace(editor(), '{"tenant":"revised"}');
  expect(saved()).toEqual({ url, tenant: 'revised' });
  await user.click(next());
  expect(onNext).toHaveBeenCalled();
});

it('isolates bearer, basic and API key credentials as the authentication type changes', async () => {
  const { user, replace, select } = renderTarget('a2a', target);
  await select(authType(), 'Bearer Token');
  expect(auth()).toEqual({ type: 'bearer', token: '' });
  await replace(field(/Bearer Token/), token);
  expect(auth()).toEqual({ type: 'bearer', token });
  await select(authType(), 'Basic Auth');
  expect(auth()).toEqual({ type: 'basic', username: '', password: '' });
  await replace(field(/Username/), 'agent-user');
  const password = field(/^Password/);
  await replace(password, 'basic-secret');
  expect(auth()).toEqual({ type: 'basic', username: 'agent-user', password: 'basic-secret' });
  expect(saved().auth.password).toBe('[Re-enter credential]');
  expect(password).toHaveAttribute('type', 'password');
  await user.click(screen.getByRole('button', { name: /Show password/ }));
  expect(password).toHaveAttribute('type', 'text');
  await select(authType(), 'API Key');
  expect(auth()).toEqual({ type: 'api_key', placement: 'header', keyName: 'X-API-Key', value: '' });
  await select(screen.getByLabelText('Placement'), 'Query Parameter');
  await replace(field(/Key Name/), 'api_key');
  await replace(field(/API Key Value/), token);
  expect(saved()).toEqual({
    url,
    auth: { type: 'api_key', keyName: 'api_key', placement: 'query', value: token },
  });
});

it('drops resource owner credentials on returning to the client grant and clears OAuth for No Auth', async () => {
  const { replace, select } = renderTarget('a2a', target);
  await select(authType(), 'OAuth 2.0');
  expect(auth()).toEqual({
    type: 'oauth',
    grantType: 'client_credentials',
    tokenUrl: '',
    clientId: '',
    clientSecret: '',
    scopes: [],
  });
  const oauth = {
    type: 'oauth',
    tokenUrl: 'https://agent.test/token',
    clientId: '{{A2A_CLIENT_ID}}',
    clientSecret: '{{A2A_CLIENT_SECRET}}',
    scopes: ['agent:invoke', 'tasks:read'],
  };
  await replace(field(/Token URL/), oauth.tokenUrl);
  await replace(field(/Client ID/), oauth.clientId);
  await replace(field(/Client Secret/), oauth.clientSecret);
  const grant = screen.getByLabelText(/Grant Type/);
  await select(grant, 'Username & Password');
  await replace(field(/^Username/), 'oauth-user');
  await replace(field(/^Password/), 'password');
  await replace(field(/Scopes/), 'agent:invoke, tasks:read, ');
  expect(auth()).toEqual({
    ...oauth,
    grantType: 'password',
    username: 'oauth-user',
    password: 'password',
  });
  await select(grant, 'Client Credentials');
  expect(auth()).toEqual({ ...oauth, grantType: 'client_credentials' });
  await select(authType(), 'No Auth');
  expect(saved()).toEqual({ url });
});
