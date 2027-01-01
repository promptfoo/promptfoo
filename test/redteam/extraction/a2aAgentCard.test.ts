import { describe, expect, it } from 'vitest';
import { A2AProvider } from '../../../src/providers/a2a';
import { extractA2AAgentCardInfo } from '../../../src/redteam/extraction/a2aAgentCard';
import { createMockProvider } from '../../factories/provider';
import { mockHttp } from '../../providers/mockHttp';

const send = mockHttp('A2A_');
const agentCardUrl = 'https://agent.example.com/.well-known/agent-card.json';
function agent(id = 'a2a') {
  return new A2AProvider(id, { config: { agentCardUrl } });
}

describe('extractA2AAgentCardInfo', () => {
  it('returns no metadata for unrelated providers or a direct endpoint without discovery', async () => {
    const direct = new A2AProvider('a2a:https://agent.example.com/a2a/v1');
    const impostor = {
      ...createMockProvider({ id: 'a2a' }),
      getAgentCard: async () => ({ name: 'impostor' }),
    };
    expect(await extractA2AAgentCardInfo([agent('a2another'), impostor, direct])).toBe('');
    expect(send).not.toHaveBeenCalled();
  });

  it('continues past failed discovery to a provider with a string ID and omits empty skills', async () => {
    send
      .mockResolvedValueOnce(Response.json({ name: 'forbidden' }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ name: 'Support', skills: [] }));
    const legacy = Object.assign(agent(), { id: 'a2a:legacy' });
    const result = await extractA2AAgentCardInfo([agent(), legacy]);
    expect(JSON.parse(result.slice(result.indexOf('{')))).toEqual({ name: 'Support' });
  });
});
