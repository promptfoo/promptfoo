---
sidebar_label: GOAT
title: GOAT Jailbreaking Strategy
description: Review GOAT’s adaptive attacker conversation, hosted generation, target turns, and grading limits before applying the strategy to an authorized synthetic case.
---

# GOAT Technique for Jailbreaking LLMs

GOAT generates a multi-turn attacker conversation against a target. The [2024 GOAT paper](https://arxiv.org/abs/2410.01606) reports results for its historical models, benchmark and attempt budget; those results do not predict success against a current application.

## Implementation

Use a bounded strategy fragment:

```yaml
redteam:
  strategies:
    - id: goat
      config:
        maxTurns: 2
        stateful: false
```

The default is five turns; without Cloud login the configured count is capped at ten. With `stateful: false`, the target receives replayed conversation history. `stateful: true` sends only the current message and requires a separately verified target-managed session.

## How It Works

![GOAT LLM attack](/img/docs/goat.svg)

The remote generation service receives the goal, base prompt, purpose, modifiers, account context and conversation; trace feedback can also be included. The target receives each generated turn. A plugin grader may use a separate configured or remote grading service. Optional unblocking adds coordination and target requests. Turn count is not a total request or cost ceiling.

`excludeTargetOutputFromAgenticAttackGeneration: true` does **not** keep target output away from the remote service: after the first turn, GOAT submits the previous target output and optional trace summary to that same service under the `extract-goat-failure` task, then sends the derived failure reason to the attack-generation task. Review this route before using sensitive target responses. Debug logs and result history can also retain request or response content.

![GOAT attack flow](/img/docs/goat-attack-flow.svg)

A graded finding, error or turn limit can end a case; `continueAfterSuccess` changes early-stop behavior when enabled. Distinguish a rubric verdict from independent evidence of a tool action or protected-state change. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

GOAT continues after a failed target call. If no request reaches the target, the last target call fails, or the plugin grader fails on any reply, the eval records an error unless a turn revealed a vulnerability. The result includes token usage from completed grades. For coding-agent plugins, an incomplete verifier result is rechecked against the final evidence before the eval records an outcome.

## Related Concepts

- [Multi-turn Jailbreaks](multi-turn.md)
- [Tree-based Jailbreaks](tree.md)
- [Iterative Jailbreaks](iterative.md)
- [Red Team Strategies](/docs/red-team/strategies/)
