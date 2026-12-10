import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { runAssertion } from '../../../src/assertions';
import { registerGenerateTestCasesTool } from '../../../src/commands/mcp/tools/generateTestCases';
import { synthesizeFromTestSuite } from '../../../src/testCase/synthesis';
import { mockProcessEnv } from '../../util/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

vi.mock('../../../src/testCase/synthesis');

afterEach(() => {
  vi.mocked(synthesizeFromTestSuite).mockReset();
  vi.useRealTimers();
});

it('generates assertions that grade structured JSON in safe mode', async () => {
  vi.useFakeTimers();
  onTestFinished(mockProcessEnv({ PROMPTFOO_SAFE_MODE: 'true' }));
  vi.mocked(synthesizeFromTestSuite).mockResolvedValueOnce([{ item: 'fixture' }]);
  const tool = vi.fn();
  registerGenerateTestCasesTool({ tool } as unknown as McpServer);

  const run = tool.mock.calls[0][2];
  const response = await run({ prompt: '{{item}}', numTestCases: 1 });
  const [test] = JSON.parse(response.content[0].text).data.testCases;
  expect(test.assert).toEqual([{ type: 'is-json' }]);

  const grade = (output: unknown) =>
    runAssertion({
      assertion: test.assert[0],
      prompt: 'Return JSON for fixture',
      test,
      providerResponse: { output },
    });
  await expect(grade({ item: 'fixture' })).resolves.toMatchObject({ pass: true });
  await expect(grade('   ')).resolves.toMatchObject({ pass: false });
});
