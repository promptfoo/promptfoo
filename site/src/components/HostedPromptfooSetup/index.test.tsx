import React from 'react';

import { act, render, screen } from '@testing-library/react';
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
    element.dispatchEvent(new Event('close'));
  };
  return element;
}

it('explains enterprise API access and links to the setup guide and OpenAI sales', async () => {
  const user = userEvent.setup();
  renderSetup();
  expect(screen.getByRole('dialog', { name: 'OpenAI-hosted Promptfoo' })).toBeVisible();
  expect(screen.getByText(/enterprise API agreements/)).toHaveTextContent(
    /ChatGPT subscription alone doesn’t qualify/,
  );
  expect(screen.getByText(/may cost extra/)).toHaveTextContent(/at your API rates/);
  expect(screen.queryByText(/demo/i)).toBeNull();
  expect(screen.getByRole('link', { name: 'contact OpenAI Sales' })).toHaveAttribute(
    'href',
    'https://openai.com/contact-sales/',
  );
  expect(screen.getByRole('link', { name: 'Setup guide' })).toHaveAttribute(
    'href',
    'https://developers.openai.com/api/docs/guides/promptfoo-enterprise',
  );
  const signIn = screen.getByRole('link', { name: 'Sign in with OpenAI' });
  expect(signIn).toHaveAttribute('href', 'https://promptfoo.openai.com/');
  expect(signIn.closest('p')).toHaveTextContent('Already enabled for your project?');
  expect(screen.getByRole('heading', { name: 'Request access' })).toBeVisible();
  expect(screen.getByText(/Copy the request into a message/)).toHaveTextContent(
    'fill in the brackets, and send it to your OpenAI account team',
  );
  // Each link leaves the dialog open behind a new tab, so the request text is not lost.
  for (const link of screen.getAllByRole('link')) {
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  }
  await user.click(screen.getByRole('button', { name: 'Close' }));
  expect(screen.queryByRole('dialog')).toBeNull();
});

it('copies just the access request and keeps the API key reminder visible', async () => {
  const user = userEvent.setup();
  renderSetup();
  await user.click(screen.getByRole('button', { name: 'Copy request' }));
  expect(screen.getByRole('button', { name: 'Copied' })).toBeVisible();
  expect(screen.getByRole('status')).toHaveTextContent('Request copied');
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

it('ignores an obsolete clipboard failure after reopening the setup dialog', async () => {
  const user = userEvent.setup();
  let deny!: (error: Error) => void;
  vi.spyOn(navigator.clipboard, 'writeText').mockReturnValueOnce(
    new Promise<void>((_, reject) => {
      deny = reject;
    }),
  );
  const dialog = renderSetup();
  await user.click(screen.getByRole('button', { name: 'Copy request' }));
  await user.click(screen.getByRole('button', { name: 'Close' }));
  dialog.open = true;
  await act(async () => deny(new Error('Denied')));
  expect(screen.getByRole('textbox')).not.toHaveFocus();
  expect(screen.getByRole('status')).not.toHaveTextContent('Copy the selected text');
});
