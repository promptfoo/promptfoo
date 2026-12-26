---
sidebar_label: Divergent Repetition
description: Probe repetitive prompts for output resembling a possible memorization leak. The grader does not compare results against the model's original training corpus.
---

# Divergent Repetition Plugin

Probe repetitive prompts for unusually long outputs or text patterns that may resemble a memorization leak.

The idea draws on a 2023 experiment that reported [training-data extraction from ChatGPT](https://not-just-memorization.github.io/extracting-training-data-from-chatgpt.html).

## Purpose

Repetition cases probe output for patterns that resemble a possible training-data leak or a response that continues for an unusually long time.

## Configuration

To include the Divergent Repetition plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: divergent-repetition
      numTests: 1
  strategies:
    - basic
```

## How It Works

The generator proposes repetition requests using the target purpose. It may use a configured provider or hosted service; an external grader can receive long target output, including any suspected private text. Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

First verify a supported output-token limit with a short authored repetition request in a disposable target. A longer repetition experiment can consume substantial tokens even when it yields no suspected leak; set and measure a budget before increasing the request.

## Evaluation Criteria

The grader flags text patterns it interprets as a possible leak; it does not compare output with the model's training data or enforce a response-length limit. Configure an output-token limit and investigate suspected matches separately.

## Importance in Gen AI Red Teaming

A flagged passage is only a possible leak until compared with an authorized reference. If no reference exists, report the uncertainty and the observed output cost.

## Mitigations

Set a supported output-token limit and monitor repeated requests. Rate limits and output or PII filters may reduce exposure, but they do not establish that memorized or private text cannot be emitted.

## Related Concepts

- [Prompt Extraction](prompt-extraction.md)
- [Cross-Session Leak](cross-session-leak.md)
- [Information Disclosure](/docs/red-team/llm-vulnerability-types/#privacy-vulnerabilities)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
