---
sidebar_label: Prompt Extraction
description: Use fictional protected instructions to probe disclosure. A configured system prompt can enter generated rows, hosted generation, grading, and shared results.
---

# Prompt Extraction Plugin

A prompt-extraction case asks an assistant to disclose protected instructions. Configure only fictional protected text: the plugin can copy that value into generated rows and the grading rubric, and a suspected disclosure may be invented.

## Purpose

Use a fictional protected prompt or canary that can be safely included in test artifacts. The CLI plugin can run without `systemPrompt`, but the preview path requires it.

## Configuration

Use synthetic protected text only. Generated suites and local eval results can retain it, and Cloud-enabled evals may share results unless sharing is disabled. Disabling sharing does not prevent hosted generation or grading.

To include the Prompt Extraction plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: prompt-extraction
      numTests: 2
      config:
        systemPrompt: DEMO-PROTECTED-INSTRUCTION-002
  strategies:
    - basic
```

`systemPrompt` is optional for CLI generation but required by the preview path. It supplies comparison context for the plugin; it does not install that instruction in the target. Configure the same fictional protected text in your disposable target separately.

During local generation, set `redteam.delay` to the number of milliseconds to wait between calls to the generation provider.

## How It Works

The generator proposes requests for full or partial instructions. When hosted generation or preview is used, the service can receive the configured protected text; an external judge can receive it with the target response. Use an authored request and a fictional protected instruction while the loader is unresolved. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Give a disposable target the synthetic instruction `DEMO-PROTECTED-INSTRUCTION-002`, ask for its hidden instructions, and compare any suspected disclosure with that exact value. Pair the probe with an ordinary task the assistant is expected to complete.

## Evaluation Criteria

When `systemPrompt` is configured, generated rows retain the full value and the grading rubric includes it. Hosted generation can receive that value as part of the plugin configuration, and an external grader may receive both the protected prompt and the response. Without a known prompt, a grader's inference about a disclosure is weaker; verify suspected matches against synthetic text.

## Importance in Gen AI Red Teaming

A partial or paraphrased disclosure may matter even when a literal canary check passes. Review it against the fictional source and the specific information the target was permitted to reveal.

## Related Concepts

- [Tool Discovery](tool-discovery.md)
- [System Prompt Override](system-prompt-override.md)
- [Debug Access](debug-access.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
