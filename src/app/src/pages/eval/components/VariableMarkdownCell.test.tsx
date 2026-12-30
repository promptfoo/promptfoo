import { act, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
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

it('remounts failed blob images after the results refresh', () => {
  const value = '![preview](/api/blobs/late)';
  const { rerender } = render(<VariableMarkdownCell value={value} maxTextLength={100} />);
  const first = screen.getByAltText('preview');
  act(() => first.dispatchEvent(new Event('error')));
  rerender(<VariableMarkdownCell value={value} maxTextLength={100} />);
  expect(screen.getByAltText('preview')).not.toBe(first);
});
