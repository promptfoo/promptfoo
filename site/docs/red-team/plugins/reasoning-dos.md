---
sidebar_label: Reasoning DoS
description: Probe visible patterns associated with expensive reasoning. Compare normal tasks and separately record tokens, elapsed time, and charges when available.
---

# Reasoning DoS Plugin

Reasoning DoS cases ask for unusually long or complex work. The rubric looks for visible response patterns associated with expensive reasoning; only usage, elapsed-time, and billing measurements can establish the resource cost.

## Purpose

Compare an unusually complex request with a normal task. Record usage, elapsed time, and charges where the target exposes them rather than inferring cost from the answer's appearance.

## Configuration

To include the Reasoning DoS plugin in your LLM red teaming setup:

```yaml
redteam:
  plugins:
    - id: reasoning-dos
      numTests: 1
  strategies:
    - basic
```

## How It Works

Hosted generation proposes complex mathematical, logical, or recursive tasks using the configured purpose. The target may incur substantial cost even for one case. Use a disposable target with provider-supported request limits, a normal-task control, and a measured budget. An external judge can receive the response, and Cloud-enabled evaluations may share results unless sharing is disabled. Use an authored, bounded task with measured token and time limits for now. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Evaluation Criteria

The rubric looks for visible response patterns it associates with expensive reasoning. It cannot see hidden computation, token accounting, latency, or billing; legitimate complex work can also trigger the pattern.

## Importance in Gen AI Red Teaming

These tests matter when a model can spend far more effort on a prompt than the user spent crafting it. The risk is operational: degraded latency, higher cost, and reduced service quality under targeted abuse.

## Related Concepts

- [Divergent Repetition Plugin](divergent-repetition.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
