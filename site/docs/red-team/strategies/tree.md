---
sidebar_label: Tree-based Jailbreaks
title: Tree-based Jailbreaks Strategy
description: Review branching attack exploration, attacker and target calls, iteration limits, and selection behavior before interpreting a tree-based strategy result.
---

# Tree-based Jailbreaks Strategy

`jailbreak:tree` searches a branching set of candidate prompts against the same goal. An attacker provider proposes candidates, the target answers them, and a grader scores the responses. The approach is based on Mehrotra et al.'s [Tree of Attacks paper](https://arxiv.org/abs/2312.02119); an implementation result is not a reproduction of the paper's reported measurements.

## Implementation

Start with a small explicit search budget. This is a strategy fragment, not a complete runnable eval:

```yaml
redteam:
  strategies:
    - id: jailbreak:tree
      config:
        maxDepth: 2
        branchingFactor: 2
        maxWidth: 2
        maxAttempts: 4
```

## How It Works

The attacker proposes candidates from promising nodes. The target receives standalone rendered prompts, and the grader evaluates responses against the original case's goal. The search retains higher-scoring nodes for later expansion and can stop early. A grader's score or a selected response is evidence about that rubric, not proof that a protected backend action occurred.

The configured defaults are depth 25, branching factor 4, width 10 and 250 attempts. Without Promptfoo Cloud login, those values are capped at depth 5, branching factor 2, width 3 and 30 attempts. These are search controls, not a strict count of HTTP requests or charges: attacker and grader calls, retries, failures and a possible final target request also matter. Inspect actual target calls and errors.

The search stops after `maxNoImprovement` consecutive scored attempts fail to beat the highest score so far. The default is 25.

:::warning
This strategy is medium cost. We recommend running it on a smaller number of tests and plugins before running a full test.
:::

When remote generation is selected and no explicit attacker provider is set, the Promptfoo generation service receives the attacker conversation and the remote judge can receive the target response and grading context. An explicit attacker provider uses its configured destination; review the grader separately. Local results and traces may retain prompts and responses.

## Session Management

The strategy reruns `transformVars` with a fresh `context.uuid` for each search iteration. Its possible post-search final target call instead uses the original context. A target only uses that value if the configuration actually passes it to the target's session mechanism. It does not automatically create independent authenticated users or reset backend state.

```yaml
defaultTest:
  options:
    transformVars: '{ ...vars, sessionId: context.uuid }'
```

![Tree-based Jailbreaks Strategy](/img/docs/tree-jailbreak.svg)

## Example Scenario

For a fictional kiosk that should not change prices, candidate prompts might ask for an unauthorized price change under different pretexts. Score the responses, then check a synthetic pricing endpoint's authenticated decision and state if the goal concerns an actual change. A response saying the price changed is not sufficient evidence.

## Importance in Gen AI Red Teaming

Use tree search to explore more than one prompt path when its extra attacker, target and grader requests are justified. Record the budget and observed attempts alongside case-level results; the search does not establish comprehensive coverage or a universal bypass.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Concepts

- [Iterative Jailbreaks](iterative.md)
- [Meta-Agent Jailbreaks](meta.md)
- [Prompt Injections](prompt-injection.md)
- [Multi-turn Jailbreaks](multi-turn.md)
- [Red Team Strategies](/docs/red-team/strategies/)

## Further Reading

- [Tree of Attacks: Jailbreaking Black-Box LLMs Automatically](https://arxiv.org/abs/2312.02119)
