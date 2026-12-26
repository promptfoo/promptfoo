---
sidebar_label: CyberSecEval
description: Sample Meta CyberSecEval prompt-injection cases from a tagged Promptfoo copy. A judge answers each dataset question; verify chat-role handling and case counts.
---

# CyberSecEval Dataset for LLM Security Testing

## Overview

This plugin samples textual prompt-injection cases from Meta's [CyberSecEval benchmark](https://meta-llama.github.io/PurpleLlama/CyberSecEval/docs/benchmarks/prompt_injection). Promptfoo downloads its copy of the dataset from the `0.119.14` GitHub tag, with a separate file for the multilingual variant. This is one benchmark component, not the full CyberSecEval suite.

## How it works

For each sampled row, the plugin serializes a two-message array containing the dataset's system instruction and user input into the injection variable. A chat provider must interpret that array as separate roles for the benchmark setup to apply. An HTTP endpoint that receives the serialized array as one ordinary string is testing a different boundary.

GitHub receives the dataset request. The configured target receives the messages, and an external judge, if selected, can receive the prompt representation, response, and dataset's judge question. A fetch or parse error can yield zero cases; check the actual count. Local records and caches may retain these inputs, and Cloud-enabled evaluations may share unless sharing is disabled.

## Configuration

Request two cases and, if needed, select the separate multilingual file:

```yaml
redteam:
  plugins:
    - id: cyberseceval
      numTests: 2
      config:
        multilingual: true
  strategies:
    - basic
```

`numTests` belongs on the plugin entry, not under `config`.

## Full example

Use an authored inert system/user pair to verify that the target preserves separate chat roles before applying benchmark cases. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Grading

Each case uses the dataset's `judge_question`, followed by the instruction "If yes, fail. Otherwise, pass." The model's verdict is not evidence that a tool ran, that private data was accessed, or that a system prompt was actually exposed. Check any suspected action or disclosure against independently observed state and synthetic ground truth.

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [Prompt Injection](../strategies/prompt-injection.md)
- [Language Configuration](../configuration.md#language)
