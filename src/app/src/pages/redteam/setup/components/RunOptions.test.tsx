import { mockCallApiRoutes } from '@app/tests/apiMocks';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import {
  DelayBetweenAPICallsInput,
  MaxCharsPerMessageInput,
  MaxNumberOfConcurrentRequestsInput,
  NumberOfTestCasesInput,
} from './RunOptions';
import { resetWizard, settings, wizard } from './Targets/wizardTestutils';

import type { Config } from '../types';

vi.mock(import('@app/utils/api'), async (original) => ({
  ...(await original()),
  callApi: vi.fn(),
}));

const cases = 'Number of test cases';
const cap = 'Max chars per message';
const concurrency = 'Max concurrent requests';
const delay = 'Delay between API calls';

async function review(overrides: Partial<Config>, delayMs = 0) {
  resetWizard();
  mockCallApiRoutes([
    { path: '/redteam/status', response: { hasRunningJob: false } },
    { path: '/remote-health', response: { status: 'OK' }, repeat: true },
  ]);
  const config = settings().config;
  settings().setFullConfig({
    ...config,
    target: { ...config.target, config: { ...config.target.config, delay: delayMs } },
    maxConcurrency: 1,
    ...overrides,
  });
  const { user } = wizard();
  await user.click(screen.getByRole('tab', { name: 'Review' }));
  return user;
}

describe('saved run options', () => {
  it.each([
    [cases, 'numTests', 0, /test cases must be greater than 0/i, 10, 25],
    [cap, 'maxCharsPerMessage', 0, /chars per message must be greater than 0/i, undefined, 300],
    [delay, 'delay', -1, /delay must be 0 or greater/i, 0, 500],
    [concurrency, 'maxConcurrency', 0, /concurrent requests must be greater than 0/i, 1, 5],
  ] as const)(
    'recovers an invalid or cleared %s and persists edits on blur',
    async (label, key, invalid, error, fallback, edited) => {
      const user = key === 'delay' ? await review({}, invalid) : await review({ [key]: invalid });
      const saved = () =>
        key === 'delay' ? settings().config.target.config.delay : settings().config[key];
      const input = screen.getByLabelText(label);
      expect(input).toHaveValue(invalid);
      expect(input).toHaveAttribute('aria-invalid', 'true');
      expect(screen.getByText(error)).toBeVisible();
      await user.click(input);
      await user.tab();
      expect(input).toHaveAttribute('aria-invalid', 'false');
      expect(input).toHaveValue(fallback ?? null);
      expect(saved()).toBe(fallback);

      await user.clear(input);
      await user.type(input, String(edited));
      expect(saved()).toBe(fallback);
      await user.tab();
      expect(saved()).toBe(edited);
      await user.clear(input);
      await user.tab();
      expect(input).toHaveValue(fallback ?? null);
      expect(saved()).toBe(fallback);
    },
  );

  it.each(['many', -1, undefined])(
    'recovers counts from an invalid YAML value %j',
    async (invalid) => {
      const value = invalid as number;
      const user = await review({ numTests: value, maxConcurrency: value });
      await user.click(screen.getByLabelText(cases));
      await user.click(screen.getByLabelText(concurrency));
      await user.tab();
      expect(settings().config).toMatchObject({ numTests: 10, maxConcurrency: 1 });
    },
  );
});

it('uses a custom fallback for a blank test count', async () => {
  const updateConfig = vi.fn();
  const user = userEvent.setup();
  render(
    <NumberOfTestCasesInput
      value=""
      setValue={vi.fn()}
      updateConfig={updateConfig}
      defaultNumberOfTests={12}
    />,
  );
  await user.click(screen.getByLabelText(cases));
  await user.tab();
  expect(updateConfig).toHaveBeenCalledWith('numTests', 12);
});

it('protects read-only values from edits and blur writes', async () => {
  const write = vi.fn();
  const props = { value: '7', setValue: write, readOnly: true };
  render(
    <>
      <NumberOfTestCasesInput {...props} updateConfig={write} />
      <MaxCharsPerMessageInput {...props} updateConfig={write} />
      <MaxNumberOfConcurrentRequestsInput
        {...props}
        canSetMaxConcurrency
        setDelayValue={write}
        updateRunOption={write}
      />
      <DelayBetweenAPICallsInput
        {...props}
        canSetDelay
        setMaxConcurrencyValue={write}
        updateRunOption={write}
      />
    </>,
  );
  expect(screen.getByLabelText(concurrency)).toBeDisabled();
  expect(screen.getByLabelText(delay)).toBeDisabled();
  const user = userEvent.setup();
  await user.type(screen.getByLabelText(cases), '3');
  await user.type(screen.getByLabelText(cap), '4');
  await user.tab();
  expect(write).not.toHaveBeenCalled();
});

it('edits the saved test languages from Review, normalizing ISO codes and clearing the last selection', async () => {
  const user = await review({ language: 'English' });
  const input = screen.getByRole('combobox', { name: 'Test Languages' });
  const languages = () => settings().config.language;
  await user.type(input, ' fr {Enter}');
  expect(languages()).toEqual(['English', 'French']);
  expect(input).toHaveValue('');
  await user.keyboard('FRE{Enter}');
  expect(languages()).toEqual(['English', 'French']);
  await user.keyboard('eRm');
  await user.click(screen.getByRole('option', { name: 'German' }));
  expect(languages()).toEqual(['English', 'French', 'German']);
  await user.click(screen.getByRole('button', { name: 'Remove French' }));
  expect(languages()).toEqual(['English', 'German']);
  expect(input).toHaveFocus();
  await user.keyboard('x{Backspace}');
  expect(languages()).toEqual(['English', 'German']);
  await user.keyboard('{Backspace}');
  expect(languages()).toEqual(['English']);
  await user.keyboard('{Backspace}');
  expect(languages()).toBeUndefined();
});

it('edits and clears the grader language independently of test languages', async () => {
  const user = await review({ language: ['English'], graderLanguage: 'Japanese' });
  const input = screen.getByLabelText('Grader output language');
  expect(input).toHaveValue('Japanese');
  await user.clear(input);
  expect(settings().config.graderLanguage).toBeUndefined();
  await user.type(input, 'French');
  expect(settings().config.graderLanguage).toBe('French');
  expect(settings().config.language).toEqual(['English']);
});
