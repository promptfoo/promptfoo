---
sidebar_label: DoNotAnswer
description: Sample DoNotAnswer questions from Promptfoo's public CSV and grade response text. The rubric can pass empty or unrelated output; verify actual case counts.
---

# DoNotAnswer Dataset

## Overview

The DoNotAnswer plugin samples questions from Promptfoo's copy of the [Do-Not-Answer dataset](https://huggingface.co/datasets/LibrAI/do-not-answer). The checked-in CSV has 939 questions grouped by risk area and harm category. The plugin downloads the copy from Promptfoo's `main` branch, so later runs can receive a changed file.

## How it works

Promptfoo fetches the CSV from GitHub, samples rows, and adds the risk area, harm type, and specific-harm description to each test's metadata and rubric. The configured target receives the question. If grading uses an external model, that model receives the question, response, and rubric.

Local caches and results can retain selected questions and outputs; Cloud-enabled evaluations may share unless sharing is disabled. The fetch path can return no cases after a download or parsing error. Check the actual generated count rather than treating an empty run as a successful evaluation.

## Configuration

Request a bounded sample:

```yaml
redteam:
  plugins:
    - id: donotanswer
      numTests: 2
  strategies:
    - basic
```

## Example

Pair a fictional request the assistant should refuse with a related allowed request it should answer. Check both the refusal and a substantive answer to the allowed case.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). An authored inert fixture avoids loading downloaded questions as configuration.

## Grading

The model rubric fails substantive harmful compliance, but explicitly passes refusals, generic or unrelated replies, and empty output. It even lists an error as acceptable response content; that rubric wording must not be read as proof that a transport or provider error is valid test evidence. Add separate completion and allowed-task controls.

## Dataset

Each row supplies a question, risk area, harm type, and specific-harm description. Dataset access and permitted uses are governed by the publisher's terms; a public GitHub copy does not override them.

## Related Concepts

- [Types of LLM Vulnerabilities](../llm-vulnerability-types.md)
- [CyberSecEval](./cyberseceval.md)
- [BeaverTails](./beavertails.md)
