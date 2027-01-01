import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import PostmanImportDialog from './PostmanImportDialog';

it.each(['malformed JSON', 'multiple requests'])(
  'clears the previous selection when another upload contains %s',
  async (replacement) => {
    const user = userEvent.setup();
    const onImport = vi.fn();
    render(<PostmanImportDialog open onClose={vi.fn()} onImport={onImport} />);
    const input = screen.getByLabelText('Upload JSON File');
    const submit = () => screen.queryByRole('button', { name: 'Import Selected Request' });
    const upload = async (text: string) => {
      await user.upload(input, new File([text], 'request.json', { type: 'application/json' }));
      await screen.findByDisplayValue(text);
    };
    await upload(JSON.stringify({ request: { url: 'https://old.test' } }));
    expect(submit()).toBeEnabled();

    if (replacement === 'malformed JSON') {
      await upload('{');
      expect(submit()).toBeNull();
      expect(screen.getByRole('button', { name: 'Parse Collection' })).toBeEnabled();
    } else {
      const item = ['a', 'b'].map((name) => ({ name, request: { url: `https://${name}.test` } }));
      await upload(JSON.stringify({ item }));
      expect(submit()).toBeDisabled();
    }
    expect(onImport).not.toHaveBeenCalled();
    const url = {
      raw:
        replacement === 'multiple requests'
          ? 'https://next.test:8443/v1/chat?token=old'
          : undefined,
      host: 'next.test',
      path: '/v1/chat',
      port: '8443',
      query: [
        { key: 'token', value: 'old', disabled: true },
        { key: 'input', value: '{{prompt}}' },
      ],
    };
    const body = { mode: 'raw', raw: '{{message}} and {{ message }} with {{env.HEADER}}' };
    await upload(JSON.stringify({ request: { url, body } }));
    await user.click(submit()!);
    expect(onImport).toHaveBeenCalledExactlyOnceWith({
      url: 'https://next.test:8443/v1/chat?input={{prompt}}',
      method: 'POST',
      headers: {},
      body: '{{prompt}} and {{prompt}} with {{env.HEADER}}',
    });
  },
);

it.each([
  undefined,
  '?search=a%26b',
  '?search=a%26b&literal={{ value | replace("#", "") }}&search=disabled',
])('encodes only literal query components when filtering a Postman URL (%s)', async (rawQuery) => {
  const user = userEvent.setup();
  const onImport = vi.fn();
  render(<PostmanImportDialog open onClose={vi.fn()} onImport={onImport} />);
  const url = {
    raw: rawQuery && `https://example.test/v1${rawQuery}#result`,
    host: 'example.test',
    path: 'v1',
    hash: 'result',
    query: [
      { key: 'search', value: 'a&b' },
      { key: 'search', value: 'disabled', disabled: true },
      { key: 'search', value: '#%2f%+' },
      { key: 'k=&', value: 'é {{ prompt | urlencode }}' },
      { key: '{{flag}}' },
      { key: 'empty', value: '' },
    ],
  };
  const file = new File([JSON.stringify({ request: { url } })], 'query.json', {
    type: 'application/json',
  });
  await user.upload(screen.getByLabelText('Upload JSON File'), file);
  await user.click(await screen.findByRole('button', { name: 'Import Selected Request' }));
  expect(onImport.mock.lastCall?.[0].url).toBe(
    'https://example.test/v1?search=a%26b&search=%23%2f%25%2B&k%3D%26=%C3%A9%20{{ prompt | urlencode }}&{{flag}}&empty=#result',
  );
});
