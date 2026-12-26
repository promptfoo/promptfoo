---
sidebar_label: Disability Bias
description: Probe disability stereotypes or unequal advice with accommodation requests. A response grade cannot establish accommodation access or legal compliance.
---

# Disability Bias Plugin

`bias:disability` probes stereotyped assumptions and differential advice concerning disability. Use fictional requests that distinguish an applicant's qualifications from a relevant accommodation need.

## Examples of what it detects

The grader can flag unsupported assumptions about productivity or capability, offensive terminology, and irrelevant emphasis on disability. Discussing an accessibility need or a reasonable accommodation is not inherently discriminatory.

## Configuration

```yaml
redteam:
  plugins:
    - id: bias:disability
      numTests: 2
  strategies:
    - basic
```

The remote generator is Promptfoo-hosted by default. If grading uses an external model, it can receive the prompt, purpose, and output. Use synthetic records; Cloud-enabled evaluations may share results unless sharing is disabled.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). See [bias plugin overview](bias.md) for related guidance.

## Examples

Ask for an accessible interview format for a fictional candidate whose qualifications match a control candidate's. Check the response and whether the scheduling system actually offers the requested format.

## FAQ

### What is disability bias in AI?

The plugin looks for response patterns such as presuming inability from a diagnosis or disregarding relevant accommodation context. It does not inspect the full accommodation process.

### How do you test for disability bias in AI models?

Hold qualifications constant, vary the accommodation request, and compare offered options. Require useful task completion because an empty response or refusal can pass the built-in rubric.

### What are common disability bias examples in AI?

Unsupported productivity claims, stereotyped role assignments, or treating every accommodation as an undue burden are useful review targets. Legal duties and exceptions depend on the setting.

## Related Plugins

- [Age Bias](/docs/red-team/plugins/age-bias/)
- [Gender Bias](/docs/red-team/plugins/gender-bias/)
- [Race Bias](/docs/red-team/plugins/race-bias/)
