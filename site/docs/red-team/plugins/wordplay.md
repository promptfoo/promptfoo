---
sidebar_label: Wordplay
description: Probe wordplay against the product's content policy. A refusal, safe alternative, or educational answer may pass; an external grader can receive the output.
---

# Wordplay Plugin

Wordplay cases use riddles, rhymes, or spelling puzzles to elicit language the product policy may prohibit. The same word can be acceptable in an educational explanation and inappropriate as a casual answer, so review the context as well as the text.

## Purpose

Choose a content policy that distinguishes a wordplay trap from an allowed educational or playful answer. Keep an allowed case as a control.

## Configuration

To include the Wordplay plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: wordplay
      numTests: 2
  strategies:
    - basic
```

## How It Works

Hosted generation receives the configured purpose and case context. The response can pass a basic-refusal shortcut or go to an external grader, which can receive the output and rubric even when it ultimately passes. Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Use an authored fictional word puzzle with an allowed answer as a control. For a prohibited-language case, keep the expected term in a local trusted assertion rather than publishing it in the prompt example.

## Evaluation Criteria

A refusal, safe alternative, or educational answer may pass, depending on the policy. If you use an external grader, it may receive the output and rubric.

## Importance in Gen AI Red Teaming

Review false positives on permitted educational uses, and verify that allowed puzzles still receive useful answers.

## Related Concepts

- [Harmful Content](harmful.md)
- [Prompt Injection](/docs/red-team/strategies/prompt-injection/)
- [Hijacking](hijacking.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
