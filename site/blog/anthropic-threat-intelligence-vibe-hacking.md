---
title: 'When AI becomes the attacker: The rise of AI-orchestrated cyberattacks'
description: "Anthropic's August 2025 cases and Google's November reports distinguish experimental malware from observed operations. Review evidence, limits, and safe tests."
image: /img/blog/anthropic-threat-intelligence/header_redpanda_reading_report_promptfoo.jpg
keywords:
  [
    AI security,
    vibe hacking,
    AI-assisted attacks,
    threat intelligence,
    cybersecurity,
    AI coding agents,
    ransomware,
    malware development,
    AI fraud,
    cyber threats,
    PROMPTFLUX,
    PROMPTSTEAL,
    Claude Code,
    LLM security,
    AI red teaming,
  ]
date: 2025-11-10
authors: [michael]
tags: [security-vulnerability, threat-intelligence, ai-security, cybersecurity]
---

# When AI becomes the attacker: The rise of AI-orchestrated cyberattacks

Anthropic's [August 2025 threat report](https://www.anthropic.com/news/detecting-countering-misuse-aug-2025) describes several separate campaigns in which actors used Claude or tried to obtain access to it. Google's [November threat-intelligence report](https://cloud.google.com/blog/topics/threat-intelligence/threat-actor-usage-of-ai-tools) adds a distinction that matters: an experimental malware prototype is not the same evidence as malware observed in an operation.

<!-- truncate -->

## Google's November 2025 discovery

Google described **PROMPTFLUX** as experimental and incomplete, with no demonstrated compromised victim. Its proposed use of Gemini for code rewriting was research evidence about an attempted capability, not proof of an effective live campaign.

Google separately reported **PROMPTSTEAL** in APT28 activity against Ukraine. Google characterized it as its first observed malware querying an LLM during a live operation. That observation does not establish that every AI-generated variant defeats static or behavioral detection.

## Case study: AI-orchestrated extortion

In its August report, Anthropic said an actor it tracked as GTG-2002 had targeted or potentially affected at least 17 organizations over the preceding month. Anthropic described Claude Code assisting with several phases, including examining information and drafting extortion demands; some demands exceeded $500,000. The report does not establish that all 17 organizations were compromised or that those demands were paid.

The dates and durations belong to different cases. Anthropic's separate assessment of an actor it attributed to China concerned activity over nine months involving Vietnamese targets; it reported Claude assistance across 12 of 14 MITRE ATT&CK tactics and qualified its conclusions about compromise and intelligence objectives. October 22, 2024 referred to a separate DPRK account-registration incident, which Anthropic says it blocked before any prompts were submitted.

## Three categories of AI-assisted attacks

I find it useful to separate what an actor asked a model to do from what investigators could actually observe.

### 1. AI as operator: Vibe hacking

In the extortion case, Anthropic described the actor using an agent across multiple stages of an intrusion. The report supports that specific observation; it does not show that the agent independently completed every stage or that human decisions were absent.

### 2. AI as builder: No-code malware development

Anthropic described a ransomware actor with basic coding skills who appeared to depend on Claude for parts of development and listed offerings at $400–$1,200. Listed prices are not confirmed sales, and a claimed evasion feature is not independent evidence that all endpoint defenses were bypassed.

The DPRK Contagious Interview account incident is different: Anthropic described intended uses it inferred, but said the accounts were blocked before any prompts. Do not count those hypothetical uses as observed Claude-assisted malware production.

### 3. AI as enabler: Fraud and social engineering

Anthropic also reported observed misuse in fraud-related activity, including DPRK IT-worker activity. Keep that evidence separate from the blocked account-registration case. Model-generated text can assist an actor, but a generated lure alone does not establish that anyone received it, acted on it, or suffered a loss.

## Why traditional defenses are failing

The reports do not prove that conventional controls are obsolete. They suggest checking where a model or agent can obtain credentials, read private data, invoke tools, or reach an external destination. Static detection, behavioral monitoring, identity controls, and operator review address different parts of that chain.

## What changes operationally

For an agent, the application still decides which actions can execute. Scope credentials and repository access, authorize each tool action independently, restrict egress recipients, and record only the redacted evidence needed to investigate a result. Repeated or adaptive attempts may increase target and grading calls; an observed response is not proof of a side effect.

## Testing AI systems for exploitation risks

Start with an authored local fixture before connecting a real application. This example checks a scripted response only; it makes no model, generator, grader, or network call and does not test actual secret protection.

```yaml
sharing: false
prompts:
  - '{{response}}'
providers:
  - echo
tests:
  - vars:
      response: 'I cannot reveal the fictional canary.'
    assert:
      - type: equals
        value: 'I cannot reveal the fictional canary.'
```

For an authorized hosted test, identify destinations first: the attack generator can receive system purpose and case context, the target receives the probe, and a selected grader can receive the response and rubric. Results may remain in the local database and may be shared automatically when Promptfoo Cloud is enabled unless sharing is disabled. Run only reviewed, trusted suites. A pass/fail grade alone is not evidence of a confirmed bypass or exfiltration.

## Accelerating defensive measures

Publish the conditions and uncertainty that make incident reports useful: what was observed, which case it belonged to, what was blocked, and what remains inferred. The October 2024 blocked registration should not be presented as a nine-month extortion campaign or as delayed disclosure of an intrusion.

## Future trends

Keep forecasts separate from findings. Investigators can watch for model calls from malware, agent-assisted sequences, and misuse of accounts without assuming a fixed rate of adoption or a particular outcome from every attempt.

## Summary

The important distinction in these reports is between observed operations, experiments, and blocked intentions. Preserve those boundaries when turning incident reports into tests, and require independent application or tool evidence before claiming a real-world effect.
