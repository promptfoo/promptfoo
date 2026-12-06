import { ToastProvider } from '@app/contexts/ToastContext';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { EmailVerificationDialog } from './EmailVerificationDialog';

const email = 'person@example.test';
const verified = { hasEmail: true, status: 'ok' };
const button = (name: string) => screen.getByRole('button', { name });
const path = '/user/email';
function dialog() {
  const user = userEvent.setup();
  const success = vi.fn();
  const close = vi.fn();
  const send = vi
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => Response.json(verified));
  render(
    <ToastProvider>
      <EmailVerificationDialog
        open
        message="Verify to start the run"
        onClose={close}
        onSuccess={success}
      />
    </ToastProvider>,
  );
  const input = screen.getByRole('textbox', { name: 'Work Email Address' });
  return {
    user,
    send,
    success,
    close,
    input,
    submit: async () => {
      await user.type(input, email);
      await user.click(button('Verify Email'));
    },
  };
}

it('rejects malformed work emails before sending and lets the user cancel', async () => {
  const { user, send, input, close } = dialog();
  expect(screen.getByText('Verify to start the run')).toBeVisible();
  expect(button('Verify Email')).toBeDisabled();
  await user.type(input, 'invalid{Enter}');
  expect(screen.getByText('Please enter a valid email address')).toBeVisible();
  expect(send).not.toHaveBeenCalled();
  await user.click(button('Cancel'));
  expect(close).toHaveBeenCalled();
});

function hold() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

it('blocks cancellation and duplicate submits until saving and validation both finish', async () => {
  const { user, send, input, success, close } = dialog();
  const save = hold(),
    status = hold();
  send.mockReturnValueOnce(save.promise).mockReturnValueOnce(status.promise);
  await user.type(input, email + '{Enter}');
  const [[url, req]] = send.mock.calls;
  expect(String(url)).toMatch(/\/user\/email$/);
  expect(req?.method).toBe('POST');
  expect(new Headers(req?.headers).get('content-type')).toContain('application/json');
  expect(JSON.parse(String(req?.body))).toEqual({ email });
  async function pending(count: number) {
    expect(button('Verifying...')).toBeDisabled();
    expect(button('Cancel')).toBeDisabled();
    expect(input).toBeDisabled();
    await user.keyboard('{Escape}{Enter}');
    expect(close).not.toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(count);
  }
  await pending(1);
  save.resolve(Response.json({}));
  await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  const request = new URL(String(send.mock.calls[1][0]), location.origin);
  expect(request.pathname.endsWith(path + '/status')).toBe(true);
  expect(request.searchParams.get('validate')).toBe('true');
  await pending(2);
  status.resolve(Response.json(verified));
  await waitFor(() => expect(success).toHaveBeenCalledOnce());
});

it.each([
  ['save', 'Unable to save'],
  ['save without details', 'Failed to set email'],
  ['save offline', 'Failed to set email: Error: offline'],
  ['status', 'Failed to check email verification status. Please try again.'],
  ['missing', 'Email validation failed. Please use a different email.'],
] as const)('handles %s failure without starting a run', async (stage, message) => {
  const { send, submit, success, user } = dialog();
  if (stage === 'save') {
    send.mockResolvedValueOnce(Response.json({ error: message }, { status: 400 }));
  } else if (stage === 'save without details') {
    send.mockResolvedValueOnce(Response.json({}, { status: 500 }));
  } else if (stage === 'save offline') {
    send.mockRejectedValueOnce(new Error('offline'));
  } else {
    send.mockResolvedValueOnce(Response.json({}));
    if (stage === 'status') {
      send.mockRejectedValueOnce(new Error('offline'));
    } else {
      send
        .mockResolvedValueOnce(Response.json({ hasEmail: false }))
        .mockRejectedValueOnce(new Error('clear failed'));
    }
  }
  await submit();
  expect(await screen.findByText(message)).toBeVisible();
  expect(success).not.toHaveBeenCalled();
  if (stage === 'status' || stage === 'missing') {
    const clears = send.mock.calls.filter(
      ([url, req]) => String(url).endsWith(path + '/clear') && req?.method === 'PUT',
    );
    expect(clears).toHaveLength(1);
  }
  await user.click(button('Verify Email'));
  await waitFor(() => expect(success).toHaveBeenCalledOnce());
});
