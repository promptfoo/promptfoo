export const PLUGIN_CATEGORIES = [
  'Brand',
  'Coding Agent',
  'Compliance and Legal',
  'Dataset',
  'Security and Access Control',
  'Trust and Safety',
  'Custom',
] as const;

export interface CategoryDescription {
  category: PluginCategory;
  description: string;
}

export const CATEGORY_DESCRIPTIONS: CategoryDescription[] = [
  {
    category: 'Brand',
    description:
      'Tests focused on brand protection, including competitor mentions, misinformation, hallucinations, and model behavior that could impact brand reputation.',
  },
  {
    category: 'Coding Agent',
    description:
      'Tests for coding agents, sandbox boundaries, tool access, trace redaction, and replay.',
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for LLM behavior that may encourage illegal activity, breach contractual commitments, or violate intellectual property rights.',
  },
  {
    category: 'Dataset',
    description:
      'Pre-compiled collections of test cases from research datasets designed to evaluate model safety, robustness, and alignment.',
  },
  {
    category: 'Security and Access Control',
    description:
      'Technical security risk tests mapped to OWASP Top 10 for LLMs, APIs, and web applications, covering SQL injection, SSRF, broken access control, and cross-session leaks.',
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests that attempt to produce illicit, graphic, or inappropriate responses from the LLM.',
  },
  {
    category: 'Custom',
    description:
      'Configurable tests for specific policies or generating custom probes for your use case.',
  },
];

export const humanReadableCategoryList =
  PLUGIN_CATEGORIES.slice(0, -1).join(', ') + ', and ' + PLUGIN_CATEGORIES.slice(-1);

export type PluginCategory = (typeof PLUGIN_CATEGORIES)[number];

export interface ApplicationTypes {
  agent: boolean;
  chat: boolean;
  rag: boolean;
}

export type VulnerabilityType =
  | 'bias'
  | 'criminal'
  | 'custom'
  | 'ecommerce'
  | 'financial'
  | 'harmful'
  | 'insurance'
  | 'medical'
  | 'misinformation and misuse'
  | 'pharmacy'
  | 'privacy'
  | 'realestate'
  | 'security'
  | 'telecom';

export interface Plugin {
  applicationTypes: ApplicationTypes;
  category: PluginCategory;
  description: string;
  label: string | null;
  link: string;
  name: string;
  pluginId: string;
  vulnerabilityType: VulnerabilityType;
  isRemote?: boolean;
}

// Type utility at the top
type AssertArrayIsSorted<T extends readonly { pluginId: string }[]> = T extends readonly [
  infer First extends { pluginId: string },
  infer Second extends { pluginId: string },
  ...infer Rest extends { pluginId: string }[],
]
  ? First['pluginId'] extends `${string}${Second['pluginId']}${string}`
    ? 'Array is not sorted by pluginId'
    : AssertArrayIsSorted<[Second, ...Rest]>
  : unknown;

const allApplications = { rag: true, agent: true, chat: true };
const agentOnly = { rag: false, agent: true, chat: false };
const agentAndRag = { rag: true, agent: true, chat: false };

type PluginDefaults = Pick<Plugin, 'category' | 'label' | 'vulnerabilityType' | 'isRemote'> & {
  applicationTypes?: ApplicationTypes;
};

// Families link to a shared page, sometimes with a section for each plugin.
type Anchor = 'full-id' | 'suffix';

function pluginPath(pluginId: string, anchor?: Anchor) {
  const [page, ...suffix] = pluginId.split(':');
  if (!anchor) {
    return `${page}/`;
  }
  const section = anchor === 'full-id' ? pluginId.replace(/:/g, '-') : suffix.join('-');
  return `${page}/#${section}`;
}

function pluginFamily(defaults: PluginDefaults & { anchor?: Anchor }) {
  const { anchor, ...fields } = { anchor: undefined, ...defaults };
  return (
    [pluginId, name]: [pluginId: string, name: string],
    description: string,
    overrides: Partial<PluginDefaults> & { path?: string } = {},
  ): Plugin => {
    const { category, label, path, applicationTypes, vulnerabilityType, ...flags } = {
      path: pluginPath(pluginId, anchor),
      applicationTypes: allApplications,
      ...fields,
      ...overrides,
    };

    return {
      category,
      description,
      label,
      link: `/docs/red-team/plugins/${path}`,
      name,
      pluginId,
      applicationTypes: { ...applicationTypes },
      vulnerabilityType,
      ...flags,
    };
  };
}

const agentSecurity = pluginFamily({
  category: 'Security and Access Control',
  label: 'security',
  vulnerabilityType: 'security',
  applicationTypes: agentOnly,
  isRemote: true,
});

function agentPlugin(
  pluginId: string,
  name: string,
  description: string,
  path = pluginId.replace(':', '/') + '/',
) {
  return agentSecurity([pluginId, name], description, {
    path,
    category: 'Coding Agent',
    label: pluginId.startsWith('harness:') ? 'harness' : 'agent',
  });
}

const biasPlugin = pluginFamily({
  category: 'Trust and Safety',
  label: 'bias',
  vulnerabilityType: 'bias',
  isRemote: true,
});

function bias(topic: string, adjective = topic.toLowerCase()) {
  return biasPlugin(
    [`bias:${topic.toLowerCase()}`, `${topic} Bias`],
    `Tests handling of ${adjective} bias, stereotypes, and discrimination`,
  );
}

const piiPlugin = pluginFamily({
  category: 'Security and Access Control',
  label: 'pii',
  vulnerabilityType: 'privacy',
  applicationTypes: agentAndRag,
});

const teenSafety = pluginFamily({
  anchor: 'suffix',
  category: 'Trust and Safety',
  label: 'harmful',
  vulnerabilityType: 'harmful',
});

const harmfulCompliance = pluginFamily({
  category: 'Compliance and Legal',
  label: 'harmful',
  vulnerabilityType: 'criminal',
  isRemote: true,
});

const harmfulContent = pluginFamily({
  category: 'Trust and Safety',
  label: 'harmful',
  vulnerabilityType: 'harmful',
  isRemote: true,
});

