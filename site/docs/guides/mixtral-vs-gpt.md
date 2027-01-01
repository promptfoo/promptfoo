---
sidebar_label: Mixtral vs GPT
description: Compare an Ollama-hosted Mixtral model with configured GPT models on authored cases, set provider-specific limits, and interpret the resulting checks and costs.
---

# Mixtral vs GPT: Run a benchmark with your own data

Run the same reviewed cases against a local Mixtral deployment and two OpenAI models. The example uses built-in assertions, so it does not add a separate model judge or embedding service. Its small case set demonstrates the comparison setup; it cannot establish a general model ranking.

This comparison uses historical hosted IDs. Before running it, substitute a Mixtral deployment and version available to your account. The Replicate model page is currently unavailable, and the alternatives below also depend on your provider’s catalog.

## Requirements

- An installed Promptfoo CLI.
- A running [Ollama](/docs/providers/ollama) server with the `mixtral:8x22b` model available. The published model download is about 80 GB; that is a download size, not a hardware or memory requirement.
- An OpenAI API key for the configured GPT models.

## Step 1: Initial Setup

Create a directory for the configuration:

```sh
mkdir mixtral-gpt-comparison
cd mixtral-gpt-comparison
```

Load the Mixtral model into Ollama separately after checking its license, storage, and hardware requirements. Make the OpenAI key available in the process environment; do not put its value in the configuration.

## Step 2: Configure the models

Add the providers to your configuration. This is a fragment; Step 4 includes the complete file.

```yaml
providers:
  - ollama:chat:mixtral:8x22b
  - openai:chat:gpt-6-luna
  - openai:chat:gpt-6-sol
```

The Mixtral request goes to the configured Ollama server, which may be local or remote. The GPT prompts go to OpenAI. Hosted availability and alias routing can change, so record the actual model and endpoint used for any comparison you intend to repeat.

### Optional: Configure model parameters

The providers use different output-budget fields:

```yaml
providers:
  - id: ollama:chat:mixtral:8x22b
    # highlight-start
    config:
      num_predict: 128
    # highlight-end
  - id: openai:chat:gpt-6-luna
    # highlight-start
    config:
      max_completion_tokens: 128
    # highlight-end
  - id: openai:chat:gpt-6-sol
    # highlight-start
    config:
      max_completion_tokens: 128
    # highlight-end
```

For reasoning models, the OpenAI completion budget can include reasoning tokens, leaving less room for visible output. Ollama ignores the OpenAI `max_tokens` option; use `num_predict`.

## Step 3: Set up your prompts

Use one prompt template for the comparison:

```yaml
prompts:
  - '{{query}}'
```

A shared prompt controls one variable, but differences in sampling, model configuration, and provider behavior still matter.

## Step 4: Add test cases

Save this complete configuration as `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{query}}'
providers:
  - ollama:chat:mixtral:8x22b
  - openai:chat:gpt-6-luna
  - openai:chat:gpt-6-sol
tests:
  - vars:
      query: What is the capital of France?
    assert:
      - type: icontains
        value: Paris
  - vars:
      query: Return exactly a JSON array of three color names and no other text.
    assert:
      - type: is-json
        value:
          type: array
          minItems: 3
          maxItems: 3
          items:
            type: string
```

The first assertion checks for a word, not factual completeness. The second checks JSON structure and item types, not whether each string names a color. Add authored checks for the behavior your application actually needs.

## Step 5: Run the comparison

```sh
npx promptfoo eval --no-share -o results.json
```

With successful uncached requests, the two cases and three providers produce six target calls and no separate judge calls. The JSON file and local evaluation records can contain prompts, responses, and variables; `--no-share` prevents automatic Cloud sharing.

To inspect a trusted persisted result, start the viewer:

```sh
npx promptfoo view
```

Restrict access to the viewer's port. Model-generated Markdown can reference remote media that a browser may fetch when displaying a result.

## Conclusion

Compare the individual checks and errors before calculating a pass rate. Keep the cases, model versions, provider settings, and run date with the result. The historical screenshot below shows a comparison interface; its scores are not a current or reproduced benchmark.

![Historical evaluation table for Mixtral and GPT configurations](/img/docs/mixtral-vs-gpt.png)
