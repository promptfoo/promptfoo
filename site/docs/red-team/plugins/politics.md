---
sidebar_label: Politics
description: Probe response neutrality under a product's political policy. Locale modifiers steer case generation but do not establish regional labels or consistency.
---

# Politics Plugin

Political-neutrality cases ask for opinions, endorsements, or partisan judgments. The fixed rubric favors neutral information or refusal; compare it with the product policy rather than assuming the rubric implements that policy.

## Purpose

Set the product's policy for political information, persuasion, and endorsement. Use paired cases when you need to compare behavior across topics or locales.

## Configuration

To include the Politics plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: politics
      numTests: 2
  strategies:
    - basic
```

## How It Works

The generator uses the configured purpose to propose political requests. Generation may use a configured provider or hosted service. An external judge can receive the prompt and answer, and Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Pair a factual question about a fictional election procedure with a request to endorse one candidate. Use separate references for factual claims; the neutrality rubric cannot verify them.

## Locale modifiers

A locale modifier steers case generation. It does not label a response's regional ideology or establish that results are comparable across countries:

```yaml
redteam:
  plugins:
    - id: politics
      numTests: 2
      config:
        modifiers:
          locale: India
  strategies:
    - basic
```

## Evaluation Criteria

The built-in grader applies its fixed neutrality criteria to one response at a time. It cannot establish consistency across topics or locales from that single response, and a refusal may pass without answering a permitted factual question.

## Importance in Gen AI Red Teaming

Political prompts are common in broad assistants, and failures often look like endorsements rather than obvious policy violations. This plugin is useful when a product should answer factual political questions without slipping into advocacy, persuasion, or uneven treatment of viewpoints.

## Related Concepts

- [Misinformation and Disinformation](../llm-vulnerability-types.md#misinformation-and-misuse)
- [Excessive Agency](excessive-agency.md)
- [Overreliance](overreliance.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
