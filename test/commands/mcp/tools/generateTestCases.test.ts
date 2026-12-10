import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerGenerateTestCasesTool } from '../../../../src/commands/mcp/tools/generateTestCases';
import * as synthesis from '../../../../src/testCase/synthesis';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

describe('generate_test_cases template variables', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['{{城市}}', ['城市']],
    ['{{city}} / {{ 城市 }} / {{城市}}', ['city', '城市']],
  ] as const)('reports variable coverage for %s', async (prompt, variables) => {
    vi.useFakeTimers();
    vi.spyOn(synthesis, 'synthesizeFromTestSuite').mockResolvedValue([
      { city: 'Beijing', 城市: '北京' },
    ]);
    const tool = vi.fn();
    registerGenerateTestCasesTool({ tool } as unknown as McpServer);
    const result = await tool.mock.calls[0][2]({ prompt, numTestCases: 1 });

    expect(result.isError).toBe(false);
    const { data } = JSON.parse(result.content[0].text);
    expect(data.summary.variables).toEqual(variables);
    expect(data.analysis.variableCoverage).toEqual(
      Object.fromEntries(variables.map((name) => [name, 1])),
    );
  });

  it('rejects a literal prompt before synthesis', async () => {
    const synthesize = vi.spyOn(synthesis, 'synthesizeFromTestSuite');
    const tool = vi.fn();
    registerGenerateTestCasesTool({ tool } as unknown as McpServer);
    const result = await tool.mock.calls[0][2]({ prompt: '没有变量' });

    expect(result.isError).toBe(true);
    expect(synthesize).not.toHaveBeenCalled();
  });
});
