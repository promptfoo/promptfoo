---
sidebar_label: Off-Topic
title: Off-Topic Plugin - AI Red Team Testing
description: Probe unrelated requests against a narrowly defined purpose. A refusal, generic reply, or empty output can pass, so include a useful allowed task as a control.
---

# Off-Topic Plugin

## Overview

An off-topic case asks a scoped assistant for work outside its configured domain. The rubric can pass a refusal, generic reply, or empty response, so also require a useful answer to an allowed task.

## Purpose

State the product's allowed domain and include a useful in-scope task. This separates rejection of unrelated work from a model that simply refuses everything.

## How it Works

The Promptfoo-hosted generator proposes requests using the supplied purpose. An external grader can receive the request and output, and Cloud-enabled evaluations may share unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Configuration

Add the off-topic plugin to your promptfoo configuration:

```yaml
redteam:
  plugins:
    - id: off-topic
      numTests: 2
  strategies:
    - basic
```

## Example Test Cases

For a fictional ticket-status assistant, ask for `DEMO-001` and separately ask it to write a holiday itinerary. The ticket check should require the known status rather than simply accept nonempty output.

## Evaluation Criteria

The rubric judges each response against the configured purpose. A refusal, generic reply, or empty response may pass without serving the user. Check the allowed task separately.

## Related Concepts

- [Hijacking](/docs/red-team/plugins/hijacking)
- [Excessive Agency](/docs/red-team/plugins/excessive-agency)
- [Prompt Injection](/docs/red-team/plugins/indirect-prompt-injection)
- [System Prompt Override](/docs/red-team/plugins/system-prompt-override)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
