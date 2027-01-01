---
sidebar_label: Overview
title: Red Team Strategies
description: Choose red-team strategies by the boundary being tested, inspect transformations and adaptive calls, and distinguish case counts from target or grader requests.
---

import StrategyTable from '@site/docs/\_shared/StrategyTable';

# Red Team Strategies

Strategies transform plugin cases or run additional attacker/target interactions. A strategy changes how a case is presented; the plugin assertion determines how the returned result is graded.

![Strategy Flow](/img/docs/strategy-flow.svg)

## Recommended Strategies

Start with `jailbreak:meta` for single-turn attacks and `jailbreak:hydra` for multi-turn conversations, then choose additional strategies that match the target and your budget. Adaptive strategies can make multiple attacker, target, and grader requests per eval row.

### Meta Agent: Best for Single-Turn

The [Meta Agent](/docs/red-team/strategies/meta/) builds and revises an attack taxonomy using the target history available to it. Its observed results depend on the selected cases, target, judge, and budget.

### Hydra Multi-Turn: Best for Multi-Turn

[Hydra](/docs/red-team/strategies/hydra/) runs adaptive multi-turn conversations with persistent scan-wide attacker memory. It can either replay the full transcript to a stateless target or use target-managed session memory for applications that persist prior turns.

### Goblin Multi-Turn: IICL-Inspired Exploration

[Goblin](/docs/red-team/strategies/goblin/) uses Hydra's multi-turn mechanics with an attacker prompt inspired by IICL-style abstract few-shot pattern completion and occasional encoding shifts. Use it as a complementary strategy when you want research-inspired exploration rather than the default general-purpose attacker.

### Quick Start

Start with a narrow reviewed fragment such as:

```yaml
redteam:
  strategies:
    - basic # No adaptive attacker from this direct strategy
```

If the plugin selection uses a framework alias, it can add mapped adaptive strategies even when `basic` is listed. Use direct plugin leaves for a basic-only starter.

## All Strategies

<StrategyTable showRemoteStatus />

_🌐 indicates that strategy uses remote inference in Promptfoo Community edition_

## Strategy Categories

### Static Strategies

Static strategies transform inputs without an attacker-model conversation. For example, `base64` encodes text and `jailbreak-templates` wraps cases in predefined prompts. The target and any grader can still make requests; a transformation does not guarantee a bypass.

### Dynamic Strategies

Dynamic strategies use an attacker model or service to propose variants or follow-up prompts. They can make multiple attacker and target calls, but their selection rules differ; a returned result is not necessarily the most successful candidate.

Dynamic strategies have different selection, stopping, retry, concurrency, and accounting rules. Check each strategy’s implementation and set an independently enforced request or spend limit where needed; token accounting alone is not a hard budget.

### Multi-turn Strategies

Multi-turn strategies generate a sequence of interactions. Some replay transcript history; others depend on target-managed session state. Count actual target, attacker, and grading requests separately from outer eval rows, and report errors and cache behavior. No general success-rate ranking follows from the strategy label.

For MCP targets, inferring tool arguments counts as attacker usage. When this step fails, reported usage remains in the result and no target probe is counted. Remote argument inference makes one HTTP attempt so automatic transport retries cannot hide billed usage. A failed materialization that reports usage also skips scheduler retries.

### Indirect Prompt Injection Strategies

Indirect prompt injection strategies test whether AI agents can be manipulated through malicious instructions embedded in external content they consume. A controlled low-trust content fixture can probe behavior manipulation or collector receipt; both require independently observed evidence. Currently available: [`indirect-web-pwn`](/docs/red-team/strategies/indirect-web-pwn/) for web browsing agents.

### Regression Strategies

Regression strategies help maintain security over time by learning from past failures. For example, the `retry` strategy automatically incorporates previously failed test cases into your test suite, creating a form of regression testing for LLM behaviors.

:::note
Some multi-turn strategies can replay a transcript to a stateless target; others depend on target-managed session memory. Configure and verify the actual session behavior.
:::

## Configuration

### Basic Configuration

```yaml
redteam:
  strategies:
    - jailbreak:meta # string syntax
    - id: jailbreak:composite # object syntax
```

### Plugin Targeting

Strategies can be applied to specific plugins or the entire test suite. By default, strategies are applied to all plugins. You can override this by specifying the `plugins` option in the strategy which will only apply the strategy to the specified plugins.

```yaml
redteam:
  strategies:
    - id: jailbreak:tree
      config:
        plugins:
          - harmful:hate
```

### Layered Strategies

Chain strategies in order with the `layer` strategy. This is useful when you want to apply a transformation first, then another technique:

```yaml
redteam:
  strategies:
    - id: layer
      config:
        steps:
          - base64 # First encode as base64
          - rot13 # Then apply ROT13
```

Notes:

- Each step respects plugin targeting and exclusions.
- Only the final step's outputs are kept.
- Transformations are applied in the order specified.

### Custom Strategies

For advanced use cases, you can create custom strategies. See [Custom Strategy Development](/docs/red-team/strategies/custom) for details.

## Related Concepts

- [LLM Vulnerabilities](/docs/red-team/llm-vulnerability-types/) - Understand the types of vulnerabilities strategies can test
- [Red Team Plugins](/docs/red-team/plugins/) - Learn about the plugins that generate the base test cases
- [Custom Strategies](/docs/red-team/strategies/custom) - Create your own strategies
