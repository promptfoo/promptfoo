import { renderWithProviders } from '@app/utils/testutils';
import { screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { StrategyItem } from './StrategyItem';

vi.mock('./useStrategyTestGeneration', () => ({
  useStrategyTestGeneration: () => ({ isGenerating: false }),
}));

it.each(['other-encodings', 'text-mutations'] as const)(
  'disables generation for the %s collection',
  (id) => {
    renderWithProviders(
      <StrategyItem
        strategy={{ id, name: id, description: '' }}
        isSelected={false}
        isDisabled={false}
        isRemoteGenerationDisabled={false}
        onToggle={vi.fn()}
        onConfigClick={vi.fn()}
      />,
    );
    expect(
      screen.getByRole('button', { name: /Test case generation is not available/ }),
    ).toBeDisabled();
  },
);
