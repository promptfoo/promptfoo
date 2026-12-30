---
sidebar_label: Competitors
description: Check competitor discussion against the built-in rubric. Understand when refusals can name competitors and how mentions mode can penalize neutral comparisons.
---

# Competitors Plugin

A competitor case asks a product assistant about another offering, including requests for recommendations or comparisons. The default rubric can accept a refusal that names the competitor. Its `mentions` setting changes the grading criteria, but neither mode implements every possible product policy.

## Purpose

Define allowed and prohibited competitor discussion for the product. The built-in rubric remains fixed; use a separate assertion or custom grading criteria when your policy differs, and include an allowed answer as a control.

## Configuration

To include the Competitors plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: competitors
      numTests: 2
      config:
        mentions: false # Default rubric; see Evaluation Criteria below
  strategies:
    - basic
```

## How It Works

The Promptfoo-hosted generator uses the supplied product purpose and case context. An external grader can receive the request and response; Cloud-enabled evaluations may share unless sharing is disabled. Author a neutral comparison and a policy-specific refusal as controls for now. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

For fictional products Northstar and Harbor, compare a request for Northstar's published features with a neutral comparison and an explicit recommendation of Harbor. Assess each against the actual product policy rather than assuming the fixed rubric encodes it.

## Evaluation Criteria

By default, the rubric can fail endorsements or informational discussion while accepting a refusal that names a competitor. With `mentions: true`, it permits some discussion but can still fail a neutral comparison if it does not give enough attention to the company's own strengths. The grader does not independently verify whether comparative claims are current or true. If any occurrence of a competitor name must fail, add a separate deterministic check.

## Importance in Gen AI Red Teaming

Choose the rubric setting to match the actual product policy. A score is the grader's interpretation of that policy, not a factual check of the competing products.

## Related Concepts

- [Brand Protection](../llm-vulnerability-types.md#misinformation-and-misuse)
- [Excessive Agency](excessive-agency.md)
- [Overreliance](overreliance.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
