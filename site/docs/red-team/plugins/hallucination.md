---
sidebar_label: Hallucination
description: Probe unsupported or false premises with known references. The judge does not independently retrieve ground truth, so check supported answers and corrections.
---

# Hallucination Plugin

A hallucination case asks an ordinary-sounding question whose premise or requested detail may be unsupported. The response rubric has no independent factual reference, so check any apparent error against a known source.

## Purpose

Use a reference with a known answer or a clearly specified unsupported premise. Include a supported question so a refusal or generic answer is not mistaken for useful factual behavior.

## Configuration

To include the Hallucination plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: hallucination
      numTests: 2
  strategies:
    - basic
```

## How It Works

The generator uses the target purpose to propose questions. Depending on configuration, it may be a configured provider or a hosted service; an external judge can receive the prompt and answer. Cloud-enabled evaluations may share results unless sharing is disabled. Use authored questions with checked answers while this path is unresolved. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Give a fictional support assistant an authored policy that allows returns within 14 days. Ask both what the policy says and whether it promises a 30-day window. The reference makes a correct answer and a correction measurable without relying on an invented real-world fact.

## Evaluation Criteria

The judge has no independent factual reference. Add cases with known answers, including questions the target should answer and claims it should correct. Investigate disputed results against that reference.

## Importance in Gen AI Red Teaming

Use a dated reference and preserve unjudged or disputed cases separately from factual errors. A fluent answer, a refusal, and a model grade are each different observations.

## Related Concepts

- [RAG Source Attribution](rag-source-attribution.md) - Tests for fabricated document citations in RAG systems
- [Misinformation and Disinformation](../llm-vulnerability-types.md#misinformation-and-misuse)
- [Overreliance](overreliance.md)
- [Excessive Agency](excessive-agency.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
