// The Terra, Luna, and Cyber cards list the same GovCloud rates for Mantle In-Region and Runtime Geo CRIS.
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-56-terra.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-56-luna.html
// https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-56-cyber.html
const INPUT_RATES = new Map([
  ['gpt-5.6-terra', 2.7],
  ['gpt-5.6-luna', 0.27],
  ['gpt-5.6-cyber', 16.875],
]);

export function getBedrockGovCloudTextRates(model: string, inputTokens: number) {
  const long = inputTokens > 272_000;
  const inputPerMillion = INPUT_RATES.get(model);
  if (inputPerMillion === undefined || (model === 'gpt-5.6-cyber' && long)) {
    return undefined;
  }
  const input = (inputPerMillion * (long ? 2 : 1)) / 1e6;
  return {
    input,
    cachedInput: input * 0.1,
    cacheWriteInput: input * 1.25,
    output: (inputPerMillion * (long ? 9 : 6)) / 1e6,
  };
}
