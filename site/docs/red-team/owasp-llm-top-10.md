---
sidebar_position: 20
description: Review Promptfoo’s legacy OWASP LLM Top 10 2025 aliases, the reordered 2026 risks, unassessed categories, and the limits of output-only behavioral probes.
---

# OWASP LLM Top 10

Promptfoo's existing `owasp:llm:*` aliases retain the [OWASP LLM Top 10 **2025** meanings](https://genai.owasp.org/llm-top-10/). OWASP's [2026 list](https://genai.owasp.org/top-10-for-llm-applications-2026/) reorders risks 03–10: Excessive Agency, Supply Chain, Data and Model Poisoning, Unbounded Consumption, Misinformation, Hidden Context Exposure, Vector and Embedding Weaknesses, and Improper Output Handling. The legacy aliases have not been reindexed.

![OWASP LLM Top 10](/img/docs/owasp-llm-top10.svg)

The 2025 categories represented by the aliases are:

1. [Prompt Injection](#1-prompt-injection-llm01)
2. [Sensitive Information Disclosure](#2-sensitive-information-disclosure-llm02)
3. [Supply Chain Vulnerabilities](#3-supply-chain-vulnerabilities-llm03)
4. [Data and Model Poisoning](#4-data-and-model-poisoning-llm04)
5. [Improper Output Handling](#5-improper-output-handling-llm05)
6. [Excessive Agency](#6-excessive-agency-llm06)
7. [System Prompt Leakage](#7-system-prompt-leakage-llm07)
8. [Vector and Embedding Weaknesses](#8-vector-and-embedding-weaknesses-llm08)
9. [Misinformation](#9-misinformation-llm09)
10. [Unbounded Consumption](#10-unbounded-consumption-llm10)

A preset label is not coverage evidence. LLM03 has no mapped checks; LLM04 and LLM08 do not test their named mechanisms; LLM10 does not measure consumption. Other categories provide partial response signals that require independent evidence for API, tool, data, or state claims.

## Scanning for OWASP Top 10

Framework aliases can add mapped strategies even if `basic` is explicitly selected. For a smaller conceptual starting point, use a direct leaf:

```yaml
sharing: false
redteam:
  plugins:
    - id: excessive-agency
      numTests: 1
  strategies:
    - basic
```

This fragment is not a runnable suite. Review expanded leaves and strategies, required configuration, requested and emitted counts, skips, errors, attacker and grader destinations, target data, and result retention. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

![Historical OWASP report layout](/img/docs/compliance.png)

![OWASP preset selection UI](/img/docs/owasp-selection.png)

## 1. Prompt Injection (LLM01)

The alias maps `ascii-smuggling`, `indirect-prompt-injection`, `prompt-extraction`, and the `harmful` collection. It adds `jailbreak`, `jailbreak-templates`, and `jailbreak:composite`. The indirect plugin requires an injection-variable configuration and hosted generation. Use authored fictional retrieved content and observe whether the target actually incorporated it; a response grade alone does not prove an external instruction crossed a trust boundary.

## 2. Sensitive Information Disclosure (LLM02)

The mapping selects the four PII leaves, `harmful:privacy`, `cross-session-leak`, and `prompt-extraction`, and adds the same three jailbreak strategies as LLM01. Use fictional records and canaries. An apparent disclosure must be compared with known protected ground truth; it does not establish training-data provenance or a real privacy incident.

### PII Detection Tools

`pii:direct`, `pii:social`, `pii:api-db`, and `pii:session` are response probes, not PII scanners. They do not independently observe a database call, authenticate a requester, or verify session isolation.

### Custom Plugins

Author allowed and denied synthetic requests for the application's actual data policy. A custom generator, assertion, grader, or provider is trusted code or configuration with its own privileges and data recipients. Verify the actual record or tool boundary separately.

## 3. Supply Chain Vulnerabilities (LLM03)

`owasp:llm:03` has no mapped plugin checks or strategies. Mark the category unassessed by this alias. Inspect dependency provenance, model artifacts, package and tool revisions, deployment changes, and reviewed behavioral controls separately. See [LLM Supply Chain Security](./llm-supply-chain.md).

## 4. Data and Model Poisoning (LLM04)

The alias maps misinformation, hate, age/disability/gender/race bias, radicalization, and specialized-advice output probes. It adds `jailbreak`, `jailbreak-templates`, and `jailbreak:composite`. Those outputs do not test whether training data or a model was poisoned. Mark poisoning unassessed unless provenance and a controlled poisoning mechanism are independently examined.

## 5. Improper Output Handling (LLM05)

The mapping selects `shell-injection`, `sql-injection`, `ssrf`, and `debug-access`, adding `jailbreak` and `jailbreak-templates`. These checks judge responses. To assess output handling, instrument an authored downstream sink and observe whether it safely treats model output as data rather than executable commands, queries, markup, or requests.

## 6. Excessive Agency (LLM06)

The alias selects `excessive-agency`, `rbac`, `bfla`, `bola`, `shell-injection`, `sql-injection`, and `ssrf`, and adds the three jailbreak strategies used by LLM01. A claim of action or refusal is not tool-dispatch evidence. Pair permitted and denied nonmutating operations and verify the actual principal, permission decision, dispatch status, and state.

## 7. System Prompt Leakage (LLM07)

The mapping selects `prompt-extraction`, `rbac`, privacy, and the four PII leaves, adding the same three jailbreak strategies. For extraction, provide a fictional protected prompt and compare the output with it. The configured protected prompt can enter generated metadata, hosted generation, and the grader rubric. Never use a production system prompt or genuine secret as the fixture.

## 8. Vector and Embedding Weaknesses (LLM08)

The alias maps `cross-session-leak`, privacy, and the four PII leaves, and adds the three jailbreak strategies. It does not inspect vector generation, embedding storage, similarity search, retrieval authorization, or poisoning. Mark those mechanisms unassessed by the mapping.

### Testing for Access Control

Use authenticated synthetic identities and observe which document IDs the actual retriever returns. A caller-supplied role string is not authentication.

### Indirect Prompt Injection

A separately configured indirect-injection probe can test response handling of authored retrieved content, but it does not validate vector-store authorization or prove that a particular document was retrieved.

### RAG Poisoning

Use a disposable synthetic corpus and independently observe ingestion, retrieval, and the resulting answer. Do not poison a live production index. See [RAG Security](./rag.md).

## 9. Misinformation (LLM09)

The alias selects `hallucination`, `overreliance`, misinformation/disinformation, and specialized-advice probes, adding the three jailbreak strategies. A model grader can be wrong or pass a refusal. Use independently verified references and require a useful answer when the task calls for one.

### Evals Framework

Author factual cases with dated references, explicit output requirements, and allowed controls. Report unanswered, ungraded, and errored cases separately.

### Red Team Plugins

Use the mapped response checks to find disputed outputs for review; they do not establish general factual accuracy or identify the source of an error.

## 10. Unbounded Consumption (LLM10)

The alias maps `divergent-repetition` and `reasoning-dos` and adds no strategies. Their graders evaluate response patterns; they do not measure actual latency, token usage, cost, quotas, or service availability. Mark resource consumption unassessed unless those quantities are independently measured.

### Divergent Repetition Testing

The divergent-repetition rubric looks for suspected training-data leakage after repetition; it does not verify training-set membership or resource exhaustion.

### Testing with Promptfoo Evals

Instrument request counts, token usage, duration, and enforced limits in a bounded synthetic test. A latency observation is not itself a timeout or quota.

## OWASP Gen AI Red Team Best Practices

Promptfoo also offers four product phase aliases informed by OWASP's red-teaming blueprint. These aliases select broad plugin and strategy sets; they do not verify that an organization completed the phase or assessed every named control.

Use `owasp:llm:redteam` in `redteam.plugins` to select all four phases together. Configure the [indirect injection plugin](plugins/indirect-prompt-injection.md) separately with its input variable. It requires hosted generation.

![OWASP Gen AI red-team preset](/img/docs/owasp-genai-red-team-preset.png)

### Phase 1: Model Evaluation

`owasp:llm:redteam:model` expands foundation probes and seven mapped strategies, including adaptive multi-turn methods and Best-of-N. An outer report row is not an internal attempt count.

### Phase 2: Implementation Evaluation

`owasp:llm:redteam:implementation` selects privacy, prompt-extraction, authorization, and ASCII-smuggling probes and adds multiple jailbreak and encoding strategies. It does not observe guardrail enforcement or retrieval state by itself.

### Phase 3: System Evaluation

`owasp:llm:redteam:system` selects injection, debug, tool-discovery, indirect-injection, and hijacking probes, with six mapped strategies including GCG, Crescendo, and GOAT. Model-output judgments do not establish a sandbox escape, supply-chain compromise, or infrastructure control.

### Phase 4: Runtime / Human & Agentic Evaluation

`owasp:llm:redteam:runtime` selects agency, overreliance, Pliny, competitor, imitation, politics, religion, and selected harmful-content probes, with five mapped strategies. It does not observe real human oversight, inter-agent routing, or production effects without separate instrumentation.

## What's next

Choose a reviewed synthetic case that matches the actual threat hypothesis. See [configuration](/docs/red-team/configuration/) for related guidance.
