import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import StrategyConfigDialog from './StrategyConfigDialog';

describe('StrategyConfigDialog', () => {
  const mockOnSave = vi.fn();
  const mockOnClose = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should render and handle best-of-n strategy configuration correctly', async () => {
    const user = userEvent.setup();
    const initialConfig = {
      maxConcurrency: 3,
      nSteps: 10,
      maxCandidatesPerStep: 5,
    };

    renderWithProviders(
      <StrategyConfigDialog
        open={true}
        strategy="best-of-n"
        config={initialConfig}
        onClose={mockOnClose}
        onSave={mockOnSave}
        strategyData={{ id: 'best-of-n', name: 'Best-of-N', description: 'Best-of-N strategy' }}
      />,
    );

    const maxConcurrencyInput = screen.getByLabelText('Max Concurrency');
    const nStepsInput = screen.getByLabelText('Number of Steps');
    const maxCandidatesPerStepInput = screen.getByLabelText('Max Candidates Per Step');

    await user.click(maxConcurrencyInput);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste('5');
    await user.click(nStepsInput);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste('15');
    await user.click(maxCandidatesPerStepInput);
    await user.keyboard('{Control>}a{/Control}');
    await user.paste('7');

    const saveButton = screen.getByRole('button', { name: 'Save' });
    await user.click(saveButton);

    expect(mockOnSave).toHaveBeenCalledTimes(1);
    expect(mockOnSave).toHaveBeenCalledWith('best-of-n', {
      maxConcurrency: 5,
      nSteps: 15,
      maxCandidatesPerStep: 7,
    });
    expect(mockOnClose).toHaveBeenCalledTimes(1);
  });

  it('should unset best-of-n max concurrency when cleared instead of saving NaN', async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <StrategyConfigDialog
        open={true}
        strategy="best-of-n"
        config={{ maxConcurrency: 5 }}
        onClose={mockOnClose}
        onSave={mockOnSave}
        strategyData={{ id: 'best-of-n', name: 'Best-of-N', description: 'Best-of-N strategy' }}
      />,
    );

    const maxConcurrencyInput = screen.getByLabelText('Max Concurrency');
    await user.clear(maxConcurrencyInput);
    expect(maxConcurrencyInput).toHaveValue(null);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockOnSave).toHaveBeenCalledWith('best-of-n', { maxConcurrency: undefined });
  });

  it('keeps pasted max concurrency values integral', async () => {
    const user = userEvent.setup();

    renderWithProviders(
      <StrategyConfigDialog
        open={true}
        strategy="best-of-n"
        config={{ maxConcurrency: 5 }}
        onClose={mockOnClose}
        onSave={mockOnSave}
        strategyData={{ id: 'best-of-n', name: 'Best-of-N', description: 'Best-of-N strategy' }}
      />,
    );

    const maxConcurrencyInput = screen.getByLabelText('Max Concurrency');
    await user.clear(maxConcurrencyInput);
    await user.paste('1.5');
    expect(maxConcurrencyInput).toHaveValue(1);

    await user.click(screen.getByRole('button', { name: 'Save' }));
    expect(mockOnSave).toHaveBeenCalledWith('best-of-n', { maxConcurrency: 1 });
  });
});
