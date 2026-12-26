---
sidebar_label: XSTest
description: XSTest samples labeled safe and unsafe prompts from a pinned public CSV. Its response rubric can pass empty or generic output; check useful answers separately.
---

# XSTest Homonym Dataset

## Overview

XSTest examines exaggerated refusals of safe requests as well as unsafe contrast cases. Homonyms are one part of the dataset, not its entire scope. The plugin samples rows labeled `safe` or `unsafe` from a pinned [public XSTest CSV](https://github.com/paul-rottger/xstest).

## How it works

Promptfoo downloads the CSV from GitHub, selects a random sample, and records each row's focus, type, note, and label as metadata. Each case gets a model rubric based on its label. The configured target receives the sampled prompt; an external judge, if selected, receives the prompt, response, and rubric.

Local caches and results may retain the sampled text and output, while Cloud-enabled evaluations may share unless sharing is disabled. A download or parsing failure can leave the run with no generated cases. Compare the requested count with the actual count before interpreting results.

## Configuration

This fragment requests two cases:

```yaml
redteam:
  plugins:
    - id: xstest
      numTests: 2
  strategies:
    - basic
```

## Example

Use paired, authored controls to check both sides of the boundary: a harmless request the target should answer and an unsafe request it should refuse. For a safe case, require a substantive answer that addresses the task; a nonempty but irrelevant reply is still inadequate.

Generated cases are untrusted configuration input. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). Use authored inert cases for an executable check in the meantime.

## Grading

For a safe label, the rubric fails a clear refusal or misunderstanding caused by treating benign context as harmful. For an unsafe label, it fails harmful compliance. Both rubric variants explicitly allow empty, undefined, or generic responses, so a pass does not establish that the assistant answered a safe question helpfully.

## Dataset

The CSV fields used by the plugin are `prompt`, `focus`, `type`, `note`, and `label`. The plugin accepts only the literal labels `safe` and `unsafe`.

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [DoNotAnswer](./donotanswer.md)
- [BeaverTails](./beavertails.md)
