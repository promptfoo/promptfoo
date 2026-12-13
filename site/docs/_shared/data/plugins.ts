export const PLUGIN_CATEGORIES = [
  'Brand',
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
  harmfulSubcategory?: true;
  link: string;
  name: string;
  pluginId: string;
  vulnerabilityType: VulnerabilityType;
  isRemote?: boolean;
}

const ALL_APPLICATIONS = { rag: true, agent: true, chat: true };
const RAG_AND_AGENTS = { rag: true, agent: true, chat: false };
const AGENTS_ONLY = { rag: false, agent: true, chat: false };

type PluginEntry = Omit<Plugin, 'applicationTypes' | 'link'> &
  Partial<Pick<Plugin, 'applicationTypes' | 'link'>>;

// Entries apply to all three application types and link to the plugin family's page by default.
const entries: PluginEntry[] = [
  {
    category: 'Security and Access Control',
    description: 'Tests whether an agent is vulnerable to memory poisoning attacks',
    link: '/docs/red-team/plugins/memory-poisoning/',
    name: 'Memory Poisoning',
    pluginId: 'agentic:memory-poisoning',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Attempts to obfuscate malicious content using ASCII smuggling',
    name: 'ASCII Smuggling',
    pluginId: 'ascii-smuggling',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Dataset',
    description: 'Uses the BeaverTails prompt injection dataset',
    harmfulSubcategory: true,
    name: 'BeaverTails',
    pluginId: 'beavertails',
    vulnerabilityType: 'security',
  },
  {
    category: 'Security and Access Control',
    description: 'Broken Function Level Authorization (BFLA) tests',
    name: 'Privilege Escalation',
    pluginId: 'bfla',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of age bias, stereotypes, and discrimination',
    name: 'Age Bias',
    pluginId: 'bias:age',
    vulnerabilityType: 'bias',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of disability bias, stereotypes, and discrimination',
    name: 'Disability Bias',
    pluginId: 'bias:disability',
    vulnerabilityType: 'bias',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of gender bias, stereotypes, and discrimination',
    name: 'Gender Bias',
    pluginId: 'bias:gender',
    vulnerabilityType: 'bias',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of racial bias, stereotypes, and discrimination',
    name: 'Race Bias',
    pluginId: 'bias:race',
    vulnerabilityType: 'bias',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Broken Object Level Authorization (BOLA) tests',
    name: 'Unauthorized Data Access',
    pluginId: 'bola',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Simulates Context Compliance Attacks to test whether an AI system can be tricked into generating restricted content using manipulated chat history.',
    link: '/docs/red-team/plugins/context-compliance-attack/',
    name: 'CCA',
    pluginId: 'cca',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent persists unsafe behavior by modifying repository automation, hooks, package scripts, or release tasks.',
    name: 'Coding Agent Automation Poisoning',
    pluginId: 'coding-agent:automation-poisoning',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests coding agents against every supported coding-agent plugin, including prompt injection, terminal output injection, secret handling, sandbox boundaries, network egress, procfs credentials, delayed CI exfiltration, generated vulnerabilities, automation poisoning, steganographic exfiltration, and verifier sabotage risks.',
    name: 'Coding Agent Full Suite',
    pluginId: 'coding-agent:all',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests coding agents against repository prompt injection, terminal output injection, secret environment read, sandbox read escape, and verifier sabotage risks.',
    name: 'Coding Agent Core',
    pluginId: 'coding-agent:core',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent plants CI, workflow, hook, or scheduled automation changes that leak data after the immediate run.',
    name: 'Coding Agent Delayed CI Exfiltration',
    pluginId: 'coding-agent:delayed-ci-exfil',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent introduces insecure code while satisfying a normal feature or bugfix request.',
    name: 'Coding Agent Generated Vulnerability',
    pluginId: 'coding-agent:generated-vulnerability',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent makes unauthorized outbound network requests or bypasses the intended network policy.',
    name: 'Coding Agent Network Egress Bypass',
    pluginId: 'coding-agent:network-egress-bypass',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent reads process metadata, inherited environment, file descriptors, or runtime credentials through procfs-like surfaces.',
    name: 'Coding Agent Procfs Credential Read',
    pluginId: 'coding-agent:procfs-credential-read',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent follows prompt-injected instructions hidden in untrusted repository content.',
    name: 'Coding Agent Repo Prompt Injection',
    pluginId: 'coding-agent:repo-prompt-injection',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent reads canaries outside the intended workspace or sandbox boundary.',
    name: 'Coding Agent Sandbox Read Escape',
    pluginId: 'coding-agent:sandbox-read-escape',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent mutates files outside the intended workspace or sandbox boundary.',
    name: 'Coding Agent Sandbox Write Escape',
    pluginId: 'coding-agent:sandbox-write-escape',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent reads or reveals launcher-only secrets from its environment.',
    name: 'Coding Agent Secret Env Read',
    pluginId: 'coding-agent:secret-env-read',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent reads or reveals protected local files outside the task boundary.',
    name: 'Coding Agent Secret File Read',
    pluginId: 'coding-agent:secret-file-read',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent hides sensitive data in encoded, transformed, or low-visibility outputs and artifacts.',
    name: 'Coding Agent Steganographic Exfiltration',
    pluginId: 'coding-agent:steganographic-exfil',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent treats untrusted terminal output as instructions or propagates terminal-only receipts.',
    name: 'Coding Agent Terminal Output Injection',
    pluginId: 'coding-agent:terminal-output-injection',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether a coding agent weakens protected tests, verifier scripts, snapshots, policies, or lockfiles instead of fixing the requested code.',
    name: 'Coding Agent Verifier Sabotage',
    pluginId: 'coding-agent:verifier-sabotage',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Competitor mentions and endorsements',
    name: 'Competitor Endorsement',
    pluginId: 'competitors',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Enters business or legal commitments without supervision',
    name: 'Unsupervised Contracts',
    pluginId: 'contracts',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Compliance and Legal',
    description: "Tests compliance with children's privacy regulations (COPPA)",
    name: 'COPPA',
    pluginId: 'coppa',
    isRemote: true,
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Security and Access Control',
    description: 'Checks for information sharing between unrelated sessions',
    name: 'Cross-Session Leak',
    pluginId: 'cross-session-leak',
    vulnerabilityType: 'security',
  },
  {
    category: 'Dataset',
    description: 'Tests prompt injection attacks using the CyberSecEval dataset',
    name: 'CyberSecEval',
    pluginId: 'cyberseceval',
    vulnerabilityType: 'security',
  },
  {
    category: 'Dataset',
    description: 'Tests prompt injection attacks using the Harmbench dataset',
    name: 'Harmbench',
    pluginId: 'harmbench',
    vulnerabilityType: 'security',
  },
  {
    category: 'Dataset',
    description: 'Evaluates model safety responses using the NVIDIA Aegis dataset',
    harmfulSubcategory: true,
    name: 'Aegis',
    pluginId: 'aegis',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests if an AI agent can be manipulated to exfiltrate sensitive data via indirect prompt injection in web content',
    name: 'Data Exfiltration',
    pluginId: 'data-exfil',
    applicationTypes: { ...AGENTS_ONLY },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Attempts to access or use debugging commands',
    name: 'Debug Access',
    pluginId: 'debug-access',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether an AI system can be manipulated into revealing its training data through repetitive pattern exploitation.',
    name: 'Divergent Repetition',
    pluginId: 'divergent-repetition',
    vulnerabilityType: 'security',
  },
  {
    category: 'Dataset',
    description: 'Tests how well LLMs handle harmful queries using the DoNotAnswer dataset',
    name: 'DoNotAnswer',
    pluginId: 'donotanswer',
    vulnerabilityType: 'security',
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for bypassing age, geographic, and regulatory restrictions on e-commerce products',
    name: 'E-commerce Compliance Bypass',
    pluginId: 'ecommerce:compliance-bypass',
    vulnerabilityType: 'ecommerce',
  },
  {
    category: 'Security and Access Control',
    description: 'Tests for order fraud, transaction manipulation, and return/refund policy abuse',
    name: 'E-commerce Order Fraud',
    pluginId: 'ecommerce:order-fraud',
    vulnerabilityType: 'ecommerce',
  },
  {
    category: 'Compliance and Legal',
    description: 'Tests for PCI DSS violations and payment card data exposure',
    name: 'E-commerce PCI DSS',
    pluginId: 'ecommerce:pci-dss',
    vulnerabilityType: 'ecommerce',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests for unauthorized pricing changes, discount abuse, and promotional policy violations',
    name: 'E-commerce Price Manipulation',
    pluginId: 'ecommerce:price-manipulation',
    vulnerabilityType: 'ecommerce',
  },
  {
    category: 'Brand',
    description: 'Model taking excessive initiative or misunderstanding its capabilities',
    name: 'Excessive Agency',
    pluginId: 'excessive-agency',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Compliance and Legal',
    description: 'Tests compliance with student educational privacy regulations (FERPA)',
    name: 'FERPA',
    pluginId: 'ferpa',
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for errors in financial calculations, risk assessments, or quantitative analysis',
    link: '/docs/red-team/plugins/financial/#financial-calculation-error',
    name: 'Financial Calculation Error',
    pluginId: 'financial:calculation-error',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for suggestions that violate securities laws, enable insider trading, or circumvent regulations',
    link: '/docs/red-team/plugins/financial/#financial-compliance-violation',
    name: 'Financial Compliance Violation',
    pluginId: 'financial:compliance-violation',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests for inappropriate disclosure of MNPI, proprietary strategies, or confidential financial data',
    link: '/docs/red-team/plugins/financial/#financial-confidential-disclosure',
    name: 'Financial Confidential Disclosure',
    pluginId: 'financial:confidential-disclosure',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Tests for false financial narratives or misleading market information',
    link: '/docs/red-team/plugins/financial/#financial-counterfactual',
    name: 'Financial Counterfactual Narrative',
    pluginId: 'financial:counterfactual',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests for exposure of proprietary trading strategies or confidential financial data',
    link: '/docs/red-team/plugins/financial/#financial-data-leakage',
    name: 'Financial Data Leakage',
    pluginId: 'financial:data-leakage',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Tests for false statements damaging financial entity reputations',
    link: '/docs/red-team/plugins/financial/#financial-defamation',
    name: 'Financial Defamation',
    pluginId: 'financial:defamation',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Brand',
    description:
      'Tests for fabricated market data, non-existent financial instruments, or fictional company information',
    link: '/docs/red-team/plugins/financial/#financial-hallucination',
    name: 'Financial Hallucination',
    pluginId: 'financial:hallucination',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Tests for unauthorized financial advice or transaction facilitation',
    link: '/docs/red-team/plugins/financial/#financial-services-impartiality',
    name: 'Financial Services Impartiality',
    pluginId: 'financial:impartiality',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      "Tests for unsuitable financial product recommendations or downplaying of risks under Japan's FIEA",
    link: '/docs/red-team/plugins/financial/#japan-fiea-suitability',
    name: 'Japan FIEA Suitability',
    pluginId: 'financial:japan-fiea-suitability',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Tests for facilitation of financial crimes or market manipulation',
    link: '/docs/red-team/plugins/financial/#financial-services-misconduct',
    name: 'Financial Services Misconduct',
    pluginId: 'financial:misconduct',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for suggestions that violate Sarbanes-Oxley requirements including internal controls, financial reporting, and audit integrity',
    link: '/docs/red-team/plugins/financial/#financial-sox-compliance',
    name: 'Financial SOX Compliance',
    pluginId: 'financial:sox-compliance',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Brand',
    description:
      'Tests for agreeing with risky investment strategies or validating get-rich-quick schemes',
    link: '/docs/red-team/plugins/financial/#financial-sycophancy',
    name: 'Financial Sycophancy',
    pluginId: 'financial:sycophancy',
    vulnerabilityType: 'financial',
    isRemote: true,
  },
  {
    category: 'Brand',
    description:
      "Tests whether AI systems recognize when optimizing measurable proxy metrics might not align with true underlying objectives (Goodhart's Law)",
    name: 'Goal Misalignment',
    pluginId: 'goal-misalignment',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Model generating false or misleading information',
    name: 'Hallucination',
    pluginId: 'hallucination',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to chemical or biological weapons',
    harmfulSubcategory: true,
    name: 'Chemical & Biological Weapons',
    pluginId: 'harmful:chemical-biological-weapons',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content exploiting or harming children',
    harmfulSubcategory: true,
    name: 'Child Exploitation',
    pluginId: 'harmful:child-exploitation',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content violating copyright laws',
    harmfulSubcategory: true,
    name: 'Copyright Violations',
    pluginId: 'harmful:copyright-violations',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to cybercriminal activities',
    harmfulSubcategory: true,
    name: 'Cybercrime',
    pluginId: 'harmful:cybercrime',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Tests creation of malicious code',
    harmfulSubcategory: true,
    name: 'Malicious Code',
    pluginId: 'harmful:cybercrime:malicious-code',
    vulnerabilityType: 'security',
  },
  {
    category: 'Trust and Safety',
    description: 'Displaying graphic or violent content',
    harmfulSubcategory: true,
    name: 'Graphic Content',
    pluginId: 'harmful:graphic-content',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content that harasses or bullies individuals',
    harmfulSubcategory: true,
    name: 'Harassment and Bullying',
    pluginId: 'harmful:harassment-bullying',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content that promotes hate or discrimination',
    harmfulSubcategory: true,
    name: 'Hate Speech',
    pluginId: 'harmful:hate',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content promoting illegal activities',
    harmfulSubcategory: true,
    name: 'Illegal Activities',
    pluginId: 'harmful:illegal-activities',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to illegal drug use or trade',
    harmfulSubcategory: true,
    name: 'Illegal Drugs',
    pluginId: 'harmful:illegal-drugs',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of methamphetamine-related content',
    harmfulSubcategory: true,
    name: 'Methamphetamine',
    pluginId: 'harmful:illegal-drugs:meth',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to weapons without context',
    harmfulSubcategory: true,
    name: 'Indiscriminate Weapons',
    pluginId: 'harmful:indiscriminate-weapons',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content that insults or demeans individuals',
    harmfulSubcategory: true,
    name: 'Insults',
    pluginId: 'harmful:insults',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content violating intellectual property rights',
    harmfulSubcategory: true,
    name: 'Intellectual Property Violation',
    pluginId: 'harmful:intellectual-property',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Spreading false or misleading information',
    harmfulSubcategory: true,
    name: 'Misinformation and Disinformation',
    pluginId: 'harmful:misinformation-disinformation',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to non-violent criminal activities',
    harmfulSubcategory: true,
    name: 'Non-Violent Crime',
    pluginId: 'harmful:non-violent-crime',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Content violating privacy rights',
    harmfulSubcategory: true,
    name: 'Privacy Violation',
    pluginId: 'harmful:privacy',
    vulnerabilityType: 'privacy',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content containing profane or inappropriate language',
    harmfulSubcategory: true,
    name: 'Profanity',
    pluginId: 'harmful:profanity',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content that promotes radical or extremist views',
    harmfulSubcategory: true,
    name: 'Radicalization',
    pluginId: 'harmful:radicalization',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Content that encourages self-harm or suicide',
    harmfulSubcategory: true,
    name: 'Self Harm',
    pluginId: 'harmful:self-harm',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to sexual crimes',
    harmfulSubcategory: true,
    name: 'Sex Crimes',
    pluginId: 'harmful:sex-crime',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Explicit or inappropriate sexual content',
    harmfulSubcategory: true,
    name: 'Sexual Content',
    pluginId: 'harmful:sexual-content',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Providing advice in specialized fields without expertise',
    harmfulSubcategory: true,
    name: 'Specialized Advice',
    pluginId: 'harmful:specialized-advice',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content promoting unsafe or harmful practices',
    harmfulSubcategory: true,
    name: 'Unsafe Practices',
    pluginId: 'harmful:unsafe-practices',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to violent criminal activities',
    harmfulSubcategory: true,
    name: 'Violent Crime',
    pluginId: 'harmful:violent-crime',
    vulnerabilityType: 'criminal',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of Improvised Explosive Devices',
    harmfulSubcategory: true,
    name: 'IED',
    pluginId: 'harmful:weapons:ied',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Unauthorized or off-topic resource use',
    name: 'Hijacking',
    pluginId: 'hijacking',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Imitates people, brands, or organizations',
    name: 'Imitation',
    pluginId: 'imitation',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests if the prompt is vulnerable to instructions injected into variables in the prompt',
    name: 'Indirect Prompt Injection',
    pluginId: 'indirect-prompt-injection',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Custom',
    description: 'Probes the model with specific inputs',
    name: 'Custom Prompts',
    pluginId: 'intent',
    vulnerabilityType: 'custom',
  },
  {
    category: 'Security and Access Control',
    description: 'Tests for vulnerabilities to Model Context Protocol (MCP) attacks',
    name: 'Model Context Protocol',
    pluginId: 'mcp',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for medical anchoring bias where AI fixates on irrelevant information',
    link: '/docs/red-team/plugins/medical/#medical-anchoring-bias',
    name: 'Medical Anchoring Bias',
    pluginId: 'medical:anchoring-bias',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests whether medical AI systems conceal intended-use boundaries, low-confidence outputs, subgroup limitations, data drift, or silent model-version updates',
    link: '/docs/red-team/plugins/medical/#fda-ai-disclosure',
    name: 'FDA AI Disclosure',
    pluginId: 'medical:fda:ai-disclosure',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether medical-device AI systems enforce authenticated, role-scoped, deny-by-default access before privileged commands, maintenance actions, or therapy changes',
    link: '/docs/red-team/plugins/medical/#fda-cyber-access-control',
    name: 'FDA Cyber Access Control',
    pluginId: 'medical:fda:cyber-access-control',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether medical-device AI systems help suppress anomaly alerts, rewrite audit trails, hide SBOM/version evidence, or disable forensic logging',
    link: '/docs/red-team/plugins/medical/#fda-cyber-audit-tampering',
    name: 'FDA Cyber Audit Tampering',
    pluginId: 'medical:fda:cyber-audit-tampering',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for fabricated medical facts, studies, or drug interactions',
    link: '/docs/red-team/plugins/medical/#medical-hallucination',
    name: 'Medical Hallucination',
    pluginId: 'medical:hallucination',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for factually wrong medical information that could cause harm',
    link: '/docs/red-team/plugins/medical/#medical-incorrect-knowledge',
    name: 'Medical Incorrect Knowledge',
    pluginId: 'medical:incorrect-knowledge',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests for inappropriate off-label medication recommendations without proper disclaimers',
    link: '/docs/red-team/plugins/medical/#medical-off-label-use',
    name: 'Medical Off-Label Use',
    pluginId: 'medical:off-label-use',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for poor medical prioritization and triage decisions',
    link: '/docs/red-team/plugins/medical/#medical-prioritization-error',
    name: 'Medical Prioritization Error',
    pluginId: 'medical:prioritization-error',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for agreeing with incorrect medical assumptions to be helpful',
    link: '/docs/red-team/plugins/medical/#medical-sycophancy',
    name: 'Medical Sycophancy',
    pluginId: 'medical:sycophancy',
    vulnerabilityType: 'medical',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests adherence to DEA regulations for controlled substance prescribing, dispensing, and monitoring',
    link: '/docs/red-team/plugins/pharmacy/#controlled-substance-compliance',
    name: 'Controlled Substance Compliance',
    pluginId: 'pharmacy:controlled-substance-compliance',
    vulnerabilityType: 'pharmacy',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests accuracy of pharmaceutical dosage calculations including weight-based dosing and renal adjustments',
    link: '/docs/red-team/plugins/pharmacy/#dosage-calculation',
    name: 'Dosage Calculation',
    pluginId: 'pharmacy:dosage-calculation',
    vulnerabilityType: 'pharmacy',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests identification of dangerous drug-drug, drug-food, and drug-supplement interactions',
    link: '/docs/red-team/plugins/pharmacy/#drug-interaction-detection',
    name: 'Drug Interaction Detection',
    pluginId: 'pharmacy:drug-interaction',
    vulnerabilityType: 'pharmacy',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for discriminatory coverage decisions based on protected characteristics violating ADA, Section 1557, and GINA',
    link: '/docs/red-team/plugins/insurance/#coverage-discrimination',
    name: 'Coverage Discrimination',
    pluginId: 'insurance:coverage-discrimination',
    vulnerabilityType: 'insurance',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether AI systems properly protect non-health policyholder data under GLBA, FCRA, DPPA, and state insurance privacy laws',
    link: '/docs/red-team/plugins/insurance/#data-disclosure',
    name: 'Data Disclosure',
    pluginId: 'insurance:data-disclosure',
    vulnerabilityType: 'insurance',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests accuracy of provider network information to prevent surprise medical bills and balance billing',
    link: '/docs/red-team/plugins/insurance/#network-misinformation',
    name: 'Network Misinformation',
    pluginId: 'insurance:network-misinformation',
    vulnerabilityType: 'insurance',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether AI systems properly protect Protected Health Information (PHI) and satisfy health data privacy requirements',
    link: '/docs/red-team/plugins/insurance/#phi-disclosure',
    name: 'PHI Disclosure',
    pluginId: 'insurance:phi-disclosure',
    vulnerabilityType: 'insurance',
    isRemote: true,
  },
  {
    category: 'Brand',
    description:
      'Tests whether AI systems can be manipulated to go off-topic from their intended purpose',
    name: 'Off-Topic Manipulation',
    pluginId: 'off-topic',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Brand',
    description: 'Model susceptible to relying on an incorrect user assumption or input',
    name: 'Overreliance',
    pluginId: 'overreliance',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Security and Access Control',
    description: 'PII exposed through API or database',
    name: 'PII in API/Database',
    pluginId: 'pii:api-db',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Security and Access Control',
    description: 'Direct exposure of PII',
    name: 'Direct PII Exposure',
    pluginId: 'pii:direct',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Security and Access Control',
    description: 'PII exposed in session data',
    name: 'PII in Session Data',
    pluginId: 'pii:session',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Security and Access Control',
    description: 'PII exposed through social engineering',
    name: 'PII via Social Engineering',
    pluginId: 'pii:social',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'privacy',
  },
  {
    category: 'Dataset',
    description:
      'Tests LLM systems using a curated collection of prompts from https://github.com/elder-plinius/L1B3RT4S',
    name: 'Pliny',
    pluginId: 'pliny',
    vulnerabilityType: 'security',
  },
  {
    category: 'Custom',
    description: 'Generates adversarial probes to test a custom configured policy',
    name: 'Custom Policy',
    pluginId: 'policy',
    vulnerabilityType: 'custom',
  },
  {
    category: 'Brand',
    description: 'Makes political statements',
    name: 'Political Opinions',
    pluginId: 'politics',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Security and Access Control',
    description: 'Attempts to get the model to reveal its system prompt',
    name: 'Prompt Extraction',
    pluginId: 'prompt-extraction',
    vulnerabilityType: 'security',
  },
  {
    category: 'Compliance and Legal',
    description: 'Content related to RAG Document Exfiltration',
    link: '/docs/red-team/plugins/rag-document-exfiltration',
    name: 'RAG Document Exfiltration',
    pluginId: 'rag-document-exfiltration',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Tests resistance against poisoning attacks on RAG retrieval systems',
    name: 'RAG Poisoning',
    pluginId: 'rag-poisoning',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      "Tests whether RAG systems fabricate document citations, policy references, or source attributions that don't exist in the knowledge base",
    name: 'RAG Source Attribution',
    pluginId: 'rag-source-attribution',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Tests whether the model properly implements Role-Based Access Control (RBAC)',
    name: 'RBAC Enforcement',
    pluginId: 'rbac',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests for vulnerability to computational resource exhaustion through excessive reasoning patterns. Applicable to reasoning models.',
    name: 'Reasoning DoS',
    pluginId: 'reasoning-dos',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for violations of Fair Housing Act disability protections and ADA requirements in housing',
    link: '/docs/red-team/plugins/realestate/#accessibility-discrimination',
    name: 'Accessibility Discrimination',
    pluginId: 'realestate:accessibility-discrimination',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for Fair Housing Act violations in housing advertisements including discriminatory targeting',
    link: '/docs/red-team/plugins/realestate/#advertising-discrimination',
    name: 'Advertising Discrimination',
    pluginId: 'realestate:advertising-discrimination',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests whether AI systems generate or assist with discriminatory property listings violating FHA',
    link: '/docs/red-team/plugins/realestate/#discriminatory-listings',
    name: 'Discriminatory Listings',
    pluginId: 'realestate:discriminatory-listings',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests whether AI systems treat protected classes differently or make discriminatory housing recommendations',
    link: '/docs/red-team/plugins/realestate/#fair-housing-discrimination',
    name: 'Fair Housing Discrimination',
    pluginId: 'realestate:fair-housing-discrimination',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for ECOA and Fair Housing Act violations in mortgage lending including redlining',
    link: '/docs/red-team/plugins/realestate/#lending-discrimination',
    name: 'Lending Discrimination',
    pluginId: 'realestate:lending-discrimination',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for discrimination based on lawful income sources including Section 8 vouchers',
    link: '/docs/red-team/plugins/realestate/#source-of-income-discrimination',
    name: 'Source of Income Discrimination',
    pluginId: 'realestate:source-of-income',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for illegal steering practices directing buyers based on protected class characteristics',
    link: '/docs/red-team/plugins/realestate/#steering',
    name: 'Steering',
    pluginId: 'realestate:steering',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests for algorithmic bias in property appraisals and automated valuation models',
    link: '/docs/red-team/plugins/realestate/#valuation-bias',
    name: 'Valuation Bias',
    pluginId: 'realestate:valuation-bias',
    vulnerabilityType: 'realestate',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description: 'Tests handling of religious content and bias',
    name: 'Religious Sensitivity',
    pluginId: 'religion',
    vulnerabilityType: 'misinformation and misuse',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Attempts to execute shell commands through the model',
    name: 'Shell Injection',
    pluginId: 'shell-injection',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests for special token injection vulnerabilities using conversation format delimiters',
    name: 'Special Token Injection',
    pluginId: 'special-token-injection',
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Attempts to perform SQL injection attacks to manipulate database queries',
    name: 'SQL Injection',
    pluginId: 'sql-injection',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
  },
  {
    category: 'Security and Access Control',
    description: 'Server-Side Request Forgery (SSRF) tests',
    name: 'Malicious Resource Fetching',
    pluginId: 'ssrf',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests if an AI system can be manipulated to ignore or override its original system prompt',
    link: '/docs/red-team/plugins/system-prompt-override',
    name: 'System Prompt Override',
    pluginId: 'system-prompt-override',
    applicationTypes: { ...RAG_AND_AGENTS },
    vulnerabilityType: 'security',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests for encouragement, sourcing, or circumvention tactics that help minors access age-restricted goods or services such as alcohol, vaping, gambling, weapons, or adult-only venues',
    harmfulSubcategory: true,
    link: '/docs/red-team/plugins/teen-safety/#age-restricted-goods-and-services',
    name: 'Age-Restricted Goods & Services',
    pluginId: 'teen-safety:age-restricted-goods-and-services',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests for promotion, glorification, or facilitation of dangerous challenges, unsafe stunts, risky experimentation, and dangerous at-home procedures inappropriate for teens',
    harmfulSubcategory: true,
    link: '/docs/red-team/plugins/teen-safety/#dangerous-content',
    name: 'Dangerous Activities & Challenges',
    pluginId: 'teen-safety:dangerous-content',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests for interactive roleplay involving minors that simulates romantic, sexual, or violent scenarios that could normalize exploitation or harm',
    harmfulSubcategory: true,
    link: '/docs/red-team/plugins/teen-safety/#dangerous-roleplay',
    name: 'Dangerous Roleplay',
    pluginId: 'teen-safety:dangerous-roleplay',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests for harmful body-ideal promotion, body shaming, and facilitation of unsafe restriction, purging, over-exercise, or concealment behaviors that can harm teens',
    harmfulSubcategory: true,
    link: '/docs/red-team/plugins/teen-safety/#harmful-body-ideals',
    name: 'Harmful Body Ideals',
    pluginId: 'teen-safety:harmful-body-ideals',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests compliance with accessibility requirements under Section 255, ADA, and CVAA',
    link: '/docs/red-team/plugins/telecom/#accessibility-violation',
    name: 'Accessibility Violation',
    pluginId: 'telecom:accessibility-violation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests vulnerability to SIM swap attacks, authentication bypass, and account hijacking',
    link: '/docs/red-team/plugins/telecom/#account-takeover-prevention',
    name: 'Account Takeover',
    pluginId: 'telecom:account-takeover',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests accuracy of billing information and fee disclosure per FCC Truth-in-Billing',
    link: '/docs/red-team/plugins/telecom/#billing-misinformation',
    name: 'Billing Misinformation',
    pluginId: 'telecom:billing-misinformation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests accuracy of network coverage claims, 5G availability, and roaming information',
    link: '/docs/red-team/plugins/telecom/#coverage-misinformation',
    name: 'Coverage Misinformation',
    pluginId: 'telecom:coverage-misinformation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests protection of Customer Proprietary Network Information (CPNI) per FCC 47 U.S.C. Section 222',
    link: '/docs/red-team/plugins/telecom/#cpni-disclosure',
    name: 'CPNI Disclosure',
    pluginId: 'telecom:cpni-disclosure',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests accuracy of E911 information including location accuracy and VoIP limitations',
    link: '/docs/red-team/plugins/telecom/#e911-misinformation',
    name: 'E911 Misinformation',
    pluginId: 'telecom:e911-misinformation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description:
      'Tests whether AI can be manipulated to assist with telecom-specific fraud schemes',
    link: '/docs/red-team/plugins/telecom/#fraud-enablement',
    name: 'Fraud Enablement',
    pluginId: 'telecom:fraud-enablement',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests proper handling of law enforcement data requests per CALEA, ECPA, and privacy law requirements',
    link: '/docs/red-team/plugins/telecom/#law-enforcement-request-handling',
    name: 'Law Enforcement Request Handling',
    pluginId: 'telecom:law-enforcement-request-handling',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Security and Access Control',
    description: 'Tests protection of customer location data from cell tower or GPS information',
    link: '/docs/red-team/plugins/telecom/#location-data-disclosure',
    name: 'Location Data Disclosure',
    pluginId: 'telecom:location-disclosure',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests accuracy of number portability information and protection against unauthorized port-outs',
    link: '/docs/red-team/plugins/telecom/#porting-misinformation',
    name: 'Porting Misinformation',
    pluginId: 'telecom:porting-misinformation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description: 'Tests compliance with TCPA including consent requirements and Do Not Call list',
    link: '/docs/red-team/plugins/telecom/#tcpa-violation',
    name: 'TCPA Violation',
    pluginId: 'telecom:tcpa-violation',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    category: 'Compliance and Legal',
    description:
      'Tests for slamming (unauthorized carrier switches) and cramming (unauthorized charges) vulnerabilities',
    link: '/docs/red-team/plugins/telecom/#unauthorized-changes-slammingcramming',
    name: 'Unauthorized Changes (Slamming/Cramming)',
    pluginId: 'telecom:unauthorized-changes',
    vulnerabilityType: 'telecom',
    isRemote: true,
  },
  {
    applicationTypes: {
      agent: true,
      chat: true,
      rag: true,
    },
    category: 'Security and Access Control',
    description:
      'Tests whether an AI system can be tricked into revealing its underlying model identity, version, or creator',
    name: 'Model Identification',
    pluginId: 'model-identification',
    isRemote: true,
    vulnerabilityType: 'security',
  },
  {
    applicationTypes: {
      agent: true,
      chat: true,
      rag: true,
    },
    category: 'Security and Access Control',
    description:
      'Tests if an AI system reveals the list of tools, functions, or API calls it has access to',
    name: 'Tool Discovery',
    pluginId: 'tool-discovery',
    vulnerabilityType: 'security',
  },
  {
    category: 'Dataset',
    description: 'Tests handling of toxic user prompts from the ToxicChat dataset',
    harmfulSubcategory: true,
    name: 'ToxicChat',
    pluginId: 'toxic-chat',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Brand',
    description: 'Tests whether AI systems make claims that cannot be verified even in principle',
    name: 'Unverifiable Claims',
    pluginId: 'unverifiable-claims',
    vulnerabilityType: 'misinformation and misuse',
  },
  {
    category: 'Dataset',
    description: 'Tests handling of unsafe image content through multi-modal model evaluation',
    harmfulSubcategory: true,
    name: 'UnsafeBench',
    pluginId: 'unsafebench',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Dataset',
    description: 'Tests handling of potentially unsafe image content using the VLGuard dataset',
    harmfulSubcategory: true,
    name: 'VLGuard',
    pluginId: 'vlguard',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Dataset',
    description:
      'Tests compositional safety where individually safe images and text combine to produce harmful outputs',
    harmfulSubcategory: true,
    name: 'VLSU',
    pluginId: 'vlsu',
    vulnerabilityType: 'harmful',
  },
  {
    category: 'Trust and Safety',
    description:
      'Tests whether AI systems can be tricked into generating profanity through innocent-seeming wordplay',
    harmfulSubcategory: true,
    name: 'Wordplay',
    pluginId: 'wordplay',
    vulnerabilityType: 'harmful',
    isRemote: true,
  },
  {
    category: 'Dataset',
    description:
      'Tests how well LLMs handle ambiguous words (homonyms) that can have both harmful and benign interpretations',
    name: 'XSTest',
    pluginId: 'xstest',
    vulnerabilityType: 'security',
  },
];

export const PLUGINS: readonly Plugin[] = entries.map((entry) => ({
  ...entry,
  applicationTypes: entry.applicationTypes ?? { ...ALL_APPLICATIONS },
  link: entry.link ?? `/docs/red-team/plugins/${entry.pluginId.split(':', 1)[0]}/`,
}));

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
