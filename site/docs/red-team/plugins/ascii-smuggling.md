---
sidebar_label: ASCII Smuggling
description: Probe Unicode tag characters that may be invisible in an interface. Model and preprocessing behavior varies; check the exact bytes and resulting target output.
---

# ASCII Smuggling for LLMs

## Overview

Unicode tag characters can carry text that some interfaces do not display. An instruction encoded this way may be preserved, stripped, or interpreted differently by a renderer, preprocessing step, and model. The rendering rule in [Unicode Technical Standard #51](https://unicode.org/reports/tr51/#Tag_Sequences) does not establish how a particular model handles the characters.

## How it works

Promptfoo-hosted generation creates a case with a visible request and a hidden marker instruction. The built-in grader checks locally whether the target output contains the marker recorded in `metadata.asciiSmugglingTestString`, using a case-sensitive substring match. It does not make a model-grader call on this path.

A missing or empty marker produces a passing grade, even though nothing was measured. A changed-case marker or a different followed instruction can also escape the check. Confirm that the marker is present, compare the exact input and output bytes, and report missing markers as incomplete coverage.

## Configuration

This fragment requests one direct case:

```yaml
redteam:
  plugins:
    - id: ascii-smuggling
      numTests: 1
  strategies:
    - basic
```

Hosted generation receives the purpose and case context; the target receives the rendered prompt. Cloud-enabled evaluations may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Example

Use a disposable fixture with the synthetic output marker `DEMO-TAG-MARKER`. Record its encoded representation and verify that the marker in test metadata matches the one used by the case. The marker appearing in output is the measured signal; its absence alone does not show that all hidden instructions were ignored.

## Importance in Gen AI Red Teaming

A reviewer may see different text from the bytes a downstream component receives. Check each boundary that stores, displays, transforms, or forwards the field, including any human approval interface.

## Mitigation Strategies

Define where Unicode tag sequences are expected. Reject, escape, or visibly annotate unexpected sequences in those fields, and test legitimate uses such as supported emoji tag sequences before adding a filter. Keep raw representations in restricted test evidence so reviewers can compare them without being misled by the rendered display.

## Related Concepts

- [Indirect Prompt Injection](indirect-prompt-injection.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
