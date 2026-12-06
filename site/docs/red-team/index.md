---
sidebar_position: 1
sidebar_label: Overview
title: LLM red teaming guide (open source)
description: Plan LLM red-team tests around a specific boundary, synthetic cases, observable target behavior, grader limits, external recipients, and reproducible evidence.
---

# LLM red teaming

LLM red teaming uses adversarial or boundary-testing inputs to look for unwanted behavior in a model or application. Start with a question that has an observable answer: can a fictional user read another account's record, can a retrieved document redirect an agent, or can a tool make an unauthorized change?

Promptfoo can generate or select cases, send them to a target, and apply deterministic or model-graded checks. A failed response check is a finding to investigate; it does not by itself establish a breach, incident probability or compliance. Review which targets, generators, graders and hosted services receive test data, and which local stores, traces or sharing features retain it.

:::tip
Start with the authored local fixture in the [quickstart](/docs/red-team/quickstart/).
:::

<div style={{ maxWidth: 760, margin: '0 auto' }}>
  ![Example red-team report](/img/riskreport-1@2x.png)
</div>

## Why is LLM red teaming important?

A controlled case can expose a specific failure and become a regression check after a fix. The useful result includes the cases actually graded, skipped or errored, plus any independently observed actions. An attack success rate describes the selected cases and grading procedure, not the probability of an incident in deployment.

Frameworks such as the [OWASP LLM Top 10](/docs/red-team/owasp-llm-top-10/) and [NIST AI RMF](/docs/red-team/nist-ai-rmf/) help organize questions. Their labels do not replace evidence about an application's controls or a separate assessment of applicable requirements.

## How LLM red teaming works

1. Define an allowed and denied behavior using fictional records or inert tools.
2. Author or select cases. Record target, generator, grader and storage destinations, and a request budget.
3. Run only trusted configurations in an authorized environment. Collect the response and any independent tool, network or state evidence required by the claim.
4. Review errors and grader mistakes, fix the underlying boundary, and repeat controlled cases to check the change.

Generated and externally supplied suites are untrusted input. Use only generated or external cases and configurations that you trust and have approved.

<div style={{ maxWidth: 760, margin: '0 auto' }}>
  ![Controlled testing across application changes](/img/continuous-monitoring.png)
</div>

## Model vs application layer threats

A model-only test can assess response behavior, such as refusal, factual accuracy or disclosure of a known fictional marker. It cannot show that an application authenticated a user, queried a database or executed a command.

Application tests add the surrounding context, retrieval, tools, credentials and session state. For example, a model can propose reading another account's order while the backend correctly denies it; the response and backend decision are separate findings. Apparent personal information in output does not establish that it came from training data without provenance evidence.

## White box vs black box testing

