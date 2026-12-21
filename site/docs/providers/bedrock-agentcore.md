---
title: AWS Bedrock AgentCore
description: Evaluate and red team agents hosted on Amazon Bedrock AgentCore Runtime through InvokeAgentRuntime with AWS credentials, custom payloads and sessions.
sidebar_label: AWS Bedrock AgentCore
---

# AWS Bedrock AgentCore

The `bedrock-agentcore:` provider sends each prompt to an agent hosted on [Amazon Bedrock AgentCore Runtime](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agents-tools-runtime.html) through [`InvokeAgentRuntime`](https://docs.aws.amazon.com/bedrock-agentcore/latest/APIReference/API_InvokeAgentRuntime.html). For Agents Classic deployments, use the [AWS Bedrock Agents](./bedrock-agents.md) provider.

## Prerequisites

- An agent runtime that uses IAM (SigV4) inbound authentication. Runtimes configured with a JWT authorizer are not supported.
- Caller IAM permission for `bedrock-agentcore:InvokeAgentRuntime` on the runtime and its endpoint.
- If your promptfoo install omits optional dependencies, install `@aws-sdk/client-bedrock-agentcore` alongside promptfoo.

Credentials resolve as for the other Bedrock providers: `accessKeyId`/`secretAccessKey`, `profile` (SSO), or the AWS default chain, such as `AWS_PROFILE`. The region always comes from the runtime ARN.

## Basic Configuration

```yaml title="promptfooconfig.yaml"
prompts:
  - '{{query}}'
providers:
  - id: bedrock-agentcore:arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-abc123
    config:
      transformResponse: output.result
tests:
  - vars:
      query: What can you help me with?
```

By default the request body is `{"prompt": "<prompt>"}`, the convention of the AgentCore starter toolkit, and the output is the response body as text. A body that is a JSON string is decoded, and `text/event-stream` responses are joined from their `data:` events.

## Configuration Options

| Option                                           | Description                                                                                                                   |
| ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `payload`                                        | Request body sent as JSON. Its strings are rendered with `{{prompt}}` and the test vars. Default: `{ prompt: '{{prompt}}' }`. |
| `qualifier`                                      | Runtime endpoint name. AgentCore uses `DEFAULT` when omitted.                                                                 |
| `sessionId`                                      | Runtime session ID, at least 33 characters. A `sessionId` test var takes precedence; otherwise each call gets a new UUID.     |
| `transformResponse`                              | Expression or `file://` function that receives the parsed body as `output`, such as `output.result`.                          |
| `profile`                                        | AWS SSO profile name.                                                                                                         |
| `accessKeyId`, `secretAccessKey`, `sessionToken` | Explicit AWS credentials.                                                                                                     |

Agents that read other fields can receive test vars:

```yaml
providers:
  - id: bedrock-agentcore:arn:aws:bedrock-agentcore:us-east-1:123456789012:runtime/my_agent-abc123
    config:
      qualifier: prod
      payload:
        prompt: '{{prompt}}'
        user_id: '{{user_id}}'
      transformResponse: output.result
```

## Sessions and Red Teaming

Each response returns its `runtimeSessionId` as `sessionId`. Multi-turn red team strategies with `stateful: true` send it back as the `sessionId` var, so every turn of a conversation reaches the same runtime session. Without `stateful`, strategies resend the conversation history in each prompt and every call opens a new session.

The provider does not cache responses, because an agent invocation can have side effects. Agents with tools that change data should be tested in a non-production account.

## See Also

- [AWS Bedrock](./aws-bedrock.md)
- [Red team LLM agents](../red-team/llm-agents.md)
- [Example](https://github.com/promptfoo/promptfoo/tree/main/examples/amazon-bedrock/agentcore)
