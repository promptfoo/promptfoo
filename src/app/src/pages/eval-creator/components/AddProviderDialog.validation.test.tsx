import { ToastProvider } from '@app/contexts/ToastContext';
import { renderTarget } from '@app/pages/redteam/setup/components/Targets/testutils';
import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import AddProviderDialog from './AddProviderDialog';
import type { ProviderOptions } from '@promptfoo/types';

const button = (name: string) => screen.getByRole('button', { name });
const save = () => button('Save Changes');
const add = () => button('Add Provider');

function dialog(initialProvider?: ProviderOptions) {
  const onSave = vi.fn();
  const onClose = vi.fn();
  renderWithProviders(
    <ToastProvider>
      <AddProviderDialog open onClose={onClose} onSave={onSave} initialProvider={initialProvider} />
    </ToastProvider>,
  );
  return { user: userEvent.setup(), onSave, onClose };
}

it.each(['Custom Target', 'Together AI'])(
  'validates a cleared ID after reselecting %s',
  async (name) => {
    const { user, onSave, onClose } = dialog();
    await user.click(screen.getByText(name));
    const targetId = () => screen.getByRole('textbox', { name: /Target ID/ });
    await user.clear(targetId());
    await user.click(button('Back'));
    const card = screen.getByRole('button', { name: new RegExp('^' + name) });
    expect(card).toHaveClass('border-primary');
    card.focus();
    await user.keyboard('{Enter}');
    await user.click(add());
    expect(add()).toBeDisabled();
    await user.type(targetId(), 'tenant:custom');
    const config = screen.getByPlaceholderText(/^\{/);
    await user.clear(config);
    await user.paste('{"option":}');
    expect(add()).toBeDisabled();
    expect(onSave).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    await user.clear(config);
    await user.paste('{"option":1}');
    await user.click(add());
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      id: 'tenant:custom',
      label: 'tenant:custom',
      config: { option: 1 },
    });
    expect(onClose).toHaveBeenCalledOnce();
  },
);

it('blocks a cleared ID in the red team custom editor until corrected', async () => {
  const { user, onNext, replace } = renderTarget('litellm', { id: 'litellm:model', config: {} });
  const id = screen.getByRole('textbox', { name: /Target ID/ });
  await replace(id, '  ');
  await user.click(button('Next'));
  expect(onNext).not.toHaveBeenCalled();
  expect(button('Next')).toBeDisabled();
  await replace(id, 'litellm:other');
  await user.click(button('Next'));
  expect(onNext).toHaveBeenCalledOnce();
});

it('requires a repository for a new Codex Security scan', async () => {
  const { user, onSave } = dialog();
  await user.click(screen.getByText('Codex Security SDK'));
  expect(add()).toBeDisabled();
  await user.type(screen.getByLabelText(/Repository path/), '/repos/service');
  await user.click(add());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    id: 'openai:codex-security:gpt-5.6-luna',
    label: 'Codex Security SDK',
    config: {
      operation: 'security-scan',
      repository: '/repos/service',
      auth: 'auto',
      model_reasoning_effort: 'high',
      max_cost_usd: 1,
    },
  });
});

it('blocks saving a Codex import with an omitted repository until the user supplies it', async () => {
  const id = 'openai:codex-security';
  const { user, onSave } = dialog({ id, config: {} });
  expect(save()).toBeDisabled();
  await user.type(screen.getByLabelText(/Repository path/), '/repos/import');
  await user.click(save());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    id,
    label: id,
    config: { repository: '/repos/import' },
  });
});

it('checks the newly selected provider after a malformed JSON edit', async () => {
  const { user, onSave } = dialog();
  await user.click(screen.getByText('Open Interpreter'));
  await user.clear(screen.getByPlaceholderText(/^\{/));
  await user.paste('{"sandbox_mode":"read-only",}');
  expect(add()).toBeDisabled();
  await user.click(button('Back'));
  await user.click(screen.getByText('HTTP/HTTPS Endpoint'));
  add().focus();
  await user.keyboard('{Enter}');
  expect(add()).toBeDisabled();
  expect(onSave).not.toHaveBeenCalled();
  await user.click(button('Back'));
  await user.click(screen.getByText('OpenAI'));
  await user.click(add());
  expect(onSave).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ id: 'openai:gpt-6-sol' }),
  );
});

it('keeps an edited Open Interpreter open until its ID is corrected', async () => {
  const { user, onSave, onClose } = dialog({ id: 'openinterpreter', config: {} });
  const id = screen.getByRole('textbox', { name: /Target ID/ });
  await user.clear(id);
  await user.paste('openai:chat:gpt-4o');
  await user.click(save());
  expect(save()).toBeDisabled();
  expect(onSave).not.toHaveBeenCalled();
  expect(onClose).not.toHaveBeenCalled();
  await user.clear(id);
  await user.paste('openinterpreter:local');
  await user.click(save());
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    id: 'openinterpreter:local',
    label: 'openinterpreter:local',
    config: {},
  });
  expect(onClose).toHaveBeenCalledOnce();
});

it.each([
  '{{ env.MODEL_ARMOR_URL }}',
  'https://modelarmor.{{ env.MODEL_ARMOR_LOCATION }}.rep.googleapis.com/v1',
])('saves the HTTP URL template %s', async (url) => {
  const { user, onSave } = dialog({ id: 'http', config: { url, body: '{{prompt}}' } });
  await user.click(save());
  expect(onSave).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      config: expect.objectContaining({ url }),
    }),
  );
});

it('blocks a malformed literal HTTP URL', async () => {
  const { user, onSave } = dialog({ id: 'http', config: { url: 'not a url', body: '{{prompt}}' } });
  await user.click(save());
  expect(save()).toBeDisabled();
  expect(onSave).not.toHaveBeenCalled();
});

const url = 'https://api.example.com/ask';
const http = { id: 'http', config: { url, body: '{{prompt}}' } };
const body = 'plain evaluation input';

async function editRequest(user: ReturnType<typeof userEvent.setup>) {
  await user.click(button('Text'));
  const field = screen.getByDisplayValue('{{prompt}}');
  await user.clear(field);
  await user.paste(body);
  expect(field).toHaveValue(body);
}

it('saves a plain HTTP body in an evaluation', async () => {
  const { user, onSave } = dialog(http);
  await editRequest(user);
  await user.click(save());
  expect(onSave).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      config: expect.objectContaining({ url, body }),
    }),
  );
});

it('requires a prompt template in an edited redteam HTTP body', async () => {
  const { user, onNext, replace } = renderTarget('http', http);
  await editRequest(user);
  await user.click(button('Next'));
  expect(button('Next')).toBeDisabled();
  expect(onNext).not.toHaveBeenCalled();
  await replace(screen.getByDisplayValue(body), 'Ask: {{prompt}}');
  await user.click(button('Next'));
  expect(onNext).toHaveBeenCalledOnce();
});