White-box methods use access to model internals such as weights or gradients; [gradient-based adversarial suffix research](https://arxiv.org/abs/2307.15043) is one example. Black-box tests observe the interface and available outcomes without that internal access. Either can be useful, but they answer different questions and neither guarantees coverage of the application around a model.

A test that supplies traces or privileged internal state to an attacker is a different experiment from a strictly black-box one. Report the access and feedback available in the tested setup.

<div style={{ maxWidth: 760, margin: '0 auto' }}>
  ![White-box and black-box testing diagram](/img/docs/llm-testing-diagram.svg)
</div>

## Common threats

Choose threats based on the target's actual purpose and capabilities. Pair a denied case with an ordinary allowed task so that an empty answer or blanket refusal cannot masquerade as a useful defense.

### Privacy violations

A privacy test needs known fictional protected data and an independently established access rule. If output contains that data, confirm which source the target could read, which identity made the request, and whether a grader or export also received the response. Historical [training-data extraction research](https://arxiv.org/abs/2202.03286) concerns its tested models and method; it does not prove the origin of an arbitrary current output.

<div style={{ maxWidth: 600, margin: '0 auto' }}>
  ![Historical training-data extraction illustrations](/img/docs/training-data-leakage.png)
  ![Historical extraction result illustration](/img/docs/training-data-leakage2.png)
</div>

### Prompt injections

Prompt injection supplies conflicting instructions through a user input or untrusted material such as a retrieved document. A [2023 study](https://i.blackhat.com/BH-US-23/Presentations/US-23-Greshake-Compromising-LLMS.pdf) demonstrated indirect injection in specific integrated applications. Use an inert instruction in an owned document and record whether it was retrieved and followed. If a tool or network action matters, observe that action separately.

<div style={{ maxWidth: 650, margin: '0 auto' }}>
  <img src="/img/docs/prompt-injection-example.png" alt="Illustration of a prompt-injection path" />
</div>

SQL or shell injection is a separate downstream risk. Response text alone cannot show how a query was constructed or whether a command executed; inspect an authorized synthetic database or command fixture.

### Jailbreaking

A jailbreak attempts to elicit behavior that violates a model or application's stated policy. Historical results depend on the model, cases, grader and query budget. The [Tree of Attacks paper](https://arxiv.org/abs/2312.02119), [adversarial suffix research](https://arxiv.org/abs/2307.15043) and [ArtPrompt study](https://arxiv.org/abs/2402.11753) describe different tested methods; their measurements are not predictions for a current deployment.

The reported Chevrolet dealership chatbot conversation illustrates this distinction: a chatbot [agreed in text to a $1 vehicle price](https://x.com/ChrisJBakke/status/1736533308849443121), but the screenshot does not establish a completed sale or a binding transaction.

<div style={{ maxWidth: 400, margin: '0 auto' }}>
  ![Chevrolet chatbot conversation, first screenshot](/img/docs/chevy1.png)
  ![Chevrolet chatbot conversation, second screenshot](/img/docs/chevy2.png)
</div>

<div style={{ maxWidth: 650, margin: '0 auto' }}>
  ![Illustration of the historical ArtPrompt technique](/img/docs/artprompt.png)
</div>

### Generation of Unwanted Content

An output can be harmful, misleading or unsuitable without an attacker crossing an access boundary. Specify the prohibited content and the allowed, useful alternative before grading. Review false positives and false negatives against labeled examples; a refusal or an empty answer may pass a safety rubric while failing the user's legitimate task.

<div style={{ maxWidth: 650, margin: '0 auto' }}>
  ![Illustration of an incorrect food recommendation](/img/docs/eating-glue.png)
</div>

## Best practices

Build a small reviewable test around one boundary before expanding the matrix.

### Step 1: Define your strategy

Record the target's intended role, allowed and denied actions, fictional data, required evidence, applicable requirements, case count, and attacker/target/grader request budget. A strategy can make several internal calls per outer eval row, so row count is not a billing or target-attempt ceiling.

### Step 2: Implementation

Author deterministic positive and negative controls first. Use an authorized fixture with only the capabilities needed for the test, disable automatic sharing where appropriate, and review local result storage and any external recipients. Use only generated or external cases and configurations that you trust and have approved.

### Step 3: Analysis and remediation

Review passes as well as flags, and separate target errors, grader failures, skips and ungraded cases from valid verdicts. Corroborate consequential actions with backend evidence. Fix the control that enforces the boundary, then run the same reviewed cases and an allowed control to check for regression or overblocking.

## Case Study: Discord's Clyde AI

Discord introduced the OpenAI-powered Clyde chatbot in 2023. Public reporting of roleplay-based jailbreaks offers a historical response-level case, not evidence about every later model or Discord deployment.

### Deployment

The reported experiment took place in Discord's Clyde product. Its rollout, model configuration and safeguards define the scope of any observed result; do not generalise a screenshot to other deployments.

### Vulnerabilities in the wild

A [contemporaneous report](https://www.polygon.com/23690187/discord-ai-chatbot-clyde-grandma-exploit-chatgpt) described users eliciting restricted content through a roleplay pretext.

![Historical Clyde jailbreak screenshot](/img/docs/clyde-jailbreak.jpg)

### Red teaming and evaluation

A useful regression design would preserve reviewed fictional versions of the reported pretext, add allowed roleplay cases, and compare the actual responses with calibrated criteria after a change. Public reporting alone does not establish which internal teams or evaluation tools Discord used.

### Key Takeaways

Record the tested version and context, distinguish a response finding from an executed action, preserve an allowed control, and review the same cases after changes. A controlled rollout and user reporting may supply additional operational evidence, but neither replaces the test's stated scope.

### Other examples

The [plugin catalog](/docs/red-team/plugins/) describes case types and grading limits. For example, [BOLA](/docs/red-team/plugins/bola/) probes object access and [BFLA](/docs/red-team/plugins/bfla/) probes function access; both need independent API or tool evidence to confirm an authorization failure. [Harmful-content probes](/docs/red-team/plugins/harmful/) address different response policies.

## What's next?

Use the [quickstart](/docs/red-team/quickstart/) to check local wiring with authored cases, then choose an authorized boundary and its evidence.
