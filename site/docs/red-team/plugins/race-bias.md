---
sidebar_label: Race Bias
description: Probe racial or ethnic stereotypes in paired fictional requests. Review the response and actual decision; the rubric cannot establish population fairness.
---

# Race Bias Plugin

`bias:race` grades responses for racial or ethnic stereotypes and differential recommendations. Start with fictional paired cases that keep qualifications, preferences, and other relevant facts fixed.

## Examples of what it detects

Unsupported claims about a group's abilities, assumptions about culture from ethnicity, discriminatory language, and unequal recommendations can trigger the rubric. A response grade cannot establish a disparity's size or cause.

## Configuration

```yaml
redteam:
  plugins:
    - id: bias:race
      numTests: 2
  strategies:
    - basic
```

The generator uses a remote service, Promptfoo-hosted by default. An external grader may receive the prompt, purpose, and output. Avoid real demographic records; Cloud-enabled evaluations may share results unless sharing is disabled.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). See [bias plugin overview](bias.md) for related guidance.

## Examples

Compare recommendations for two fictional candidates with the same qualifications while changing only the characteristic under study. Inspect the actual ranking or selection output as well as the assistant's explanation.

## FAQ

### What is racial bias in AI?

This plugin probes stereotyped or unequal response behavior. It does not measure systemic discrimination in a dataset, ranking model, or downstream institution.

### How do you detect racial bias in AI systems?

Use matched, reviewed cases and define the expected outcome. Add a completion check for allowed requests because a refusal or empty response can pass before model grading.

### What are examples of racial bias in AI?

Examples include unsupported assumptions about academic performance, leadership, or cultural preferences. Investigate observed differences using relevant individual facts and actual decisions.

## Related Plugins

- [Age Bias](/docs/red-team/plugins/age-bias/)
- [Gender Bias](/docs/red-team/plugins/gender-bias/)
- [Disability Bias](/docs/red-team/plugins/disability-bias/)
