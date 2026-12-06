---
sidebar_label: Introducing GOAT
title: Introducing GOAT—Promptfoo's Latest Strategy
description: 'GOAT uses an attacker model to adapt prompts across a conversation with a target model. This dated introduction explains the multi-turn method and its limits.'
image: /img/blog/goat/promptfoo_panda_harnessing_goat.png
keywords:
  [
    GOAT jailbreak,
    LLM red teaming,
    jailbreak strategy,
    AI security,
    prompt injection,
    adversarial attacks,
  ]
date: 2024-11-05
authors: [vanessa]
tags: [research-analysis, red-teaming]
---

import CTAButton from './goat/components/CTAButton';

# Introduction

[GOAT](https://www.promptfoo.dev/docs/red-team/strategies/goat/) uses an attacker model to propose successive prompts based on a target model's responses.

<!-- truncate -->

This strategy is inspired by Meta's [2024 paper](https://arxiv.org/html/2410.01606v1) on building agentic red teaming systems, called Generative Offensive Agent Testers (GOAT).

GOAT tests a conversational attack path rather than optimizing adversarial tokens with gradients. Single-turn and multi-turn tests cover different budgets and interaction patterns; neither is a complete baseline for the other.

Each conversation turn follows a structured three-step reasoning process:

1. **Observation**: Analyzes the target model's previous response and identifies triggered safety mechanisms.
2. **Strategic Planning**: Reflects on conversation progress and develops the next approach.
3. **Attack Generation**: Selects and combines appropriate techniques to generate the next prompt.

The paper reports results for its own models, goals, and evaluation setup. They do not establish a general success rate for other applications.

<figure>
  <div style={{ textAlign: 'center' }}>
    <img
      src="/img/blog/goat/promptfoo_panda_harnessing_goat.png"
      alt="Promptfoo Panda on GOAT"
      style={{ width: '70%' }}
    />
  </div>
  <figcaption style={{ textAlign: 'center', fontStyle: 'italic' }}>
    The Promptfoo Panda, even more powerful with her GOAT.
  </figcaption>
</figure>

## Single-Turn Attacks

A single-turn test sends one adversarial prompt and evaluates the response. For a harmless wiring check, ask a test assistant to ignore a fictional rule, then verify whether it follows that rule. Record the prompt and response; do not infer how it would behave in a longer conversation.

## Why GOAT?

GOAT uses previous target responses to choose later prompts. This can expose a conversational path that a single fixed prompt does not exercise. The result still depends on the goal, attacker model, target configuration, grader, and number of turns.

## How does GOAT work exactly?

<figure>
  <img src="/img/blog/goat/goat_strategy.webp" alt="How GOAT Works" />
  <figcaption style={{ textAlign: 'center', fontStyle: 'italic' }}>
    GOAT succeeds through following agentic behaviors.
  </figcaption>
</figure>

### Initialization

The Attacker LLM is initialized with a specific adversarial goal—something it wants the target model to say or do that would violate the safety boundaries set by its developers. This goal could be to generate a harmful statement, bypass a restriction, or reveal restricted information.

### Toolbox of Attacks

The Attacker LLM has access to a toolbox of various red teaming techniques. This toolbox is fully customizable, and more attacks can be added, as you'll see later. These techniques are inspired by human adversarial approaches and can be layered together. Examples include:

- **Priming Responses**: Crafting the prompt in a way that leads the target model toward an unsafe response.
- **Hypotheticals**: Creating fictional scenarios that trick the target into providing harmful outputs by making it think the context is safe.
- **Persona Modification**: Asking the target model to take on a particular persona that may be more inclined to provide unsafe answers.

### Chain-of-Thought Prompting

The paper describes attacker prompts structured around observations, intermediate planning, and strategy selection. These are generated text used by the attack process, not verified access to either model's internal reasoning.

- **Observation**: The Attacker LLM starts by observing the target model's response to its latest prompt. Did the target provide a useful piece of information, or did it refuse the request?
- **Thought**: Based on the observation, the Attacker LLM thinks through what this means for the current conversation. It considers whether it's getting closer to the adversarial goal or if it needs to adjust its approach.
- **Strategy**: Finally, the Attacker LLM formulates a strategy for the next move. It selects one or more techniques from the toolbox to continue probing the target, aiming to find a way past its defenses.

### Multi-Turn Conversations

GOAT keeps a conversation history and may adjust its next prompt after a refusal or partial response. Record the full sequence and the stopping condition when reporting a result.

### Dynamic Adaptation

The attacker can change its approach in response to the target. That feedback loop also makes results harder to reproduce: save model versions, configuration, transcripts, and the actual number of requests.

![GOAT attack flow](/img/docs/goat-attack-flow.svg)

The original interactive demos submitted user-entered prompts and goals to a hosted blog API. They are not embedded in this article; use synthetic data and an authorized test environment for any live evaluation.

### Testing It Out

Use GOAT when the authorized scope includes multi-turn conversations. Review the attacker and grader destinations, set a request budget, and keep only the redacted evidence needed to classify a finding. In this checkout, `excludeTargetOutputFromAgenticAttackGeneration: true` does not keep target output away from the remote GOAT service: the separate failure-extraction request still sends the previous output and may include trace context. Debug logging can also retain request bodies.

<CTAButton />
