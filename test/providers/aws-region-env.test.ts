import { expect, it } from 'vitest';
import { AwsBedrockAgentsProvider } from '../../src/providers/bedrock/agents';
import { resolveBedrockMantleRegion } from '../../src/providers/bedrock/mantle';
import { SageMakerCompletionProvider } from '../../src/providers/sagemaker';
import { mockProcessEnv } from '../util/utils';

it('uses AWS_REGION for GovCloud when the service-specific setting is absent', ({
  onTestFinished,
}) => {
  const region = 'us-gov-east-1';
  onTestFinished(
    mockProcessEnv({
      AWS_BEDROCK_REGION: undefined,
      AWS_REGION: region,
      AWS_DEFAULT_REGION: undefined,
    }),
  );
  const agent = new AwsBedrockAgentsProvider('fixture', {
    config: { agentId: 'fixture', agentAliasId: 'alias' },
  });
  const endpoint = new SageMakerCompletionProvider('fixture', { config: { modelType: 'custom' } });
  expect(agent.getRegion()).toBe(region);
  expect(resolveBedrockMantleRegion({}, undefined, 'us-east-1')).toBe(region);
  expect(endpoint.getRegion()).toBe(region);
});
