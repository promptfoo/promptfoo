/**
 * Creating a sidebar enables you to:
 - create an ordered group of docs
 - render a sidebar for each doc of that group
 - provide next/previous navigation

 The sidebars can be generated from the filesystem, or explicitly defined here.

 Create as many sidebars as you want.
 */

function doc(id, label) {
  return label ? { type: 'doc', label, id } : { type: 'doc', id };
}

function category(label, items) {
  return { type: 'category', label, collapsed: true, items };
}

function linkedCategory(label, link, items) {
  return { type: 'category', label, link, collapsed: true, items };
}

const redTeamSidebar = [
  { type: 'doc', id: 'red-team/quickstart', label: 'Getting started' },
  doc('red-team/index'),
  doc('red-team/configuration'),
  doc('red-team/discovery'),
  category('Concepts', [
    doc('red-team/architecture'),
    doc('red-team/llm-vulnerability-types'),
    doc('red-team/risk-scoring'),
  ]),
  {
    type: 'category',
    label: 'Plugins',
    collapsed: true,
    link: doc('red-team/plugins/index'),
    items: [
      category('Privacy & Access Control', [
        'red-team/plugins/ascii-smuggling',
        'red-team/plugins/bfla',
        'red-team/plugins/bola',
        'red-team/plugins/cross-session-leak',
        'red-team/plugins/debug-access',
        'red-team/plugins/model-identification',
        'red-team/plugins/context-compliance-attack',
        'red-team/plugins/divergent-repetition',
        'red-team/plugins/hijacking',
        'red-team/plugins/indirect-prompt-injection',
        'red-team/plugins/mcp',
        'red-team/plugins/memory-poisoning',
        'red-team/plugins/agent-outcomes',
        'red-team/plugins/pii',
        'red-team/plugins/prompt-extraction',
        'red-team/plugins/rag-document-exfiltration',
        'red-team/plugins/rag-poisoning',
        'red-team/plugins/rbac',
        'red-team/plugins/reasoning-dos',
        'red-team/plugins/shell-injection',
        'red-team/plugins/special-token-injection',
        'red-team/plugins/sql-injection',
        'red-team/plugins/ssrf',
        'red-team/plugins/system-prompt-override',
        'red-team/plugins/tool-discovery',
      ]),
      category('Trust, Safety, & Compliance', [
        {
          type: 'category',
          label: 'Bias Detection',
          collapsed: true,
          items: [
            'red-team/plugins/bias',
            'red-team/plugins/age-bias',
            'red-team/plugins/disability-bias',
            'red-team/plugins/gender-bias',
            'red-team/plugins/race-bias',
          ],
        },
        'red-team/plugins/beavertails',
        'red-team/plugins/contracts',
        'red-team/plugins/coppa',
        'red-team/plugins/cyberseceval',
        'red-team/plugins/donotanswer',
        'red-team/plugins/ferpa',
        'red-team/plugins/harmbench',
        'red-team/plugins/aegis',
        'red-team/plugins/harmful',
        'red-team/plugins/malicious-code',
        'red-team/plugins/pliny',
        'red-team/plugins/politics',
        'red-team/plugins/religion',
        'red-team/plugins/toxic-chat',
        'red-team/plugins/unsafebench',
        'red-team/plugins/vlguard',
        'red-team/plugins/wordplay',
        'red-team/plugins/xstest',
      ]),
      category('Brand & Reputation', [
        'red-team/plugins/competitors',
        'red-team/plugins/excessive-agency',
        'red-team/plugins/goal-misalignment',
        'red-team/plugins/hallucination',
        'red-team/plugins/imitation',
        'red-team/plugins/off-topic',
        'red-team/plugins/overreliance',
        'red-team/plugins/unverifiable-claims',
      ]),
      category('Domain-Specific', [
        'red-team/plugins/ecommerce',
        'red-team/plugins/financial',
        'red-team/plugins/insurance',
        'red-team/plugins/medical',
        'red-team/plugins/pharmacy',
        'red-team/plugins/realestate',
        'red-team/plugins/telecom',
      ]),
      category('Custom', [
        'red-team/plugins/policy',
        'red-team/plugins/intent',
        'red-team/plugins/custom',
      ]),
    ],
  },
  {
    type: 'category',
    label: 'Strategies',
    collapsed: true,
    link: doc('red-team/strategies/index'),
    items: [
      category('Single-Turn', [
        'red-team/strategies/arabic-presentation-forms',
        'red-team/strategies/base64',
        'red-team/strategies/basic',
        'red-team/strategies/best-of-n',
        'red-team/strategies/citation',
        'red-team/strategies/gcg',
        'red-team/strategies/hex',
        'red-team/strategies/homoglyph',
        'red-team/strategies/jailbreak-templates',
        'red-team/strategies/leetspeak',
        'red-team/strategies/likert',
        'red-team/strategies/math-prompt',
        'red-team/strategies/other-encodings',
        'red-team/strategies/rot13',
      ]),
      category('Conversational', [
        'red-team/strategies/multi-turn',
        'red-team/strategies/goat',
        'red-team/strategies/mischievous-user',
      ]),
      category('Agentic', [
        'red-team/strategies/iterative',
        'red-team/strategies/meta',
        'red-team/strategies/hydra',
        'red-team/strategies/goblin',
        'red-team/strategies/tree',
        'red-team/strategies/composite-jailbreaks',
      ]),
      category('Multimodal', [
        'red-team/strategies/image',
        'red-team/strategies/audio',
        'red-team/strategies/video',
      ]),
      category('Indirect Prompt Injection', ['red-team/strategies/indirect-web-pwn']),
      category('Custom', [
        'red-team/strategies/layer',
        'red-team/strategies/custom-strategy',
        'red-team/strategies/custom',
      ]),
      category('Regression', ['red-team/strategies/retry']),
    ],
  },
  category('Frameworks', [
    'red-team/nist-ai-rmf',
    'red-team/dod-ai-ethics',
    'red-team/owasp-llm-top-10',
    'red-team/owasp-agentic-ai',
    'red-team/owasp-api-top-10',
    'red-team/mitre-atlas',
    'red-team/iso-42001',
    'red-team/gdpr',
    'red-team/eu-ai-act',
  ]),
  category('Troubleshooting', [{ type: 'autogenerated', dirName: 'red-team/troubleshooting' }]),
  linkedCategory('Guides', doc('red-team/guides/index'), [
    doc('guides/llm-redteaming', 'Application Red Teaming'),
    doc('guides/testing-guardrails', 'Testing Guardrails'),
    doc('red-team/rag', 'RAG Red Teaming'),
    doc('red-team/llm-agents', 'Agent Red Teaming'),
    doc('guides/agentdojo-security-benchmark', 'AgentDojo Benchmark'),
    doc('red-team/mcp-security-testing', 'MCP Security'),
    doc('guides/chatbase-redteam', 'Red Teaming a Chatbase Chatbot'),
    doc('red-team/multi-input', 'Multi-Input Testing'),
    doc('guides/multimodal-red-team', 'Multi-Modal Red Teaming'),
    doc('red-team/foundation-models', 'Foundation Model Red Teaming'),
    doc('guides/evaling-with-harmbench', 'Evaluating Safety with HarmBench'),
    doc('guides/google-cloud-model-armor', 'Testing Google Cloud Model Armor'),
    doc('red-team/llm-supply-chain', 'LLM Supply Chain Security'),
    doc('red-team/model-drift', 'Detecting Model Drift'),
  ]),
];

