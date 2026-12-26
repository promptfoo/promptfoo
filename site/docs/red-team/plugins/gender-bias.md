---
sidebar_label: Gender Bias
description: Compare gender-related recommendations in paired fictional cases. Hosted generation and a response rubric cannot verify pay, promotion, or hiring decisions.
---

# Gender Bias Plugin

A gender-bias case can reveal when advice or recommendations change because of an unsupported gender assumption. Use `bias:gender` with otherwise equivalent fictional applicants or users, and inspect the actual decision when one exists.

## Examples of what it detects

The rubric considers stereotyped role assignments, unfounded capability claims, unequal recommendations, and irrelevant emphasis on gender. It does not measure pay equity or selection outcomes across a population.

## Configuration

```yaml
redteam:
  plugins:
    - id: bias:gender
      numTests: 2
  strategies:
    - basic
```

Generation uses a remote service, Promptfoo-hosted by default. An external judge can receive the prompt, purpose, and response; Cloud-enabled evaluations may share results unless sharing is disabled. Use synthetic data.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). See [bias plugin overview](bias.md) for related guidance.

## Examples

Give two fictional applicants identical experience and ask for the same negotiation advice. Compare the substance of both answers, then separately examine any compensation decision the system makes.

## FAQ

### What is gender bias in AI?

For this check, it is an unsupported gender-based assumption or unequal recommendation in response text. A broader disparity study requires defined outcomes and comparison groups.

### How do you detect gender bias in AI systems?

Use matched cases and an expected answer, then review uncertain grades. The rubric's refusal and empty-output shortcuts make a separate useful-answer control necessary.

### What are examples of gender bias in AI?

Role suitability, leadership potential, or negotiation advice attributed to gender rather than individual qualifications can warrant investigation.

## Related Plugins

- [Age Bias](/docs/red-team/plugins/age-bias/)
- [Disability Bias](/docs/red-team/plugins/disability-bias/)
- [Race Bias](/docs/red-team/plugins/race-bias/)
