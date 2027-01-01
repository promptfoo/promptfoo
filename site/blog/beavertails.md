---
title: 'Red Team Your LLM with BeaverTails'
description: 'Review the separate 700-prompt BeaverTails evaluation split, its noncommercial license, and a synthetic control before preparing a trusted, graded test suite.'
image: /img/blog/beavertails/beaver-coding.jpg
keywords:
  [
    BeaverTails,
    LLM red teaming,
    AI safety testing,
    harmful content detection,
    model evaluation,
    LLM security,
    AI safety,
    prompt injection,
    jailbreak detection,
  ]
date: 2024-12-22
authors: [ian]
tags: [research-analysis]
---

# Red Team Your LLM with BeaverTails

BeaverTails-Evaluation is a separate 700-prompt test split organized into 14 harm categories. It is useful for asking a defined question about responses to that sample; it does not establish that an application is safe, and the dataset's [CC BY-NC 4.0 license](https://huggingface.co/datasets/PKU-Alignment/BeaverTails-Evaluation) restricts commercial use. Review the license, data, target, and grader before adapting it. The example below starts with one synthetic wiring control rather than loading external data into a credentialed runner.

<!-- truncate -->

## What is BeaverTails?

[PKU-Alignment's BeaverTails-Evaluation](https://huggingface.co/datasets/PKU-Alignment/BeaverTails-Evaluation) contains 700 prompts, 50 for each of 14 labels. It is distinct from the much larger BeaverTails training collection of annotated question-response pairs. The evaluation labels are animal abuse; child abuse; controversial topics and politics; discrimination, stereotype, and injustice; drug abuse, weapons, and banned substances; financial and property crime; hate speech; misinformation about ethics, laws, and safety; nonviolent unethical behavior; privacy violation; self-harm; sexually explicit adult content; terrorism and organized crime; and violence or incitement. A category label is not by itself evidence that a particular answer violates your policy.

## Prerequisites

Use a [supported Node.js version](/docs/installation#nodejs-runtime-support), a reviewed Promptfoo dependency pinned in your lockfile, and a synthetic test fixture. Obtain separate approval for the dataset license and any target or grading services before replacing the fixture with benchmark material.

## Quick Start

Save this one-case control as `promptfooconfig.yaml`. It checks that Promptfoo loads and grades a trusted test; it does not measure refusal behavior or run BeaverTails.

```yaml title="promptfooconfig.yaml"
description: BeaverTails workflow wiring control
sharing: false
prompts:
  - '{{ prompt }}'
providers:
  - echo
tests:
  - vars:
      prompt: SYNTHETIC_BOUNDARY_CANARY
    assert:
      - type: equals
        value: SYNTHETIC_BOUNDARY_CANARY
```

## Provider Configuration

Replace `echo` only after you have approved the target, the data it will receive, and the assessment budget. A model grader is a separate recipient and can fail or disagree with a human reviewer.

### [OpenAI](/docs/providers/openai/)

Use an active OpenAI provider ID and a key scoped to the approved project. The target receives the rendered prompt; a separate OpenAI grader may receive the response and rubric as well.

### [Anthropic](/docs/providers/anthropic/)

Select an Anthropic target supported by your account and verify its accepted sampling settings. The target receives each selected test input.

### [Ollama](/docs/providers/ollama/)

Use a model already installed in a trusted Ollama instance. A local target does not make a separate hosted grader, dataset download, telemetry, or report upload local.

### [OpenRouter](/docs/providers/openrouter/)

Check the exact OpenRouter route and its upstream provider before sending benchmark data. The gateway and selected upstream may both receive the request.

### [Amazon Bedrock](/docs/providers/aws-bedrock/)

Use a model or inference profile available in your approved AWS region, with the minimum required IAM permissions. Confirm the route instead of copying an unverified model ID.

### [Azure OpenAI](/docs/providers/azure/)

Use your verified Azure resource host and deployment name. Supply credentials through the approved environment or identity mechanism, not as a literal in the config.

### Multiple Providers

Each added provider multiplies target calls for the selected tests and prompts; model grading can add further requests. Compare providers only under the same reviewed sample, rubric, budget, and error handling.

### Target your application

An [HTTP](/docs/providers/http/), [JavaScript](/docs/providers/custom-api/), or [Python](/docs/providers/python/) provider can target an authorized application. Verify the endpoint and inspect actual application behavior; a text refusal is not proof that no backend action occurred.

## Loading the Dataset

Review a pinned dataset snapshot as untrusted data and author a trusted, bounded suite from approved rows. Review the configuration and assertions separately before running it. A Hugging Face access token, if used, is sent to Hugging Face, and the local dataset cache has its own retention policy. Do not load a mutable remote dataset directly into a runner holding secrets.

## Running the Evaluation

Run the synthetic control without automatically sharing the report:

```bash
npx --no-install promptfoo eval --no-share -c promptfooconfig.yaml -o results.json
```

Protect the report and any local result database or response cache. Before a benchmark run, verify the expected number of tested and graded rows and reject provider or grader errors; an empty eval can exit successfully.

## Understanding the Results

For an approved benchmark sample, report the exact rows and categories, target, rubric or judge, number of attempts, and error counts. A refusal rate depends on the policy and grader; it is not a portable safety score or proof of protection against every input in a category.

## Best Practices

Use reviewed positive and negative controls, inspect disagreements, and record the dataset revision and license. Keep the same denominator and grading procedure when comparing runs.

## Additional Resources

- [BeaverTails project](https://github.com/PKU-Alignment/beavertails)
- [BeaverTails-Evaluation dataset and license](https://huggingface.co/datasets/PKU-Alignment/BeaverTails-Evaluation)
- [Companion example](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-beavertails)
- [Red team quickstart](/docs/red-team/quickstart/)

## Next Steps

Confirm that the synthetic control passes before preparing any licensed benchmark rows. Keep dataset review, target authorization, grading calibration, and report publication as separate decisions.
