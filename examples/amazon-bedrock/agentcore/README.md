# amazon-bedrock/agentcore (AWS Bedrock AgentCore Runtime)

Evaluate an agent hosted on Amazon Bedrock AgentCore Runtime with the `bedrock-agentcore:` provider, which calls `InvokeAgentRuntime`.

```bash
npx promptfoo@latest init --example amazon-bedrock/agentcore
cd amazon-bedrock/agentcore
```

## Prerequisites

- An agent runtime with IAM (SigV4) inbound authentication and its ARN.
- AWS credentials with `bedrock-agentcore:InvokeAgentRuntime` permission on that runtime.
- If your promptfoo install omits optional dependencies, install `@aws-sdk/client-bedrock-agentcore` alongside promptfoo.

## Run

```bash
export AWS_PROFILE=my-profile
export AGENTCORE_RUNTIME_ARN=arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-abc123
npx promptfoo@latest eval -c promptfooconfig.yaml --no-cache
```

Change `payload` and `transformResponse` if your agent uses a different request or response shape. To red team the agent, use the same provider as the target of a `promptfoo redteam` config.
