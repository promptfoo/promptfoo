import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { AuthorChip } from './AuthorChip';

vi.mock('@app/hooks/useToast', () => ({ useToast: () => ({ showToast: vi.fn() }) }));

function renderAuthor(author: string | null, editable = true) {
  const save = vi.fn();
  renderWithProviders(
    <AuthorChip
      author={author}
      currentUserEmail="me@example.org"
      onEditAuthor={save}
      editable={editable}
    />,
  );
  return save;
}

it('suggests the current user for an unknown author and saves an edit on Enter', async () => {
  const save = renderAuthor(null);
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

it('discards edits on Escape and Cancel without saving', async () => {
  const save = renderAuthor('owner@example.org');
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
  const save = renderAuthor('owner@example.org', false);
  await userEvent.click(screen.getByText('owner@example.org'));
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  expect(save).not.toHaveBeenCalled();
});
