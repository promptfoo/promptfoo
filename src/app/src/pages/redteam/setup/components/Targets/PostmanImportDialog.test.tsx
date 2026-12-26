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
    await upload(JSON.stringify({ request: { url } }));
    await user.click(submit()!);
    expect(onImport).toHaveBeenCalledExactlyOnceWith({
      url: 'https://next.test:8443/v1/chat?input={{prompt}}',
      method: 'POST',
      headers: {},
      body: '',
    });
  },
);
