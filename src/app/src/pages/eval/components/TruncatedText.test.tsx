import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import TruncatedText from './TruncatedText';

it('starts collapsed one character past the limit and shows exact fits or unlimited text in full', () => {
  const { container, rerender } = render(<TruncatedText text={12345} maxLength={4} />);
  expect(container.textContent).toBe('1234...');

  rerender(<TruncatedText text={12345} maxLength={5} />);
  expect(container.textContent).toBe('12345');
  rerender(<TruncatedText text={12345} maxLength={0} />);
  expect(container.textContent).toBe('12345');
  rerender(<TruncatedText text={12345} maxLength={-1} />);
  expect(container.textContent).toBe('12345');
});

it('spends the remaining character budget inside nested formatting and keeps preceding media', () => {
  const text = [
    <img key="img" alt="preview" src="/image.png" />,
    'ab',
    null,
    <strong key="bold">
      c<em>def</em>
    </strong>,
    'ghi',
  ];
  const { container } = render(<TruncatedText text={text} maxLength={4} />);
  expect(container.textContent).toBe('abcd...');
  expect(container.querySelector('strong em')).toHaveTextContent('d');
  expect(screen.getByRole('img', { name: 'preview' })).toHaveAttribute('src', '/image.png');
});

it('leaves output selectable and confines expand and collapse to the toggle', async () => {
  const user = userEvent.setup();
  const openRow = vi.fn();
  const { container } = render(
    <div onClick={openRow}>
      <TruncatedText text="select this" maxLength={6} />
    </div>,
  );
  const content = screen.getByText('select');
  const range = document.createRange();
  range.selectNodeContents(content.firstChild!);
  const selection = window.getSelection()!;
  selection.removeAllRanges();
  selection.addRange(range);
  try {
    expect(selection.toString()).toBe('select');
    await user.click(content);
  } finally {
    selection.removeAllRanges();
  }
  expect(container.textContent).toBe('select...');
  openRow.mockClear();

  await user.click(screen.getByText('...'));
  expect(screen.getByText('select this')).toBeVisible();
  await user.click(screen.getByText('Show less'));
  expect(container.textContent).toBe('select...');
  expect(openRow).not.toHaveBeenCalled();
});

it('keeps an expanded preview across edits while content exceeds the limit, resetting once it fits', async () => {
  const preview = (value: string, limit: number) => (
    <TruncatedText text={<b>{value}</b>} maxLength={limit} />
  );
  const { container, rerender } = render(preview('original', 3));
  await userEvent.click(screen.getByText('...'));
  rerender(preview('updated', 5));
  expect(screen.getByText('updated')).toBeVisible();
  rerender(preview('updated', 2));
  expect(screen.getByText('updated')).toBeVisible();
  rerender(preview('ok', 2));
  expect(container.textContent).toBe('ok');
  rerender(preview('updated', 2));
  expect(container.textContent).toBe('up...');
});

it('exposes the truncation toggle as a labeled keyboard-operable button', async () => {
  const user = userEvent.setup();
  const longText = 'This is a very long piece of text that exceeds the configured limit.';

  render(<TruncatedText text={longText} maxLength={20} />);

  const expandButton = screen.getByRole('button', { name: 'Show full text' });
  const controlledId = expandButton.getAttribute('aria-controls');
  expect(expandButton).toHaveAttribute('aria-expanded', 'false');
  expect(controlledId).toBeTruthy();
  expect(document.getElementById(controlledId!)).toBeInTheDocument();

  await user.tab();
  expect(expandButton).toHaveFocus();
  await user.keyboard('{Enter}');

  const collapseButton = screen.getByRole('button', { name: 'Show less text' });
  expect(collapseButton).toHaveAttribute('aria-expanded', 'true');
  expect(screen.getByText(longText)).toBeInTheDocument();

  await user.keyboard(' ');
  expect(screen.getByRole('button', { name: 'Show full text' })).toHaveAttribute(
    'aria-expanded',
    'false',
  );
});
