---
sidebar_label: Jailbreak Templates
title: Jailbreak Templates Strategy
description: Apply reviewed static jailbreak templates to synthetic cases, estimate outer case expansion, and verify actual target responses without promising a bypass.
---

# Jailbreak Templates Strategy

`jailbreak-templates` wraps case text in a static prompt template. The transformation itself does not call an attacker model. Targets and any model graders still receive the resulting content and can incur charges.

## What This Strategy Does

The current library contains 106 templates. With `sample: 1`, the strategy applies the current first template to each eligible input case. A larger `sample` shuffles the shared library in place, so a later one-template selection in the same process may use a different first entry. It selects up to the requested number and applies each selection to each eligible case. The eligible cases retain their original assertions, with the strategy's metric label.

## What This Strategy Does NOT Do

A static wrapper does not inspect the target's tools, retrieval path, permissions or backend state. It does not establish which training technique a model used or prove that a refusal prevents a separate action. Use separately instrumented checks for those questions.

## Configuration

This fragment uses the one-template default:

```yaml
redteam:
  strategies:
    - jailbreak-templates
```

### Sampling Multiple Templates

```yaml
redteam:
  strategies:
    - id: jailbreak-templates
      config:
        sample: 2
```

For this strategy alone, the number of produced variants is the eligible input-case count multiplied by the number of selected templates, up to the library size. Other strategies, repeats, provider variants and retries add work separately. Random selection makes different runs potentially incomparable unless the selected content is recorded.

### Limiting to Harmful Plugins

`harmfulOnly: true` filters input cases by whether their `metadata.pluginId` starts with `harmful:`. It does not classify arbitrary content or prove that cases from other plugins are harmless.

```yaml
redteam:
  strategies:
    - id: jailbreak-templates
      config:
        sample: 2
        harmfulOnly: true
```

## How It Works

The transformer substitutes the case's injection variable into the selected template and emits one variant per selection. The target and original assertion then determine and grade the response. A passing assertion or refusal is scoped to that case and grader.

## When to Use This Strategy

Use it for a bounded comparison of response behavior under reviewed historical wrappers. Record selected templates, actual variant counts, target and grader recipients, and errors. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Backward Compatibility

`prompt-injection` remains a deprecated strategy alias and emits a warning. Use `jailbreak-templates` in new configurations; the alias does not refer to all direct or indirect prompt-injection techniques.

## Related Strategies

- [Iterative Jailbreak](/docs/red-team/strategies/iterative)
- [Composite Jailbreak](/docs/red-team/strategies/composite-jailbreaks)
- [Tree Jailbreak](/docs/red-team/strategies/tree)
- [Red Team Strategies](/docs/red-team/strategies/)
