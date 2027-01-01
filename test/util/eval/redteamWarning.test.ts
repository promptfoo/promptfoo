import { expect, it, onTestFinished, vi } from 'vitest';
import logger from '../../../src/logger';
import { warnIfRedteamConfigHasNoTests } from '../../../src/util/eval/redteamWarning';

it('suggests generating tests only for an empty redteam suite', () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
  onTestFinished(() => warn.mockRestore());
  const config = { redteam: { purpose: 'Audit' } };
  const suite = { prompts: [], providers: [], tests: [] };
  warnIfRedteamConfigHasNoTests({}, suite);
  warnIfRedteamConfigHasNoTests(config, { ...suite, tests: [{ vars: {} }] });
  warnIfRedteamConfigHasNoTests(config, { ...suite, scenarios: [{ config: [], tests: [] }] });
  expect(warn).not.toHaveBeenCalled();
  warnIfRedteamConfigHasNoTests(config, suite);
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('redteam section but no test cases'));
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('promptfoo redteam generate'));
});
