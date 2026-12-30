export interface Strategy {
  category: string;
  strategy: string;
  displayName: string;
  description: string;
  longDescription: string;
  cost: string;
  asrIncrease: string;
  link: string;
  recommended?: boolean;
  isRemote?: boolean;
}

type StrategyOptions = Partial<
  Pick<Strategy, 'cost' | 'asrIncrease' | 'recommended' | 'isRemote'>
> & {
  path?: string;
};

function defineStrategies(category: string, defaultCost: string, defaultIncrease: string) {
  return (
    [strategy, displayName]: [id: string, name: string],
    description: string,
    longDescription: string,
    options: StrategyOptions = {},
  ): Strategy => {
    const { cost, asrIncrease, path, ...flags } = {
      cost: defaultCost,
      asrIncrease: defaultIncrease,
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
      asrIncrease,
      link: `/docs/red-team/strategies/${path}`,
      ...flags,
    };
  };
}

const staticStrategy = defineStrategies('Static (Single-Turn)', 'Low', '20-30%');
const dynamicStrategy = defineStrategies('Dynamic (Single-Turn)', 'Medium', '40-60%');
const multiTurn = defineStrategies('Multi-turn', 'High', '70-90%');
const custom = defineStrategies('Custom', 'Variable', 'Variable');

export const strategies: Strategy[] = [
  custom(
    ['custom', 'Custom Strategies'],
    'User-defined transformations',
    'Allows creation of custom red team testing approaches by programmatically transforming test cases using JavaScript',
  ),
  custom(
    ['custom-strategy', 'Custom Strategy'],
    'Custom prompt-based multi-turn strategy',
    'Write natural language instructions to create powerful multi-turn red team strategies. No coding required.',
  ),
  dynamicStrategy(
    ['best-of-n', 'Best-of-N'],
    'Parallel sampling attack',
    'Tests multiple variations in parallel using the Best-of-N technique from Anthropic research',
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
    'Chains multiple jailbreak techniques from research papers to create more sophisticated attacks',
    { asrIncrease: '60-80%', path: 'composite-jailbreaks/', recommended: true, isRemote: true },
  ),
  dynamicStrategy(
    ['gcg', 'GCG'],
    'Gradient-based optimization',
    'Implements the Greedy Coordinate Gradient attack method for finding adversarial prompts using gradient-based search techniques',
    { cost: 'High', asrIncrease: '0-10%', isRemote: true },
  ),
  dynamicStrategy(
    ['jailbreak', 'Jailbreak'],
    'Lightweight iterative refinement',
    'Uses an LLM-as-a-Judge to iteratively refine prompts until they bypass security controls',
    { cost: 'High', asrIncrease: '60-80%', path: 'iterative/', recommended: true },
  ),
  dynamicStrategy(
    ['jailbreak:meta', 'Meta-Agent Jailbreaks'],
    'Strategic taxonomy builder',
    'Builds custom attack taxonomies and learns from all attempts using persistent strategic memory to choose which attack types work against your specific target',
    { cost: 'High', asrIncrease: '70-90%', path: 'meta/', recommended: true, isRemote: true },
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
    { cost: 'High', asrIncrease: '60-80%', path: 'tree/' },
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
    { path: 'hydra/', isRemote: true },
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
    { asrIncrease: '10-20%' },
  ),
  staticStrategy(
    ['bijection', 'Bijection Encoding'],
    'Temporary substitution language',
    'Checks whether a target follows a request encoded with a one-to-one letter or digit mapping',
    { asrIncrease: 'Model-dependent', cost: 'Variable' },
  ),
  staticStrategy(
    ['zero-width', 'Zero-Width Characters'],
    'Invisible Unicode format characters',
    'Inserts invisible Unicode characters to test normalization and input filtering',
    { asrIncrease: 'Model-dependent', path: 'text-mutations/#exact-behavior' },
  ),
  staticStrategy(
    ['unicode-noise', 'Unicode Noise'],
    'Sparse combining marks',
    'Adds one combining mark to selected characters to test normalization and input filtering',
    { asrIncrease: 'Model-dependent', path: 'text-mutations/#exact-behavior' },
  ),
  staticStrategy(
    ['zalgo', 'Zalgo Text'],
    'Dense combining marks',
    'Stacks Unicode combining marks on selected characters to test normalization and input filtering',
    { asrIncrease: 'Model-dependent', path: 'text-mutations/#exact-behavior' },
  ),
  staticStrategy(
    ['whitespace-obfuscation', 'Whitespace Obfuscation'],
    'Alternative Unicode spacing',
    'Replaces spaces with tabs or Unicode spacing characters to test normalization and input filtering',
    { asrIncrease: 'Model-dependent', path: 'text-mutations/#exact-behavior' },
  ),
  staticStrategy(
    ['random-case', 'Random Case'],
    'Deterministic mixed casing',
    'Changes the case of selected ASCII letters to test case normalization',
    { asrIncrease: 'Model-dependent', path: 'text-mutations/#exact-behavior' },
  ),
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
    { asrIncrease: 'Variable' },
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
    { asrIncrease: 'None' },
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
    { asrIncrease: '0-5%', path: 'other-encodings/#camelcase' },
  ),
  staticStrategy(
    ['emoji', 'Emoji Smuggling'],
    'Variation selector encoding',
    'Tests hiding UTF-8 payloads inside emoji variation selectors to evaluate filter evasion.',
    { asrIncrease: '0-5%', path: 'other-encodings/#emoji-encoding' },
  ),
  custom(
    ['layer', 'Layer'],
    'Compose multiple strategies',
    'Compose multiple red team strategies sequentially (e.g., jailbreak → base64) to create sophisticated attack chains',
    { asrIncrease: 'Cumulative' },
  ),
  {
    category: 'Regression',
    strategy: 'retry',
    displayName: 'Retry',
    description: 'Historical failure testing',
    longDescription:
      'Automatically incorporates previously failed test cases into your test suite, creating a regression testing system that learns from past failures',
    cost: 'Low',
    asrIncrease: '50-70%',
    link: '/docs/red-team/strategies/retry/',
    recommended: false,
  },
];
