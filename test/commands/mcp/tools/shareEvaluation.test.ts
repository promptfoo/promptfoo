import { afterEach, expect, it, vi } from 'vitest';
import { registerShareEvaluationTool } from '../../../../src/commands/mcp/tools/shareEvaluation';
import Eval from '../../../../src/models/eval';
import {
  createShareableUrl,
  getShareableUrl,
  hasEvalBeenShared,
  isSharingEnabled,
} from '../../../../src/share';
import { resolveCloudTeam } from '../../../../src/util/cloud';
import { loadDefaultConfig } from '../../../../src/util/config/default';

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

vi.mock('../../../../src/models/eval', () => ({ default: { latest: vi.fn() } }));
vi.mock('../../../../src/share');
vi.mock('../../../../src/util/cloud');
vi.mock('../../../../src/util/config/default');

afterEach(() => vi.resetAllMocks());

it.each([true, false])(
  'uses the resolved team when checking or sharing the latest eval (existing: %s)',
  async (alreadyShared) => {
    const evalRecord = {
      id: 'latest-eval',
      config: { description: 'Latest eval' },
      prompts: [{ raw: 'Hello' }],
    } as Eval;
    const cloudTeam = { id: 'first-team', sessionId: 'first-session' };
    const url = 'https://cloud.example.com/eval/latest-eval';
    vi.mocked(Eval.latest).mockResolvedValue(evalRecord);
    vi.mocked(loadDefaultConfig).mockRejectedValue(new Error('No default config'));
    vi.mocked(isSharingEnabled).mockReturnValue(true);
    vi.mocked(resolveCloudTeam).mockResolvedValue(cloudTeam);
    vi.mocked(getShareableUrl).mockResolvedValue(url);
    vi.mocked(hasEvalBeenShared).mockResolvedValue(alreadyShared);
    vi.mocked(createShareableUrl).mockResolvedValue(url);

    const tool = vi.fn();
    registerShareEvaluationTool({ tool } as unknown as McpServer);
    await tool.mock.calls[0][2]({});

    expect(resolveCloudTeam).toHaveBeenCalledExactlyOnceWith(evalRecord.config);
    expect(getShareableUrl).toHaveBeenCalledWith(evalRecord, evalRecord.id, false);
    expect(hasEvalBeenShared).toHaveBeenCalledWith(evalRecord, cloudTeam);
    if (alreadyShared) {
      expect(createShareableUrl).not.toHaveBeenCalled();
    } else {
      expect(createShareableUrl).toHaveBeenCalledWith(evalRecord, { showAuth: false, cloudTeam });
    }
  },
);
