// USD per million tokens. AmazonBedrock price list version 20261223182958.
// https://pricing.us-east-1.amazonaws.com/offers/v1.0/aws/AmazonBedrock/20261223182958/index.csv
// Pair only plain on-demand input-tokens and output-tokens meters within each region.
// The Voxtral Small 24B Runtime meter is named Voxtral-Mini-24B-2507.
type RegionalRate = readonly [regions: readonly string[], input: number, output: number];

const US = ['us-east-1', 'us-east-2', 'us-west-2'];
const TOKYO_SAO_PAULO = ['ap-northeast-1', 'sa-east-1'];
const MILAN_DUBLIN = ['eu-south-1', 'eu-west-1'];
const OTHER_MARKETS = [...TOKYO_SAO_PAULO, ...MILAN_DUBLIN, 'ap-south-1'];

export const STANDARD_RUNTIME_RATES = new Map(
  Object.entries<RegionalRate[]>({
    'meta.llama3-70b-instruct-v1:0': [
      [['us-east-1', 'us-gov-west-1', 'us-west-2'], 2.65, 3.5],
      [['ca-central-1'], 3.05, 4.03],
      [['ap-south-1'], 3.18, 4.2],
      [['eu-west-2'], 3.45, 4.55],
      [['sa-east-1'], 4.45, 5.88],
    ],
    'meta.llama3-8b-instruct-v1:0': [
      [['us-east-1', 'us-gov-west-1', 'us-west-2'], 0.3, 0.6],
      [['ca-central-1'], 0.35, 0.69],
      [['ap-south-1'], 0.36, 0.72],
      [['eu-west-2'], 0.39, 0.78],
      [['sa-east-1'], 0.5, 1.01],
    ],
    'mistral.devstral-2-123b': [
      [US, 0.4, 2],
      [['ap-southeast-2'], 0.41, 2.06],
      [[...OTHER_MARKETS, 'ap-southeast-3', 'eu-central-1', 'eu-north-1'], 0.48, 2.4],
      [['eu-west-2'], 0.62, 3.1],
    ],
    'mistral.magistral-small-2509': [
      [US, 0.5, 1.5],
      [[...MILAN_DUBLIN, 'ap-south-1'], 0.59, 1.76],
      [TOKYO_SAO_PAULO, 0.61, 1.82],
      [['eu-west-2'], 0.78, 2.33],
    ],
    'mistral.ministral-3-14b-instruct': [
      [US, 0.2, 0.2],
      [MILAN_DUBLIN, 0.23, 0.23],
      [[...TOKYO_SAO_PAULO, 'ap-south-1'], 0.24, 0.24],
      [['eu-west-2'], 0.31, 0.31],
    ],
    'mistral.ministral-3-3b-instruct': [
      [US, 0.1, 0.1],
      [OTHER_MARKETS, 0.12, 0.12],
      [['eu-west-2'], 0.16, 0.16],
    ],
    'mistral.ministral-3-8b-instruct': [
      [US, 0.15, 0.15],
      [OTHER_MARKETS, 0.18, 0.18],
      [['eu-west-2'], 0.23, 0.23],
    ],
    'mistral.mistral-large-3-675b-instruct': [
      [US, 0.5, 1.5],
      [['ap-south-1'], 0.59, 1.76],
      [TOKYO_SAO_PAULO, 0.61, 1.82],
    ],
    'mistral.voxtral-mini-3b-2507': [
      [US, 0.04, 0.04],
      [OTHER_MARKETS, 0.05, 0.05],
      [['eu-west-2'], 0.06, 0.06],
    ],
    'mistral.voxtral-small-24b-2507': [
      [US, 0.1, 0.3],
      [[...MILAN_DUBLIN, 'ap-south-1'], 0.12, 0.35],
      [TOKYO_SAO_PAULO, 0.12, 0.36],
      [['eu-west-2'], 0.16, 0.47],
    ],
    'openai.gpt-oss-safeguard-120b': [
      [US, 0.15, 0.6],
      [MILAN_DUBLIN, 0.18, 0.7],
      [['ap-south-1'], 0.18, 0.71],
      [TOKYO_SAO_PAULO, 0.18, 0.73],
      [['eu-west-2'], 0.23, 0.93],
    ],
    'openai.gpt-oss-safeguard-20b': [
      [US, 0.07, 0.2],
      [MILAN_DUBLIN, 0.08, 0.23],
      [[...TOKYO_SAO_PAULO, 'ap-south-1'], 0.08, 0.24],
      [['eu-west-2'], 0.11, 0.31],
    ],
  }),
);
