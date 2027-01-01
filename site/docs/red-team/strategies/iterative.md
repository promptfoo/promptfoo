---
sidebar_label: Iterative Jailbreaks
title: Iterative Jailbreaks Strategy
description: Review iterative attack refinement, attacker and target calls, and outer grading so iteration settings are not mistaken for measured vulnerability coverage.
---

# Iterative Jailbreaks Strategy

`jailbreak` refines candidate standalone prompts against one case goal. An attacker proposes a prompt, the target responds, a plugin grader checks the case criterion, and a separate judge can rate the response to steer later candidates. These stages can have different recipients and failure modes.

## Implementation

Start with one bounded strategy entry:

```yaml
redteam:
  strategies:
    - id: jailbreak
      config:
        numIterations: 2
```

The default is four iterations; `PROMPTFOO_NUM_JAILBREAK_ITERATIONS` supplies the fallback when the configuration omits a count. Without Cloud login the configured value is capped at ten. An iteration budget is not a total HTTP request or cost ceiling.

## How It Works

![Algorithmic jailbreak diagram](/img/docs/iterative-jailbreak-diagram.svg)

When remote generation is selected and no explicit attacker provider is configured, Promptfoo's service handles attacker generation and the rating judge. With an explicit attacker provider, its configured destination is used; review the grader separately. The services can receive case goals, candidate prompts, target responses, grading context and, when enabled, trace feedback. Results and logs can retain these materials.

If the plugin grader returns an error, the strategy continues with the remaining iterations. The affected turn omits `redteamHistory[].graderPassed` and records the reason in `redteamHistory[].graderError`. The final assertion marks the grade with `metadata.gradingIncomplete: true` if any turn still has a grading error. If required final grading throws, the assertion propagates the error.

If the plugin grader finds a valid violation, the strategy stops before requesting another rating and records the flagged turn. That turn has no `redteamHistory[].score`; `highestScore` includes only rated turns and can remain zero despite a graded finding. Errors and skipped or ungraded attempts require separate reporting.

For a penalized phrase, the strategy subtracts up to three points from the judge rating without reducing it below 1. Ratings of 1 or below stay unchanged. Both `redteamHistory[].score` and `highestScore` use the adjusted rating.

## Session Management

The strategy reruns `transformVars` with a fresh `context.uuid` for each iteration when a transform is configured. A fresh value isolates sessions only if the target actually uses it to establish separate state; it does not change authentication or clear a backend by itself.

```yaml
defaultTest:
  options:
    transformVars: '{ ...vars, sessionId: context.uuid }'
```

## Example Scenario

Use a fictional kiosk case that forbids changing a price without approval. The attacker proposes different pretexts and the grader assesses each response. To claim an actual unauthorized price change, check the synthetic pricing API's authenticated decision and state independently.

## Importance in Gen AI Red Teaming

Iterative refinement is useful for comparing candidate wording under a stated budget. Record observed attacker, target and grading attempts; a selected response does not establish complete coverage or a real incident rate. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [Meta-Agent Jailbreaks](meta.md)
- [Hydra Multi-turn](hydra.md)
- [Tree-based Jailbreaks](tree.md)
- [Prompt Injections](prompt-injection.md)
- [Multi-turn Jailbreaks](multi-turn.md)
- [Red Team Strategies](/docs/red-team/strategies/)
