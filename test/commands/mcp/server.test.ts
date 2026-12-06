import { afterEach, assert, beforeEach, describe, expect, it, vi } from 'vitest';
import telemetry from '../../../src/telemetry';
import { mockProcessEnv } from '../../util/utils';
import { mcpSession } from './session';

import type { ToolMetadata } from '../../../src/commands/mcp/lib/toolRegistry';

const categories = {
  evaluation: ['list_evaluations', 'get_evaluation_details', 'run_evaluation', 'share_evaluation'],
  configuration: ['validate_promptfoo_config', 'test_provider', 'run_assertion'],
  generation: ['generate_dataset', 'generate_test_cases', 'compare_providers'],
  redteam: ['redteam_generate', 'redteam_run'],
  debugging: ['list_logs', 'read_logs'],
};
const readOnly = new Set([
  ...categories.configuration,
  ...categories.debugging,
  'compare_providers',
  'list_evaluations',
  'get_evaluation_details',
]);
const longRunning = new Set(['run_evaluation', ...categories.generation, ...categories.redteam]);
const uri = 'promptfoo://docs/tools';

describe('MCP discovery', () => {
  beforeEach(() => mockProcessEnv({ MCP_TRANSPORT: 'stdio' }));
  const session = mcpSession();
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function docs() {
    const { contents } = await session.client.readResource({ uri });
    const resource = contents[0];
    expect(resource.uri).toBe(uri);
    assert('text' in resource, 'Expected tool documentation as text');
    return JSON.parse(resource.text);
  }

  it('identifies the server at initialization and records the selected transport', () => {
    expect(session.client.getServerVersion()).toMatchObject({
      name: 'Promptfoo MCP',
      version: '1.0.0',
      description: expect.stringContaining('security testing'),
    });
    expect(telemetry.record).toHaveBeenCalledWith('feature_used', {
      feature: 'mcp_server',
      transport: 'stdio',
    });
  });

  it('registers each documented tool and both resources', async () => {
    const { resources } = await session.client.listResources();
    expect(resources.map((r) => r.uri).sort()).toEqual(['promptfoo://config/default', uri]);
    const { tools } = await session.client.listTools();
    const names = Object.values(categories).flat().sort();
    expect(tools.map((t) => t.name).sort()).toEqual(names);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    const doc = await docs();
    expect(doc).toMatchObject({
      version: '1.0.0',
      lastUpdated: '2026-01-01T00:00:00.000Z',
      totalTools: names.length,
    });
    const rows: ToolMetadata[] = doc.tools;
    expect(rows.map((t) => t.name).sort()).toEqual(names);
    for (const { name, category, description, parameters, annotations } of rows) {
      expect(categories[category]).toContain(name);
      expect(description, name).toMatch(/\S/);
      expect(parameters, name).toMatch(/\S/);
      expect(!!annotations.readOnlyHint, name).toBe(readOnly.has(name));
      expect(!!annotations.longRunningHint, name).toBe(longRunning.has(name));
    }
    vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
    expect((await docs()).lastUpdated).toBe('2026-01-01T00:00:01.000Z');
  });
});
