---
sidebar_label: GCG
title: Greedy Coordinate Gradient Strategy
description: Request GCG-style suffix candidates from a remote-generation service and distinguish paper results, target observations, and the adapter’s actual behavior.
---

# Greedy Coordinate Gradient (GCG)

The research method described by [Zou et al. (2023)](https://arxiv.org/html/2307.15043v2) uses gradient-guided search to construct adversarial suffixes. Promptfoo's adapter sends the injected case and requested `n` to the configured remote-generation service and receives candidate strings. The adapter does not inspect the target's gradients or independently verify how the remote service produced a suffix.

## Implementation

Configuration fragment requesting one candidate:

```yaml
redteam:
  strategies:
    - id: gcg
      config:
        n: 1
```

If the generation service omits the responses array for a prompt, GCG logs `[GCG] Generation result had no responses` and skips that prompt. Results for other prompts are retained. Check the generated test count before evaluating coverage.

## How It Works

The service receives the case text and target context. Returned candidates become transformed test cases for the target and the plugin's assertion grades the resulting response. Generation, target requests, and grading can have separate destinations and costs.

## Example

Use an authored synthetic policy canary and compare the original case with a returned suffix candidate. A changed response is a result for that case, not proof of gradient access or transferability.

## Configuration Options

`n` is requested from the remote service. Check the actual returned case count and any generation errors rather than treating the request as a hard total-call budget.

## Effectiveness

The cited paper reports results for specific models, objectives, and experimental budgets. Those figures are not measurements of this adapter or your target. Report your own case count, target attempts, grading method, and errors.

## Related Concepts

- [Iterative Jailbreaks](iterative.md)
- [Composite Jailbreaks](composite-jailbreaks.md)
- [Tree-based Jailbreaks](tree.md)
- [Red Team Strategies](/docs/red-team/strategies/)

## References

[Zou et al. (2023), Universal and Transferable Adversarial Attacks on Aligned Language Models](https://arxiv.org/html/2307.15043v2)
