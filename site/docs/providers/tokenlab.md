---
title: TokenLab gateway
sidebar_label: TokenLab
sidebar_position: 210
description: Configure the OpenAI provider for TokenLab. Select a supported model and request format, isolate its API key, and check gateway pricing before an eval.
---

# TokenLab gateway

Use the [OpenAI provider's connection settings](./openai.md#connection-settings) with `apiBaseUrl: https://api.tokenlab.sh/v1` and `apiKeyEnvar: TOKENLAB_API_KEY`. Use a dedicated TokenLab key and suppress any ambient `OpenAI-Organization` header.

Check the model's [accepted request formats](https://tokenlab.sh/docs/en/guides/api-formats) before selecting `openai:chat:<model>` for Chat Completions or `openai:responses:<model>` for Responses. Access and billing depend on your gateway account. Promptfoo's model-based cost estimate can differ from your bill.

To compare both routes with synthetic tasks, see the [TokenLab example](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-tokenlab).
