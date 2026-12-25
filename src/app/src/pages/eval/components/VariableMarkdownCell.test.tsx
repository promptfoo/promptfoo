import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import VariableMarkdownCell from './VariableMarkdownCell';

it('updates its preview on value changes and reveals GFM with literal HTML when the limit is removed', () => {
  const markup = '<img src=x onerror="alert(1)">';
  const value = 'updated\n\n| Model |\n| --- |\n| ' + markup + ' |';
  const { container, rerender } = render(
    <VariableMarkdownCell value="original" maxTextLength={3} />,
  );
  expect(container.textContent).toBe('ori...');
  rerender(<VariableMarkdownCell value={value} maxTextLength={3} />);
  expect(container.textContent).toBe('upd...');
  rerender(<VariableMarkdownCell value={value} maxTextLength={7} />);
  expect(container.textContent).toBe('updated...');
  rerender(<VariableMarkdownCell value={value} maxTextLength={0} />);
  expect(screen.getByRole('columnheader')).toHaveTextContent('Model');
  expect(screen.getByRole('cell')).toHaveTextContent(markup);
  expect(screen.queryByRole('img')).not.toBeInTheDocument();
});

it('calls onImageClick for markdown images', async () => {
  const onImageClick = vi.fn();
  render(
    <VariableMarkdownCell
      value="![Preview](https://example.com/image.png)"
      maxTextLength={100}
      onImageClick={onImageClick}
    />,
  );

  await userEvent.click(screen.getByAltText('Preview'));
  expect(onImageClick).toHaveBeenCalledWith('https://example.com/image.png');
});

it('preserves data URI markdown images', () => {
  const dataUri = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB';
  render(<VariableMarkdownCell value={`![Preview](${dataUri})`} maxTextLength={100} />);

  expect(screen.getByAltText('Preview')).toHaveAttribute('src', dataUri);
});
