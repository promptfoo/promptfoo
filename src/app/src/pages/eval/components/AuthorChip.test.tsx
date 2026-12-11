import { ToastContext } from '@app/contexts/ToastContextDef';
import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AuthorChip } from './AuthorChip';

function renderAuthor(author: string | null, editable = true) {
  const save = vi.fn();
  const showToast = vi.fn();
  renderWithProviders(
    <ToastContext.Provider value={{ showToast }}>
      <AuthorChip
        author={author}
        currentUserEmail="me@example.org"
        onEditAuthor={save}
        editable={editable}
      />
    </ToastContext.Provider>,
  );
  return { save, showToast };
}

it('suggests the current user for an unknown author and saves an edit on Enter', async () => {
  const { save } = renderAuthor(null);
  const chip = screen.getByRole('button', { name: /Unknown/ });
  await userEvent.hover(chip);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/set author/);
  await userEvent.click(chip);
  const input = screen.getByRole('textbox');
  expect(input).toHaveValue('me@example.org');
  await userEvent.clear(input);
  await userEvent.type(input, 'author@example.org{Enter}');
  expect(save).toHaveBeenCalledExactlyOnceWith('author@example.org');
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
});

it('keeps a rejected author edit open for retry', async () => {
  const { save, showToast } = renderAuthor('owner@example.org');
  save.mockRejectedValueOnce(new Error('Author update denied'));
  await userEvent.click(screen.getByRole('button', { name: /owner@example.org/ }));
  const input = screen.getByRole('textbox');
  await userEvent.clear(input);
  await userEvent.type(input, 'new@example.org');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));

  expect(save).toHaveBeenCalledExactlyOnceWith('new@example.org');
  expect(showToast).toHaveBeenCalledExactlyOnceWith('Author update denied', 'error');
  expect(screen.getByRole('textbox')).toHaveValue('new@example.org');
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(save).toHaveBeenNthCalledWith(2, 'new@example.org');
  expect(await screen.findByRole('button', { name: /owner@example.org/ })).toBeVisible();
});

it('sends an empty author when the input is cleared', async () => {
  const { save } = renderAuthor('owner@example.org');
  await userEvent.click(screen.getByRole('button', { name: /owner@example.org/ }));
  await userEvent.clear(screen.getByRole('textbox'));
  await userEvent.click(screen.getByRole('button', { name: 'Save' }));
  expect(save).toHaveBeenCalledExactlyOnceWith('');
});

it('discards edits on Escape and Cancel without saving', async () => {
  const { save } = renderAuthor('owner@example.org');
  const chip = () => screen.getByRole('button', { name: /owner@example.org/ });
  await userEvent.hover(chip());
  expect(await screen.findByRole('tooltip')).toHaveTextContent(/edit author/);
  await userEvent.click(chip());
  await userEvent.clear(screen.getByRole('textbox'));
  await userEvent.keyboard('{Escape}');
  await userEvent.click(chip());
  expect(screen.getByRole('textbox')).toHaveValue('owner@example.org');
  await userEvent.clear(screen.getByRole('textbox'));
  await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));
  expect(chip()).toBeVisible();
  expect(save).not.toHaveBeenCalled();
});

it('prevents editing a read-only author', async () => {
  const { save } = renderAuthor('owner@example.org', false);
  await userEvent.click(screen.getByText('owner@example.org'));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
});
