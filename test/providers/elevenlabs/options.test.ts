import { beforeEach, expect, it } from 'vitest';
import {
  ElevenLabsAgentsProvider,
  ElevenLabsAlignmentProvider,
  ElevenLabsHistoryProvider,
  ElevenLabsIsolationProvider,
  ElevenLabsTTSProvider,
} from '../../../src/providers/elevenlabs';
import { checkProviderApiKeys } from '../../../src/util/provider';
import { mockProcessEnv } from '../../util/utils';

beforeEach(() => mockProcessEnv({ ELEVENLABS_API_KEY: undefined, VOICE_KEY: undefined }));

it.each([
  [ElevenLabsAgentsProvider, 180_000, 'override', 0],
  [ElevenLabsTTSProvider, 120_000, 'override', 0],
  [ElevenLabsHistoryProvider, 30_000, 'configured', undefined],
  [ElevenLabsIsolationProvider, 120_000, 'configured', undefined],
  [ElevenLabsAlignmentProvider, 120_000, 'configured', undefined],
] as const)(
  'preserves %s defaults and live credential checks',
  (Provider, timeout, id, retries) => {
    const env = { VOICE_KEY: 'scoped' };
    const config = {
      label: 'configured',
      apiKeyEnvar: 'VOICE_KEY',
      retries: 0,
      unrelated: 'extra',
    };
    const provider = new Provider('fixture', { config, env, id: 'override' });
    expect(provider.id()).toBe(id);
    expect(provider.config.timeout).toBe(timeout);
    expect(provider.config.retries).toBe(retries);
    expect(provider.config.apiKey).toBeUndefined();
    expect(provider.config).not.toHaveProperty('unrelated');
    expect(checkProviderApiKeys([provider]).size).toBe(0);
    env.VOICE_KEY = '';
    expect(checkProviderApiKeys([provider]).get('VOICE_KEY')).toEqual([id]);
  },
);
