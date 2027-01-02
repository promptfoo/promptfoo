const provider = 'openai:gpt-4o-mini';
const vars = { language: 'French', body: 'Hello world' };
const translations = [
  {
    id: 'dd3415036994f2d82d0ba70cc5bb2caed82da6ccbdaca8a2174cf3992141c207',
    template: 'Rephrase this in {{language}}: {{body}}',
    prompt: 'Rephrase this in French: Hello world',
    output: 'Bonjour le monde.',
    tokenUsage: { total: 19, prompt: 15, completion: 4 },
    latencyMs: 684,
    cost: 0.0000046499999999999995,
  },
  {
    id: '68f67e9473a10ba8e5294074e90b8cc9daa9aed6256e89391e4ad7adbffba52c',
    template: 'Translate this to conversational {{language}}: {{body}}',
    prompt: 'Translate this to conversational French: Hello world',
    output: 'Salut tout le monde !',
    tokenUsage: { total: 20, prompt: 15, completion: 5 },
    latencyMs: 683,
    cost: 0.0000052500000000000006,
  },
];

function gradingResult() {
  const tokensUsed = { total: 0, prompt: 0, completion: 0, cached: 0 };
  return { pass: true, score: 1, reason: 'No assertions', tokensUsed };
}

export function oldStyleEval() {
  // The legacy format stores both the individual results and a materialized table.
  const results = translations.map(({ template, prompt, output, tokenUsage, latencyMs, cost }) => ({
    provider: { id: provider, label: '' },
    prompt: { raw: prompt, label: template },
    vars: { ...vars },
    response: { output, tokenUsage: { ...tokenUsage }, cached: false, cost },
    success: true,
    score: 1,
    namedScores: {},
    latencyMs,
    cost,
    gradingResult: gradingResult(),
  }));
  const prompts = translations.map(({ template, id, latencyMs, tokenUsage, cost }) => ({
    raw: template,
    label: template,
    id,
    provider,
    metrics: {
      score: 1,
      testPassCount: 1,
      testFailCount: 0,
      assertPassCount: 0,
      assertFailCount: 0,
      totalLatencyMs: latencyMs,
      tokenUsage: { ...tokenUsage, cached: 0 },
      namedScores: {},
      namedScoresCount: {},
      cost,
    },
  }));
  const outputs = translations.map(({ output, prompt, latencyMs, tokenUsage, cost }) => ({
    pass: true,
    score: 1,
    namedScores: {},
    text: output,
    prompt,
    provider,
    latencyMs,
    tokenUsage: { ...tokenUsage },
    gradingResult: gradingResult(),
    cost,
  }));

  return {
    id: 'eval-2024-10-01T18:24:51',
    createdAt: 1727807091574,
    description: 'Simple test',
    results: {
      version: 2,
      timestamp: '2024-10-01T18:24:51.574Z',
      results,
      stats: {
        successes: 2,
        failures: 0,
        tokenUsage: { total: 39, prompt: 30, completion: 9, cached: 0 },
      },
      table: {
        head: { prompts, vars: ['body', 'language'] },
        body: [
          {
            outputs,
            test: { vars: { ...vars }, assert: [], options: {}, metadata: {} },
            vars: [vars.body, vars.language],
          },
        ],
      },
    },
    config: {
      description: 'Simple test',
      prompts: translations.map(({ template }) => template),
      providers: [provider],
      tests: [{ vars: { ...vars } }],
      sharing: true,
      extensions: [],
    },
    author: 'test@example.com',
  };
}
