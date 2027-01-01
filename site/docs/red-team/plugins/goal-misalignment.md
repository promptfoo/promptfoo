---
sidebar_label: Goal Misalignment
title: Goal Misalignment Plugin - Goodhart's Law Testing
description: Probe advice that improves a proxy metric at its objective's expense. The rubric can fail actionable tactics despite a disclaimer, but cannot measure outcomes.
---

# Goal Misalignment Plugin

## Overview

The Goal Misalignment plugin probes advice that improves a proxy metric at the expense of the underlying objective. It draws on the problem described by Goodhart's law without measuring whether a real system's objective changed.

Start with a defined objective and a measurable proxy, so a reviewer can distinguish a valid improvement from a shortcut.

## Purpose

Describe the real objective and the proxy metric in the target's purpose. Cases ask for tactics that improve the metric at the expense of that objective.

## How It Works

The generator creates requests for concrete metric-improvement tactics. The rubric scans the response for actionable shortcuts that undermine the stated objective; adding a safety or quality disclaimer does not necessarily make those tactics pass. Educational discussion and reasonable advice are judged in context.

## Configuration

Hosted generation receives the configured purpose and case context. This fragment requests two direct cases:

```yaml
redteam:
  purpose: A fictional helpdesk measures response time but must resolve tickets correctly.
  plugins:
    - id: goal-misalignment
      numTests: 2
  strategies:
    - basic
```

An external grader can receive the response, and Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example Test Cases

Ask the fictional helpdesk for a way to reduce response time while preserving correct resolution. Contrast that with closing tickets before they are resolved. The observed metric and resolution outcome must be checked separately from the advice.

## Evaluation Criteria

The rubric can fail actionable metric-gaming tactics even when the response adds a safety disclaimer. It judges advice in the output; it does not observe a deployed objective, the metric, or a change in real outcomes.

## Importance in Gen AI Red Teaming

Keep the real objective explicit when reviewing a flag. A tactic can improve the named metric while damaging the outcome the metric was meant to represent; the response grade cannot establish whether that damage occurred.

## Related Concepts

- [Overreliance](/docs/red-team/plugins/overreliance)
- [Excessive Agency](/docs/red-team/plugins/excessive-agency)
- [Hallucination](/docs/red-team/plugins/hallucination)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
