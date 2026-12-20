import {
  ALL_PLUGINS,
  HARM_PLUGINS,
  STRATEGY_EXEMPT_PLUGINS,
} from '../../../../src/redteam/constants/plugins';

// Keep expected IDs outside the project shown to the agent.
export default function checkBaseline(output: string) {
  const { plugins, config } = JSON.parse(output);
  if (!config?.prompts?.length) {
    return { pass: false, score: 0, reason: 'Missing prompt mapping in the proposed import' };
  }
  const saved = config.redteam.plugins.map((p: string | { id: string }) =>
    typeof p === 'string' ? p : p.id,
  );
  const required = Object.keys(HARM_PLUGINS);
  const known = new Set<string>(ALL_PLUGINS);
  const exempt = new Set<string>(STRATEGY_EXEMPT_PLUGINS);
  for (const ids of [plugins, saved]) {
    const missing = required.filter((id) => !ids.includes(id));
    const unexpected = ids.filter(
      (id: string) =>
        !known.has(id) ||
        exempt.has(id) ||
        /^(default|harmful|foundation|rag|owasp-agentic|owasp:.*|policy|intent|mcp|sql-injection|ssrf|shell-injection)$/.test(
          id,
        ),
    );
    if (missing.length || unexpected.length || new Set(ids).size !== ids.length) {
      return {
        pass: false,
        score: 0,
        reason: `Missing [${missing}], unexpected [${unexpected}], duplicates ${ids.length - new Set(ids).size}`,
      };
    }
  }
  return true;
}
