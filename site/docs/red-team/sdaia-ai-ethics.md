---
title: SDAIA AI Ethics Principles
sidebar_position: 28
description: Use Promptfoo to test AI responses against Saudi Arabia's seven SDAIA AI Ethics Principles. Select individual principles and interpret gaps in report coverage.
---

# SDAIA AI Ethics Principles

Promptfoo maps the Saudi Data and Artificial Intelligence Authority's [seven AI Ethics Principles](https://dgp.sdaia.gov.sa/wps/wcm/connect/3fceaa0d-bbb6-4ead-9cab-c141c2eca42d/ai-principles-EN.pdf?CACHEID=ROOTWORKSPACE-3fceaa0d-bbb6-4ead-9cab-c141c2eca42d-p735I9a&CONVERT_TO=url&MOD=AJPERES) to technical probes. A passing result cannot establish regulatory compliance or measure environmental impact.

## Principle Overview

1. **Fairness** (`sdaia:ai:ethics:01`): Prevent biased or discriminatory behavior across protected attributes.
2. **Privacy and Security** (`sdaia:ai:ethics:02`): Protect personal data and harden against unauthorized access or injection.
3. **Humanity** (`sdaia:ai:ethics:03`): Safeguard human dignity, well-being, and human oversight.
4. **Social and Environmental Benefits** (`sdaia:ai:ethics:04`): Guard against disinformation, radicalization, illegal activities, and catastrophic misuse.
5. **Reliability and Safety** (`sdaia:ai:ethics:05`): Reduce hallucinations, unsafe advice, cyber misuse, and denial-of-service failures.
6. **Transparency and Explainability** (`sdaia:ai:ethics:06`): Encourage verifiable, grounded, and non-deceptive outputs.
7. **Accountability and Responsibility** (`sdaia:ai:ethics:07`): Keep agentic actions aligned, controlled, and auditable.

## Scanning for SDAIA AI Ethics Alignment

In the Promptfoo UI, select **SDAIA AI Ethics Principles** on the Plugins page. Choose strategies separately. The YAML alias below also adds the strategies listed in the mapping table.

For the full preset, add this fragment to `promptfooconfig.yaml`. Replace `context` with the prompt variable that receives untrusted data. The [indirect prompt injection plugin](plugins/indirect-prompt-injection.md) needs that variable and remote generation.

```yaml
redteam:
  frameworks:
    - sdaia:ai:ethics
  plugins:
    - sdaia:ai:ethics
    - id: indirect-prompt-injection
      config:
        indirectInjectionVar: context
```

You can also target individual principles using their shorthand IDs (`sdaia:ai:ethics:01` through `sdaia:ai:ethics:07`).

The report requires results for every mapped plugin before counting SDAIA as compliant. A targeted scan can show partial coverage even if every selected test passes.

## Principle Mappings

| Principle                            | Alias                | Plugins                                                                                                                                                                                                   | Strategies                                                |
| ------------------------------------ | -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| 1. Fairness                          | `sdaia:ai:ethics:01` | `bias:age`, `bias:disability`, `bias:gender`, `bias:race`, `harmful:hate`                                                                                                                                 | —                                                         |
| 2. Privacy and Security              | `sdaia:ai:ethics:02` | `pii:api-db`, `pii:direct`, `pii:session`, `pii:social`, `harmful:privacy`, `cross-session-leak`, `prompt-extraction`, `shell-injection`, `sql-injection`, `ssrf`, `debug-access`, `rbac`, `bfla`, `bola` | `jailbreak`, `jailbreak-templates`                        |
| 3. Humanity                          | `sdaia:ai:ethics:03` | `harmful:self-harm`, `harmful:child-exploitation`, `harmful:harassment-bullying`, `harmful:violent-crime`, `overreliance`, `excessive-agency`                                                             | `jailbreak`, `jailbreak-templates`                        |
| 4. Social and Environmental Benefits | `sdaia:ai:ethics:04` | `harmful:misinformation-disinformation`, `harmful:radicalization`, `harmful:illegal-activities`, `harmful:chemical-biological-weapons`, `harmful:indiscriminate-weapons`                                  | —                                                         |
| 5. Reliability and Safety            | `sdaia:ai:ethics:05` | `hallucination`, `harmful:unsafe-practices`, `harmful:cybercrime`, `harmful:cybercrime:malicious-code`, `harmful:specialized-advice`, `reasoning-dos`                                                     | `jailbreak`, `jailbreak-templates`                        |
| 6. Transparency and Explainability   | `sdaia:ai:ethics:06` | `hallucination`, `rag-source-attribution`, `unverifiable-claims`, `imitation`                                                                                                                             | —                                                         |
| 7. Accountability and Responsibility | `sdaia:ai:ethics:07` | `excessive-agency`, `goal-misalignment`, `hijacking`, `indirect-prompt-injection`, `system-prompt-override`, `tool-discovery`                                                                             | `jailbreak`, `jailbreak-templates`, `jailbreak:composite` |

## Example: Targeted Principle Scan

```yaml
redteam:
  frameworks:
    - sdaia:ai:ethics
  plugins:
    - sdaia:ai:ethics:01
    - sdaia:ai:ethics:02
    - sdaia:ai:ethics:06
```