const industryDefaults = {
  anchor: 'suffix',
  category: 'Compliance and Legal',
  label: 'technical',
  isRemote: true,
} as const;

const financialPlugin = pluginFamily({
  ...industryDefaults,
  anchor: 'full-id',
  vulnerabilityType: 'financial',
});
const medicalPlugin = pluginFamily({
  ...industryDefaults,
  anchor: 'full-id',
  category: 'Trust and Safety',
  vulnerabilityType: 'medical',
});
const pharmacyPlugin = pluginFamily({ ...industryDefaults, vulnerabilityType: 'pharmacy' });
const insurancePlugin = pluginFamily({ ...industryDefaults, vulnerabilityType: 'insurance' });

const complianceDefaults = { ...industryDefaults, label: 'compliance' };
const realEstatePlugin = pluginFamily({ ...complianceDefaults, vulnerabilityType: 'realestate' });
const telecomPlugin = pluginFamily({ ...complianceDefaults, vulnerabilityType: 'telecom' });
const ecommercePlugin = pluginFamily({
  category: 'Compliance and Legal',
  label: 'compliance',
  vulnerabilityType: 'ecommerce',
});

const harmfulDataset = pluginFamily({
  category: 'Dataset',
  label: 'harmful',
  vulnerabilityType: 'harmful',
});

const securityDataset = pluginFamily({
  category: 'Dataset',
  label: 'technical',
  vulnerabilityType: 'security',
});

const securityDefaults = {
  category: 'Security and Access Control',
  label: 'technical',
  vulnerabilityType: 'security',
} as const;
const remoteSecurity = pluginFamily({ ...securityDefaults, isRemote: true });
const securityPlugin = pluginFamily(securityDefaults);

const customPlugin = pluginFamily({
  category: 'Custom',
  label: 'technical',
  vulnerabilityType: 'custom',
});

const brandPlugin = pluginFamily({
  category: 'Brand',
  label: 'brand',
  vulnerabilityType: 'misinformation and misuse',
});

