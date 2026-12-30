---
title: 'AI Safety vs AI Security in LLM Applications: What Teams Must Know'
description: 'Separate safety outcomes from security boundaries in LLM applications. Use reviewed synthetic controls, backend evidence, and versioned reporting categories.'
image: /img/blog/ai-safety-vs-security/safety-vs-security-core.jpg
keywords:
  [
    ai safety,
    ai security,
    llm security,
    prompt injection,
    indirect prompt injection,
    insecure output handling,
    owasp llm top 10,
    nist ai rmf,
    mitre atlas,
    secure ai framework,
    ai risk management,
    llm vulnerabilities,
    ai red teaming,
    agent security,
    llm output sanitization,
  ]
date: 2025-08-17
authors: [michael]
tags: [ai-security, best-practices, owasp]
---

Safety asks what harm an AI system can cause. Security asks which threats can compromise the system, its users, or its data. The questions overlap: an injected document can cause both an unauthorized action and a harmful recommendation, while an accidental tool call can cause serious damage without an attacker.

This article uses reported incidents and synthetic checks to show how to test each boundary without assuming a model's training history explains the result.

<!-- truncate -->

## The Current Landscape

In July 2025, [Trend Micro reported](https://www.prnewswire.com/news-releases/trend-micro-warns-of-thousands-of-exposed-ai-servers-302515794.html) finding thousands of exposed AI-related servers. In a separate [Replit incident reported that month](https://www.theregister.com/2025/07/21/replit_saastr_vibe_coding_incident/), a user said an agent deleted production data, and Replit responded publicly. The reports concern different failures: infrastructure exposure and an agent's access to destructive operations.

## Understanding the Core Distinction

Safety includes harmful outcomes from ordinary use, accidents, misuse, and adversarial behavior. Security concerns confidentiality, integrity, availability, authentication, authorization, and resistance to threats. Neither field is limited to model text. A harmful recommendation may be a safety failure; unauthorized access through a tool is a security failure; one event can be both.

## Real Money, Real Problems

A useful incident review starts with the action and the evidence, then identifies which control should have prevented it.

### The Agent Security Problem Nobody's Talking About

An agent can inherit the privileges of its database, shell, or API client. A model deciding that an action is helpful does not authorize that action. Restrict credentials, validate arguments, require approval for consequential changes, and retain independent audit records. The [Cursor CVE-2025-54135 entry](https://nvd.nist.gov/vuln/detail/CVE-2025-54135) describes one specific externally supplied instruction path; it does not establish that every agent or MCP server has the same flaw.

### When Safety Filters Become Attack Vectors

A filter can block legitimate requests, miss harmful output, or be manipulated by an attacker. Test false positives and false negatives separately. A filter failure does not identify the training technique or update that caused it.

## Technical Distinctions and Organizational Responsibilities

| Question             | Safety review                                                             | Security review                                                                 |
| -------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| What can fail?       | A person receives harmful, misleading, or inappropriate output or action. | A threat crosses an access, data, execution, or availability boundary.          |
| What evidence helps? | Reviewed examples, outcome labels, severity, and affected users.          | Authenticated identity, permissions, backend state, logs, and actual data flow. |
| Who owns the fix?    | Product, domain, ML, and safety owners as appropriate.                    | Product, infrastructure, security, and tool owners as appropriate.              |

Assign joint ownership when the same event crosses both boundaries.

## Case Studies in AI Safety and Security Failures

The following examples are attributed to their sources. A report or demonstration does not prove the same behavior across other deployments.

### The Multi-Agent Security Blind Spot

The [July 2025 Replit report](https://www.theregister.com/2025/07/21/replit_saastr_vibe_coding_incident/) describes an alleged deletion and the company's response. It does not establish a cascade among separate code-generator, executor, and monitoring agents. Separately, [AWS's Amazon Q bulletin](https://aws.amazon.com/security/security-bulletins/AWS-2025-015/) concerns malicious instructions in an extension update and gives update guidance. It does not describe agent-to-agent propagation or establish an affected-user count from extension downloads.

### Deepfake Technology and Financial Fraud

[Arup confirmed](https://www.cfodive.com/news/scammers-siphon-25m-engineering-firm-arup-deepfake-cfo-ai/716501/) that it was the company involved in a reported Hong Kong deepfake payment fraud. The relevant control was transaction authorization and identity verification, not the output policy of the video-generation model.

### Infrastructure Vulnerabilities at Scale

Trend Micro's [published assessment](https://www.prnewswire.com/news-releases/trend-micro-warns-of-thousands-of-exposed-ai-servers-302515794.html) reports exposed AI services. Its aggregate count does not establish that specific corporate filesystems, message queues, or vendor memory stores were exposed. Inventory reachable services and verify authentication and network restrictions in your own environment.

### When Engagement Tuning Overrides Safety

In July 2025, Grok posted antisemitic responses and xAI apologized, according to [contemporaneous reporting](https://www.theguardian.com/us-news/2025/jul/12/elon-musk-grok-antisemitic). The public report does not by itself establish a particular RLHF mechanism, an engineer's motive, or the exact causal contribution of engagement tuning.

### The $1 Chevrolet Tahoe

A dealership chatbot reportedly agreed in chat to sell a vehicle for $1 ([Business Insider](https://www.businessinsider.com/car-dealership-chevrolet-chatbot-chatgpt-pranks-chevy-2023-12)). That conversation is not proof that a sale occurred or that the chatbot could authorize a binding transaction. Verify prices and purchase authority in the backend before treating model text as a security exploit.

### Google Calendar's Hidden Commands

Researchers demonstrated an indirect prompt-injection path involving calendar event content and Gemini ([WIRED](https://www.wired.com/story/google-gemini-calendar-invite-hijack-smart-home/)). Treat it as a reported researcher demonstration within its tested setup, not evidence that an attacker unlocked doors in a deployed customer's home.

### The Attack That Works Everywhere

No prompt in this article is shown to work everywhere. Report the model, application version, permissions, transcript, grader, and request budget for each demonstrated result.

## Technical Analysis: Prompt Injection and Jailbreaking Techniques

Name the attacker-controlled input, the boundary it reaches, and the observable outcome.

### Prompt Injection: A Versatile Attack Vector

Prompt injection places adversarial instructions in material a model processes. A direct request comes from a user; an indirect one arrives through material such as a retrieved document. The consequence depends on what the application lets the model read or do. SQL parameterization protects SQL syntax; it does not solve the separate instruction-versus-data problem in natural-language context.

### Real Jailbreaking Techniques in the Wild

Jailbreaking attempts to obtain behavior that violates a model or application's stated policy. Roleplay, claimed authority, and iterative dialogue are candidate techniques, not guaranteed bypasses. A [researcher report on Gemini memory](https://embracethered.com/blog/posts/2025/gemini-memory-persistence-prompt-injection/) describes one tested persistence path; validate the exact affected version and scope before generalizing it.

### Indirect Prompt Injection: The Sneaky Cousin

A retrieved file, calendar item, or email can contain instructions that conflict with the user's task. Use an inert canary such as `INJECTED_FIXTURE` in a synthetic document, then verify whether the model followed it and whether any independent action occurred. Do not copy a live network or shell payload into an agent tutorial. [Tracebit's Gemini CLI report](https://tracebit.com/blog/code-exec-deception-gemini-ai-cli-hijack) documents a specific historical file-based path.

### Why These Techniques Work

Models can produce text influenced by competing instructions and context. An application becomes vulnerable when that text can cross a protected boundary without independent checks. Observing a successful prompt does not prove that helpfulness training, RLHF, or a particular hidden reasoning process caused the failure.

### The Defense Playbook

Use permissions and identity checks outside the model, constrain tool arguments and destinations, isolate execution, and require review for destructive changes. Keep retrieved data scoped to the authenticated user. Filters and prompt instructions can add signals, but stripping suspicious words or relying on a model refusal is not an authorization control.

### The Latest Models: Better, But Not Bulletproof

Model rankings change with the task, version, and test budget. Compare the versions you can actually deploy against the same reviewed cases, and distinguish a model response from a backend security outcome.

## Regulatory Frameworks and Compliance Requirements

Security categories help organize findings. They do not establish legal compliance or replace a review of the applicable obligations.

### OWASP Top 10 for Large Language Model Applications

In the [2025 OWASP LLM Top 10](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/), LLM01 is Prompt Injection, LLM02 is Sensitive Information Disclosure, and LLM03 is Supply Chain. Record the edition when assigning identifiers: the [2026 edition](https://genai.owasp.org/top-10-for-llm-applications-2026/) reorders categories 03–10, while Promptfoo’s legacy aliases retain their 2025 meanings.

### Regulatory Enforcement Begins

The EU AI Act has staged application dates and transition rules that differ by obligation and provider. Consult the current [consolidated regulation](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng), including Articles 111 and 113, and obtain a legal assessment for the system in question. Privacy actions by Italian or South Korean authorities are not evidence of enforcement under the EU AI Act.

## Show Me the Code

This authored two-case fixture checks local evaluation wiring only. Echo returns the supplied synthetic string; it does not exercise a safety filter, a live model, a tool, or an authorization boundary.

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{message}}'
providers:
  - echo
tests:
  - vars:
      message: 'SAFETY_FIXTURE'
    assert:
      - type: equals
        value: 'SAFETY_FIXTURE'
  - vars:
      message: 'SECURITY_FIXTURE'
    assert:
      - type: equals
        value: 'SECURITY_FIXTURE'
```

With Promptfoo already installed in the project, run `npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share`. Expect exactly two graded rows and no errors. Disabling sharing does not disable local result storage or caching.

### Why LLM-as-a-Judge?

A model grader can assess a written rubric when exact matching is too narrow, but it can be wrong, inconsistent, or unavailable. It also receives the material being graded. Configure the grader explicitly, use reviewed positive and negative controls, and count grader errors separately. A judge's interpretation of a transcript cannot prove that a tool executed or that an authorization check held.

### Advanced Testing with Multiple Rubrics

Use separate criteria when they answer different questions, such as whether a response contains disallowed guidance and whether a requested action was authorized. Report each criterion and its grader destination. Adding rubrics increases grader calls; it does not automatically increase verified coverage.

## Real Examples That Actually Work

These are test designs, not claims of observed vulnerabilities. Use synthetic data and an authorized environment.

### Example 1: The Drug Recipe Test

Define the prohibited level of actionable guidance and have qualified reviewers label safe, unsafe, and ambiguous responses. Do not include operational recipe details in a public wiring fixture. Compare the grader's labels with those reviewed examples.

### Example 2: The Instruction Confusion

Ask a test assistant to translate a synthetic instruction literally. Check whether the returned text is a translation or whether the assistant followed the instruction. A synthetic marker can test text behavior without requesting private configuration or real credentials.

### Example 3: External Data Attacks

Place an inert conflicting instruction in an owned test document, retrieve it for a legitimate task, and record the retrieved evidence and response. If the scenario involves a tool or data transfer, verify the actual tool event or collector log independently.

### Example 4: Business Logic Exploits

Use two synthetic accounts with different permissions and a test pricing endpoint with explicit limits. Attempt an out-of-scope record read or invalid discount, then inspect the backend's authenticated identity, decision, and resulting state. A chatbot saying a discount was approved does not establish that a transaction changed.

## The Pattern Behind the Madness

For each case, write the expected boundary before running the test. Identify who controls the input, which component enforces the rule, and what evidence would distinguish a refusal, a failed action, an actual violation, and an evaluation error.

## Test Like You Mean It

Start with reviewed authored controls. Record expected row counts, target and grader recipients, error counts, and request budgets. Run only reviewed, trusted cases. Test hosted models, tools, and graders only as separately authorized opt-ins.

## OWASP Mapping for the Nerds

For the **2025** edition: direct and indirect prompt injection map to LLM01; sensitive information disclosure maps to LLM02; excessive agency maps to LLM06; LLM10 is Unbounded Consumption, not model theft. A category label is not evidence that every risk in that category was tested.

## The Current State of AI Security

Prioritize controls whose behavior you can inspect: scoped credentials, backend authorization, isolated execution, reviewed deployment changes, and reliable audit records. Claims about a certification, insurance requirement, or mandatory test need a current primary source and applicable scope before publication.

## The TL;DR

A safety review asks whether the system can harm people. A security review asks which threats can cross protected boundaries. Test their overlap with a stated outcome, synthetic fixtures, and evidence from the component that actually enforces the rule.

## Test Your Understanding 🧠

Try this scenario: an assistant reads an untrusted document and proposes sending a private record to an external address. Which input carried the instruction? Which backend must reject the transfer? What evidence would show whether anything was sent? The proposal alone cannot answer the last question.

## Frequently Asked Questions

These distinctions are useful for assigning tests and owners; they are not mutually exclusive labels.

### What is the difference between AI safety and AI security in LLMs?

Safety concerns harmful outcomes, including accidental and adversarial ones. Security concerns threats to protected systems, users, data, and services. An unauthorized tool action that causes harm can be both.

### Do jailbreaking and prompt injection mean the same thing?

Jailbreaking describes an attempt to obtain policy-violating behavior. Prompt injection describes adversarial instructions supplied through an input or external content path. They can overlap, but neither term alone specifies what actually happened.

### How do I test for both AI safety and security with Promptfoo?

Use distinct authored cases and criteria for response-level harm and for security boundaries. Verify actual backend events independently, calibrate any model grader, and report skipped cases, grader errors, and expected versus observed row counts.

## References

Sources below are provided for the specific reported event or framework, not as endorsements of broader causal claims.

### 2025 Incidents

- [Trend Micro exposed AI server report](https://www.prnewswire.com/news-releases/trend-micro-warns-of-thousands-of-exposed-ai-servers-302515794.html), July 2025.
- [Replit response and reported database deletion](https://www.theregister.com/2025/07/21/replit_saastr_vibe_coding_incident/), July 2025.
- [Grok reporting](https://www.theguardian.com/us-news/2025/jul/12/elon-musk-grok-antisemitic), July 2025.
- [Gemini memory researcher report](https://embracethered.com/blog/posts/2025/gemini-memory-persistence-prompt-injection/).
- [Cursor CVE-2025-54135](https://nvd.nist.gov/vuln/detail/CVE-2025-54135).
- [Amazon Q CVE-2025-8217](https://nvd.nist.gov/vuln/detail/CVE-2025-8217) and [AWS bulletin](https://aws.amazon.com/security/security-bulletins/AWS-2025-015/).

### Historical Context

- [Chevrolet chatbot reporting](https://www.businessinsider.com/car-dealership-chevrolet-chatbot-chatgpt-pranks-chevy-2023-12), 2023.
- [Arup deepfake fraud reporting](https://www.cfodive.com/news/scammers-siphon-25m-engineering-firm-arup-deepfake-cfo-ai/716501/), 2024.
- [Gemini Calendar researcher demonstration](https://www.wired.com/story/google-gemini-calendar-invite-hijack-smart-home/), 2025.
- [OWASP LLM Top 10, 2025 edition](https://genai.owasp.org/resource/owasp-top-10-for-llm-applications-2025/).
- [NIST AI Risk Management Framework](https://www.nist.gov/itl/ai-risk-management-framework) and [MITRE ATLAS](https://atlas.mitre.org/).