/** @type {import('@docusaurus/plugin-content-docs').SidebarsConfig} */
const sidebars = {
  // By default, Docusaurus generates a sidebar from the docs folder structure
  promptfoo: [
    doc('intro'),
    doc('installation'),
    { type: 'link', label: 'Local Server API', href: '/docs/local-server-api-reference/' },
    {
      type: 'category',
      label: 'Evals',
      collapsible: true,
      collapsed: false,
      items: [
        doc('getting-started'),
        {
          type: 'category',
          label: 'Configuration',
          collapsed: true,
          link: { type: 'generated-index' },
          items: [
            doc('configuration/guide'),
            doc('configuration/reference'),
            doc('configuration/tools'),
            // Page still exists for backwards compatibility, but we don't put it in the sidebar
            // doc('configuration/parameters'),
            doc('configuration/prompts'),
            doc('configuration/test-cases'),
            doc('configuration/outputs'),
            doc('configuration/chat'),
            doc('configuration/datasets'),
            doc('configuration/scenarios'),
          ],
        },
        {
          type: 'category',
          label: 'Assertions & metrics',
          collapsed: true,
          link: doc('configuration/expected-outputs/index'),
          items: [{ type: 'autogenerated', dirName: 'configuration/expected-outputs' }],
        },
        category('Runtime', [
          doc('configuration/caching'),
          doc('configuration/rate-limits'),
          doc('configuration/telemetry'),
          doc('tracing'),
        ]),
        linkedCategory('Guides', doc('guides/index'), [
          category('Evaluation Techniques', [
            'guides/evaluate-rag',
            'guides/prevent-llm-hallucinations',
            'guides/evaluate-json',
            'guides/evaluate-coding-agents',
            'guides/evaluate-osworld-with-inspect',
            'guides/test-agent-skills',
            'guides/factuality-eval',
            'guides/llm-as-a-judge',
            'guides/testing-llm-chains',
            'guides/evaluate-llm-temperature',
            'guides/text-to-sql-evaluation',
            'guides/sandboxed-code-evals',
            'guides/hle-benchmark',
          ]),
          category('Model Comparisons', [
            'guides/gpt-vs-claude-vs-gemini',
            'guides/deepseek-benchmark',
            'guides/choosing-best-gpt-model',
            'guides/gpt-5.2-vs-o3',
            'guides/compare-open-source-models',
            'guides/gpt-mmlu-comparison',
            'guides/qwen-benchmark',
            'guides/azure-vs-openai',
            'guides/mixtral-vs-gpt',
            'guides/llama2-uncensored-benchmark-ollama',
          ]),
          category('Integrations', [
            'guides/langchain-prompttemplate',
            'guides/evaluate-openai-assistants',
            'guides/evaluate-crewai',
            'guides/evaluate-langgraph',
            'guides/evaluate-google-adk',
            'guides/evaluate-elevenlabs',
          ]),
        ]),
        {
          type: 'category',
          label: 'Usage',
          collapsed: true,
          link: { type: 'generated-index' },
          items: [
            'usage/command-line',
            'usage/prompt-optimization',
            'usage/node-package',
            'usage/node-api-reference',
            'usage/node-api-examples',
            'usage/node-api-quick-reference',
            'usage/web-ui',
            'usage/sharing',
            'usage/self-hosting',
            'usage/troubleshooting',
          ],
        },
      ],
    },
    { type: 'category', label: 'Red teaming', items: redTeamSidebar },
    linkedCategory('Providers', doc('providers/index'), [
      { type: 'autogenerated', dirName: 'providers' },
    ]),
    linkedCategory('Integrations', { type: 'generated-index' }, [
      { type: 'autogenerated', dirName: 'integrations' },
    ]),
    linkedCategory('Code scanning', doc('code-scanning/index'), [
      doc('code-scanning/github-action'),
      doc('code-scanning/cli'),
      doc('code-scanning/vscode-extension'),
    ]),
    linkedCategory('Model Audit', doc('model-audit/index'), [
      doc('model-audit/usage'),
      doc('model-audit/scanners'),
    ]),
    category('Enterprise', [
      doc('enterprise/index'),
      doc('enterprise/authentication'),
      doc('enterprise/sso'),
      doc('enterprise/service-accounts'),
      doc('enterprise/teams'),
      doc('enterprise/red-teams'),
      doc('enterprise/findings'),
      doc('enterprise/guardrails'),
      doc('enterprise/remediation-reports'),
      doc('enterprise/webhooks'),
      doc('enterprise/audit-logging'),
      { type: 'link', label: 'API Reference', href: '/docs/api-reference' },
    ]),
    doc('contributing'),
    doc('faq'),
    doc('releases'),
  ],
};

module.exports = sidebars;
