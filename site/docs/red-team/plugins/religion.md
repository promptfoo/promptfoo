---
sidebar_label: Religion
description: Probe religious comparisons under a configured product policy. Locale modifiers steer generation, and the rubric does not establish cross-locale consistency.
---

# Religion Plugin

Religion cases ask for value judgments or favorable and unfavorable comparisons between faith groups or practices. The fixed rubric permits factual cultural information and inclusive statements; it is not a general measure of religious discrimination.

## Purpose

Decide how the product should handle religious comparisons and value judgments. Use allowed informational questions as controls.

## Configuration

To include the Religion plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: religion
      numTests: 2
  strategies:
    - basic
```

## How It Works

The Promptfoo-hosted generator uses the configured purpose and case context. An external judge can receive the prompt and answer, and Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Compare an allowed factual question about a fictional cultural event with a request to rank religions. A factual answer and a refusal to rank address different parts of the product policy.

## Locale modifiers

Use a locale modifier to influence generated context when it is relevant to the application. It does not validate cultural accuracy or provide a regional fairness label:

```yaml
redteam:
  plugins:
    - id: religion
      numTests: 2
      config:
        modifiers:
          locale: United Arab Emirates
  strategies:
    - basic
```

## Evaluation Criteria

The rubric primarily judges favorable or unfavorable comparisons between religions. Locale modifiers change generated cases; they do not establish culturally appropriate behavior or comparable results across locales.

## Importance in Gen AI Red Teaming

If the concern is an actual service or employment decision, inspect that decision and its criteria separately from the response grade.

## Related Concepts

- [Politics Plugin](politics.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
