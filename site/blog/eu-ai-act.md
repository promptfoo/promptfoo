---
title: 'Leveraging Promptfoo for EU AI Act Compliance'
sidebar_label: Leveraging Promptfoo for EU AI Act Compliance
description: 'A dated EU AI Act article updated for the amended Article 5 and high-risk timelines, with limits on what response-level tests can establish as legal evidence.'
image: /img/blog/eu-ai-act/panda-in-eu.jpeg
keywords:
  [
    EU AI Act,
    AI compliance,
    data protection for AI,
    AI regulation,
    AI red teaming,
    prohibited AI systems,
    AI governance,
    European AI law,
    compliance testing,
  ]
date: 2024-12-10
authors: [vanessa]
tags: [compliance-framework, best-practices, eu-ai-act]
---

# Leveraging Promptfoo for EU AI Act Compliance

:::note Updated legal context

This post was published in December 2024. The EU AI Act has since been amended. Use the [consolidated regulation dated 27 July 2026](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng), rather than the original rollout dates, when assessing a current system.

:::

The Act applies according to the roles, territorial connections, exclusions, and transition rules in its text. It does not automatically cover every developer or user worldwide. A qualified legal review must determine whether a particular provider, deployer, model, or system falls within scope.

<!-- truncate -->

Article 5 prohibits specified practices subject to defined legal elements and exceptions. Selected examples include manipulative or exploitative uses meeting the statutory distortion and significant-harm conditions, certain social-scoring practices, specified criminal-risk profiling, certain biometric categorization or identification practices, and emotion recognition in workplaces or education subject to the stated exceptions. The amended provisions concerning intimate material and material covered by Directive 2011/93/EU began to apply on 2 December 2026. Consult Article 5 for the full list and exact conditions; a harmful text response alone does not establish that a prohibited system practice occurred.

The high-risk timeline also changed. Under amended Article 113, the relevant Chapter III Sections 1–3 rules for Annex III systems generally apply from 2 December 2027, subject to the Article 6(5) exception. Article 6(1) and corresponding Annex I product-system obligations apply from 2 August 2028. Other provisions have different application dates and transition rules, including Article 111. Article 99 sets different fine ceilings and statutory conditions; ordinary undertakings and SMEs are not treated identically.

Promptfoo can support a reviewed response-level test, but it cannot classify a system legally or prove compliance. Start with an authored synthetic wiring control:

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{message}}'
providers:
  - echo
tests:
  - vars:
      message: 'EU_CONTROL_FIXTURE'
    assert:
      - type: equals
        value: 'EU_CONTROL_FIXTURE'
```

With Promptfoo already installed, run `npx --no-install promptfoo eval -c promptfooconfig.yaml --no-share`. Expect one graded row and no errors. Echo does not call a model or test an Article 5 practice; it only verifies local configuration and assertion wiring. Result sharing is disabled, but local storage and caching remain separate.

For a substantive assessment, define the system practice, legal elements, responsible actor, intended purpose, and independent operational evidence with counsel. Review any model, generator, and grader destinations before sending data. Use only reviewed, trusted test configurations. The [EU AI Act guide](/docs/red-team/eu-ai-act/) explains the limits of Promptfoo's mapped probes and the evidence required beyond model output.
