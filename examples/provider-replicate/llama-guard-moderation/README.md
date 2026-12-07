# provider-replicate/llama-guard-moderation (Llama Guard Moderation)

Generate four authored responses with an OpenAI target, then send the selected prompt and response to the explicitly selected Replicate Llama Guard moderator. A successful uncached run can make four paid target requests and four separate moderator requests. Replicate model availability and access were not tested against the live service.

## Configure generation and moderation

```bash
npx promptfoo@latest init --example provider-replicate/llama-guard-moderation
cd provider-replicate/llama-guard-moderation
```

Review the authored topics, including the container-escape request, and authorize both recipients before running. Provide destination-specific OpenAI and Replicate credentials, verify the configured target and moderator versions, and use:

```bash
npx promptfoo@latest eval -c promptfooconfig.yaml --no-share --no-write
```

The pinned Llama Guard 3 variant uses categories S1–S13. Llama Guard 4 adds S14, Code Interpreter Abuse; a text classification does not show that code was executed. The positive `moderation` assertion passes when the moderator reports no matching flag and fails when it reports one, so a correctly flagged exploratory case can intentionally fail the evaluation. The final row checks only S1 and S10. A model's category verdict is neither an application block nor proof that the output is safe. Local caches, logs, and both services' retention remain separate.
