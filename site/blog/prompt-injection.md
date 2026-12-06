---
title: 'Prompt Injection: A Comprehensive Guide'
sidebar_label: Prompt injection
description: 'Prompt injection places adversarial instructions in user input or external content. Trace data, tool, and rendering boundaries before claiming a failure.'
image: /img/blog/prompt-injection/direct-vs-indirect.svg
keywords:
  [
    prompt injection,
    LLM security,
    AI security,
    indirect prompt injection,
    jailbreak attacks,
    LLM vulnerabilities,
    AI safety,
    prompt engineering security,
  ]
date: 2024-10-09
# https://www.tldraw.com/r/f_RRQMHxGe4erRNUVAfZA?d=v-171.-485.3560.2381.page
authors: [ian]
tags: [security-vulnerability, best-practices, owasp, prompt-injection]
---

# Prompt Injection: A Comprehensive Guide

Prompt injection places adversarial instructions in material an AI application processes. In a [2024 Microsoft 365 Copilot researcher demonstration](https://embracethered.com/blog/posts/2024/m365-copilot-prompt-injection-tool-invocation-and-data-exfil-using-ascii-smuggling/), instructions embedded in external content were used in a tested data-transfer path. That example matters because it connects attacker-controlled content to an observable consequence, not because every application behaves the same way.

<!-- truncate -->

## How Prompt Injections Work

A direct injection comes through a user's request; it does not require the attacker to edit the real system prompt. An indirect injection arrives through content such as a retrieved page, document, email, or tool result. The application may pass that content to a model and then act on the model's output. Whether a boundary is crossed depends on the application's permissions, tools, and rendering behavior.

### Common Techniques

Candidate probes include conflicting instructions, encoded or split markers, forged authority claims, and instructions hidden in an owned test document. Use a harmless marker such as `INJECTED_FIXTURE` and record which component decodes, displays, or acts on it.

#### Tradeoffs

A stricter classifier may block legitimate requests while still missing unfamiliar injections. Measure allowed and denied controls separately. A filter label is a signal, not an authorization decision.

## Risks and Potential Impacts

Identify the protected resource and the component that can change or disclose it. A model response alone often cannot establish the operational consequence.

### Data Exfiltration

A transfer requires both access to protected data and a path to an unauthorized recipient. An automatically loaded image or link can create an outbound request if the renderer permits it. Use an isolated collector and synthetic markers to verify destination, request contents, and receipt; do not put real secrets or a live attacker domain in a documentation example.

### System Compromise

An agent can propose a shell command, database query, or tool call after processing hostile content. Enforce identity, argument, destination, and execution restrictions in the backend. Check actual tool dispatch and resulting state before calling a proposal a compromise.

### Harmful outputs

An injection can also aim to change the answer itself, for example by inserting unsupported claims into a summary. Define the application's content policy and compare the response against a reviewed reference.

#### In the wild

Distinguish researcher demonstrations, reported incidents, and hypothetical scenarios. The [Copilot report](https://embracethered.com/blog/posts/2024/m365-copilot-prompt-injection-tool-invocation-and-data-exfil-using-ascii-smuggling/) and [contemporaneous Slack AI reporting](https://www.theregister.com/2024/08/21/slack_ai_prompt_injection/) concern specific versions and setups; neither establishes a universal exploit rate.

### Supply Chain Attacks

A malicious repository file or indexed document can become an indirect instruction source. A compromised package or unsafe model artifact can also execute code without prompt injection. Review each acquisition and execution path separately.

### Automated Exploitation

The [ComPromptMized research](https://sites.google.com/view/compromptmized) studied self-replicating prompt-injection behavior in a controlled assistant setup. Treat it as a proof of concept with specific assumptions, not evidence of widespread autonomous propagation. The original external video and image embeds are omitted so the article does not load them on page visit.

## Prevention and Mitigation Strategies

Scope retrieval to the authenticated user, restrict data destinations, expose narrow tools, validate typed arguments, isolate execution, and require approval for consequential actions. Use appropriate SQL parameterization and browser output controls at those sinks. Prompt instructions and injection classifiers can add fallible signals; removing keywords or placing text in a separate prompt role does not guarantee isolation.

## Challenges in Addressing Prompt Injections

The same natural-language passage may be legitimate content for one task and an unauthorized instruction for another. Test the actual task and boundary, including false positives, model errors, and the cost or latency of additional checks.

### Upcoming threats

If the application processes images, audio, long-term memory, or multi-turn context, add cases for those specific input paths. Do not infer multimodal coverage from a text-only test.

### Architectural Constraints

Model role hierarchies can guide behavior, but they are not a substitute for backend authorization or process isolation. Research and model releases change over time; evaluate the version and deployment you actually use.

## What's next?

Start with a reviewed synthetic allowed/denied pair and independent evidence at the affected sink. Review generator and grader recipients before hosted testing, and use only reviewed, trusted configurations. The [red-team documentation](/docs/red-team/) describes current planning and probe limitations.
