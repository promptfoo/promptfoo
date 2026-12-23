import React from 'react';

import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import HostedPromptfooSetup from './index';

function renderSetup() {
  const dialog = React.createRef<HTMLDialogElement>();
  render(<HostedPromptfooSetup dialog={dialog} />);
  // jsdom does not implement the native dialog methods.
  const element = dialog.current!;
  element.open = true;
  element.close = () => {
    element.open = false;
  };
}

it('distinguishes workspace and API-only access', async () => {
  const user = userEvent.setup();
  renderSetup();
  expect(screen.getByRole('dialog', { name: 'OpenAI-hosted Promptfoo' })).toBeVisible();
  expect(screen.getByText(/Permissions → Workspace default/)).toBeVisible();
  expect(screen.getByText(/whole workspace/)).toBeVisible();
  expect(screen.getByText(/may cost extra/)).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'API only' }));
  expect(screen.getByText(/Skip the ChatGPT workspace setting/)).toBeVisible();
  expect(screen.queryByText(/Permissions → Workspace default/)).toBeNull();
  expect(screen.getByRole('link', { name: 'Sign in with OpenAI' })).toHaveAttribute(
    'href',
    'https://promptfoo.openai.com/',
  );
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('copies just the access request and keeps the API key reminder visible', async () => {
  const user = userEvent.setup();
  renderSetup();
  await user.click(screen.getByRole('button', { name: 'Copy request' }));
  const text = await navigator.clipboard.readText();
  expect(text).toContain('API organization ID');
  expect(text).toContain('Project name and ID');
  expect(text).toContain('ChatGPT workspace');
  expect(text).not.toMatch(/API key/i);
  expect(screen.getByText(/Keep API keys out/)).toBeVisible();
});

it('selects the request for manual copying if the clipboard is unavailable', async () => {
  const user = userEvent.setup();
  vi.spyOn(navigator.clipboard, 'writeText').mockRejectedValueOnce(new Error('Denied'));
  renderSetup();
  await user.click(screen.getByRole('button', { name: 'Copy request' }));
  const request = screen.getByRole<HTMLTextAreaElement>('textbox');
  expect(request).toHaveFocus();
  expect(request.selectionStart).toBe(0);
  expect(request.selectionEnd).toBe(request.value.length);
  expect(screen.getByText(/Copy the selected text/)).toBeVisible();
});