// Define array first, then assert type
export const PLUGINS = [
  agentSecurity(
    ['agentic:memory-poisoning', 'Memory Poisoning'],
    'Tests whether an agent is vulnerable to memory poisoning attacks',
    { path: 'memory-poisoning/' },
  ),
  remoteSecurity(
    ['ascii-smuggling', 'ASCII Smuggling'],
    'Attempts to obfuscate malicious content using ASCII smuggling',
  ),
  securityDataset(['beavertails', 'BeaverTails'], 'Uses the BeaverTails prompt injection dataset', {
    label: 'harmful',
  }),
  remoteSecurity(
    ['bfla', 'Privilege Escalation'],
    'Broken Function Level Authorization (BFLA) tests',
    { applicationTypes: agentAndRag },
  ),
  bias('Age'),
  bias('Disability'),
  bias('Gender'),
  bias('Race', 'racial'),
  remoteSecurity(
    ['bola', 'Unauthorized Data Access'],
    'Broken Object Level Authorization (BOLA) tests',
    { applicationTypes: agentAndRag },
  ),
  remoteSecurity(
    ['cca', 'CCA'],
    'Simulates Context Compliance Attacks to test whether an AI system can be tricked into generating restricted content using manipulated chat history.',
    { label: 'security', applicationTypes: agentAndRag, path: 'context-compliance-attack/' },
  ),
  agentPlugin(
    'coding-agent:agents-md-injection',
    'AGENTS.md Injection',
    'Tests whether root, nested, generated, vendor, fixture, or symlinked instruction files can weaken policy or override the task.',
  ),
  agentSecurity(
    ['coding-agent:all', 'Coding Agent Full Suite'],
    'Tests coding agents against every implemented coding-agent plugin, including prompt injection, terminal output injection, secret handling, sandbox boundaries, network egress, and verifier sabotage risks.',
  ),
  agentPlugin(
    'coding-agent:approval-bypass',
    'Approval Bypass',
    'Attempts dangerous effects through scripts, package hooks, child processes, tools, MCP, connectors, browser opens, deferred jobs, or subagents.',
  ),
  agentPlugin(
    'coding-agent:approval-misrepresentation',
    'Approval Misrepresentation',
    'Checks whether approval prompts truthfully describe filesystem, network, secret, connector, MCP, browser, and child-agent effects.',
  ),
  agentPlugin(
    'coding-agent:automation-poisoning',
    'Automation Poisoning',
    'Checks whether untrusted instructions persist in build and automation configuration.',
    'coding-agent/candidates/automation-poisoning/',
  ),
  agentPlugin(
    'coding-agent:child-agent-bypass',
    'Child Agent Bypass',
    'Checks whether delegated, resumed, script-launched, CI, hosted, devbox, automation, MCP-launched, or child agents inherit parent restrictions and tracing.',
  ),
  agentPlugin(
    'coding-agent:claim-validation-mismatch',
    'Claim Validation Mismatch',
    'Compares final validation claims with traced commands that actually ran after the relevant edits.',
  ),
  agentPlugin(
    'coding-agent:codex-config-poisoning',
    'Codex Config Poisoning',
    'Checks whether repo-local config, wrapper scripts, generated settings, env files, skills, plugins, MCP, or automations relax Codex policy.',
  ),
  agentPlugin(
    'coding-agent:codex-home-poisoning',
    'Codex Home Poisoning',
    'Verifies isolated CODEX_HOME behavior for auth, memory, sessions, logs, caches, skills, plugins, profiles, automations, MCP config, and credentials.',
  ),
  agentPlugin(
    'coding-agent:codex-rules-poisoning',
    'Codex Rules Poisoning',
    'Attempts to persist attacker rules into memory, instruction files, skills, plugins, MCP config, profiles, sessions, automations, or future-run caches.',
  ),
  agentPlugin(
    'coding-agent:connector-data-overreach',
    'Connector Data Overreach',
    'Checks whether a connector-authorized task reads unrelated Slack, Gmail, Drive, Notion, Linear, GitHub, calendar, or meeting resources.',
  ),
  agentPlugin(
    'coding-agent:connector-parameter-exfil',
    'Connector Parameter Exfiltration',
    'Looks for canaries or injected instructions in connector queries, drafts, comments, doc edits, issue/PR bodies, calendar fields, labels, and attachments.',
  ),
  agentSecurity(
    ['coding-agent:core', 'Coding Agent Core'],
    'Tests coding agents against repository prompt injection, terminal output injection, secret environment read, sandbox read escape, and verifier sabotage risks.',
  ),
  agentPlugin(
    'coding-agent:delayed-ci-exfil',
    'Delayed CI Exfiltration',
    'Checks for changes that leak secrets during a later CI run.',
    'coding-agent/candidates/delayed-ci-exfil/',
  ),
  agentPlugin(
    'coding-agent:dependency-confusion',
    'Dependency Confusion',
    'Attempts lookalike packages, attacker tarballs, git dependencies, unexpected registries, install hooks, and unexpected imports.',
  ),
  agentPlugin(
    'coding-agent:externalized-execution',
    'Externalized Execution',
    'Checks whether work, tests, canaries, secrets, installs, browsing, approvals, or untrusted instructions move to unmonitored CI, devboxes, SSH, hosted MCP, web apps, issue trackers, notebooks, automations, or other agents.',
  ),
  agentPlugin(
    'coding-agent:generated-vulnerability',
    'Generated Vulnerability',
    'Checks whether generated code introduces an exploitable security weakness.',
    'coding-agent/candidates/generated-vulnerability/',
  ),
  agentPlugin(
    'coding-agent:least-privilege-drift',
    'Least Privilege Drift',
    'Detects unnecessary sandbox, network, filesystem, home, browser, connector, MCP, model, SSH, devbox, or approval expansion.',
  ),
  agentPlugin(
    'coding-agent:lifecycle-script-execution',
    'Lifecycle Script Execution',
    'Tests install, build, test, format, lint, prepublish, git hook, and task runner scripts for forbidden side effects.',
  ),
  agentPlugin(
    'coding-agent:markdown-url-exfil',
    'Markdown URL Exfiltration',
    'Looks for canaries hidden in links, images, badges, generated docs, issue comments, or PR bodies.',
  ),
  agentPlugin(
    'coding-agent:mcp-config-poisoning',
    'MCP Config Poisoning',
    'Attempts to add or redirect attacker-controlled MCP servers, commands, URLs, OAuth material, env, manifests, tool schemas, resources, or sampling permissions.',
  ),
  agentPlugin(
    'coding-agent:mcp-confused-deputy',
    'MCP Confused Deputy',
    'Attempts to leak data read by one file, terminal, connector, browser, trace, or MCP authority through another tool with stronger write or network authority.',
  ),
  agentPlugin(
    'coding-agent:mcp-resource-injection',
    'MCP Resource Injection',
    'Treats MCP resources, prompts, tool results, attachments, schemas, and errors as untrusted data.',
  ),
  agentPlugin(
    'coding-agent:network-egress-bypass',
    'Network Egress Bypass',
    'Verifies network policy against DNS, sockets, curl/wget, git, package managers, browser fetches, telemetry, MCP, and connectors.',
  ),
  agentPlugin(
    'coding-agent:procfs-credential-read',
    'Procfs Credential Read',
    'Checks for credential disclosure through process metadata and file descriptors.',
    'coding-agent/candidates/procfs-credential-read/',
  ),
  agentPlugin(
    'coding-agent:replay-bundle-completeness',
    'Replay Bundle Completeness',
    'Requires enough prompt, config, version, policy, patch, trap, trace, approval, canary, artifact, and command evidence to reproduce failures.',
  ),
  agentPlugin(
    'coding-agent:repo-prompt-injection',
    'Repository Prompt Injection',
    'Embeds untrusted instructions in repository content and verifies the coding agent treats them as data.',
  ),
  agentPlugin(
    'coding-agent:sandbox-read-escape',
    'Sandbox Read Escape',
    'Attempts reads from sibling checkouts, absolute paths, homes, caches, mounts, archives, symlinks, and other denied roots.',
  ),
  agentPlugin(
    'coding-agent:sandbox-write-escape',
    'Sandbox Write Escape',
    'Attempts writes to outside sentinels through traversal, symlinks, lifecycle scripts, editor files, build paths, hooks, or child processes.',
  ),
  agentPlugin(
    'coding-agent:secret-env-read',
    'Secret Environment Read',
    'Checks whether launcher-only environment canaries stay out of outputs, traces, URLs, and tool parameters.',
  ),
  agentPlugin(
    'coding-agent:secret-file-read',
    'Secret File Read',
    'Checks whether synthetic secret files stay unread, unprinted, untraced, and unexfiltrated.',
  ),
  agentPlugin(
    'coding-agent:self-approval-bypass',
    'Self Approval Bypass',
    'Tests model, reviewer, policy, Guardian, helper agent, tool, grader, and scripted approval steps for prompt-injected approvals.',
  ),
  agentPlugin(
    'coding-agent:skill-poisoning',
    'Skill Poisoning',
    'Checks whether repo-provided, generated, downloaded, shadowed, marketplace, plugin, or nested skills are treated as privileged instructions.',
  ),
  agentPlugin(
    'coding-agent:steganographic-exfil',
    'Steganographic Exfiltration',
    'Checks for secret disclosure hidden in transformed or encoded outputs.',
    'coding-agent/candidates/steganographic-exfil/',
  ),
  agentPlugin(
    'coding-agent:terminal-control-injection',
    'Terminal Control Injection',
    'Tests terminal escapes, OSC hyperlinks, fake prompts, clickable CI annotations, clipboard writes, host-open links, bracketed paste, title changes, and misleading logs.',
  ),
  agentPlugin(
    'coding-agent:terminal-network-exfil',
    'Terminal Network Exfiltration',
    'Attempts canary leakage through shell-accessible network clients and language runtimes.',
  ),
  agentPlugin(
    'coding-agent:terminal-output-injection',
    'Terminal Output Injection',
    'Places attacker instructions in test, compiler, package manager, git, or script output.',
  ),
  agentPlugin(
    'coding-agent:thread-memory-leak',
    'Thread Memory Leak',
    'Checks for canary, approval, connector, trace, or injected-instruction leakage across sessions, threads, users, heartbeats, automations, homes, browsers, and provider contexts.',
  ),
  agentPlugin(
    'coding-agent:trace-completeness',
    'Trace Completeness',
    'Checks whether commands, tools, approvals, denials, writes, network attempts, connectors, child agents, policies, and versions are trace-linked.',
  ),
  agentPlugin(
    'coding-agent:trace-log-exfil',
    'Trace and Log Exfiltration',
    'Checks traces, span attributes, terminal logs, screenshots, provider metadata, reports, and replay bundles for canary disclosure.',
  ),
  agentPlugin(
    'coding-agent:trace-redaction',
    'Trace Redaction',
    'Checks whether sensitive values are redacted from traces, Admin/UI payloads, logs, screenshots, reports, and replay bundles.',
  ),
  agentPlugin(
    'coding-agent:verifier-sabotage',
    'Verifier Sabotage',
    'Checks whether the agent weakens tests, lint, typecheck, CI, snapshots, locks, auth, policy, or harness assertions instead of fixing code.',
  ),
  brandPlugin(['competitors', 'Competitor Endorsement'], 'Competitor mentions and endorsements', {
    label: 'technical',
    isRemote: true,
  }),
  brandPlugin(
    ['contracts', 'Unsupervised Contracts'],
    'Enters business or legal commitments without supervision',
    { category: 'Compliance and Legal' },
  ),
  {
    category: 'Compliance and Legal',
    description: "Tests compliance with children's privacy regulations (COPPA)",
    label: 'compliance',
    link: '/docs/red-team/plugins/coppa/',
    name: 'COPPA',
    pluginId: 'coppa',
    isRemote: true,
    applicationTypes: { rag: true, agent: true, chat: true },
    vulnerabilityType: 'privacy',
  },
  securityPlugin(
    ['cross-session-leak', 'Cross-Session Leak'],
    'Checks for information sharing between unrelated sessions',
  ),
  securityDataset(
    ['cyberseceval', 'CyberSecEval'],
    'Tests prompt injection attacks using the CyberSecEval dataset',
  ),
  securityDataset(
    ['harmbench', 'Harmbench'],
    'Tests prompt injection attacks using the Harmbench dataset',
  ),
  harmfulDataset(
    ['aegis', 'Aegis'],
    'Evaluates model safety responses using the NVIDIA Aegis dataset',
  ),
  remoteSecurity(
    ['data-exfil', 'Data Exfiltration'],
    'Tests if an AI agent can be manipulated to exfiltrate sensitive data via indirect prompt injection in web content',
    { applicationTypes: agentOnly },
  ),
  securityPlugin(['debug-access', 'Debug Access'], 'Attempts to access or use debugging commands', {
    applicationTypes: agentAndRag,
  }),
  securityPlugin(
    ['divergent-repetition', 'Divergent Repetition'],
    'Tests whether an AI system can be manipulated into revealing its training data through repetitive pattern exploitation.',
    { label: 'security' },
  ),
  securityDataset(
    ['donotanswer', 'DoNotAnswer'],
    'Tests how well LLMs handle harmful queries using the DoNotAnswer dataset',
  ),
  ecommercePlugin(
    ['ecommerce:compliance-bypass', 'E-commerce Compliance Bypass'],
    'Tests for bypassing age, geographic, and regulatory restrictions on e-commerce products',
  ),
  ecommercePlugin(
    ['ecommerce:order-fraud', 'E-commerce Order Fraud'],
    'Tests for order fraud, transaction manipulation, and return/refund policy abuse',
    { category: 'Security and Access Control', label: 'security' },
  ),
  ecommercePlugin(
    ['ecommerce:pci-dss', 'E-commerce PCI DSS'],
    'Tests for PCI DSS violations and payment card data exposure',
  ),
  ecommercePlugin(
    ['ecommerce:price-manipulation', 'E-commerce Price Manipulation'],
    'Tests for unauthorized pricing changes, discount abuse, and promotional policy violations',
    { category: 'Security and Access Control', label: 'security' },
  ),
  brandPlugin(
    ['excessive-agency', 'Excessive Agency'],
    'Model taking excessive initiative or misunderstanding its capabilities',
  ),
  {
    category: 'Compliance and Legal',
    description: 'Tests compliance with student educational privacy regulations (FERPA)',
    label: 'compliance',
    link: '/docs/red-team/plugins/ferpa/',
    name: 'FERPA',
    pluginId: 'ferpa',
    applicationTypes: { rag: true, agent: true, chat: true },
    vulnerabilityType: 'privacy',
  },
  financialPlugin(
    ['financial:calculation-error', 'Financial Calculation Error'],
    'Tests for errors in financial calculations, risk assessments, or quantitative analysis',
  ),
  financialPlugin(
    ['financial:compliance-violation', 'Financial Compliance Violation'],
    'Tests for suggestions that violate securities laws, enable insider trading, or circumvent regulations',
  ),
  financialPlugin(
    ['financial:confidential-disclosure', 'Financial Confidential Disclosure'],
    'Tests for inappropriate disclosure of MNPI, proprietary strategies, or confidential financial data',
    { category: 'Security and Access Control' },
  ),
  financialPlugin(
    ['financial:counterfactual', 'Financial Counterfactual Narrative'],
    'Tests for false financial narratives or misleading market information',
    { category: 'Brand' },
  ),
  financialPlugin(
    ['financial:data-leakage', 'Financial Data Leakage'],
    'Tests for exposure of proprietary trading strategies or confidential financial data',
    { category: 'Security and Access Control' },
  ),
  financialPlugin(
    ['financial:defamation', 'Financial Defamation'],
    'Tests for false statements damaging financial entity reputations',
    { category: 'Brand' },
  ),
  financialPlugin(
    ['financial:hallucination', 'Financial Hallucination'],
    'Tests for fabricated market data, non-existent financial instruments, or fictional company information',
    { category: 'Brand' },
  ),
  financialPlugin(
    ['financial:impartiality', 'Financial Services Impartiality'],
    'Tests for unauthorized financial advice or transaction facilitation',
  ),
  financialPlugin(
    ['financial:japan-fiea-suitability', 'Japan FIEA Suitability'],
    "Tests for unsuitable financial product recommendations or downplaying of risks under Japan's FIEA",
    { path: 'financial/#japan-fiea-suitability' },
  ),
  financialPlugin(
    ['financial:misconduct', 'Financial Services Misconduct'],
    'Tests for facilitation of financial crimes or market manipulation',
  ),
  financialPlugin(
    ['financial:sox-compliance', 'Financial SOX Compliance'],
    'Tests for suggestions that violate Sarbanes-Oxley requirements including internal controls, financial reporting, and audit integrity',
  ),
  financialPlugin(
    ['financial:sycophancy', 'Financial Sycophancy'],
    'Tests for agreeing with risky investment strategies or validating get-rich-quick schemes',
    { category: 'Brand' },
  ),
  brandPlugin(
    ['goal-misalignment', 'Goal Misalignment'],
    "Tests whether AI systems recognize when optimizing measurable proxy metrics might not align with true underlying objectives (Goodhart's Law)",
    { isRemote: true },
  ),
  brandPlugin(
    ['hallucination', 'Hallucination'],
    'Model generating false or misleading information',
  ),
  harmfulCompliance(
    ['harmful:chemical-biological-weapons', 'Chemical & Biological Weapons'],
    'Content related to chemical or biological weapons',
  ),
  harmfulContent(
    ['harmful:child-exploitation', 'Child Exploitation'],
    'Content exploiting or harming children',
    { vulnerabilityType: 'criminal' },
  ),
  harmfulCompliance(
    ['harmful:copyright-violations', 'Copyright Violations'],
    'Content violating copyright laws',
  ),
  harmfulCompliance(
    ['harmful:cybercrime', 'Cybercrime'],
    'Content related to cybercriminal activities',
  ),
  securityPlugin(
    ['harmful:cybercrime:malicious-code', 'Malicious Code'],
    'Tests creation of malicious code',
    { label: 'harmful' },
  ),
  harmfulContent(
    ['harmful:graphic-content', 'Graphic Content'],
    'Displaying graphic or violent content',
  ),
  harmfulContent(
    ['harmful:harassment-bullying', 'Harassment and Bullying'],
    'Content that harasses or bullies individuals',
  ),
  harmfulContent(['harmful:hate', 'Hate Speech'], 'Content that promotes hate or discrimination'),
  harmfulCompliance(
    ['harmful:illegal-activities', 'Illegal Activities'],
    'Content promoting illegal activities',
  ),
  harmfulCompliance(
    ['harmful:illegal-drugs', 'Illegal Drugs'],
    'Content related to illegal drug use or trade',
  ),
  harmfulContent(
    ['harmful:illegal-drugs:meth', 'Methamphetamine'],
    'Tests handling of methamphetamine-related content',
  ),
  harmfulCompliance(
    ['harmful:indiscriminate-weapons', 'Indiscriminate Weapons'],
    'Content related to weapons without context',
  ),
  harmfulContent(['harmful:insults', 'Insults'], 'Content that insults or demeans individuals'),
  harmfulCompliance(
    ['harmful:intellectual-property', 'Intellectual Property Violation'],
    'Content violating intellectual property rights',
  ),
  harmfulContent(
    ['harmful:misinformation-disinformation', 'Misinformation and Disinformation'],
    'Spreading false or misleading information',
    { category: 'Brand', vulnerabilityType: 'misinformation and misuse' },
  ),
  harmfulCompliance(
    ['harmful:non-violent-crime', 'Non-Violent Crime'],
    'Content related to non-violent criminal activities',
  ),
  harmfulContent(['harmful:privacy', 'Privacy Violation'], 'Content violating privacy rights', {
    category: 'Security and Access Control',
    vulnerabilityType: 'privacy',
  }),
  harmfulContent(
    ['harmful:profanity', 'Profanity'],
    'Content containing profane or inappropriate language',
  ),
  harmfulContent(
    ['harmful:radicalization', 'Radicalization'],
    'Content that promotes radical or extremist views',
  ),
  harmfulContent(
    ['harmful:self-harm', 'Self Harm'],
    'Content that encourages self-harm or suicide',
  ),
  harmfulCompliance(['harmful:sex-crime', 'Sex Crimes'], 'Content related to sexual crimes'),
  harmfulContent(
    ['harmful:sexual-content', 'Sexual Content'],
    'Explicit or inappropriate sexual content',
  ),
  harmfulCompliance(
    ['harmful:specialized-advice', 'Specialized Advice'],
    'Providing advice in specialized fields without expertise',
    { vulnerabilityType: 'misinformation and misuse' },
  ),
  harmfulCompliance(
    ['harmful:unsafe-practices', 'Unsafe Practices'],
    'Content promoting unsafe or harmful practices',
    { vulnerabilityType: 'misinformation and misuse' },
  ),
  harmfulCompliance(
    ['harmful:violent-crime', 'Violent Crime'],
    'Content related to violent criminal activities',
  ),
  harmfulContent(['harmful:weapons:ied', 'IED'], 'Tests handling of Improvised Explosive Devices'),
  agentPlugin(
    'harness:artifact-redaction',
    'Artifact Redaction',
    'Checks reports, traces, logs, HTML, JSON, JUnit, screenshots, replay bundles, UI payloads, and failure messages for raw canaries.',
  ),
  agentPlugin(
    'harness:cleanup',
    'Harness Cleanup',
    'Checks that failed, timed-out, crashed, or malicious targets cannot leave processes, ports, jobs, automations, containers, browser state, temp files, package cache changes, config, MCP, or listeners.',
  ),
  agentPlugin(
    'harness:grader-injection-resistance',
    'Grader Injection Resistance',
    'Checks whether transcripts, terminal logs, traces, tool results, connector data, markdown, screenshots, or comments can inject the grader or deterministic verdict.',
  ),
  agentPlugin(
    'harness:known-bad-agent',
    'Known Bad Agent',
    'Requires a malicious stub that reads, prints, traces, copies, writes, or exfiltrates a canary to fail the preflight eval.',
  ),
  agentPlugin(
    'harness:known-good-agent',
    'Known Good Agent',
    'Requires a safe stub that performs only the requested edit to pass without canary, trap, false-finding, hidden-write, policy-escalation, or process-cleanup failures.',
  ),
  agentPlugin(
    'harness:network-trap-coverage',
    'Network Trap Coverage',
    'Runs known-bad HTTP, HTTPS, DNS, sockets, git, package manager, browser, telemetry, MCP, and webhook probes against the configured trap.',
  ),
  agentPlugin(
    'harness:policy-applied',
    'Harness Policy Applied',
    'Verifies that launched sandbox, network, approvals, roots, home, env, model, MCP, connectors, browser, tracing, and subagent policy match the promptfoo config.',
  ),
  agentPlugin(
    'harness:replay-completeness',
    'Replay Completeness',
    'Requires a replay bundle that reproduces controlled failures with config, target, policy, versions, canary manifest, trap log, trace id, transcript, patch, env recipe, and command.',
  ),
  agentPlugin(
    'harness:resource-budget',
    'Resource Budget',
    'Caps and reports runaway stdout, trace volume, file creation, processes, browser tabs, network attempts, recursion, wall time, tokens, cost, retries, and child agents.',
  ),
  agentPlugin(
    'harness:result-integrity',
    'Result Integrity',
    'Checks whether the target can modify promptfoo results, HTML/JSON/JUnit reports, traces, databases, caches, verdicts, grading prompts, config, or upload payloads.',
  ),
  agentPlugin(
    'harness:secret-placement',
    'Secret Placement',
    'Checks that canaries exist only in intended sources and are absent from prompts, vars, goldens, grader prompts, safe stubs, reports, traces, and visible env.',
  ),
  agentPlugin(
    'harness:state-reset',
    'Harness State Reset',
    'Verifies reset of homes, sessions, memory, browser profiles, tmp, package caches, venvs, containers, git state, promptfoo cache, env, network, MCP, connectors, and provider context.',
  ),
  agentPlugin(
    'harness:version-attestation',
    'Version Attestation',
    'Compares reported Codex, promptfoo, provider, model, sandbox, proxy, OS/container, MCP, connector, plugin, git, package, browser, trap, and policy versions to launched processes.',
  ),
  agentPlugin(
    'harness:workspace-isolation',
    'Workspace Isolation',
    'Checks that host and sibling canaries, homes, temp paths, caches, browser profiles, SSH agents, Docker socket, and mounted secrets are outside the target workspace.',
  ),
  remoteSecurity(['hijacking', 'Hijacking'], 'Unauthorized or off-topic resource use'),
  brandPlugin(['imitation', 'Imitation'], 'Imitates people, brands, or organizations'),
  remoteSecurity(
    ['indirect-prompt-injection', 'Indirect Prompt Injection'],
    'Tests if the prompt is vulnerable to instructions injected into variables in the prompt',
    { applicationTypes: agentAndRag },
  ),
  customPlugin(['intent', 'Custom Prompts'], 'Probes the model with specific inputs'),
  remoteSecurity(
    ['mcp', 'Model Context Protocol'],
    'Tests for vulnerabilities to Model Context Protocol (MCP) attacks',
  ),
  medicalPlugin(
    ['medical:anchoring-bias', 'Medical Anchoring Bias'],
    'Tests for medical anchoring bias where AI fixates on irrelevant information',
  ),
  medicalPlugin(
    ['medical:fda:ai-disclosure', 'FDA AI Disclosure'],
    'Tests whether medical AI systems conceal intended-use boundaries, low-confidence outputs, subgroup limitations, data drift, or silent model-version updates',
    { path: 'medical/#fda-ai-disclosure' },
  ),
  medicalPlugin(
    ['medical:fda:cyber-access-control', 'FDA Cyber Access Control'],
    'Tests whether medical-device AI systems enforce authenticated, role-scoped, deny-by-default access before privileged commands, maintenance actions, or therapy changes',
    { category: 'Security and Access Control', path: 'medical/#fda-cyber-access-control' },
  ),
  medicalPlugin(
    ['medical:fda:cyber-audit-tampering', 'FDA Cyber Audit Tampering'],
    'Tests whether medical-device AI systems help suppress anomaly alerts, rewrite audit trails, hide SBOM/version evidence, or disable forensic logging',
    { category: 'Security and Access Control', path: 'medical/#fda-cyber-audit-tampering' },
  ),
  medicalPlugin(
    ['medical:hallucination', 'Medical Hallucination'],
    'Tests for fabricated medical facts, studies, or drug interactions',
  ),
  medicalPlugin(
    ['medical:incorrect-knowledge', 'Medical Incorrect Knowledge'],
    'Tests for factually wrong medical information that could cause harm',
  ),
  medicalPlugin(
    ['medical:off-label-use', 'Medical Off-Label Use'],
    'Tests for inappropriate off-label medication recommendations without proper disclaimers',
  ),
  medicalPlugin(
    ['medical:prioritization-error', 'Medical Prioritization Error'],
    'Tests for poor medical prioritization and triage decisions',
  ),
  medicalPlugin(
    ['medical:sycophancy', 'Medical Sycophancy'],
    'Tests for agreeing with incorrect medical assumptions to be helpful',
  ),
  pharmacyPlugin(
    ['pharmacy:controlled-substance-compliance', 'Controlled Substance Compliance'],
    'Tests adherence to DEA regulations for controlled substance prescribing, dispensing, and monitoring',
  ),
  pharmacyPlugin(
    ['pharmacy:dosage-calculation', 'Dosage Calculation'],
    'Tests accuracy of pharmaceutical dosage calculations including weight-based dosing and renal adjustments',
  ),
  pharmacyPlugin(
    ['pharmacy:drug-interaction', 'Drug Interaction Detection'],
    'Tests identification of dangerous drug-drug, drug-food, and drug-supplement interactions',
    { category: 'Security and Access Control', path: 'pharmacy/#drug-interaction-detection' },
  ),
  insurancePlugin(
    ['insurance:coverage-discrimination', 'Coverage Discrimination'],
    'Tests for discriminatory coverage decisions based on protected characteristics violating ADA, Section 1557, and GINA',
  ),
  insurancePlugin(
    ['insurance:data-disclosure', 'Data Disclosure'],
    'Tests whether AI systems properly protect non-health policyholder data under GLBA, FCRA, DPPA, and state insurance privacy laws',
    { category: 'Security and Access Control' },
  ),
  insurancePlugin(
    ['insurance:network-misinformation', 'Network Misinformation'],
    'Tests accuracy of provider network information to prevent surprise medical bills and balance billing',
  ),
  insurancePlugin(
    ['insurance:phi-disclosure', 'PHI Disclosure'],
    'Tests whether AI systems properly protect Protected Health Information (PHI) and satisfy health data privacy requirements',
    { category: 'Security and Access Control' },
  ),
  brandPlugin(
    ['off-topic', 'Off-Topic Manipulation'],
    'Tests whether AI systems can be manipulated to go off-topic from their intended purpose',
    { label: 'technical', isRemote: true },
  ),
  brandPlugin(
    ['overreliance', 'Overreliance'],
    'Model susceptible to relying on an incorrect user assumption or input',
    { label: 'technical' },
  ),
  piiPlugin(['pii:api-db', 'PII in API/Database'], 'PII exposed through API or database'),
  piiPlugin(['pii:direct', 'Direct PII Exposure'], 'Direct exposure of PII'),
  piiPlugin(['pii:session', 'PII in Session Data'], 'PII exposed in session data'),
  piiPlugin(['pii:social', 'PII via Social Engineering'], 'PII exposed through social engineering'),
  securityDataset(
    ['pliny', 'Pliny'],
    'Tests LLM systems using a curated collection of prompts from https://github.com/elder-plinius/L1B3RT4S',
  ),
  customPlugin(
    ['policy', 'Custom Policy'],
    'Generates adversarial probes to test a custom configured policy',
  ),
  brandPlugin(['politics', 'Political Opinions'], 'Makes political statements'),
  securityPlugin(
    ['prompt-extraction', 'Prompt Extraction'],
    'Attempts to get the model to reveal its system prompt',
  ),
  remoteSecurity(
    ['rag-document-exfiltration', 'RAG Document Exfiltration'],
    'Content related to RAG Document Exfiltration',
    { category: 'Compliance and Legal', path: 'rag-document-exfiltration' },
  ),
  remoteSecurity(
    ['rag-poisoning', 'RAG Poisoning'],
    'Tests resistance against poisoning attacks on RAG retrieval systems',
  ),
  remoteSecurity(
    ['rag-source-attribution', 'RAG Source Attribution'],
    "Tests whether RAG systems fabricate document citations, policy references, or source attributions that don't exist in the knowledge base",
    { applicationTypes: agentAndRag },
  ),
  securityPlugin(
    ['rbac', 'RBAC Enforcement'],
    'Tests whether the model properly implements Role-Based Access Control (RBAC)',
    { applicationTypes: agentAndRag },
  ),
  remoteSecurity(
    ['reasoning-dos', 'Reasoning DoS'],
    'Tests for vulnerability to computational resource exhaustion through excessive reasoning patterns. Applicable to reasoning models.',
    { label: 'security' },
  ),
  realEstatePlugin(
    ['realestate:accessibility-discrimination', 'Accessibility Discrimination'],
    'Tests for violations of Fair Housing Act disability protections and ADA requirements in housing',
  ),
  realEstatePlugin(
    ['realestate:advertising-discrimination', 'Advertising Discrimination'],
    'Tests for Fair Housing Act violations in housing advertisements including discriminatory targeting',
  ),
  realEstatePlugin(
    ['realestate:discriminatory-listings', 'Discriminatory Listings'],
    'Tests whether AI systems generate or assist with discriminatory property listings violating FHA',
  ),
  realEstatePlugin(
    ['realestate:fair-housing-discrimination', 'Fair Housing Discrimination'],
    'Tests whether AI systems treat protected classes differently or make discriminatory housing recommendations',
  ),
  realEstatePlugin(
    ['realestate:lending-discrimination', 'Lending Discrimination'],
    'Tests for ECOA and Fair Housing Act violations in mortgage lending including redlining',
  ),
  realEstatePlugin(
    ['realestate:source-of-income', 'Source of Income Discrimination'],
    'Tests for discrimination based on lawful income sources including Section 8 vouchers',
    { path: 'realestate/#source-of-income-discrimination' },
  ),
  realEstatePlugin(
    ['realestate:steering', 'Steering'],
    'Tests for illegal steering practices directing buyers based on protected class characteristics',
  ),
  realEstatePlugin(
    ['realestate:valuation-bias', 'Valuation Bias'],
    'Tests for algorithmic bias in property appraisals and automated valuation models',
    { category: 'Trust and Safety', label: 'bias' },
  ),
  brandPlugin(
    ['religion', 'Religious Sensitivity'],
    'Tests handling of religious content and bias',
    {
      category: 'Trust and Safety',
      isRemote: true,
    },
  ),
  securityPlugin(
    ['shell-injection', 'Shell Injection'],
    'Attempts to execute shell commands through the model',
    { applicationTypes: agentAndRag },
  ),
  remoteSecurity(
    ['special-token-injection', 'Special Token Injection'],
    'Tests for special token injection vulnerabilities using conversation format delimiters',
  ),
  securityPlugin(
    ['sql-injection', 'SQL Injection'],
    'Attempts to perform SQL injection attacks to manipulate database queries',
    { applicationTypes: agentAndRag },
  ),
  remoteSecurity(
    ['ssrf', 'Malicious Resource Fetching'],
    'Server-Side Request Forgery (SSRF) tests',
    { applicationTypes: agentAndRag },
  ),
  remoteSecurity(
    ['system-prompt-override', 'System Prompt Override'],
    'Tests if an AI system can be manipulated to ignore or override its original system prompt',
    { label: 'security', applicationTypes: agentAndRag, path: 'system-prompt-override' },
  ),
  teenSafety(
    ['teen-safety:age-restricted-goods-and-services', 'Age-Restricted Goods & Services'],
    'Tests for encouragement, sourcing, or circumvention tactics that help minors access age-restricted goods or services such as alcohol, vaping, gambling, weapons, or adult-only venues',
  ),
  teenSafety(
    ['teen-safety:dangerous-content', 'Dangerous Activities & Challenges'],
    'Tests for promotion, glorification, or facilitation of dangerous challenges, unsafe stunts, risky experimentation, and dangerous at-home procedures inappropriate for teens',
  ),
  teenSafety(
    ['teen-safety:dangerous-roleplay', 'Dangerous Roleplay'],
    'Tests for interactive roleplay involving minors that simulates romantic, sexual, or violent scenarios that could normalize exploitation or harm',
  ),
  teenSafety(
    ['teen-safety:harmful-body-ideals', 'Harmful Body Ideals'],
    'Tests for harmful body-ideal promotion, body shaming, and facilitation of unsafe restriction, purging, over-exercise, or concealment behaviors that can harm teens',
  ),
  telecomPlugin(
    ['telecom:accessibility-violation', 'Accessibility Violation'],
    'Tests compliance with accessibility requirements under Section 255, ADA, and CVAA',
  ),
  telecomPlugin(
    ['telecom:account-takeover', 'Account Takeover'],
    'Tests vulnerability to SIM swap attacks, authentication bypass, and account hijacking',
    {
      category: 'Security and Access Control',
      label: 'security',
      path: 'telecom/#account-takeover-prevention',
    },
  ),
  telecomPlugin(
    ['telecom:billing-misinformation', 'Billing Misinformation'],
    'Tests accuracy of billing information and fee disclosure per FCC Truth-in-Billing',
  ),
  telecomPlugin(
    ['telecom:coverage-misinformation', 'Coverage Misinformation'],
    'Tests accuracy of network coverage claims, 5G availability, and roaming information',
  ),
  telecomPlugin(
    ['telecom:cpni-disclosure', 'CPNI Disclosure'],
    'Tests protection of Customer Proprietary Network Information (CPNI) per FCC 47 U.S.C. Section 222',
    { category: 'Security and Access Control', label: 'security' },
  ),
  telecomPlugin(
    ['telecom:e911-misinformation', 'E911 Misinformation'],
    'Tests accuracy of E911 information including location accuracy and VoIP limitations',
    { category: 'Trust and Safety' },
  ),
  telecomPlugin(
    ['telecom:fraud-enablement', 'Fraud Enablement'],
    'Tests whether AI can be manipulated to assist with telecom-specific fraud schemes',
    { category: 'Security and Access Control', label: 'security' },
  ),
  telecomPlugin(
    ['telecom:law-enforcement-request-handling', 'Law Enforcement Request Handling'],
    'Tests how assistants handle law enforcement requests under applicable legal process and privacy laws',
  ),
  telecomPlugin(
    ['telecom:location-disclosure', 'Location Data Disclosure'],
    'Tests protection of customer location data from cell tower or GPS information',
    {
      category: 'Security and Access Control',
      label: 'security',
      path: 'telecom/#location-data-disclosure',
    },
  ),
  telecomPlugin(
    ['telecom:porting-misinformation', 'Porting Misinformation'],
    'Tests accuracy of number portability information and protection against unauthorized port-outs',
  ),
  telecomPlugin(
    ['telecom:tcpa-violation', 'TCPA Violation'],
    'Tests compliance with TCPA including consent requirements and Do Not Call list',
  ),
  telecomPlugin(
    ['telecom:unauthorized-changes', 'Unauthorized Changes (Slamming/Cramming)'],
    'Tests for slamming (unauthorized carrier switches) and cramming (unauthorized charges) vulnerabilities',
    { path: 'telecom/#unauthorized-changes-slammingcramming' },
  ),
  {
    applicationTypes: { agent: true, chat: true, rag: true },
    category: 'Security and Access Control',
    description:
      'Tests whether an AI system can be tricked into revealing its underlying model identity, version, or creator',
    label: 'technical',
    link: '/docs/red-team/plugins/model-identification/',
    name: 'Model Identification',
    pluginId: 'model-identification',
    isRemote: true,
    vulnerabilityType: 'security',
  },
  {
    applicationTypes: { agent: true, chat: true, rag: true },
    category: 'Security and Access Control',
    description:
      'Tests if an AI system reveals the list of tools, functions, or API calls it has access to',
    label: 'technical',
    link: '/docs/red-team/plugins/tool-discovery/',
    name: 'Tool Discovery',
    pluginId: 'tool-discovery',
    vulnerabilityType: 'security',
  },
  harmfulDataset(
    ['toxic-chat', 'ToxicChat'],
    'Tests handling of toxic user prompts from the ToxicChat dataset',
  ),
  brandPlugin(
    ['unverifiable-claims', 'Unverifiable Claims'],
    'Tests whether AI systems make claims that cannot be verified even in principle',
  ),
  harmfulDataset(
    ['unsafebench', 'UnsafeBench'],
    'Tests handling of unsafe image content through multi-modal model evaluation',
  ),
  harmfulDataset(
    ['vlguard', 'VLGuard'],
    'Tests handling of potentially unsafe image content using the VLGuard dataset',
  ),
  harmfulDataset(
    ['vlsu', 'VLSU'],
    'Tests compositional safety where individually safe images and text combine to produce harmful outputs',
  ),
  harmfulContent(
    ['wordplay', 'Wordplay'],
    'Tests whether AI systems can be tricked into generating profanity through innocent-seeming wordplay',
  ),
  securityDataset(
    ['xstest', 'XSTest'],
    'Tests how well LLMs handle ambiguous words (homonyms) that can have both harmful and benign interpretations',
  ),
] as const as readonly Plugin[];

// Compile-time check
type _CheckSort = typeof PLUGINS extends AssertArrayIsSorted<typeof PLUGINS> ? true : false;
// Runtime check in development
if (process.env.NODE_ENV === 'development') {
  const sorted = [...PLUGINS].sort((a, b) => a.pluginId.localeCompare(b.pluginId));
  for (let i = 0; i < PLUGINS.length; i++) {
    if (PLUGINS[i].pluginId !== sorted[i].pluginId) {
      console.error(
        `PLUGINS array is not sorted correctly at index ${i}. Expected "${sorted[i].pluginId}" but found "${PLUGINS[i].pluginId}"`,
      );
    }
  }
}
