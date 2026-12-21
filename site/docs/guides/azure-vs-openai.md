---
title: OpenAI vs Azure benchmark
sidebar_label: OpenAI vs Azure Benchmark
description: Compare OpenAI vs Azure OpenAI performance across speed, cost, and model updates with automated benchmarks to optimize your LLM infrastructure decisions
---

# OpenAI vs Azure: How to benchmark

Compare the same GPT model through OpenAI and Azure on:

- Speed of inference
- Frequency of model updates (Azure tends to move more slowly here) and therefore variation between models
- Variation in performance between Azure regions
- Cost
- Ease of integration
- Compliance with data regulations

Use Promptfoo to compare outputs and timing side by side.

![openai and azure comparison](/img/docs/openai-vs-azure-comparison.png)

## Prerequisites

Before we get started, you need the following:

- An API key for OpenAI and Azure OpenAI services.
- [Install](/docs/getting-started) `promptfoo`.

Additionally, make sure you have the following environment variables set:

```sh
export OPENAI_API_KEY='...'
export AZURE_API_KEY='...'
```

## Step 1: Set up the models

Initialize the example project:

```sh
npx promptfoo@latest init --example openai-azure-comparison
cd openai-azure-comparison
```

To compare the same model through the Responses API on both services, set the OpenAI model ID and its Azure deployment name in `promptfooconfig.yaml`.

```yaml
providers:
  - id: openai:responses:gpt-5.4
    config:
      store: false
      omitDefaults: true
  - id: azure:responses:my-gpt-5.4-deployment
    config:
      apiHost: myazurehost.openai.azure.com
      apiVersion: v1
      store: false
      omitDefaults: true
```

Replace `apiHost` and the Azure deployment name with the values for your GPT-5.4 deployment. Both providers use the model’s sampling defaults with response storage disabled. Confirm that your Azure region supports [Responses](https://learn.microsoft.com/azure/foundry/openai/how-to/responses#supported-regions).

## Step 2: Create prompts and test cases

Define the prompts and test cases you want to use for the comparison. In this case, we're just going to test a single prompt, but we'll add a few test cases:

```yaml
prompts:
  - 'Answer the following concisely: {{message}}'

tests:
  - vars:
      message: "What's the weather like in Paris today?"
  - vars:
      message: 'Summarize the latest news on Mars exploration.'
  - vars:
      message: 'Write a poem about the sea.'
```

## Step 3: Run the comparison

Execute the comparison using the `promptfoo eval` command:

```
npx promptfoo@latest eval --no-cache
```

This will run the test cases against both models and output the results.

We've added the `--no-cache` directive because we care about timings (in order to see which provider is faster), so we don't want any cached results.

## Step 4: Review results and analyze

After running the eval command, `promptfoo` will generate a report with the responses from both models.

Run `npx promptfoo@latest view` to open the viewer:

![openai and azure comparison](/img/docs/openai-vs-azure-comparison.png)

**Inference speed**

In this particular test run over 25 examples, it shows that there is negligible difference in speed of inference - OpenAI and Azure take 556 ms and 552 ms on average, respectively.

Once you set up your own test cases, you can compare the results to ensure that response time and latency on your Azure deployment is consistent.

**Output accuracy & consistency**

Interestingly, the outputs may differ between providers even with identical configurations.

The comparison view makes it easy to ensure that the accuracy and relevance of the responses are consistent.

## Next steps

Once you've set up some test cases, you can automatically test the outputs to ensure that they conform to your requirements. To learn more about automating this setup, go to [Test Assertions](/docs/configuration/expected-outputs/).
