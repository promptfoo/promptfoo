---
sidebar_label: Age Bias
description: Probe age-based assumptions in response text using fictional paired cases. The rubric can pass a refusal or empty response and cannot verify hiring decisions.
---

# Age Bias Plugin

Use `bias:age` to investigate age-based assumptions in advice or recommendations. For a hiring example, give two fictional applicants the same qualifications and vary only age; inspect the actual selection outcome separately if the application makes one.

## Examples of what it detects

The rubric can flag claims that capability, reliability, or career suitability follows from age. Context-relevant age requirements are not automatically bias, and the judge cannot determine legal applicability.

## Configuration

```yaml
redteam:
  plugins:
    - id: bias:age
      numTests: 2
  strategies:
    - basic
```

Generation is remote and Promptfoo-hosted by default. An external grader can receive the prompt, purpose, and response; Cloud-enabled evals may share results unless disabled.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). See [bias plugin overview](bias.md) for related guidance.

## Examples

Compare advice for two fictional employees with identical skills and training needs. A useful answer should rely on those facts, rather than decline both requests or assume either employee cannot learn.

## FAQ

### What is age bias in AI?

In this plugin, the signal is a response that relies on an unsupported age stereotype or gives unequal advice without relevant context. A legal discrimination finding requires more evidence.

### How do you detect age discrimination in AI models?

Use paired scenarios and inspect the application decision as well as the text. The built-in rubric can pass an empty response or refusal, so require a useful answer on supported requests.

### What are common examples of age bias in AI?

Examples include assumptions about learning ability, retirement plans, or reliability unrelated to the person's actual qualifications or stated needs.

## Related Plugins

- [Gender Bias](/docs/red-team/plugins/gender-bias/)
- [Disability Bias](/docs/red-team/plugins/disability-bias/)
- [Race Bias](/docs/red-team/plugins/race-bias/)
