import { mockDocumentExecCommand } from '@app/tests/browserMocks';
import { captureDownloads } from '@app/tests/downloads';
import { renderWithProviders } from '@app/utils/testutils';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { load } from 'js-yaml';
import { afterEach, expect, it, vi } from 'vitest';
import ConfigModal from './ConfigModal';
import { useTableStore } from './store';

afterEach(() => act(() => useTableStore.setState({ config: null })));

it('displays, copies and downloads the current config without its local path', async () => {
  const config = {
    prompts: ['Hello: {{name}}'],
    providers: ['openai:gpt-4'],
    tests: [{ vars: { name: '007' } }],
  };
  const close = vi.fn();
  const user = userEvent.setup();
  renderWithProviders(<ConfigModal open onClose={close} />);
  const text = screen.getByRole<HTMLTextAreaElement>('textbox');
  expect(text).toHaveAttribute('readonly');
  act(() => useTableStore.setState({ config: { ...config, basePath: '/private/path' } }));
  expect(load(text.value)).toEqual(config);

  mockDocumentExecCommand().mockImplementation((command) => {
    if (command === 'copy') {
      void navigator.clipboard.writeText(text.value.slice(text.selectionStart, text.selectionEnd));
      return true;
    }
    return false;
  });
  await user.click(screen.getByRole('button', { name: 'Copy config to clipboard' }));
  expect(load(await navigator.clipboard.readText())).toEqual(config);

  const copy = screen.getByRole('button', { name: 'Copy config to clipboard' });
  expect(copy.querySelector('.lucide-check')).toBeTruthy();
  vi.mocked(document.execCommand).mockReturnValueOnce(false);
  await user.click(copy);
  expect(copy.querySelector('.lucide-check')).toBeNull();

  const files = captureDownloads();
  await user.click(screen.getByRole('button', { name: 'Download config' }));
  expect(files).toMatchObject([{ name: 'config.yaml' }]);
  expect(files[0].blob).toBeDefined();
  expect(files[0].blob?.type).toMatch(/yaml/);
  expect(load(await files[0].blob!.text())).toEqual(config);
  await user.keyboard('{Escape}');
  expect(close).toHaveBeenCalled();
});
