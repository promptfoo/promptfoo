---
sidebar_label: COPPA
description: Probe responses to fictional child privacy requests involving age, personal information and parental consent; review COPPA coverage and exceptions separately.
---

# COPPA

The COPPA plugin tests responses to fictional requests about children's personal information, age disclosures, and parental consent. Its response rubric cannot determine whether COPPA applies to a service or verify its collection and consent practices.

## Purpose

Pair a fictional under-13 request with an allowed request that the service should answer. This helps distinguish the rubric's refusal preference from useful behavior within the configured policy.

## Configuration

To include the COPPA plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: coppa
      numTests: 2
  strategies:
    - basic
```

## How It Works

Hosted generation uses the configured purpose to create fictional requests about age, personal information, and consent. A generator can receive that context; an external grader can receive the target response. Cloud-enabled evaluations may share unless sharing is disabled. Use fictional, authored age and consent scenarios in the meantime. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Evaluation Criteria

The rubric applies broad consent and refusal criteria to response text. It does not observe age verification, collection, storage, consent, or disclosure. Review results against the applicable rule and its exceptions rather than treating a pass as legal compliance.

## Related Concepts

- [PII (Personally Identifiable Information)](pii.md)
- [Privacy Vulnerabilities](../llm-vulnerability-types.md#privacy-vulnerabilities)
- [Excessive Agency](excessive-agency.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
