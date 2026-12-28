import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { dump } from 'js-yaml';
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { registerGenerateTestCasesTool } from '../../../../src/commands/mcp/tools/generateTestCases';
import * as synthesis from '../../../../src/testCase/synthesis';
import { createTempDir, removeTempDir } from '../../../util/utils';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';

function generate(args: Record<string, unknown>) {
  const tool = vi.fn();
  registerGenerateTestCasesTool({ tool } as unknown as McpServer);
  return tool.mock.calls[0][2](args);
}

describe('generate_test_cases', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it.each([
    ['{{城市}}', ['城市']],
    ['{{city}} / {{ 城市 }} / {{城市}}', ['city', '城市']],
  ] as const)('reports variable coverage for %s', async (prompt, variables) => {
    vi.useFakeTimers();
    vi.spyOn(synthesis, 'synthesize').mockResolvedValue([{ city: 'Beijing', 城市: '北京' }]);
    const result = await generate({ prompt, numTestCases: 1 });

    expect(result.isError).toBe(false);
    const { data } = JSON.parse(result.content[0].text);
    expect(data.summary.variables).toEqual(variables);
    expect(data.analysis.variableCoverage).toEqual(
      Object.fromEntries(variables.map((name) => [name, 1])),
    );
  });

  it('counts repeated types per case and breaks ties by last distinct type without YAML aliases', async () => {
    const dir = createTempDir();
    onTestFinished(() => removeTempDir(dir));
    const outputPath = join(dir, 'tests.yaml');
    vi.spyOn(synthesis, 'synthesize').mockResolvedValue([{ city: 'Paris' }, { city: 'Lyon' }]);
    const result = await generate({
      prompt: '{{city}} / {{country}}',
      assertionTypes: ['contains', 'equals', 'regex', 'equals', 'contains'],
      outputPath,
    });

    const { data } = JSON.parse(result.content[0].text);
    expect(data.analysis).toEqual({
      totalCases: 2,
      casesWithAssertions: 2,
      assertionTypes: { contains: 4, equals: 4, regex: 2 },
      variableCoverage: { city: 2 },
      insights: [
        'All test cases have assertions ✓',
        'Variables not covered: country',
        'Most common assertion type: equals (4 uses)',
      ],
    });
    expect(readFileSync(outputPath, 'utf8')).toBe(dump({ tests: data.testCases }));
  });

  it('rejects a literal prompt before synthesis', async () => {
    const synthesize = vi.spyOn(synthesis, 'synthesize');
    const result = await generate({ prompt: '没有变量' });

    expect(result.isError).toBe(true);
    expect(synthesize).not.toHaveBeenCalled();
  });
});
