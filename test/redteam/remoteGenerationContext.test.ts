import { describe, expect, it } from 'vitest';
import {
  remoteGenerationContextPayload,
  resolveRedteamGenerationContext,
} from '../../src/redteam/remoteGenerationContext';
import {
  getCloudTargetIdFromProviders,
  getRedteamGenerationContextFromProviders,
} from '../../src/redteam/remoteGenerationContextFromProviders';

describe('remoteGenerationContext', () => {
  it('builds a task payload from a cloud target id', () => {
    expect(remoteGenerationContextPayload('target-123')).toEqual({ targetId: 'target-123' });
    expect(remoteGenerationContextPayload({ cloudTargetId: 'target-123' })).toEqual({
      targetId: 'target-123',
    });
    expect(remoteGenerationContextPayload()).toEqual({});
  });

  it('extracts the cloud ID after an unrelated local provider', () => {
    expect(getCloudTargetIdFromProviders(['echo', 'promptfoo://provider/cloud'])).toBe('cloud');
  });

  it('uses a linked local provider for task scope and retains the complete retry list', () => {
    const providers = [
      { id: 'file://local.ts', config: { linkedTargetId: 'promptfoo://provider/linked' } },
      'promptfoo://provider/other',
    ];
    const ids = ['file://local.ts', 'promptfoo://provider/other'];
    expect(getRedteamGenerationContextFromProviders(providers, ids)).toEqual({
      providerTargetIds: ids,
      cloudTargetId: 'linked',
    });
  });

  it('finds a linked cloud ID inside a provider map', () => {
    expect(
      getCloudTargetIdFromProviders([
        { 'openai:local': { config: { linkedTargetId: 'promptfoo://provider/mapped' } } },
      ]),
    ).toBe('mapped');
  });

  it('preserves explicit context over legacy fields', () => {
    const context = resolveRedteamGenerationContext({
      cloudTargetDatabaseId: 'legacy-target',
      redteamGenerationContext: {
        providerTargetIds: ['promptfoo://provider/context-target'],
        cloudTargetId: 'context-target',
      },
      targetIds: ['promptfoo://provider/target-id'],
    });

    expect(context).toEqual({
      providerTargetIds: ['promptfoo://provider/context-target'],
      cloudTargetId: 'context-target',
    });
  });
});
