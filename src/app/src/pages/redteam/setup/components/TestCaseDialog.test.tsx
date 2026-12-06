import { TooltipProvider } from '@app/components/ui/tooltip';
import { useApiHealth } from '@app/hooks/useApiHealth';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';
import { useRedTeamTargetConfigValidation } from '../hooks/useRedTeamTargetConfigValidation';
import { TestCaseGenerateButton } from './TestCaseDialog';

vi.mock('@app/hooks/useApiHealth', () => ({ useApiHealth: vi.fn() }));

const title = 'Generate SQL Injection test';
const invalid = 'Invalid JSON configuration';

it.each([
  ['caller', 'Generate a test case', 'Generate test case'],
  ['cloud', title, 'Requires Promptfoo Cloud connection'],
  ['target', invalid, invalid],
])('prevents generation when blocked by %s', async (source, name, tooltip) => {
  const generate = vi.fn();
  const user = userEvent.setup();
  useRedTeamTargetConfigValidation
    .getState()
    .setTargetConfigError(source === 'target' ? invalid : null);
  vi.mocked(useApiHealth, { partial: true }).mockReturnValue({
    data: { status: source === 'cloud' ? 'blocked' : 'connected', message: '' },
  });
  render(
    <TooltipProvider delayDuration={0}>
      <TestCaseGenerateButton
        onClick={generate}
        disabled={source === 'caller'}
        tooltipTitle={source === 'caller' ? undefined : title}
      />
    </TooltipProvider>,
  );
  const button = screen.getByRole('button', { name });
  expect(button).toBeDisabled();
  await user.hover(button);
  expect(screen.getByRole('tooltip')).toHaveTextContent(tooltip);
  await user.click(button);
  expect(generate).not.toHaveBeenCalled();
});
