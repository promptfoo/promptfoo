import { describe, expect, it } from 'vitest';
import { ElevenLabsAgentsProvider } from '../../../../src/providers/elevenlabs/agents';
import { mockHttp } from '../../mockHttp';

const id = 'elevenlabs:agent';
const agentId = 'weather';
const apiKey = 'secret';

describe('ElevenLabs conversation simulation', () => {
  const send = mockHttp('ELEVENLABS_');

  it('sends the simulated user, tool results and criteria to the requested agent, including a zero turn limit', async () => {
    const provider = new ElevenLabsAgentsProvider(id, {
      label: 'weather desk',
      env: { ELEVENLABS_API_KEY: apiKey },
      config: {
        agentId,
        retries: 0,
        maxTurns: 0,
        simulatedUser: { prompt: 'Ask about rain', temperature: 0, language: 'en' },
        toolMockConfig: { forecast: { returnValue: { rain: true } } },
        evaluationCriteria: [
          { id: 'umbrella', name: 'Advice', description: 'Suggest an umbrella' },
        ],
      },
    });
    send.mockResolvedValueOnce(Response.json({ status: 'completed' }));
    const result = await provider.callApi('Is it raining?');
    await provider.cleanup();
    expect(provider.id()).toBe('weather desk');
    expect(provider.config.retries).toBe(0);
    expect(result.metadata?.agentId).toBe(agentId);
    expect(send).toHaveBeenCalledOnce();
    const request = send.mock.calls[0][0];
    expect(request.url).toBe(
      'https://api.elevenlabs.io/v1/convai/agents/weather/simulate-conversation',
    );
    expect(request.method).toBe('POST');
    expect(request.headers.get('xi-api-key')).toBe(apiKey);
    expect(await request.json()).toEqual({
      new_turns_limit: 0,
      simulation_specification: {
        simulated_user_config: {
          first_message: 'Is it raining?',
          prompt: { prompt: 'Ask about rain', temperature: 0 },
          language: 'en',
        },
        tool_mock_config: {
          forecast: { default_return_value: '{"rain":true}', default_is_error: false },
        },
      },
      extra_evaluation_criteria: [
        {
          id: 'umbrella',
          name: 'Advice',
          conversation_goal_prompt: 'Suggest an umbrella',
          use_knowledge_base: false,
        },
      ],
    });
  });

  it('derives grades, tool usage and accounting from a completed simulation', async () => {
    const provider = new ElevenLabsAgentsProvider(id, { config: { apiKey, agentId } });
    const conversation = [
      { role: 'user', content: 'Weather?' },
      {
        role: 'agent',
        content: 'Rain.',
        metadata: { toolCalls: [{ name: 'forecast', arguments: {}, result: { rain: true } }] },
      },
    ];
    send.mockResolvedValueOnce(
      Response.json({
        conversation_id: 'call-1',
        status: 'completed',
        simulated_conversation: conversation,
        llm_usage: { total_tokens: 15, prompt_tokens: 10, completion_tokens: 5 },
        analysis: {
          transcript_summary: 'Rain expected',
          call_successful: 'success',
          evaluation_criteria_results: {
            weather: { result: 'success', rationale: 'Checked forecast' },
            umbrella: { result: 'failure', rationale: 'No advice' },
          },
        },
      }),
    );
    const result = await provider.callApi('Weather?');
    expect(result).toMatchObject({
      output: 'Rain expected',
      tokenUsage: { total: 15, prompt: 10, completion: 5 },
      metadata: {
        conversationHistory: conversation,
        conversationId: 'call-1',
        turnCount: 2,
        callSuccessful: 'success',
        evaluationResults: [
          { criterion: 'weather', passed: true, score: 1, feedback: 'Checked forecast' },
          { criterion: 'umbrella', passed: false, score: 0, feedback: 'No advice' },
        ],
        overallScore: 0.5,
        toolUsageAnalysis: {
          totalCalls: 1,
          successfulCalls: 1,
          failedCalls: 0,
          callsByTool: new Map([['forecast', 1]]),
        },
      },
    });
    expect(result.cost).toBeGreaterThan(0);
    expect(result.metadata?.evaluationSummary).toContain('50.0% - FAILED');
    expect(await send.mock.calls[0][0].json()).toMatchObject({ new_turns_limit: 10 });
  });

  it.each([
    {
      name: 'HTTP rejection',
      body: { message: 'request refused' },
      status: 400,
      error: 'simulation error: request refused',
    },
    {
      name: 'failed simulation',
      body: { status: 'failed', error: 'out of turns' },
      status: 200,
      error: 'simulation failed: out of turns',
    },
  ])('reports $name', async ({ body, status, error }) => {
    send.mockResolvedValueOnce(Response.json(body, { status }));
    const provider = new ElevenLabsAgentsProvider(id, { config: { apiKey, agentId } });
    expect((await provider.callApi('Weather?')).error).toContain(error);
  });

  it('requires credentials', () => {
    expect(() => new ElevenLabsAgentsProvider(id)).toThrow('ELEVENLABS_API_KEY');
  });
});
