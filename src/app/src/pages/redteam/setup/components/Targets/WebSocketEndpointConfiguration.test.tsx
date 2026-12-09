import { act, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { useRedTeamConfig } from '../../hooks/useRedTeamConfig';
import { renderTarget, savedConfig } from './testutils';

const saved = () => savedConfig().target.config;
const target = { id: 'websocket', config: {} };
const protocols = () => screen.getByLabelText('WebSocket Subprotocols');
const stream = () => screen.queryByPlaceholderText(/Accumulate\/Transform streaming/);
const toggle = () => screen.getByRole('switch', { name: 'Stream Response' });
const timeout = () => screen.getByLabelText('Timeout (ms)');

it('saves the WebSocket URL, message template and response expression on the target', async () => {
  const { replace } = renderTarget('websocket', target);
  const config = {
    url: 'wss://example.test/chat',
    messageTemplate: '{"text":"{{prompt}}"}',
    transformResponse: 'data.reply',
  };
  await replace(screen.getByLabelText('WebSocket URL'), config.url);
  await replace(screen.getByLabelText('Message Template'), config.messageTemplate);
  await replace(screen.getByLabelText('Response Transform'), config.transformResponse);
  expect(saved()).toEqual(config);
});

it('keeps the subprotocol draft as typed while saving a normalized list', async () => {
  const { user } = renderTarget('websocket', target);
  const draft = 'json,  graphql-transport-ws  ';
  await user.type(protocols(), draft);
  expect(protocols()).toHaveValue(draft);
  expect(saved().protocols).toEqual(['json', 'graphql-transport-ws']);
  await user.tab();
  expect(protocols()).toHaveValue('json, graphql-transport-ws');
  await user.clear(protocols());
  expect(saved().protocols).toBeUndefined();
});

it('defers an external protocol update during an active edit', async () => {
  const { user } = renderTarget('websocket', { ...target, config: { protocols: 'json' } });
  const update = (values: string[]) =>
    act(() => {
      useRedTeamConfig
        .getState()
        .updateConfig('target', { ...target, config: { protocols: values } });
    });
  await user.type(protocols(), ',');
  expect(saved().protocols).toEqual(['json']);
  update(['mqtt']);
  expect(protocols()).toHaveFocus();
  expect(protocols()).toHaveValue('json,');
  await user.tab();
  expect(protocols()).toHaveValue('mqtt');
  expect(saved().protocols).toEqual(['mqtt']);
  update(['mqtt', 'chat']);
  expect(protocols()).toHaveValue('mqtt, chat');
});

it('suggests migration without rewriting the raw protocol header', async () => {
  const headers = { 'Sec-WebSocket-Protocol': 'Bearer token-with-space' };
  const { replace } = renderTarget('websocket', { ...target, config: { headers } });
  expect(screen.getByText(/move it here/i)).toBeVisible();
  expect(protocols()).toHaveValue('');
  await replace(screen.getByLabelText('WebSocket URL'), 'wss://example.test/chat');
  expect(saved().headers).toEqual(headers);
  expect(saved().protocols).toBeUndefined();
});

it('loads the streaming editor and replaces only the competing response setting on toggle', async () => {
  const original = 'return [data, true]';
  const { user, replace } = renderTarget('websocket', {
    ...target,
    config: { streamResponse: original },
  });
  expect(stream()).toHaveValue(original);
  expect(screen.queryByLabelText('Response Transform')).toBeNull();
  await user.click(toggle());
  expect(stream()).toBeNull();
  expect(screen.getByLabelText('Response Transform')).toHaveValue('data.message');
  expect(saved()).toEqual({ transformResponse: 'data.message' });
  await user.click(toggle());
  expect(screen.queryByLabelText('Response Transform')).toBeNull();
  expect(saved()).toEqual({ streamResponse: expect.any(String) });
  expect(saved().streamResponse).toBeTruthy();
  const replacement = '(acc, event) => [acc + event.data, false]';
  await replace(stream()!, replacement);
  expect(saved()).toEqual({ streamResponse: replacement });
});

it.each([undefined, Number.NaN])('defaults an invalid timeout (%s) on blur', async (timeoutMs) => {
  const { user } = renderTarget('websocket', { ...target, config: { timeoutMs } });
  await user.click(timeout());
  await user.tab();
  expect(saved().timeoutMs).toBe(300000);
});

it('honors an explicitly entered timeout including zero on blur', async () => {
  const { user, replace } = renderTarget('websocket', target);
  for (const ms of [25000, 0]) {
    await replace(timeout(), String(ms));
    await user.tab();
    expect(saved().timeoutMs).toBe(ms);
  }
});
