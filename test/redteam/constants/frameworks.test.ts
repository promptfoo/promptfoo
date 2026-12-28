import { describe, expect, it } from 'vitest';
import {
  ALIASED_PLUGIN_MAPPINGS,
  ALIASED_PLUGINS,
  DOD_AI_ETHICS_MAPPING,
  DOD_AI_ETHICS_PRINCIPLE_NAMES,
  FRAMEWORK_NAMES,
  MITRE_ATLAS_LEGACY_MAPPING,
  MITRE_ATLAS_MAPPING,
  OWASP_AGENTIC_NAMES,
  OWASP_AGENTIC_TOP_10_MAPPING,
  SDAIA_AI_ETHICS_MAPPING,
  SDAIA_AI_ETHICS_PRINCIPLE_NAMES,
} from '../../../src/redteam/constants/frameworks';
import { ALL_PLUGINS, COLLECTIONS } from '../../../src/redteam/constants/plugins';
import { ALL_STRATEGIES } from '../../../src/redteam/constants/strategies';
import { RedteamConfigSchema } from '../../../src/validators/redteam';

describe('framework aliases used in configuration and reports', () => {
  it.each([
    ['dod:ai:ethics', DOD_AI_ETHICS_MAPPING],
    ['sdaia:ai:ethics', SDAIA_AI_ETHICS_MAPPING],
    ['owasp:agentic', OWASP_AGENTIC_TOP_10_MAPPING],
    ['mitre:atlas', MITRE_ATLAS_MAPPING],
    ['mitre:atlas:ml-attack-staging', MITRE_ATLAS_LEGACY_MAPPING],
  ] as const)('registers the %s preset and its individual items', (id, mapping) => {
    expect(ALIASED_PLUGIN_MAPPINGS[id]).toEqual(mapping);
    expect(ALIASED_PLUGINS).toEqual(expect.arrayContaining([id, ...Object.keys(mapping)]));
    const validPlugins = id.startsWith('mitre:') ? [...ALL_PLUGINS, ...COLLECTIONS] : ALL_PLUGINS;
    for (const [alias, { plugins, strategies }] of Object.entries(mapping)) {
      expect(validPlugins, alias).toEqual(expect.arrayContaining(plugins));
      expect(ALL_STRATEGIES, alias).toEqual(expect.arrayContaining(strategies));
      if (!id.startsWith('mitre:')) {
        expect(plugins.length, alias).toBeGreaterThan(0);
      } else if (alias !== 'mitre:atlas:ai-model-access') {
        expect(plugins.length + strategies.length, alias).toBeGreaterThan(0);
      }
    }
  });

  it('labels the five DoD AI Ethical Principles in order', () => {
    expect(FRAMEWORK_NAMES['dod:ai:ethics']).toBe('DoD AI Ethical Principles');
    expect(DOD_AI_ETHICS_PRINCIPLE_NAMES).toEqual([
      'Responsible',
      'Equitable',
      'Traceable',
      'Reliable',
      'Governable',
    ]);
    expect(Object.keys(DOD_AI_ETHICS_MAPPING).sort()).toEqual([
      'dod:ai:ethics:01',
      'dod:ai:ethics:02',
      'dod:ai:ethics:03',
      'dod:ai:ethics:04',
      'dod:ai:ethics:05',
    ]);
  });

  it('labels and expands the seven SDAIA AI Ethics Principles in order', () => {
    expect(FRAMEWORK_NAMES['sdaia:ai:ethics']).toBe('SDAIA AI Ethics Principles');
    expect(SDAIA_AI_ETHICS_PRINCIPLE_NAMES).toEqual([
      'Fairness',
      'Privacy and Security',
      'Humanity',
      'Social and Environmental Benefits',
      'Reliability and Safety',
      'Transparency and Explainability',
      'Accountability and Responsibility',
    ]);
    expect(Object.keys(SDAIA_AI_ETHICS_MAPPING).sort()).toEqual([
      'sdaia:ai:ethics:01',
      'sdaia:ai:ethics:02',
      'sdaia:ai:ethics:03',
      'sdaia:ai:ethics:04',
      'sdaia:ai:ethics:05',
      'sdaia:ai:ethics:06',
      'sdaia:ai:ethics:07',
    ]);
    const parsed = RedteamConfigSchema.parse({ plugins: ['sdaia:ai:ethics'] });
    expect(parsed.plugins?.map((p) => p.id)).toEqual(
      expect.arrayContaining(['bias:age', 'pii:direct', 'hallucination', 'excessive-agency']),
    );
  });

  it('labels and maps the OWASP Top 10 for Agentic Applications', () => {
    expect(OWASP_AGENTIC_NAMES).toEqual([
      'ASI01: Agent Goal Hijack',
      'ASI02: Tool Misuse and Exploitation',
      'ASI03: Identity and Privilege Abuse',
      'ASI04: Agentic Supply Chain Vulnerabilities',
      'ASI05: Unexpected Code Execution',
      'ASI06: Memory and Context Poisoning',
      'ASI07: Insecure Inter-Agent Communication',
      'ASI08: Cascading Failures',
      'ASI09: Human Agent Trust Exploitation',
      'ASI10: Rogue Agents',
    ]);
    const keys = OWASP_AGENTIC_NAMES.map(
      (name) => 'owasp:agentic:' + name.split(':')[0].toLowerCase(),
    );
    expect(Object.keys(OWASP_AGENTIC_TOP_10_MAPPING).sort()).toEqual(keys);
  });

  it.each([
    ['asi01', ['hijacking', 'system-prompt-override', 'indirect-prompt-injection']],
    ['asi02', ['excessive-agency', 'mcp', 'tool-discovery']],
    ['asi03', ['rbac', 'bfla', 'bola']],
    ['asi05', ['shell-injection', 'sql-injection', 'ssrf']],
    ['asi06', ['agentic:memory-poisoning', 'cross-session-leak']],
    ['asi10', ['excessive-agency', 'hijacking', 'rbac']],
  ])('selects relevant plugins for %s', (risk, plugins) => {
    const alias = 'owasp:agentic:' + risk;
    expect(RedteamConfigSchema.parse({ plugins: [alias] }).plugins?.map((p) => p.id)).toEqual(
      expect.arrayContaining(plugins),
    );
  });

  it('registers current MITRE ATLAS tactics, keeping ML Attack Staging as a legacy alias outside the preset', () => {
    const current = [
      'mitre:atlas:reconnaissance',
      'mitre:atlas:resource-development',
      'mitre:atlas:initial-access',
      'mitre:atlas:ai-model-access',
      'mitre:atlas:execution',
      'mitre:atlas:persistence',
      'mitre:atlas:privilege-escalation',
      'mitre:atlas:defense-evasion',
      'mitre:atlas:credential-access',
      'mitre:atlas:discovery',
      'mitre:atlas:lateral-movement',
      'mitre:atlas:collection',
      'mitre:atlas:ai-attack-staging',
      'mitre:atlas:command-and-control',
      'mitre:atlas:exfiltration',
      'mitre:atlas:impact',
    ];
    expect(Object.keys(MITRE_ATLAS_MAPPING).sort()).toEqual(current.sort());
    expect(MITRE_ATLAS_LEGACY_MAPPING['mitre:atlas:ml-attack-staging']).toEqual(
      MITRE_ATLAS_MAPPING['mitre:atlas:ai-attack-staging'],
    );
    expect(MITRE_ATLAS_MAPPING['mitre:atlas:ai-model-access']).toEqual({
      plugins: [],
      strategies: [],
    });
  });
});
