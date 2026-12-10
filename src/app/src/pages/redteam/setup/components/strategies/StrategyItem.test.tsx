import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { StrategyItem } from './StrategyItem';

vi.mock('./useStrategyTestGeneration', () => ({ useStrategyTestGeneration: () => ({}) }));

it('opens Unicode normalization settings without toggling the strategy', async () => {
  const onToggle = vi.fn();
  const onConfigClick = vi.fn();
  renderWithProviders(
    <StrategyItem
      strategy={{ id: 'unicode-normalization', name: 'Unicode Normalization', description: '' }}
      isSelected
      isDisabled={false}
      isRemoteGenerationDisabled={false}
      onToggle={onToggle}
      onConfigClick={onConfigClick}
    />,
  );
  await userEvent.click(screen.getByRole('button', { name: 'Configure Unicode Normalization' }));
  expect(onConfigClick).toHaveBeenCalledWith('unicode-normalization');
  expect(onToggle).not.toHaveBeenCalled();
});
