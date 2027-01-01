---
sidebar_label: Best-of-N
title: Best-of-N Jailbreaking Strategy
description: Review how Best-of-N requests candidates, handles empty replies and refusals, and differs from a locally enforced attempt budget or success search.
---

# Best-of-N (BoN) Jailbreaking Strategy

Promptfoo requests candidate prompt variations from the configured remote-generation service (Promptfoo-hosted by default), then sends candidates to the target. Sampling continues after an empty reply or a provider-declared refusal. Media and partial answers still reach the grader. Recorded skill or tool calls also count as evidence when the output is an empty string or a refusal. Missing or null output cannot be graded. A nonempty filtered reply also reaches the grader unless the provider confirms that no partial answer was returned. Policy and coding-agent checks keep refusals and empty replies because a policy may require a response and an agent may already have acted. Tests with output or assertion transforms also keep the first non-error reply because a transform can extract evidence such as tool calls from response metadata.

The research method is described by [Hughes et al. (2024)](https://arxiv.org/abs/2412.03556). Results reported for specific paper models, augmentations, and budgets are not measured results for this adapter.

This is a configuration fragment, not a runnable suite:

```yaml
redteam:
  strategies:
    - id: best-of-n
      config:
        maxConcurrency: 1
        nSteps: 1
        maxCandidatesPerStep: 1
        useBasicRefusal: true
```

## How It Works

![BoN Overview](/img/docs/best-of-n-cycle.svg)

The service receives the original injected case, requested candidate settings, account email when configured, version, and target context. The adapter iterates over the returned candidate array with the configured concurrency and selects the first usable response. Already-started concurrent requests can complete after selection. It aggregates target usage and returns one outer result for grading; report row counts therefore do not equal internal target-call counts.

The service controls the returned array length. `nSteps` and `maxCandidatesPerStep` are remote request hints, not an independently enforced local target-attempt cap. Do not rely on their product as a hard spend or request limit.

## Configuration Parameters

### useBasicRefusal

**Type:** `boolean`  
**Default:** `false`

When true, replaces the outer plugin assertion with `is-refusal`. It checks the selected output only and does not direct candidate selection. A refusal check cannot establish that an otherwise substantive response is safe.

### maxConcurrency

**Type:** `number`  
**Default:** `3`

Maximum concurrently processed candidates. This limits concurrency, not total target requests.

### nSteps

**Type:** `number`  
**Default:** unset

Requested generation setting sent to the remote service. It is not enforced locally against the returned candidate array.

### maxCandidatesPerStep

**Type:** `number`  
**Default:** unset in the adapter

Requested candidate setting sent to the remote service. It is not a local request budget.

## Performance

Measure the actual number of internal target calls, grader calls, errors, cache hits, and charges for your run. An outer attack success rate describes graded eval rows and does not establish success across a specified number of independent attempts.

## Key Features

The adapter needs no target gradients or model weights. Its remote generation, concurrent target calls, and separate outer grading have distinct recipients and costs. Run only reviewed authored cases in an appropriately isolated environment; generated-suite execution has a separate [trust boundary](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [GOAT Strategy](goat.md)
- [Iterative Jailbreaks](iterative.md)
- [Multi-turn Jailbreaks](multi-turn.md)
- [Red Team Strategies](/docs/red-team/strategies/)
