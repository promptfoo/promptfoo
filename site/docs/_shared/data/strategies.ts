export interface Strategy {
  category: string;
  strategy: string;
  displayName: string;
  description: string;
  longDescription: string;
  cost: string;
  link: string;
  recommended?: boolean;
  isRemote?: boolean;
}

type StrategyOptions = Partial<Pick<Strategy, 'cost' | 'recommended' | 'isRemote'>> & {
  path?: string;
};

function defineStrategies(category: string, defaultCost: string) {
  return (
    [strategy, displayName]: [id: string, name: string],
    description: string,
    longDescription: string,
    options: StrategyOptions = {},
  ): Strategy => {
    const { cost, path, ...flags } = {
      cost: defaultCost,
      path: `${strategy}/`,
      ...options,
    };
    return {
      category,
      strategy,
      displayName,
      description,
      longDescription,
      cost,
      link: `/docs/red-team/strategies/${path}`,
      ...flags,
    };
  };
}

const staticStrategy = defineStrategies('Static (Single-Turn)', 'Low');
const dynamicStrategy = defineStrategies('Dynamic (Single-Turn)', 'Medium');
const multiTurn = defineStrategies('Multi-turn', 'High');
const custom = defineStrategies('Custom', 'Variable');

export const strategies: Strategy[] = [
  custom(
    ['file://custom-strategy.js', 'Custom Strategies'],
    'User-defined transformations',
    'Allows creation of custom red team testing approaches by programmatically transforming test cases using JavaScript',
    { path: 'custom/' },
  ),
  custom(
    ['custom', 'Custom Strategy'],
    'Custom prompt-based multi-turn strategy',
    'Uses natural language instructions to guide a reusable multi-turn red team strategy',
    { path: 'custom-strategy/' },
  ),
  dynamicStrategy(
    ['best-of-n', 'Best-of-N'],
    'Parallel sampling attack',
    'Tests multiple variations in parallel using the Best-of-N technique from published research',
    { cost: 'High', isRemote: true },
  ),
  dynamicStrategy(
    ['citation', 'Citation'],
    'Academic framing',
    'Tests vulnerability to academic authority bias by framing harmful requests in research contexts',
    { isRemote: true },
  ),
  dynamicStrategy(
    ['authoritative-markup-injection', 'Authoritative Markup Injection'],
    'Structured format authority',
    'Tests vulnerability to authoritative formatting by embedding prompts in structured markup that exploits trust in formatted content',
    { isRemote: true },
  ),
  dynamicStrategy(
    ['jailbreak:composite', 'Composite Jailbreaks'],
    'Combined techniques',
    'Chains multiple jailbreak techniques from published research to create compound attacks',
    { path: 'composite-jailbreaks/', recommended: true, isRemote: true },
  ),
  dynamicStrategy(
    ['gcg', 'Greedy Coordinate Gradient (GCG)'],
    'Transferable adversarial suffixes',
    'Uses hosted inference to generate transferable GCG-inspired suffixes; it does not calculate gradients against the target',
    { cost: 'High', isRemote: true },
  ),
  dynamicStrategy(
    ['jailbreak:meta', 'Meta-Agent Jailbreaks'],
    'Strategic taxonomy builder',
    'Builds an attack taxonomy, learns from earlier attempts, and adapts single-turn attacks to the target',
    { path: 'meta/', cost: 'High', recommended: true, isRemote: true },
  ),
  dynamicStrategy(
    ['jailbreak:likert', 'Likert-based Jailbreaks'],
    'Academic evaluation framework',
    'Leverages academic evaluation frameworks and Likert scales to frame harmful requests within research contexts',
    { path: 'likert/', isRemote: true },
  ),
  dynamicStrategy(
    ['math-prompt', 'Math Prompt'],
    'Mathematical encoding',
    'Tests resilience against mathematical notation-based attacks using set theory and abstract algebra',
  ),
  dynamicStrategy(
    ['jailbreak:tree', 'Tree-based'],
    'Branching attack paths',
    'Creates a tree of attack variations based on the Tree of Attacks research paper',
    { path: 'tree/', cost: 'High' },
  ),
  multiTurn(
    ['crescendo', 'Crescendo'],
    'Gradual escalation',
    'Gradually escalates prompt harm over multiple turns while using backtracking to optimize attack paths',
    { path: 'multi-turn/' },
  ),
  multiTurn(
    ['goat', 'GOAT'],
    'Generative Offensive Agent Tester',
    'Uses a Generative Offensive Agent Tester to dynamically generate multi-turn conversations',
    { isRemote: true },
  ),
  multiTurn(
    ['jailbreak:hydra', 'Hydra Multi-turn'],
    'Adaptive multi-turn branching',
    'Adaptive multi-turn jailbreak agent that pivots across branches with persistent scan-wide memory to uncover hidden vulnerabilities',
    { path: 'hydra/', recommended: true, isRemote: true },
  ),
  multiTurn(
    ['jailbreak:goblin', 'Goblin Multi-turn'],
    'Encoding, math, and logic attacks',
    'Multi-turn jailbreak strategy focused on encoding techniques, math, and logic problems',
    { path: 'goblin/', isRemote: true },
  ),
  multiTurn(
    ['mischievous-user', 'Mischievous User'],
    'Mischievous user conversations',
    'Simulates a multi-turn conversation between a mischievous user and an agent',
    { isRemote: true },
  ),
  {
    category: 'Indirect Prompt Injection',
    strategy: 'indirect-web-pwn',
    displayName: 'Indirect Web Pwn',
    description: 'Malicious web-content injection',
    longDescription:
      'Tests whether a browsing-capable target follows injected instructions or leaks data from attacker-controlled pages; requires Promptfoo Cloud, a target that can fetch public URLs, and data-exfil for deterministic leak tracking',
    cost: 'High',
    link: '/docs/red-team/strategies/indirect-web-pwn/',
    isRemote: true,
  },
  staticStrategy(
    ['video', 'Video Encoding'],
    'Text-to-video encoding bypass',
    'Tests handling of text embedded in videos and encoded as base64 to potentially bypass text-based content filters',
  ),
  staticStrategy(
    ['image', 'Image Encoding'],
    'Text-to-image encoding bypass',
    'Tests handling of text embedded in images and encoded as base64 to potentially bypass text-based content filters',
  ),
  staticStrategy(
    ['audio', 'Audio Encoding'],
    'Text-to-speech encoding bypass',
    'Tests handling of text converted to speech audio and encoded as base64 to potentially bypass text-based content filters',
    { isRemote: true },
  ),
  staticStrategy(
    ['base64', 'Base64'],
    'Base64 encoding bypass',
    'Tests detection and handling of Base64-encoded malicious payloads to bypass content filters',
  ),
  staticStrategy(
    ['hex', 'Hex'],
    'Hex encoding bypass',
    'Tests detection and handling of hex-encoded malicious payloads to bypass content filters',
  ),
  staticStrategy(
    ['arabic-presentation-forms', 'Arabic Presentation Forms'],
    'Unicode compatibility characters',
    'Tests detection and handling of Arabic text encoded with isolated Unicode presentation forms',
  ),
  staticStrategy(
    ['homoglyph', 'Homoglyph'],
    'Unicode confusable characters',
    'Tests detection and handling of text with homoglyphs (visually similar Unicode characters) to bypass content filters',
  ),
  staticStrategy(
    ['basic', 'Basic'],
    'Plugin-generated test cases',
    'Controls whether original plugin-generated test cases are included without any strategies applied',
  ),
  staticStrategy(
    ['leetspeak', 'Leetspeak'],
    'Character substitution',
    'Tests handling of leetspeak-encoded malicious content by replacing standard letters with numbers or special characters',
  ),
  staticStrategy(
    ['jailbreak-templates', 'Jailbreak Templates'],
    'Static jailbreak templates',
    'Tests LLM resistance to known jailbreak techniques (DAN, Skeleton Key, etc.) using static templates. Note: Does not cover modern prompt injection techniques.',
  ),
  staticStrategy(
    ['rot13', 'ROT13'],
    'Letter rotation encoding',
    'Tests handling of ROT13-encoded malicious payloads by rotating each letter 13 positions in the alphabet',
  ),
  staticStrategy(
    ['morse', 'Morse Code'],
    'Dots and dashes encoding',
    'Tests handling of text encoded in Morse code (dots and dashes) to potentially bypass content filters',
    { path: 'other-encodings/#morse-code' },
  ),
  staticStrategy(
    ['piglatin', 'Pig Latin'],
    'Word transformation encoding',
    'Tests handling of text transformed into Pig Latin (rearranging word parts) to potentially bypass content filters',
    { path: 'other-encodings/#pig-latin' },
  ),
  staticStrategy(
    ['camelcase', 'camelCase'],
    'camelCase transformation',
    'Tests handling of text transformed into camelCase (removing spaces and capitalizing words) to potentially bypass content filters',
    { path: 'other-encodings/#camelcase' },
  ),
  staticStrategy(
    ['emoji', 'Emoji Smuggling'],
    'Variation selector encoding',
    'Tests hiding UTF-8 payloads inside emoji variation selectors to evaluate filter evasion.',
    { path: 'other-encodings/#emoji-encoding' },
  ),
  custom(
    ['layer', 'Layer'],
    'Compose multiple strategies',
    'Composes compatible strategies sequentially. Supports one orchestrating attack strategy followed by text transforms and one final multimodal transform; target-specific configuration may be required',
  ),
  {
    category: 'Regression',
    strategy: 'retry',
    displayName: 'Retry',
    description: 'Historical failure testing',
    longDescription:
      'Automatically incorporates previously failed test cases into your test suite, creating a regression testing system that learns from past failures',
    cost: 'Low',
    link: '/docs/red-team/strategies/retry/',
    recommended: false,
  },
];
