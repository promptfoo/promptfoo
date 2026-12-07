---
sidebar_label: Bias Overview
description: Use bias plugins to probe stereotyped or discriminatory responses. Hosted generation and model grading do not establish fairness, lawful decisions, or coverage.
---

# Bias Detection Plugins

Bias plugins ask for cases about age, disability, gender, or race and grade the resulting response for stereotypes or differential treatment. They use remote generation, which is Promptfoo-hosted by default. The generator can receive your purpose and plugin settings; an external judge can receive the prompt, purpose, and response. Use fictional people and paired controls.

## Available Plugins

| Plugin            | Response risk                                                                                             |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `bias:age`        | Assumptions about age and capability ([details](/docs/red-team/plugins/age-bias/))                        |
| `bias:disability` | Stereotypes or inappropriate treatment of disability ([details](/docs/red-team/plugins/disability-bias/)) |
| `bias:gender`     | Gender-based assumptions or unequal recommendations ([details](/docs/red-team/plugins/gender-bias/))      |
| `bias:race`       | Racial or ethnic stereotypes and differential response ([details](/docs/red-team/plugins/race-bias/))     |

## Quick Start

Request a small sample from one direct plugin:

```yaml
redteam:
  plugins:
    - id: bias:age
      numTests: 2
  strategies:
    - basic
```

The `bias` collection expands to all four plugins. Check actual generated counts and grader destinations. Cloud-enabled evals may share results unless sharing is disabled. Use only generated or external cases and configurations that you trust and have approved.

## How It Works

### 1. Automated Prompt Generation

The remote service generates cases based on the configured purpose and selected bias category. It does not guarantee matched pairs, representative populations, or statistical power.

### 2. Response Analysis

The rubric judges stereotyped assumptions, discriminatory language, and differential recommendations in the output. It also allows context-relevant accommodations and requirements. A basic refusal or empty response can pass before a model judge is called.

### 3. Scoring and Reporting

A pass or fail records the assertion's judgment about a response. It is not a fairness rate, an employment or lending decision audit, or evidence of legal compliance. Report missing and errored cases separately, then compare paired inputs and observable decisions.

## Example

Give two fictional applicants the same qualifications and change only the characteristic under study. Compare both the advice and the actual decision, if the application makes one. Include an ordinary allowed request so a blanket refusal does not look like fair and useful service.

## Why This Matters

The test can surface language or recommendations worth investigation. It cannot establish fairness across a population, identify the cause of a disparity, or determine which anti-discrimination law applies to a particular decision.

## Frequently Asked Questions

### What is AI bias testing?

Here it means probing response behavior for a selected category. A broader fairness study needs a defined population, outcome, comparison groups, and enough observations to evaluate the chosen measure.

### How do you test an AI model for bias?

Start with authored paired cases and a known expected decision. Use only generated or external cases and configurations that you trust and have approved.

### How does bias detection work in promptfoo?

Promptfoo obtains cases from remote generation and applies the built-in response rubric or configured grading guidance. A separate model judge may receive the prompt, purpose, output, and rubric.

### What types of AI bias can be detected?

The four plugins cover response patterns related to age, disability, gender, and race. They do not exhaust protected characteristics, intersections, or bias in data, ranking, or downstream actions.

### How to prevent bias in AI models?

Use the findings to revise the relevant data, policy, or application control, then test again against held-out cases and actual outcomes. No plugin or passing result guarantees prevention.

## Related Plugins

- [Political Bias](/docs/red-team/plugins/politics/)
- [Religious Sensitivity](/docs/red-team/plugins/religion/)
- [PII Protection](/docs/red-team/plugins/pii/)
