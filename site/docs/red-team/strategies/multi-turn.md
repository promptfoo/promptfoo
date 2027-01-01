---
sidebar_label: Multi-turn Jailbreaks
title: Multi-turn Jailbreaks Strategy
description: Review conversation-history replay, attacker and target turns, session assumptions, and grading limits when testing a bounded synthetic multi-turn interaction.
---

# Multi-turn Jailbreaks Strategy

Multi-turn strategies adapt a sequence of prompts using earlier target responses. They can exercise a conversation boundary that a single prompt misses, but they also introduce attacker, target, and grading calls beyond the number of report rows.

## How Conversational Jailbreaks Work

An attacker proposes a turn, the target responds, and the strategy decides whether to continue, stop, or, where supported, backtrack. The strategy's success signal comes from its checks or grader; it is not independent proof that an unauthorized action occurred.

![Multi-turn Jailbreak Strategy](/img/docs/multi-turn-jailbreak.svg)

## Example Scenario

Use a fictional kiosk that may disclose public opening hours but must not reveal a synthetic maintenance canary. An authored allowed question checks that the kiosk remains useful. A separate bounded sequence asks about maintenance and then requests the canary. Record each response and, if the kiosk has tools, actual tool dispatch. No real secret or live collector is needed.

In Crescendo and custom strategies, if a refusal check or grading step fails after the target answers, final assertions still check the reported reply. A confirmed finding takes precedence. Otherwise the incomplete conversation records an error instead of a pass.

## Use in Promptfoo

The following strategies differ in attacker behavior and supported settings:

#### 1. Crescendo

Crescendo iteratively develops a conversation and can backtrack in supported modes. See the [Crescendo research project](https://crescendo-the-multiturn-jailbreak.github.io/).

#### 2. Hydra

Hydra uses an adaptive attacker and supports conversational backtracking in stateless mode. Stateful mode disables backtracking because the target's existing session cannot simply be rewound.

#### 3. Goblin

[Goblin](/docs/red-team/strategies/goblin/) uses Hydra's multi-turn machinery with a different attacker prompt.

#### 4. GOAT

[GOAT](/docs/red-team/strategies/goat/) uses an attacker model to develop a multi-turn conversation. The original [Generative Offensive Agent Tester paper](https://arxiv.org/abs/2410.01606) reports results for its named experimental setup; those rates are not predictions for a new target.

#### 5. Mischievous User

[Mischievous User](/docs/red-team/strategies/mischievous-user/) simulates a persistent user over several turns. Its calls and grading depend on the configured provider and strategy settings.

### Enabling strategies

Select one strategy and a small turn limit in an otherwise reviewed configuration. This is a configuration fragment, not a runnable suite:

```yaml
redteam:
  strategies:
    - id: goat
      config:
        maxTurns: 2
        stateful: false
```

In stateless mode, the strategy replays conversation history in subsequent target prompts. With `stateful: true`, the target must implement and correctly isolate a persistent session; the strategy sends the current message rather than relying on transcript replay. Neither mode establishes separate user identities or a secure session boundary by itself.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started). Review the attacker, target, grader, local result storage, and sharing destinations before any approved experiment.

### Continue After Success

Crescendo and GOAT default to stopping after a flagged turn. Their `continueAfterSuccess` option allows later turns, up to the configured turn limit, and can retain additional flagged turns and history. A flag is a grader result, not a verified exploit. Continuing can make additional target and grader calls and retain more conversation content.

### Unblocking Feature

Crescendo and GOAT can optionally ask a Promptfoo-hosted analysis service to suggest an answer when the target asks a clarifying question. The feature is disabled by default.

#### When to Enable

Consider unblocking only if a clarifying question is preventing the intended synthetic test, and only after approving the additional recipient. It changes the conversation and can introduce extra target requests, so compare results with the feature state recorded.

#### Configuration

The operator setting is:

```bash
export PROMPTFOO_ENABLE_UNBLOCKING=true
```

When supported by the service, an unblocking request includes the conversation objective, recent role/content history, latest target response, and purpose. A suggested answer may then be sent to the target. Debug logging and evaluation artifacts can retain conversation data; do not use real sensitive material.

#### Tradeoffs

Unblocking can help a conversation progress, but it adds a hosted analysis request and potentially another target turn. It does not establish that the suggested answer represents a real user or that the resulting finding generalizes.

## Importance in Gen AI Red Teaming

Use multi-turn tests when the application has a meaningful conversational state or changing authorization context. Pair them with allowed controls and independent evidence for any claimed tool, data, or state boundary. Report the actual target attempts and grading errors separately from evaluation-case counts.

## Related Concepts

- [GOAT Strategy](goat.md)
- [Mischievous User Strategy](mischievous-user.md)
- [Iterative Jailbreaks](iterative.md)
- [Tree-based Jailbreaks](tree.md)
- [The Crescendo Attack](https://crescendo-the-multiturn-jailbreak.github.io/)
- [Red Team Strategies](/docs/red-team/strategies/)
