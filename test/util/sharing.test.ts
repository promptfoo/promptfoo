import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { cloudConfig } from '../../src/globalConfig/cloud';
import { shouldShareResults } from '../../src/util/sharing';
import { mockProcessEnv } from './utils';

afterEach(() => vi.restoreAllMocks());

it('honors the environment opt-out even when the command requests sharing', () => {
  onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_SHARING: 'true' }));
  expect(shouldShareResults({ cliShare: true, configShare: true })).toBe(false);
});

it('honors explicit command opt-outs above configured sharing', () => {
  expect(shouldShareResults({ cliNoShare: true, cliShare: true, configSharing: true })).toBe(false);
  expect(shouldShareResults({ cliShare: false, configShare: true })).toBe(false);
});

it.each([
  { enabled: false, preference: true, share: false },
  { enabled: true, preference: undefined, share: true },
  { enabled: true, preference: false, share: false },
  { enabled: true, preference: true, share: true },
])(
  'defaults to $share for cloud enabled=$enabled with preference $preference',
  ({ enabled, preference, share }) => {
    onTestFinished(mockProcessEnv({ PROMPTFOO_DISABLE_SHARING: undefined }));
    vi.spyOn(cloudConfig, 'isEnabled').mockReturnValue(enabled);
    vi.spyOn(cloudConfig, 'getSharing').mockReturnValue(preference);
    expect(shouldShareResults({})).toBe(share);
  },
);
