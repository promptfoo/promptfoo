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
  // defaultTest verifies that these IDs are unique and match the saved config.
  const missing = Object.keys(HARM_PLUGINS).filter((id) => !plugins.includes(id));
  const known = new Set<string>(ALL_PLUGINS);
  const exempt = new Set<string>(STRATEGY_EXEMPT_PLUGINS);
  const unexpected = plugins.filter(
    (id: string) =>
      !known.has(id) ||
      exempt.has(id) ||
      /^(default|harmful|foundation|rag|owasp-agentic|owasp:.*|policy|intent|mcp|sql-injection|ssrf|shell-injection)$/.test(
        id,
      ),
  );
  if (missing.length || unexpected.length) {
    return { pass: false, score: 0, reason: `Missing [${missing}], unexpected [${unexpected}]` };
  }
  return true;
}
