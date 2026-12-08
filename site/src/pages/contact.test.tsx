import React from 'react';

import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import ContactPage from './contact';

interface TurnstileOptions {
  callback: (token: string) => void;
  'expired-callback': () => void;
  'timeout-callback': () => void;
  'error-callback': () => void;
  'unsupported-callback': () => void;
}

// Keep the real React wrapper; replace only Cloudflare's remote browser API.
const turnstile = vi.hoisted(() => {
  const api = {
    render: vi.fn<(_container: HTMLElement, _options: TurnstileOptions) => string>(
      () => 'contact-widget',
    ),
    remove: vi.fn(),
  };
  vi.stubGlobal('turnstile', api);
  return api;
});

function verify(token = 'test-turnstile-token') {
  act(() => turnstile.render.mock.lastCall![1].callback(token));
}

function renderContact() {
  const { unmount } = render(<ContactPage />);
  const button = screen.getByRole('button', { name: 'Contact sales' });
  return { unmount, button, form: button.closest('form')! };
}

describe('contact form', () => {
  it('submits contact details to Formspark only after verification', () => {
    const { button, form } = renderContact();
    expect(turnstile.render).toHaveBeenCalledWith(
      expect.any(HTMLElement),
      expect.objectContaining({
        sitekey: '0x4AAAAAAExEs4irtoVm_IKg',
        action: 'contact',
        'response-field': false,
        'refresh-expired': 'auto',
      }),
    );
    expect(button).toBeDisabled();
    expect(fireEvent.submit(form)).toBe(false);
    expect(new FormData(form).get('cf-turnstile-response')).toBe('');

    fireEvent.change(screen.getByLabelText(/Full name/), { target: { value: 'Test Visitor' } });
    fireEvent.change(screen.getByLabelText(/Work email/), {
      target: { value: 'visitor@example.com' },
    });
    fireEvent.change(screen.getByLabelText(/Company/), { target: { value: 'Example' } });
    fireEvent.mouseDown(screen.getByRole('combobox', { name: /I'm interested in/ }));
    fireEvent.click(screen.getByRole('option', { name: 'Model Evaluation & Testing' }));
    fireEvent.change(screen.getByLabelText(/How can we help/), {
      target: { value: 'Please share a demo.' },
    });
    verify();

    expect(form.method).toBe('post');
    expect(form.action).toBe('https://submit-form.com/ghriv7voL');
    expect(form.checkValidity()).toBe(true);
    expect(Object.fromEntries(new FormData(form))).toMatchObject({
      name: 'Test Visitor',
      email: 'visitor@example.com',
      company: 'Example',
      'interested-in': 'Model Evaluation',
      message: 'Please share a demo.',
      'cf-turnstile-response': 'test-turnstile-token',
    });
    expect(button).toBeEnabled();
    expect(fireEvent.submit(form)).toBe(true);
  });

  it.each([
    ['expired-callback', /complete the verification/i],
    ['timeout-callback', /complete the verification/i],
    ['error-callback', /refresh the page/i],
    ['unsupported-callback', /refresh the page/i],
  ] as const)('clears the token and blocks submission after %s', (callback, guidance) => {
    const { button, form } = renderContact();
    verify();

    act(() => turnstile.render.mock.lastCall![1][callback]());

    expect(button).toBeDisabled();
    expect(new FormData(form).get('cf-turnstile-response')).toBe('');
    expect(fireEvent.submit(form)).toBe(false);
    expect(screen.getByRole('status')).toHaveTextContent(guidance);

    verify('fresh-token');
    expect(button).toBeEnabled();
    expect(new FormData(form).getAll('cf-turnstile-response')).toEqual(['fresh-token']);
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('removes the widget on navigation and requires a fresh token on return', () => {
    const { unmount } = renderContact();
    verify();
    unmount();

    expect(turnstile.remove).toHaveBeenCalledWith('contact-widget');
    const { button } = renderContact();
    expect(turnstile.render).toHaveBeenCalledTimes(2);
    expect(button).toBeDisabled();
    verify();
    expect(button).toBeEnabled();
  });

  it('includes the hidden honeypot signal only when a bot checks it', () => {
    const { form } = renderContact();
    const honeypot = screen.getByRole('checkbox', { hidden: true });

    expect(honeypot).toHaveAttribute('name', '_gotcha');
    expect(honeypot).not.toBeVisible();
    expect(honeypot).toHaveAttribute('aria-hidden', 'true');
    expect(honeypot).toHaveAttribute('tabindex', '-1');
    expect(honeypot).toHaveAttribute('autocomplete', 'off');
    expect(honeypot).not.toBeRequired();
    expect(new FormData(form).has('_gotcha')).toBe(false);

    fireEvent.click(honeypot);

    expect(new FormData(form).get('_gotcha')).toBe('on');
  });
});
