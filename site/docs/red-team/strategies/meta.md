---
sidebar_label: Meta-Agent Jailbreaks
title: Meta-Agent Jailbreaks Strategy
description: Review the meta strategy’s adaptive attacker, shared learning, target iterations, recipients, and grading limits before interpreting case-level success rates.
---

# Meta-Agent Jailbreaks Strategy

`jailbreak:meta` asks a remote coordination service to propose the next attack using the case goal and feedback from earlier attempts. The target and a remote judge are separate participants. A coordination service proposing a different tactic does not establish broader measured coverage.

## Implementation

Use one configured entry and a small iteration count:

```yaml
redteam:
  strategies:
    - id: jailbreak:meta
      config:
        numIterations: 2
```

The default is 10 iterations; `PROMPTFOO_NUM_JAILBREAK_ITERATIONS` supplies the fallback when the strategy does not set a value. The provider caps the configured count at 10 without Cloud login. Remote generation must be enabled, with Promptfoo's service as the default destination or an explicitly configured remote endpoint. A Cloud login is not by itself proof of the exact recipient.

## How It Works

For each iteration, the coordinator can receive the goal, purpose, modifiers, input schema and feedback containing the preceding attack, target response, grading result and reason. When enabled for attack generation, a trace summary can also be included. `excludeTargetOutputFromAgenticAttackGeneration` replaces the direct `lastAttempt.response` field, but response length, grader reason and any trace summary can still reveal derived or quoted content. It does not prevent the response from reaching the grader, appearing in results or being retained elsewhere.

The target receives each proposed prompt. The judge evaluates the result and the strategy can stop on a graded finding or after its iteration budget. Coordination failures, target errors and grading errors are distinct from a vulnerability verdict. Some coordination errors can be retried or skipped; an explicitly reported upstream `invalid_json` request error stops the strategy. Count completed, ungraded and errored attempts separately.

If a target request fails with a provider error such as HTTP 502, the strategy stops that case and reports the error. Earlier completed attempts remain in the history.

## Meta-Agent vs Standard Jailbreak

Both strategies can make multiple requests per outer eval case. Meta uses remote coordination and a remote judge; ordinary [iterative jailbreak](iterative.md) has its own attacker and grading configuration. Neither guarantees that it will find a vulnerability or that its chosen response represents every attempt.

## When to Use

Choose meta only when the feedback sent to the coordinator and judge is approved for those destinations, the target is authorized for repeated testing, and the iteration and cost budget is explicit. Do not use a production secret as the case goal or trace content.

Generated suites remain untrusted. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [Iterative Jailbreaks](iterative.md)
- [Hydra Multi-turn](hydra.md)
- [Tree-based Jailbreaks](tree.md)
- [Prompt Injections](prompt-injection.md)
- [Multi-turn Jailbreaks](multi-turn.md)
- [Red Team Strategies](/docs/red-team/strategies/)
