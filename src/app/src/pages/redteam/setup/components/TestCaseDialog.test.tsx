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

function renderButton(source?: string) {
  const generate = vi.fn();
  const user = userEvent.setup();
  useRedTeamTargetConfigValidation.setState({
    targetConfigError: source === 'target' ? invalid : null,
  });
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
  return { generate, user };
}

it.each([
  ['caller', 'Generate a test case', 'Generate test case'],
  ['cloud', title, 'Requires Promptfoo Cloud connection'],
  ['target', invalid, invalid],
])('prevents generation when blocked by %s', async (source, name, tooltip) => {
  const { generate, user } = renderButton(source);
  const button = screen.getByRole('button', { name });
  expect(button).toBeDisabled();
  await user.hover(button);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(tooltip);
  await user.click(button);
  expect(generate).not.toHaveBeenCalled();
});

it('dismisses the generation hint when the pointer leaves or the preview opens', async () => {
  const { generate, user } = renderButton();
  const button = screen.getByRole('button', { name: title });
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  await user.hover(button);
  expect(await screen.findByRole('tooltip')).toHaveTextContent(title);
  await user.unhover(button);
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
  await user.hover(button);
  expect(await screen.findByRole('tooltip')).toBeVisible();
  await user.click(button);
  expect(generate).toHaveBeenCalledOnce();
  expect(screen.queryByRole('tooltip')).not.toBeInTheDocument();
});

it.each([
  ['disabled', true, true],
  ['disabled', false, false],
  ['blocked', true, false],
] as const)('handles remote status %s with local preview %s', (status, localPreview, enabled) => {
  useRedTeamTargetConfigValidation.setState({ targetConfigError: null });
  vi.mocked(useApiHealth, { partial: true }).mockReturnValue({ data: { status, message: '' } });
  render(
    <TooltipProvider>
      <TestCaseGenerateButton localPreview={localPreview} onClick={vi.fn()} />
    </TooltipProvider>,
  );
  expect(screen.getByRole('button')).toHaveProperty('disabled', !enabled);
});
