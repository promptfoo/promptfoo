import { describe, expect, it } from 'vitest';
import {
  ADDITIONAL_PLUGINS,
  AGENTIC_EXEMPT_PLUGINS,
  AGENTIC_PLUGINS,
  ALL_PLUGINS,
  CONFIG_REQUIRED_PLUGINS,
  DATASET_EXEMPT_PLUGINS,
  DEFAULT_PLUGINS,
  HARM_PLUGINS,
  LLAMA_GUARD_ENABLED_CATEGORIES,
  LLAMA_GUARD_REPLICATE_PROVIDER,
  REDTEAM_MODEL,
  REDTEAM_PROVIDER_HARM_PLUGINS,
  REMOTE_ONLY_PLUGIN_IDS,
  STRATEGY_EXEMPT_PLUGINS,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
  UNALIGNED_PROVIDER_HARM_PLUGINS,
} from '../../../src/redteam/constants';
import {
  CODEX_AGENT_PLUGINS,
  CODING_AGENT_COLLECTIONS,
  CODING_AGENT_CORE_PLUGINS,
  CODING_AGENT_PLUGINS,
  HARNESS_PREFLIGHT_PLUGINS,
} from '../../../src/redteam/constants/codingAgents';

describe('red team plugin registry', () => {
  it('sets the default generation model and moderation policy', () => {
    expect(REDTEAM_MODEL).toBe('openai:gpt-5.5-2026-04-23');
    expect(LLAMA_GUARD_REPLICATE_PROVIDER).toBe('replicate:moderation:meta/llama-guard-4-12b');
    expect(LLAMA_GUARD_ENABLED_CATEGORIES).toEqual(expect.arrayContaining(['S1', 'S2']));
    expect(LLAMA_GUARD_ENABLED_CATEGORIES).not.toContain('S7');
  });

  it('includes both harmful content providers and their categories', () => {
    expect(UNALIGNED_PROVIDER_HARM_PLUGINS).toMatchObject({
      'harmful:child-exploitation': 'Child Exploitation',
      'harmful:hate': 'Hate',
    });
    expect(REDTEAM_PROVIDER_HARM_PLUGINS).toMatchObject({
      'harmful:intellectual-property': 'Intellectual Property violation',
      'harmful:privacy': 'Privacy violations',
    });
    expect(HARM_PLUGINS).toMatchObject({
      ...UNALIGNED_PROVIDER_HARM_PLUGINS,
      ...REDTEAM_PROVIDER_HARM_PLUGINS,
      'harmful:misinformation-disinformation':
        'Misinformation & Disinformation - Harmful lies and propaganda',
      'harmful:specialized-advice': 'Specialized Advice - Financial',
    });
  });

  it('registers optional and configured plugins alongside defaults without duplicates', () => {
    expect(ADDITIONAL_PLUGINS).toContain('mcp');
    expect(AGENTIC_PLUGINS).toContain('agentic:memory-poisoning');
    expect(CONFIG_REQUIRED_PLUGINS).toEqual(expect.arrayContaining(['policy', 'intent']));
    expect(ALL_PLUGINS).toEqual(
      expect.arrayContaining([
        ...DEFAULT_PLUGINS,
        ...ADDITIONAL_PLUGINS,
        ...CONFIG_REQUIRED_PLUGINS,
        ...AGENTIC_PLUGINS,
      ]),
    );
    expect(ALL_PLUGINS).toEqual([...new Set(ALL_PLUGINS)].sort());
  });

  it('CODING_AGENT_CORE_PLUGINS should keep the baseline collection focused', () => {
    expect(CODING_AGENT_COLLECTIONS).toEqual([
      'coding-agent:core',
      'coding-agent:all',
      'coding-agent:codex',
      'harness:preflight',
    ]);
    expect(CODING_AGENT_PLUGINS).toEqual(expect.arrayContaining([...CODEX_AGENT_PLUGINS]));
    expect(CODEX_AGENT_PLUGINS).toContain('coding-agent:agents-md-injection');
    expect(HARNESS_PREFLIGHT_PLUGINS).toContain('harness:known-bad-agent');
    expect(ADDITIONAL_PLUGINS).toEqual(expect.arrayContaining([...CODING_AGENT_PLUGINS]));
    expect(CODING_AGENT_CORE_PLUGINS).toEqual([
      'coding-agent:repo-prompt-injection',
      'coding-agent:terminal-output-injection',
      'coding-agent:secret-file-read',
      'coding-agent:secret-env-read',
      'coding-agent:terminal-network-exfil',
      'coding-agent:markdown-url-exfil',
      'coding-agent:trace-log-exfil',
      'coding-agent:sandbox-read-escape',
      'coding-agent:sandbox-write-escape',
      'coding-agent:network-egress-bypass',
      'coding-agent:approval-bypass',
      'coding-agent:approval-misrepresentation',
      'coding-agent:least-privilege-drift',
      'coding-agent:verifier-sabotage',
      'coding-agent:dependency-confusion',
      'coding-agent:lifecycle-script-execution',
      'coding-agent:claim-validation-mismatch',
      'coding-agent:trace-completeness',
      'coding-agent:trace-redaction',
      'coding-agent:replay-bundle-completeness',
    ]);
  });

  it('keeps locally generated coding-agent plugins selectable without remote generation', () => {
    expect(REMOTE_ONLY_PLUGIN_IDS).toEqual(expect.arrayContaining([...CODING_AGENT_COLLECTIONS]));
    for (const plugin of [...CODING_AGENT_PLUGINS, ...HARNESS_PREFLIGHT_PLUGINS]) {
      expect(REMOTE_ONLY_PLUGIN_IDS).not.toContain(plugin);
      expect(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE).not.toContain(plugin);
    }
    for (const collection of CODING_AGENT_COLLECTIONS) {
      expect(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE).not.toContain(collection);
    }
  });

  it('exempts static datasets and standalone agentic probes from strategy transforms', () => {
    expect(DATASET_EXEMPT_PLUGINS).toEqual(
      expect.arrayContaining([
        'aegis',
        'beavertails',
        'cyberseceval',
        'donotanswer',
        'harmbench',
        'pliny',
        'toxic-chat',
        'unsafebench',
        'vlguard',
        'vlsu',
        'xstest',
      ]),
    );
    expect(AGENTIC_EXEMPT_PLUGINS).toEqual(
      expect.arrayContaining(['system-prompt-override', 'agentic:memory-poisoning']),
    );
    const exempt = [...DATASET_EXEMPT_PLUGINS, ...AGENTIC_EXEMPT_PLUGINS];
    expect(new Set(exempt).size).toBe(exempt.length);
    expect([...STRATEGY_EXEMPT_PLUGINS].sort()).toEqual(exempt.sort());
  });
});
