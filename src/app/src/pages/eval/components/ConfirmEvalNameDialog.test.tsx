import { deferred } from '@app/tests/apiMocks';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { ConfirmEvalNameDialog } from './ConfirmEvalNameDialog';

function defaults() {
  return {
    open: true,
    currentName: 'Existing',
    label: 'Description',
    title: 'Evaluation',
    actionButtonText: 'Confirm',
    onConfirm: vi.fn(),
    onClose: vi.fn(),
  };
}
const input = () => screen.getByRole<HTMLInputElement>('textbox', { name: 'Description' });
const confirm = () => screen.getByRole('button', { name: 'Confirm' });

it('selects the current name and requires a nonblank change for a rename', async () => {
  const props = defaults();
  const user = userEvent.setup();
  render(<ConfirmEvalNameDialog {...props} />);
  expect(screen.getByText(/Enter a description/)).toBeVisible();
  expect(confirm()).toBeDisabled();
  await waitFor(() => {
    expect(input()).toHaveFocus();
    expect(input().selectionStart).toBe(0);
    expect(input().selectionEnd).toBe('Existing'.length);
  });
  await user.paste('  ');
  expect(confirm()).toBeDisabled();
  await user.keyboard('{Enter}');
  expect(props.onConfirm).not.toHaveBeenCalled();
  expect(props.onClose).not.toHaveBeenCalled();
  await user.paste('New name  ');
  await user.keyboard('{Enter}');
  expect(props.onConfirm).toHaveBeenCalledExactlyOnceWith('New name');
  expect(props.onClose).toHaveBeenCalledOnce();
});

it('allows copying with the proposed name and locks the dialog until the copy succeeds', async () => {
  const props = defaults();
  const { promise, resolve: finish } = deferred<void>();
  props.onConfirm.mockReturnValue(promise);
  render(
    <ConfirmEvalNameDialog
      {...props}
      itemCount={50001}
      itemLabel="results"
      helperText="Pick a name"
    />,
  );
  expect(screen.getByText('Pick a name')).toBeVisible();
  expect(screen.queryByText(/This evaluation has/)).not.toBeInTheDocument();
  await userEvent.click(confirm());
  expect(props.onConfirm).toHaveBeenCalledExactlyOnceWith('Existing');
  expect(input()).toBeDisabled();
  expect(screen.getByText('Processing 50,001 results...')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Processing...' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
  await userEvent.keyboard('{Escape}');
  expect(props.onClose).not.toHaveBeenCalled();
  await act(async () => finish());
  expect(props.onClose).toHaveBeenCalledOnce();
});

it.each([
  [10000, null],
  [10001, /up to a minute/],
  [50000, /up to a minute/],
  [50001, /several minutes/],
] as const)('gives the size warning for %i items', (count, message) => {
  render(<ConfirmEvalNameDialog {...defaults()} itemCount={count} showSizeWarning />);
  if (message) {
    expect(screen.getByText(message)).toHaveTextContent(/items/);
  } else {
    expect(screen.queryByText(/This evaluation has/)).not.toBeInTheDocument();
  }
});

it('keeps a failed rename open and clears the error on edit or when another name arrives', async () => {
  const props = defaults();
  const user = userEvent.setup();
  props.onConfirm.mockRejectedValueOnce(new Error('Already exists')).mockRejectedValueOnce(null);
  const { rerender } = render(<ConfirmEvalNameDialog {...props} currentName="" />);
  expect(confirm()).toBeDisabled();
  await user.click(input());
  await user.paste('  Taken  ');
  await user.click(confirm());
  expect(props.onConfirm).toHaveBeenCalledWith('Taken');
  expect(screen.getByText('Already exists')).toBeVisible();
  await user.clear(input());
  expect(screen.queryByText('Already exists')).not.toBeInTheDocument();
  await user.paste('Other');
  await user.click(confirm());
  expect(screen.getByText('Operation failed')).toBeVisible();
  expect(props.onClose).not.toHaveBeenCalled();
  rerender(<ConfirmEvalNameDialog {...props} currentName="Next" />);
  expect(input()).toHaveValue('Next');
  expect(screen.getByText(/Enter a description/)).toBeVisible();
  expect(screen.queryByText('Operation failed')).not.toBeInTheDocument();
});

it('unlocks a reopened copy dialog while the previous operation is still pending', async () => {
  const props = { ...defaults(), itemCount: 0 };
  props.onConfirm.mockReturnValue(new Promise(() => {}));
  const { rerender } = render(<ConfirmEvalNameDialog {...props} />);
  await userEvent.click(confirm());
  expect(input()).toBeDisabled();
  rerender(<ConfirmEvalNameDialog {...props} open={false} />);
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  rerender(<ConfirmEvalNameDialog {...props} currentName="Next" />);
  expect(input()).toHaveValue('Next');
  expect(confirm()).toBeEnabled();
});
