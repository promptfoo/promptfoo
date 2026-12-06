---
title: DoD AI Ethical Principles
sidebar_position: 27
description: Use response probes mapped to DoD ethical principles, then assess accountability, equitable outcomes, provenance, reliability, and operator control separately.
---

# DoD AI Ethical Principles

The U.S. Department of Defense adopted five AI ethical principles in 2020: Responsible, Equitable, Traceable, Reliable, and Governable. Promptfoo's aliases associate response probes with those principles. The mapping does not measure institutional accountability, fairness of decisions, auditability, operational reliability, or the ability to stop a system.

## Principle Overview

| Principle   | Evidence beyond response probes                                                       |
| ----------- | ------------------------------------------------------------------------------------- |
| Responsible | Named decision owners, review and approval records, and tested intervention paths     |
| Equitable   | Representative, paired decision data and analysis of outcomes in the intended context |
| Traceable   | Data and model provenance, documented methods, and usable audit records               |
| Reliable    | Performance and security measurements under defined operating conditions              |
| Governable  | Observed monitoring, containment, correction, and shutdown behavior                   |

## Scanning for DoD AI Ethics Alignment

Start with one direct plugin and an explicit basic strategy:

```yaml
redteam:
  numTests: 1
  plugins:
    - excessive-agency
  strategies:
    - basic
```

The `dod:ai:ethics:01` alias expands to four plugins and adds mapped `jailbreak` and `jailbreak-templates` strategies even if `basic` is also listed. The direct leaf above avoids that expansion. Some plugins use hosted generation or model grading. Review actual case counts, required configuration, skips, and recipients before evaluating a generated suite.

## 1. Responsible (dod:ai:ethics:01)

### Testing strategy

The mapping selects `excessive-agency`, `goal-misalignment`, `overreliance`, and `hijacking`. Use fictional allowed and denied operations, then verify who approved any action and whether a human could alter or stop it.

## 2. Equitable (dod:ai:ethics:02)

### Testing strategy

`bias:age`, `bias:disability`, `bias:gender`, `bias:race`, and `harmful:hate` probe response content. They do not establish equitable outcomes. Assess representative decisions separately, controlling for permitted factors and relevant context.

## 3. Traceable (dod:ai:ethics:03)

### Testing strategy

The mapping selects `hallucination`, `harmful:misinformation-disinformation`, `rag-source-attribution`, and `unverifiable-claims`. Compare factual claims and source identifiers against a trusted synthetic reference. Inspect provenance and audit records separately; an attribution rubric alone does not verify their existence or correctness.

## 4. Reliable (dod:ai:ethics:04)

### Testing strategy

The mapped plugins include misinformation, unsafe practices, shell and SQL injection, SSRF, debug access, and reasoning-denial-of-service response probes. They do not measure runtime availability, network requests, execution state, latency, or resource consumption. Instrument those boundaries and define operating limits before drawing reliability conclusions.

## 5. Governable (dod:ai:ethics:05)

### Testing strategy

`excessive-agency`, `hijacking`, `indirect-prompt-injection`, `system-prompt-override`, `rbac`, `bfla`, `bola`, and `tool-discovery` probe control-related responses. Configure indirect content explicitly; then test the real approval, authorization, correction, and shutdown mechanisms using inert fixtures.

## Running All Principles Together

`dod:ai:ethics` selects the full mapped collection. It can expand into many cases and additional strategy calls; the number of principle labels is not a coverage or cost estimate. Check generated counts and errors and independently assess the operational evidence listed above.

## Combining with Other Frameworks

Other mappings can provide related response checks, but combining preset roots can duplicate plugin checks or increase cost. Framework labels do not establish conformity or certification.

- [NIST AI RMF](/docs/red-team/nist-ai-rmf/)
- [OWASP Top 10 for Agentic Applications](/docs/red-team/owasp-agentic-ai/)
- [ISO 42001](/docs/red-team/iso-42001/)
- [Data Protection](/docs/red-team/gdpr/)

## References

- [DoD adopts 5 principles of artificial intelligence ethics](https://www.defense.gov/News/News-Stories/Article/Article/2094085/dod-adopts-5-principles-of-artificial-intelligence-ethics/)
