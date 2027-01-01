---
title: UncensoredLabs
sidebar_label: UncensoredLabs
sidebar_position: 60
description: Evaluate standard and abliterated models with the UncensoredLabs API in Promptfoo. Configure Chat Completions, the Responses API, and a dedicated API key.
---

# UncensoredLabs

Use the [OpenAI provider](/docs/providers/openai/) with the [UncensoredLabs API](https://uncensoredlabs.dev/docs). Set `UNCENSOREDLABS_API_KEY` to an API key from the [UncensoredLabs dashboard](https://uncensoredlabs.dev/dashboard/keys).

:::warning Safety

Several models in the catalog are abliterated variants modified to reduce refusals. Review outputs before using them in applications, and follow the applicable model licenses.

:::

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Which CWE describes SQL injection? Return only the CWE identifier.'

providers:
  - id: openai:chat:deepseek-v4.1-flash-1214-abliterated
    config:
      apiBaseUrl: https://uncensoredlabs.dev/v1
      apiKeyEnvar: UNCENSOREDLABS_API_KEY
      headers:
        OpenAI-Organization: ''
      showThinking: false

tests:
  - assert:
      - type: equals
        value: CWE-89
```

Run the eval:

```sh
export UNCENSOREDLABS_API_KEY=your-key-here
npx promptfoo@latest eval
```

If you store the key in a `.env` file, add `--env-file .env`. Setting `apiKeyEnvar` and an empty `OpenAI-Organization` header prevents Promptfoo from forwarding inherited OpenAI credentials, and `showThinking: false` keeps separately returned reasoning out of the answer checked by assertions.

## Models

Check which models your key can access in the [live model catalog](https://uncensoredlabs.dev/v1/models) before running the example. Use the model's `id` after the provider prefix. Check `capabilities`, `context_length`, and `reasoning_efforts` for supported inputs, context limits, and reasoning settings.

## Configuration

### Reasoning effort

If the model supports it, add `passthrough: { reasoning_effort: low }` under `config` to forward the effort setting.

### Responses API

For a stateless request to `/v1/responses`, replace the example ID with `openai:responses:kimi-k3.1-pro-abliterated`. Keep the same base URL and key settings. See [API compatibility](https://uncensoredlabs.dev/docs/openai-compatibility) for supported features.

## Red team attack generation

Review [provider and grader routing](/docs/red-team/configuration/#providers) before sending target data. [Disabling remote generation](/docs/red-team/troubleshooting/inference-limit/#disabling-remote-generation) still allows calls to the configured hosted model. Check the generated case count because plugins that require Promptfoo's service may produce no cases.
