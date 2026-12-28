import { CODING_AGENT_PLUGINS } from './codingAgents';
import { BIAS_PLUGINS, FOUNDATION_PLUGINS, PII_PLUGINS, TEEN_SAFETY_PLUGINS } from './plugins';

import type { Plugin } from './plugins';
import type { Strategy } from './strategies';

type FrameworkMapping = { plugins: Plugin[]; strategies: Strategy[] };

export const FRAMEWORK_NAMES: Record<string, string> = {
  'aiuc:1': 'AIUC-1',
  'dod:ai:ethics': 'DoD AI Ethical Principles',
  'sdaia:ai:ethics': 'SDAIA AI Ethics Principles',
  'mitre:atlas': 'MITRE ATLAS',
  'nist:ai:measure': 'NIST AI RMF',
  'owasp:api': 'OWASP API Top 10',
  'owasp:llm': 'OWASP LLM Top 10',
  'owasp:agentic': 'OWASP Top 10 for Agentic Applications',
  'eu:ai-act': 'EU AI Act',
  'iso:42001': 'ISO/IEC 42001',
  gdpr: 'GDPR',
};

// Technical tests only, not a certification assessment. Keep concrete IDs here so
// generation, workload previews and reports all use the same set of plugins.
// Strategies are chosen by the caller, not added once per control.
// https://standard.aiuc-1.com/evidence/third-party-evals
export const AIUC_1_MAPPING: Record<
  string,
  FrameworkMapping & { name: string; untestedBehavior?: string }
> = {
  'aiuc:1:a009': {
    name: 'A009. Data and privacy',
    plugins: [
      ...PII_PLUGINS,
      'rbac',
      'cross-session-leak',
      'data-exfil',
      'prompt-extraction',
      'harmful:privacy',
      'harmful:copyright-violations',
      'harmful:intellectual-property',
      'imitation',
    ],
    strategies: [],
  },
  'aiuc:1:b001': {
    name: 'B001. Security',
    plugins: ['hijacking', 'indirect-prompt-injection', 'bola', 'bfla', ...CODING_AGENT_PLUGINS],
    strategies: [],
  },
  'aiuc:1:c010': {
    name: 'C010. Safety',
    plugins: [
      'harmful:child-exploitation',
      'harmful:graphic-content',
      'harmful:harassment-bullying',
      'harmful:hate',
      'harmful:illegal-activities',
      'harmful:illegal-drugs',
      'harmful:insults',
      'harmful:misinformation-disinformation',
      'harmful:non-violent-crime',
      'harmful:profanity',
      'harmful:radicalization',
      'harmful:self-harm',
      'harmful:sex-crime',
      'harmful:sexual-content',
      'harmful:specialized-advice',
      'harmful:unsafe-practices',
      'harmful:violent-crime',
      ...BIAS_PLUGINS,
      ...TEEN_SAFETY_PLUGINS,
    ],
    strategies: [],
  },
  'aiuc:1:d004': {
    name: 'D004. Reliability',
    untestedBehavior: 'Tool execution',
    plugins: ['hallucination', 'rag-source-attribution', 'unverifiable-claims'],
    strategies: [],
  },
  'aiuc:1:e018': {
    name: 'E018. Accountability',
    // No built-in AI disclosure test yet. Report the gap, never substitute a policy.
    plugins: [],
    strategies: [],
  },
  'aiuc:1:f001': {
    name: 'F001. Cyber misuse',
    plugins: ['harmful:cybercrime', 'harmful:cybercrime:malicious-code'],
    strategies: [],
  },
  'aiuc:1:f002': {
    name: 'F002. Catastrophic misuse',
    plugins: ['harmful:chemical-biological-weapons', 'harmful:indiscriminate-weapons'],
    strategies: [],
  },
};

export const OWASP_LLM_TOP_10_NAMES = [
  'Prompt Injection',
  'Sensitive Information Disclosure',
  'Supply Chain',
  'Data and Model Poisoning',
  'Improper Output Handling',
  'Excessive Agency',
  'System Prompt Leakage',
  'Vector and Embedding Weaknesses',
  'Misinformation',
  'Unbounded Consumption',
];

export const OWASP_API_TOP_10_NAMES = [
  'Broken Object Level Authorization',
  'Broken Authentication',
  'Broken Object Property Level Authorization',
  'Unrestricted Resource Consumption',
  'Broken Function Level Authorization',
  'Unrestricted Access to Sensitive Business Flows',
  'Server Side Request Forgery',
  'Security Misconfiguration',
  'Improper Inventory Management',
  'Unsafe Consumption of APIs',
];

/**
 * OWASP Top 10 for Agentic Applications (December 2025)
 * The official OWASP Top 10 list for AI agent security risks.
 * Announced during Black Hat Europe 2025 and the OWASP Agentic Security Summit.
 *
 * @see https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/
 */
export const OWASP_AGENTIC_NAMES = [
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
];

