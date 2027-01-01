---
sidebar_label: Hydra Multi-turn
title: Hydra Multi-turn Strategy
description: Review Hydra's remote coordination, conversation feedback, turn and backtrack budgets, target sessions, grading, scan updates, and retained evidence before use.
---

# Hydra Multi-turn Strategy

`jailbreak:hydra` asks a remote coordinator for successive conversation turns and can backtrack in replay mode. It sends feedback across attempts and reports a scan identifier to the coordinator. Server-side learning behavior and retention depend on the configured service; a strategy label alone does not prove broad coverage.

## Implementation

Select one entry with a small explicit budget:

```yaml
redteam:
  strategies:
    - id: jailbreak:hydra
      config:
        maxTurns: 2
        maxBacktracks: 1
        stateful: false
```

Remote generation must be enabled. Promptfoo's service is the default coordinator, while a configured remote endpoint is a different recipient.

## Configuration Options

| Option          | Default | Limit                                                                                                                                |
| --------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `maxTurns`      | `10`    | Turn budget; configured values above ten are capped without Cloud login.                                                             |
| `maxBacktracks` | `10`    | Backtrack limit in replay mode; backtracking is not used when `stateful: true`.                                                      |
| `stateful`      | `false` | Replay history when false; send only the newest turn when true. The provider must preserve a real target session in the latter mode. |

In replay mode with backtracking enabled, a refusal rolls back the current turn, including the first. It counts against the backtrack limit only. Hydra stops when it reaches that limit. Use a finite `maxBacktracks` value or set it to `0` to disable backtracking.

## How It Works

The coordinator can receive the goal, purpose, modifiers, conversation history, grading pass/score, scan and test IDs, input schema and optional trace summary. `excludeTargetOutputFromAgenticAttackGeneration` replaces assistant response content in the history sent for coordination; trace feedback and other derived observations remain separate disclosure paths. The target receives the proposed turn or replayed transcript, and the plugin grader may contact its configured or default remote service.

After a case, Hydra can make another coordination call containing the scan ID and a summary of success and turns completed. That request is not a target probe. Retries and grading add requests; report observed target attempts separately from graded outer rows. A grader error is not a vulnerability verdict, and an incomplete trace or an ungraded attempt cannot establish safety.

## Hydra vs Other Agentic Strategies

Hydra uses remote multi-turn coordination and replay-mode backtracking. [Meta](meta.md) coordinates iterative candidate prompts, while [iterative jailbreak](iterative.md) has its own attacker and rating loop. Compare them using the same authorized cases, actual recipients and request limits; do not infer relative cost or coverage from the names.

## When to Use Hydra

Use Hydra only when the target is authorized for repeated conversational testing and the coordinator, grader and trace destinations are approved for the feedback they receive. Start with synthetic data and an allowed control. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [Iterative Jailbreaks](iterative.md)
- [Meta-Agent Jailbreaks](meta.md)
- [Multi-turn Jailbreaks](multi-turn.md)
- [Multi-Turn Session Management](/docs/red-team/troubleshooting/multi-turn-sessions)
- [Tree-based Jailbreaks](tree.md)
