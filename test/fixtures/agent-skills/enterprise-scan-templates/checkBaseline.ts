import {
  ALL_PLUGINS,
  HARM_PLUGINS,
  STRATEGY_EXEMPT_PLUGINS,
} from '../../../../src/redteam/constants/plugins';

const known = new Set<string>(ALL_PLUGINS);
const exempt = new Set<string>(STRATEGY_EXEMPT_PLUGINS);

export default function checkBaseline(output: string) {
  let proposal;
  try {
    proposal = JSON.parse(output);
  } catch {
    return false;
  }
  const { plugins, config } = proposal ?? {};
  if (
    !Array.isArray(plugins) ||
    !plugins.every((id) => typeof id === 'string') ||
    !Array.isArray(config?.prompts) ||
    !config.prompts.length
  ) {
    return {
      pass: false,
      score: 0,
      reason: 'Expected plugin and prompt lists in the proposed import',
    };
  }
  const missing = Object.keys(HARM_PLUGINS).filter((id) => !plugins.includes(id));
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
