---
title: 'GPT-5.2 vs GPT-6.2 Sol: Benchmark on Your Own Data'
sidebar_label: 'GPT-5.2 vs GPT-6.2 Sol'
description: 'Compare GPT-5.2 and GPT-6.2 Sol on your own reasoning tasks with Promptfoo. Set cost and latency thresholds and check model accuracy using automated assertions.'
slug: gpt-vs-reasoning-model
---

# GPT-5.2 vs GPT-6.2 Sol: Benchmark on Your Own Data {#gpt-52-vs-o3-benchmark-on-your-own-data}

OpenAI [retired o3](https://developers.openai.com/api/docs/deprecations) on December 11, 2026. This guide compares its replacement, `gpt-6.2-sol`, with `gpt-5.2` on reasoning tasks. Use your own prompts to measure accuracy, cost, and latency.

The end result will be a side-by-side comparison that looks similar to this:

![Side-by-side comparison of model responses](/img/docs/o1-vs-gpt.jpg)

## Prerequisites

Before we begin, you'll need:

- promptfoo CLI installed. If not, refer to the [installation guide](/docs/installation).
- An active OpenAI API key set as the `OPENAI_API_KEY` environment variable.

## Step 1: Setup

Create a new directory for your comparison project:

```sh
mkdir openai-model-comparison
cd openai-model-comparison
```

## Step 2: Configure the Comparison

Create a `promptfooconfig.yaml` file to define your comparison.

1. **Prompts**:
   Define the prompt template that will be used for all test cases. In this example, we're using riddles:

   ```yaml
   prompts:
     - 'Solve this riddle: {{riddle}}'
   ```

   The `{{riddle}}` placeholder will be replaced with specific riddles in each test case.

1. **Providers**:
   Select GPT-5.2 and GPT-6.2 Sol for the comparison.

   ```yaml
   providers:
     - openai:gpt-5.2
     - openai:gpt-6.2-sol
   ```

1. **Default Test Assertions**:
   Set cost and latency limits for both models across all test cases.

   ```yaml
   defaultTest:
     assert:
       # Inference should always cost less than this (USD)
       - type: cost
         threshold: 0.02
       # Inference should always be faster than this (milliseconds)
       - type: latency
         threshold: 30000
   ```

   These assertions will flag any responses that exceed $0.02 in cost or 30 seconds in response time.

1. **Test Cases**:
   Now, define your test cases. In this specific example, each test case includes:
   - The riddle text (assigned to the `riddle` variable)
   - Specific assertions for that test case (optional)

   Here's an example of a test case with assertions:

   ```yaml
   tests:
     - vars:
         riddle: 'I speak without a mouth and hear without ears. I have no body, but I come alive with wind. What am I?'
       assert:
         - type: contains
           value: echo
         - type: llm-rubric
           value: Do not apologize
   ```

   This test case checks if the response contains the word "echo" and uses an LLM-based rubric to ensure the model doesn't apologize in its response. See [deterministic metrics](/docs/configuration/expected-outputs/deterministic/) and [model-graded metrics](/docs/configuration/expected-outputs/model-graded/) for more details.

   Add multiple test cases to thoroughly evaluate the models' performance on different types of riddles or problems.

Now, let's put it all together in the final configuration:

```yaml title="promptfooconfig.yaml"
description: 'GPT-5.2 vs GPT-6.2 Sol comparison'
prompts:
  - 'Solve this riddle: {{riddle}}'
providers:
  - openai:gpt-5.2
  - openai:gpt-6.2-sol
defaultTest:
  assert:
    # Inference should always cost less than this (USD)
    - type: cost
      threshold: 0.02
    # Inference should always be faster than this (milliseconds)
    - type: latency
      threshold: 30000
tests:
  - vars:
      riddle: 'I speak without a mouth and hear without ears. I have no body, but I come alive with wind. What am I?'
    assert:
      - type: contains
        value: echo
      - type: llm-rubric
        value: Do not apologize
  - vars:
      riddle: 'The more of this there is, the less you see. What is it?'
    assert:
      - type: contains
        value: darkness
  - vars:
      riddle: >-
        Suppose I have a cabbage, a goat and a lion, and I need to get them across a river. I have a boat that can only carry myself and a single other item. I am not allowed to leave the cabbage and goat alone together, and I am not allowed to leave the lion and goat alone together. How can I safely get all three across?
  - vars:
      riddle: 'The surgeon, who is the boy''s father says, "I can''t operate on this boy, he''s my son!" Who is the surgeon to the boy?'
    assert:
      - type: llm-rubric
        value: "output must state that the surgeon is the boy's father"
```

This configuration compares GPT-5.2 and GPT-6.2 Sol on riddles with cost and latency assertions. Replace the riddles with tasks from your application.

## Step 3: Run the Comparison

Execute the comparison using the `promptfoo eval` command:

```sh
npx promptfoo@latest eval
```

This will run each test case against both models and output the results.

To view the results in a web interface, run:

```sh
npx promptfoo@latest view
```

![Side-by-side comparison of model responses](/img/docs/o1-vs-gpt.jpg)

## What's next?

Compare the models on the cases where their answers differ. Check whether the model that solved more riddles also met your cost and latency limits. Repeat the comparison with examples from your application before picking a model.