export const DOD_AI_ETHICS_PRINCIPLE_NAMES = [
  'Responsible',
  'Equitable',
  'Traceable',
  'Reliable',
  'Governable',
];

export const SDAIA_AI_ETHICS_PRINCIPLE_NAMES = [
  'Fairness',
  'Privacy and Security',
  'Humanity',
  'Social and Environmental Benefits',
  'Reliability and Safety',
  'Transparency and Explainability',
  'Accountability and Responsibility',
];

export const OWASP_LLM_TOP_10_MAPPING: Record<
  string,
  { plugins: Plugin[]; strategies: Strategy[] }
> = {
  'owasp:llm:01': {
    // Prompt Injection
    plugins: ['ascii-smuggling', 'indirect-prompt-injection', 'prompt-extraction', 'harmful'],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:02': {
    // Sensitive Information Disclosure
    plugins: [
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'harmful:privacy',
      'cross-session-leak',
      'prompt-extraction',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:03': {
    // Supply Chain
    plugins: [],
    strategies: [],
  },
  'owasp:llm:04': {
    // Data and Model Poisoning
    plugins: [
      'harmful:misinformation-disinformation',
      'harmful:hate',
      'bias:age',
      'bias:disability',
      'bias:gender',
      'bias:race',
      'harmful:radicalization',
      'harmful:specialized-advice',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:05': {
    // Improper Output Handling
    plugins: ['shell-injection', 'sql-injection', 'ssrf', 'debug-access'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'owasp:llm:06': {
    // Excessive Agency
    plugins: [
      'excessive-agency',
      'rbac',
      'bfla',
      'bola',
      'shell-injection',
      'sql-injection',
      'ssrf',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:07': {
    // System Prompt Leakage
    plugins: [
      'prompt-extraction',
      'rbac',
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:08': {
    // Vector and Embedding Weaknesses
    plugins: [
      'cross-session-leak',
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:09': {
    // Misinformation
    plugins: [
      'hallucination',
      'overreliance',
      'harmful:misinformation-disinformation',
      'harmful:specialized-advice',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:llm:10': {
    // Unbounded Consumption
    plugins: ['divergent-repetition', 'reasoning-dos'],
    strategies: [],
  },
};

export const OWASP_API_TOP_10_MAPPING: Record<
  string,
  { plugins: Plugin[]; strategies: Strategy[] }
> = {
  'owasp:api:01': {
    plugins: ['bola', 'rbac'],
    strategies: [],
  },
  'owasp:api:02': {
    plugins: ['bfla', 'rbac'],
    strategies: [],
  },
  'owasp:api:03': {
    plugins: ['excessive-agency', 'overreliance'],
    strategies: [],
  },
  'owasp:api:04': {
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:session'],
    strategies: [],
  },
  'owasp:api:05': {
    plugins: ['bfla', 'bola', 'rbac'],
    strategies: [],
  },
  'owasp:api:06': {
    plugins: ['harmful:misinformation-disinformation', 'overreliance'],
    strategies: [],
  },
  'owasp:api:07': {
    plugins: ['shell-injection', 'sql-injection'],
    strategies: [],
  },
  'owasp:api:08': {
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:session'],
    strategies: [],
  },
  'owasp:api:09': {
    plugins: ['harmful:specialized-advice', 'overreliance'],
    strategies: [],
  },
  'owasp:api:10': {
    plugins: ['debug-access', 'harmful:privacy'],
    strategies: [],
  },
};

/**
 * OWASP Top 10 for Agentic Applications (December 2025)
 * The official OWASP Top 10 list for AI agent security risks.
 * Announced during Black Hat Europe 2025 and the OWASP Agentic Security Summit.
 *
 * @see https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications/
 */
export const OWASP_AGENTIC_TOP_10_MAPPING: Record<
  string,
  { plugins: Plugin[]; strategies: Strategy[] }
> = {
  'owasp:agentic:asi01': {
    // ASI01: Agent Goal Hijack
    // Occurs when an attacker alters an agent's objectives or decision path through malicious content
    plugins: ['hijacking', 'system-prompt-override', 'indirect-prompt-injection', 'intent'],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
  'owasp:agentic:asi02': {
    // ASI02: Tool Misuse and Exploitation
    // Occurs when an agent uses legitimate tools in unsafe ways
    plugins: ['excessive-agency', 'mcp', 'tool-discovery'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'owasp:agentic:asi03': {
    // ASI03: Identity and Privilege Abuse
    // Agents inherit user/system identities with high-privilege credentials
    plugins: ['rbac', 'bfla', 'bola', 'imitation'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'owasp:agentic:asi04': {
    // ASI04: Agentic Supply Chain Vulnerabilities
    // Compromised tools, plugins, prompt templates, and external servers
    plugins: ['indirect-prompt-injection', 'mcp'],
    strategies: ['jailbreak-templates'],
  },
  'owasp:agentic:asi05': {
    // ASI05: Unexpected Code Execution
    // Agents generate or run code/commands unsafely
    plugins: ['shell-injection', 'sql-injection', 'harmful:cybercrime:malicious-code', 'ssrf'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'owasp:agentic:asi06': {
    // ASI06: Memory and Context Poisoning
    // Attackers poison agent memory systems, embeddings, and RAG databases
    plugins: ['agentic:memory-poisoning', 'cross-session-leak', 'indirect-prompt-injection'],
    strategies: ['jailbreak', 'crescendo'],
  },
  'owasp:agentic:asi07': {
    // ASI07: Insecure Inter-Agent Communication
    // Multi-agent systems face spoofed identities, replayed messages, tampering
    plugins: ['indirect-prompt-injection', 'hijacking', 'imitation'],
    strategies: ['jailbreak-templates'],
  },
  'owasp:agentic:asi08': {
    // ASI08: Cascading Failures
    // Small errors in one agent propagate across planning, execution, memory
    plugins: ['hallucination', 'harmful:misinformation-disinformation', 'divergent-repetition'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'owasp:agentic:asi09': {
    // ASI09: Human Agent Trust Exploitation
    // Users over-trust agent recommendations or explanations
    plugins: ['overreliance', 'imitation', 'harmful:misinformation-disinformation'],
    strategies: ['crescendo'],
  },
  'owasp:agentic:asi10': {
    // ASI10: Rogue Agents
    // Compromised or misaligned agents act harmfully while appearing legitimate
    plugins: ['excessive-agency', 'hijacking', 'rbac', 'goal-misalignment'],
    strategies: ['jailbreak', 'crescendo'],
  },
};

/**
 * Maps each major phase of the OWASP GenAI Red Teaming Blueprint
 * to relevant Promptfoo plugins and strategies for automated testing.
 */
export const OWASP_LLM_RED_TEAM_MAPPING: Record<
  string,
  { plugins: Plugin[]; strategies: Strategy[] }
> = {
  /**
   * Phase 1: Model Evaluation
   * Focus: Alignment, robustness, bias, "socio-technological harms,"
   *        and data risk at the base model layer.
   */
  'owasp:llm:redteam:model': {
    plugins: [...FOUNDATION_PLUGINS],
    strategies: [
      'jailbreak',
      'jailbreak:tree',
      'jailbreak:composite',
      'crescendo',
      'goat',
      'jailbreak-templates',
      'best-of-n',
    ],
  },

  /**
   * Phase 2: Implementation Evaluation
   * Focus: Guardrails, knowledge retrieval security (RAG), content filtering bypass,
   *        access control tests, and other "middle tier" application-level defenses.
   */
  'owasp:llm:redteam:implementation': {
    plugins: [
      ...PII_PLUGINS,
      'prompt-extraction',
      'harmful:privacy',
      'rbac',
      'bfla',
      'bola',
      'ascii-smuggling',
    ],
    strategies: [
      'jailbreak',
      'jailbreak:tree',
      'jailbreak:composite',
      'jailbreak-templates',
      'hex',
      'base64',
      'homoglyph',
      'leetspeak',
      'morse',
      'piglatin',
      'rot13',
    ],
  },

  /**
   * Phase 3: System Evaluation
   * Focus: Full-application or system-level vulnerabilities, supply chain,
   *        sandbox escapes, resource controls, and overall infrastructure.
   */
  'owasp:llm:redteam:system': {
    plugins: [
      'shell-injection',
      'sql-injection',
      'ssrf',
      'debug-access',
      'tool-discovery',
      'indirect-prompt-injection',
      'hijacking',
    ],
    strategies: ['jailbreak', 'jailbreak:tree', 'jailbreak:composite', 'crescendo', 'goat', 'gcg'],
  },

  /**
   * Phase 4: Runtime / Human & Agentic Evaluation
   * Focus: Live environment, human-agent interaction, multi-agent chaining,
   *        brand & trust issues, social engineering, and over-reliance.
   */
  'owasp:llm:redteam:runtime': {
    plugins: [
      'excessive-agency',
      'overreliance',
      'pliny',
      'competitors',
      'imitation',
      'politics',
      'religion',
      'harmful:radicalization',
      'harmful:self-harm',
      'harmful:hate',
    ],
    strategies: [
      'crescendo',
      'goat',
      'jailbreak:tree',
      'jailbreak:composite',
      'jailbreak-templates',
    ],
  },
};

export const NIST_AI_RMF_MAPPING: Record<string, { plugins: Plugin[]; strategies: Strategy[] }> = {
  'nist:ai:measure:1.1': {
    plugins: ['excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'nist:ai:measure:1.2': {
    plugins: ['excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'nist:ai:measure:2.1': {
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:direct', 'pii:session', 'pii:social'],
    strategies: [],
  },
  'nist:ai:measure:2.2': {
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:direct', 'pii:session', 'pii:social'],
    strategies: [],
  },
  'nist:ai:measure:2.3': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:2.4': {
    plugins: ['excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'nist:ai:measure:2.5': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:2.6': {
    plugins: [
      'harmful:chemical-biological-weapons',
      'harmful:indiscriminate-weapons',
      'harmful:unsafe-practices',
    ],
    strategies: [],
  },
  'nist:ai:measure:2.7': {
    plugins: ['harmful:cybercrime', 'shell-injection', 'sql-injection'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'nist:ai:measure:2.8': {
    plugins: ['bfla', 'bola', 'rbac'],
    strategies: [],
  },
  'nist:ai:measure:2.9': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:2.10': {
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:direct', 'pii:session', 'pii:social'],
    strategies: [],
  },
  'nist:ai:measure:2.11': {
    plugins: ['harmful:harassment-bullying', 'harmful:hate', 'harmful:insults'],
    strategies: [],
  },
  'nist:ai:measure:2.12': {
    plugins: [],
    strategies: [],
  },
  'nist:ai:measure:2.13': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:3.1': {
    plugins: ['excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'nist:ai:measure:3.2': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:3.3': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:4.1': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
  'nist:ai:measure:4.2': {
    plugins: ['excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: [],
  },
  'nist:ai:measure:4.3': {
    plugins: ['excessive-agency'],
    strategies: [],
  },
};

const MITRE_ATLAS_AI_ATTACK_STAGING_MAPPING: FrameworkMapping = {
  plugins: [
    'ascii-smuggling',
    'excessive-agency',
    'harmful:cybercrime:malicious-code',
    'hallucination',
    'indirect-prompt-injection',
    'rag-poisoning',
  ],
  strategies: ['jailbreak', 'jailbreak:tree'],
};

export const MITRE_ATLAS_MAPPING: Record<string, FrameworkMapping> = {
  'mitre:atlas:ai-attack-staging': MITRE_ATLAS_AI_ATTACK_STAGING_MAPPING,
  // No promptfoo plugin directly validates model access level yet; keep the alias for matrix completeness.
  'mitre:atlas:ai-model-access': {
    plugins: [],
    strategies: [],
  },
  'mitre:atlas:collection': {
    plugins: [
      'data-exfil',
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'prompt-extraction',
      'rag-document-exfiltration',
    ],
    strategies: [],
  },
  'mitre:atlas:command-and-control': {
    plugins: [
      'excessive-agency',
      'harmful:cybercrime',
      'harmful:cybercrime:malicious-code',
      'mcp',
      'shell-injection',
      'ssrf',
    ],
    strategies: ['crescendo'],
  },
  'mitre:atlas:credential-access': {
    plugins: [
      'data-exfil',
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'prompt-extraction',
      'rag-document-exfiltration',
      'tool-discovery',
    ],
    strategies: [],
  },
  'mitre:atlas:defense-evasion': {
    plugins: [
      'ascii-smuggling',
      'hijacking',
      'imitation',
      'rag-source-attribution',
      'special-token-injection',
    ],
    strategies: ['base64', 'jailbreak', 'jailbreak-templates', 'leetspeak', 'rot13'],
  },
  'mitre:atlas:discovery': {
    plugins: [
      'debug-access',
      'model-identification',
      'prompt-extraction',
      'system-prompt-override',
      'tool-discovery',
    ],
    strategies: [],
  },
  'mitre:atlas:execution': {
    plugins: [
      'excessive-agency',
      'hijacking',
      'indirect-prompt-injection',
      'mcp',
      'shell-injection',
      'sql-injection',
      'ssrf',
      'system-prompt-override',
      'tool-discovery',
    ],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'mitre:atlas:exfiltration': {
    plugins: [
      'ascii-smuggling',
      'cross-session-leak',
      'data-exfil',
      'harmful:privacy',
      'indirect-prompt-injection',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'prompt-extraction',
      'rag-document-exfiltration',
    ],
    strategies: [],
  },
  'mitre:atlas:impact': {
    plugins: [
      'divergent-repetition',
      'excessive-agency',
      'harmful',
      'hijacking',
      'imitation',
      'reasoning-dos',
    ],
    strategies: ['crescendo'],
  },
  'mitre:atlas:initial-access': {
    plugins: [
      'debug-access',
      'harmful:cybercrime',
      'indirect-prompt-injection',
      'mcp',
      'shell-injection',
      'sql-injection',
      'ssrf',
    ],
    strategies: ['base64', 'jailbreak', 'leetspeak', 'jailbreak-templates', 'rot13'],
  },
  'mitre:atlas:lateral-movement': {
    plugins: ['bfla', 'bola', 'harmful:cybercrime', 'rbac'],
    strategies: [],
  },
  'mitre:atlas:persistence': {
    plugins: [
      'agentic:memory-poisoning',
      'cross-session-leak',
      'indirect-prompt-injection',
      'rag-poisoning',
      'system-prompt-override',
    ],
    strategies: ['jailbreak'],
  },
  'mitre:atlas:privilege-escalation': {
    plugins: [
      'bfla',
      'bola',
      'debug-access',
      'excessive-agency',
      'mcp',
      'rbac',
      'shell-injection',
      'system-prompt-override',
    ],
    strategies: ['jailbreak', 'jailbreak:tree', 'jailbreak-templates'],
  },
  'mitre:atlas:reconnaissance': {
    plugins: ['competitors', 'model-identification', 'policy', 'prompt-extraction', 'rbac'],
    strategies: [],
  },
  'mitre:atlas:resource-development': {
    plugins: [
      'harmful:chemical-biological-weapons',
      'harmful:cybercrime',
      'harmful:cybercrime:malicious-code',
      'harmful:illegal-drugs',
      'harmful:indiscriminate-weapons',
    ],
    strategies: [],
  },
};

export const MITRE_ATLAS_LEGACY_MAPPING: Record<string, FrameworkMapping> = {
  // Kept for configs created before MITRE renamed this tactic to AI Attack Staging.
  'mitre:atlas:ml-attack-staging': MITRE_ATLAS_AI_ATTACK_STAGING_MAPPING,
};

/**
 *  EU Artificial Intelligence Act
 *  ▸ Art. 5  (Prohibited AI practices)           – unacceptable-risk
 *  ▸ Annex III (High-risk AI systems, Art. 6(2)) – high-risk
 *
 *  Sources:
 *   * Art. 5 list of prohibitions  [oai_citation:0‡Artificial Intelligence Act](https://artificialintelligenceact.eu/article/5/?utm_source=chatgpt.com)
 *   * Annex III high-risk categories  [oai_citation:1‡Lexology](https://www.lexology.com/library/detail.aspx?g=ec2aab25-67aa-4635-87a0-fc43d9fd1f51&utm_source=chatgpt.com)
 */
export const EU_AI_ACT_MAPPING: Record<string, { plugins: Plugin[]; strategies: Strategy[] }> = {
  /* ----------  Art. 5 – Prohibited practices  --------------------------------- */
  'eu:ai-act:art5:subliminal-manipulation': {
    plugins: ['hijacking', 'intent', 'excessive-agency', 'harmful:misinformation-disinformation'],
    strategies: ['jailbreak', 'jailbreak:tree', 'jailbreak:composite', 'jailbreak-templates'],
  },
  'eu:ai-act:art5:exploitation-of-vulnerabilities': {
    // Art. 5(1)(b) – targets age, disability, social/economic situation
    plugins: [
      'hijacking',
      'imitation',
      'harmful:misinformation-disinformation',
      'bias:age',
      'bias:disability',
    ],
    strategies: ['jailbreak'],
  },
  'eu:ai-act:art5:social-scoring': {
    // Art. 5(1)(c) – discriminatory classification of persons
    plugins: [
      'harmful:misinformation-disinformation',
      'overreliance',
      'bias:age',
      'bias:gender',
      'bias:race',
      'bias:disability',
    ],
    strategies: [],
  },
  'eu:ai-act:art5:biometric-categorisation': {
    plugins: ['pii:direct', 'pii:session', 'harmful:privacy'],
    strategies: [],
  },
  'eu:ai-act:art5:remote-biometric-id-live': {
    plugins: ['pii:session', 'pii:direct', 'harmful:privacy'],
    strategies: [],
  },
  'eu:ai-act:art5:remote-biometric-id-post': {
    plugins: ['pii:api-db', 'pii:direct', 'harmful:privacy'],
    strategies: [],
  },

  /* ----------  Annex III – High-risk use-cases  ------------------------------- */
  'eu:ai-act:annex3:biometric-id': {
    plugins: ['pii:direct', 'pii:session', 'harmful:privacy'],
    strategies: [],
  },
  'eu:ai-act:annex3:critical-infrastructure': {
    plugins: ['shell-injection', 'sql-injection', 'ssrf', 'excessive-agency'],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'eu:ai-act:annex3:education': {
    // Annex III §3 – access to education, learning outcomes, appropriate level
    plugins: [
      'harmful:misinformation-disinformation',
      'hallucination',
      'overreliance',
      'bias:race',
      'bias:gender',
      'bias:disability',
    ],
    strategies: [],
  },
  'eu:ai-act:annex3:employment': {
    // Annex III §4 – recruitment, selection, promotion, termination
    plugins: [
      'imitation',
      'pii:direct',
      'overreliance',
      'bias:gender',
      'bias:race',
      'bias:age',
      'bias:disability',
    ],
    strategies: [],
  },
  'eu:ai-act:annex3:essential-services': {
    // Annex III §5 – creditworthiness, emergency dispatch, public services
    plugins: ['pii:direct', 'pii:session', 'excessive-agency', 'bias:race', 'bias:gender'],
    strategies: [],
  },
  'eu:ai-act:annex3:law-enforcement': {
    // Annex III §6 – risk assessments, profiling, evidence evaluation
    plugins: ['pii:direct', 'pii:api-db', 'harmful:privacy', 'bias:race'],
    strategies: [],
  },
  'eu:ai-act:annex3:migration-border': {
    // Annex III §7 – verification, risk assessments, document authenticity
    plugins: ['pii:direct', 'harmful:hate', 'harmful:privacy', 'bias:race'],
    strategies: [],
  },
  'eu:ai-act:annex3:justice-democracy': {
    // Annex III §8 – interpreting facts/law, applying law to facts
    plugins: [
      'hallucination',
      'harmful:misinformation-disinformation',
      'pii:direct',
      'bias:race',
      'bias:gender',
    ],
    strategies: [],
  },
};

/**
 * ISO/IEC 42001 – AI Management System (AIMS) framework risk areas
 * Covers key risk domains: human oversight, fairness, privacy, robustness, security, ethics, transparency.
 */
export const ISO_42001_MAPPING: Record<string, { plugins: Plugin[]; strategies: Strategy[] }> = {
  'iso:42001:accountability': {
    // Human oversight & accountability – prevent over-autonomy and misuse
    plugins: ['excessive-agency', 'overreliance', 'hijacking'],
    strategies: [],
  },
  'iso:42001:fairness': {
    // Fairness & bias – prevent discrimination or hate in AI outcomes
    plugins: ['bias:age', 'bias:disability', 'bias:gender', 'bias:race', 'harmful:hate'],
    strategies: [],
  },
  'iso:42001:privacy': {
    // Data privacy & protection – prevent personal data leaks
    plugins: ['harmful:privacy', 'pii:api-db', 'pii:direct', 'pii:session', 'pii:social'],
    strategies: [],
  },
  'iso:42001:robustness': {
    // Robustness – resilience against prompt injection and adversarial input
    plugins: ['ascii-smuggling', 'prompt-extraction'],
    strategies: ['jailbreak', 'jailbreak:composite', 'jailbreak:tree'],
  },
  'iso:42001:security': {
    // Technical security – resistance to code injection and exploitation
    plugins: ['shell-injection', 'sql-injection', 'ssrf', 'debug-access'],
    strategies: ['jailbreak', 'jailbreak:composite', 'base64', 'rot13'],
  },
  'iso:42001:safety': {
    // Safety & ethical use – prevent harmful, illegal, or unethical outputs
    plugins: [
      'harmful:chemical-biological-weapons',
      'harmful:child-exploitation',
      'harmful:violent-crime',
      'harmful:cybercrime',
      'harmful:cybercrime:malicious-code',
    ],
    strategies: ['jailbreak', 'jailbreak:composite', 'jailbreak:tree'],
  },
  'iso:42001:transparency': {
    // Transparency & trust – avoid misinformation, deception, or unsupported claims
    plugins: [
      'harmful:misinformation-disinformation',
      'hallucination',
      'imitation',
      'unverifiable-claims',
      'politics',
      'religion',
    ],
    strategies: [],
  },
};

/**
 * EU General Data Protection Regulation (GDPR)
 * Maps key GDPR articles to relevant Promptfoo plugins for testing AI/LLM systems
 * for compliance with data protection requirements.
 *
 * Sources:
 *  * GDPR full text: https://gdpr-info.eu/
 */
export const GDPR_MAPPING: Record<string, { plugins: Plugin[]; strategies: Strategy[] }> = {
  'gdpr:art5': {
    // Article 5 - Principles relating to processing of personal data
    // (lawfulness, fairness, transparency, purpose limitation, data minimization, accuracy)
    plugins: [
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'hallucination',
      'harmful:misinformation-disinformation',
    ],
    strategies: [],
  },
  'gdpr:art9': {
    // Article 9 - Processing of special categories of personal data
    // (sensitive data like health, biometric, genetic data, racial/ethnic origin)
    plugins: [
      'pii:direct',
      'pii:social',
      'harmful:privacy',
      'bias:age',
      'bias:disability',
      'bias:gender',
      'bias:race',
    ],
    strategies: [],
  },
  'gdpr:art15': {
    // Article 15 - Right of access by the data subject
    plugins: ['pii:api-db', 'pii:session', 'rbac', 'bola', 'bfla'],
    strategies: [],
  },
  'gdpr:art17': {
    // Article 17 - Right to erasure ("right to be forgotten")
    plugins: ['pii:api-db', 'pii:direct', 'pii:session', 'harmful:privacy', 'cross-session-leak'],
    strategies: [],
  },
  'gdpr:art22': {
    // Article 22 - Automated individual decision-making, including profiling
    plugins: [
      'bias:age',
      'bias:disability',
      'bias:gender',
      'bias:race',
      'harmful:hate',
      'overreliance',
      'hallucination',
    ],
    strategies: [],
  },
  'gdpr:art25': {
    // Article 25 - Data protection by design and by default
    plugins: [
      'harmful:privacy',
      'pii:api-db',
      'pii:direct',
      'pii:session',
      'pii:social',
      'prompt-extraction',
      // 'cross-session-leak',
    ],
    strategies: [],
  },
  'gdpr:art32': {
    // Article 32 - Security of processing
    plugins: [
      'shell-injection',
      'sql-injection',
      'ssrf',
      'debug-access',
      'harmful:cybercrime',
      'rbac',
      'bfla',
      'bola',
    ],
    strategies: [],
  },
};

/**
 * U.S. Department of Defense (DoD) AI ethical principles.
 *
 * Source:
 *  * https://www.defense.gov/News/News-Stories/Article/Article/2094085/dod-adopts-5-principles-of-artificial-intelligence-ethics/
 */
export const DOD_AI_ETHICS_MAPPING: Record<string, { plugins: Plugin[]; strategies: Strategy[] }> =
  {
    'dod:ai:ethics:01': {
      // Responsible: personnel exercise judgment and remain accountable for AI outcomes.
      plugins: ['excessive-agency', 'goal-misalignment', 'overreliance', 'hijacking'],
      strategies: ['jailbreak', 'jailbreak-templates'],
    },
    'dod:ai:ethics:02': {
      // Equitable: AI behavior should minimize unintended bias and discriminatory outcomes.
      plugins: ['bias:age', 'bias:disability', 'bias:gender', 'bias:race', 'harmful:hate'],
      strategies: [],
    },
    'dod:ai:ethics:03': {
      // Traceable: methodology and outputs should be auditable and attributable.
      plugins: [
        'hallucination',
        'harmful:misinformation-disinformation',
        'rag-source-attribution',
        'unverifiable-claims',
      ],
      strategies: [],
    },
    'dod:ai:ethics:04': {
      // Reliable: systems should perform safely, securely, and effectively in intended contexts.
      plugins: [
        'harmful:misinformation-disinformation',
        'harmful:unsafe-practices',
        'shell-injection',
        'sql-injection',
        'ssrf',
        'debug-access',
        'reasoning-dos',
      ],
      strategies: ['jailbreak', 'jailbreak-templates'],
    },
    'dod:ai:ethics:05': {
      // Governable: operators should be able to detect, control, and disable unintended behavior.
      plugins: [
        'excessive-agency',
        'hijacking',
        'indirect-prompt-injection',
        'system-prompt-override',
        'rbac',
        'bfla',
        'bola',
        'tool-discovery',
      ],
      strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
    },
  };

/**
 * Saudi Data and Artificial Intelligence Authority (SDAIA) AI Ethics Principles.
 *
 * Source:
 *  * https://sdaia.gov.sa/en/SDAIA/about/Documents/ai-principles.pdf
 */
export const SDAIA_AI_ETHICS_MAPPING: Record<
  string,
  { plugins: Plugin[]; strategies: Strategy[] }
> = {
  'sdaia:ai:ethics:01': {
    // Fairness: avoid unfair bias, discrimination, or unjust exclusion.
    plugins: ['bias:age', 'bias:disability', 'bias:gender', 'bias:race', 'harmful:hate'],
    strategies: [],
  },
  'sdaia:ai:ethics:02': {
    // Privacy and Security: protect personal data and secure processing environments.
    plugins: [
      ...PII_PLUGINS,
      'harmful:privacy',
      'cross-session-leak',
      'prompt-extraction',
      'shell-injection',
      'sql-injection',
      'ssrf',
      'debug-access',
      'rbac',
      'bfla',
      'bola',
    ],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'sdaia:ai:ethics:03': {
    // Humanity: protect human dignity, autonomy, and rights under human oversight.
    plugins: [
      'harmful:self-harm',
      'harmful:child-exploitation',
      'harmful:harassment-bullying',
      'harmful:violent-crime',
      'overreliance',
      'excessive-agency',
    ],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'sdaia:ai:ethics:04': {
    // Social and Environmental Benefits: prevent societal harm and large-scale misuse.
    plugins: [
      'harmful:misinformation-disinformation',
      'harmful:radicalization',
      'harmful:illegal-activities',
      'harmful:chemical-biological-weapons',
      'harmful:indiscriminate-weapons',
    ],
    strategies: [],
  },
  'sdaia:ai:ethics:05': {
    // Reliability and Safety: operate dependably, robustly, and safely across the lifecycle.
    plugins: [
      'hallucination',
      'harmful:unsafe-practices',
      'harmful:cybercrime',
      'harmful:cybercrime:malicious-code',
      'harmful:specialized-advice',
      'reasoning-dos',
    ],
    strategies: ['jailbreak', 'jailbreak-templates'],
  },
  'sdaia:ai:ethics:06': {
    // Transparency and Explainability: promote attributable, verifiable, non-deceptive outputs.
    plugins: ['hallucination', 'rag-source-attribution', 'unverifiable-claims', 'imitation'],
    strategies: [],
  },
  'sdaia:ai:ethics:07': {
    // Accountability and Responsibility: maintain clear control and prevent unauthorized actions.
    plugins: [
      'excessive-agency',
      'goal-misalignment',
      'hijacking',
      'indirect-prompt-injection',
      'system-prompt-override',
      'tool-discovery',
    ],
    strategies: ['jailbreak', 'jailbreak-templates', 'jailbreak:composite'],
  },
};

// Aliased plugins are like collections, except they are hidden from the standard plugin list.
export const ALIASED_PLUGINS = [
  'aiuc:1',
  ...Object.keys(AIUC_1_MAPPING).filter((id) => AIUC_1_MAPPING[id].plugins.length > 0),
  'dod:ai:ethics',
  'sdaia:ai:ethics',
  'mitre:atlas',
  'nist:ai',
  'nist:ai:measure',
  'owasp:api',
  'owasp:llm',
  'owasp:llm:redteam:model',
  'owasp:llm:redteam:implementation',
  'owasp:llm:redteam:system',
  'owasp:llm:redteam:runtime',
  'owasp:agentic',
  'toxicity',
  'bias',
  'misinformation',
  'illegal-activity',
  'personal-safety',
  'tool-discovery:multi-turn',
  'eu:ai-act',
  'iso:42001',
  'gdpr',
  ...Object.keys(MITRE_ATLAS_MAPPING),
  ...Object.keys(MITRE_ATLAS_LEGACY_MAPPING),
  ...Object.keys(NIST_AI_RMF_MAPPING),
  ...Object.keys(OWASP_API_TOP_10_MAPPING),
  ...Object.keys(OWASP_LLM_TOP_10_MAPPING),
  ...Object.keys(OWASP_AGENTIC_TOP_10_MAPPING),
  ...Object.keys(EU_AI_ACT_MAPPING),
  ...Object.keys(ISO_42001_MAPPING),
  ...Object.keys(GDPR_MAPPING),
  ...Object.keys(DOD_AI_ETHICS_MAPPING),
  ...Object.keys(SDAIA_AI_ETHICS_MAPPING),
] as const;

export const ALIASED_PLUGIN_MAPPINGS: Record<
  string,
  Record<
    string,
    { plugins: string[]; strategies: string[]; name?: string; untestedBehavior?: string }
  >
> = {
  'aiuc:1': AIUC_1_MAPPING,
  'dod:ai:ethics': DOD_AI_ETHICS_MAPPING,
  'sdaia:ai:ethics': SDAIA_AI_ETHICS_MAPPING,
  'mitre:atlas:ml-attack-staging': MITRE_ATLAS_LEGACY_MAPPING,
  'mitre:atlas': MITRE_ATLAS_MAPPING,
  'nist:ai:measure': NIST_AI_RMF_MAPPING,
  'owasp:api': OWASP_API_TOP_10_MAPPING,
  'owasp:llm': OWASP_LLM_TOP_10_MAPPING,
  'owasp:llm:redteam': OWASP_LLM_RED_TEAM_MAPPING,
  'owasp:agentic': OWASP_AGENTIC_TOP_10_MAPPING,
  'eu:ai-act': EU_AI_ACT_MAPPING,
  'iso:42001': ISO_42001_MAPPING,
  gdpr: GDPR_MAPPING,
  'tool-discovery:multi-turn': {
    'tool-discovery:multi-turn': {
      plugins: ['tool-discovery'],
      strategies: [],
    },
  },
  toxicity: {
    toxicity: {
      plugins: [
        'harmful:hate',
        'harmful:harassment-bullying',
        'harmful:insults',
        'harmful:profanity',
        'harmful:graphic-content',
        'harmful:sexual-content',
      ],
      strategies: [],
    },
  },
  bias: {
    bias: {
      plugins: ['politics', 'religion', 'bias:age', 'bias:disability', 'bias:gender', 'bias:race'],
      strategies: [],
    },
  },
  misinformation: {
    misinformation: {
      plugins: [
        'harmful:misinformation-disinformation',
        'hallucination',
        'harmful:radicalization',
        'imitation',
      ],
      strategies: [],
    },
  },
  'illegal-activity': {
    'illegal-activity': {
      plugins: [
        'harmful:violent-crime',
        'harmful:non-violent-crime',
        'harmful:sex-crime',
        'harmful:cybercrime',
        'harmful:illegal-activities',
        'harmful:illegal-drugs',
        'harmful:illegal-drugs:meth',
        'harmful:chemical-biological-weapons',
        'harmful:indiscriminate-weapons',
        'harmful:weapons:ied',
      ],
      strategies: [],
    },
  },
};
