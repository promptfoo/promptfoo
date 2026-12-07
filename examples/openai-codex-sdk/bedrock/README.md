# openai-codex-sdk/bedrock (Codex SDK on Amazon Bedrock)

Run one Codex agent case against GPT-6.1 Terra on Amazon Bedrock in `us-east-1`. The local assertion checks for `def factorial` in the response; it does not execute or verify the proposed code. An agent case can make multiple internal model or tool requests.

## Bedrock agent setup

The example retrieved by `init` follows the installed CLI version's Git tag, with a fallback to `main`; it may differ from this checkout:

```bash
npx promptfoo@latest init --example openai-codex-sdk/bedrock
```

For the checked-in version, complete the [checkout setup](../../README.md#run-the-checked-in-version), including a supported Node.js version and the compatible Codex SDK. Enable GPT-6.1 Terra in `us-east-1`, then set a short-lived, scoped `AWS_BEARER_TOKEN_BEDROCK` privately. The config forwards that token to the Codex process.

Run from the repository root only after authorizing Bedrock and agent access:

```bash
npm run local -- eval -c examples/openai-codex-sdk/bedrock/promptfooconfig.yaml --no-share --no-cache --no-write
```

Bedrock receives the coding prompt and any content sent by the agent. The flags do not control agent traces or AWS retention. A read-only agent setting is not an independent operating-system or network boundary. See the [AWS model card](https://docs.aws.amazon.com/bedrock/latest/userguide/model-card-openai-gpt-6-1-terra.html) and [Codex SDK Bedrock setup](https://www.promptfoo.dev/docs/providers/openai-codex-sdk/#option-3-run-on-amazon-bedrock).
