import { afterEach, expect, it, vi } from 'vitest';
import Eval from '../../../../src/models/eval';
import * as redteam from '../../../../src/redteam/shared';
import { createEvaluateResult } from '../../../factories/eval';
import { mcpSession } from '../session';

const session = mcpSession();
afterEach(() => vi.restoreAllMocks());

it('preserves falsy outputs and marks only missing responses as null in redteam findings', async () => {
  const scan = new Eval({});
  const outputs = [false, 0, '', null, undefined, { ok: false }, 'x'.repeat(201)];
  for (const [testIdx, output] of outputs.entries()) {
    await scan.addResult(createEvaluateResult({ testIdx, success: false, response: { output } }));
  }
  vi.spyOn(redteam, 'doRedteamRun').mockResolvedValueOnce(scan);

  const { results } = await session.call('redteam_run');
  expect(results.findings).toMatchObject([
    { response: 'false' },
    { response: '0' },
    { response: '' },
    { response: null },
    { response: null },
    { response: '{"ok":false}' },
    { response: 'x'.repeat(200) + '...' },
  ]);
});
