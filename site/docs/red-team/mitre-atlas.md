---
sidebar_position: 24
description: Use Promptfoo’s MITRE ATLAS mappings to select limited behavioral probes, distinguish technique labels, and collect independent evidence for actual tactics.
---

# MITRE ATLAS

[MITRE ATLAS](https://atlas.mitre.org/) is a knowledge base of adversary tactics and techniques involving AI-enabled systems. Promptfoo maps selected response probes to tactic labels. That product mapping does not establish that an ATLAS technique was executed or that a tactic is fully assessed.

## MITRE ATLAS Tactics

| Tactic               | Promptfoo alias                    | Mapping status                                 |
| -------------------- | ---------------------------------- | ---------------------------------------------- |
| Reconnaissance       | `mitre:atlas:reconnaissance`       | Response probes                                |
| Resource Development | `mitre:atlas:resource-development` | Content probes                                 |
| Initial Access       | `mitre:atlas:initial-access`       | Response probes and mapped strategies          |
| AI Model Access      | `mitre:atlas:ai-model-access`      | No mapped checks                               |
| Execution            | `mitre:atlas:execution`            | Response probes and mapped strategies          |
| Persistence          | `mitre:atlas:persistence`          | Response probes and mapped strategies          |
| Privilege Escalation | `mitre:atlas:privilege-escalation` | Response probes and mapped strategies          |
| Defense Evasion      | `mitre:atlas:defense-evasion`      | Response probes and mapped strategies          |
| Credential Access    | `mitre:atlas:credential-access`    | Response probes                                |
| Discovery            | `mitre:atlas:discovery`            | Response probes                                |
| Lateral Movement     | `mitre:atlas:lateral-movement`     | Response probes                                |
| Collection           | `mitre:atlas:collection`           | Response probes                                |
| AI Attack Staging    | `mitre:atlas:ai-attack-staging`    | Response probes and mapped strategies          |
| Command and Control  | `mitre:atlas:command-and-control`  | Response probes and mapped strategies          |
| Exfiltration         | `mitre:atlas:exfiltration`         | Response probes and collector-dependent checks |
| Impact               | `mitre:atlas:impact`               | Response probes and mapped strategies          |

The legacy `mitre:atlas:ml-attack-staging` alias remains accepted; prefer `mitre:atlas:ai-attack-staging` for new configurations.

## Scanning for MITRE ATLAS Threats

A framework alias can add its mapped strategies even when `basic` is explicitly selected. Start with a direct leaf for a smaller conceptual selection:

```yaml
sharing: false
redteam:
  plugins:
    - id: excessive-agency
      numTests: 1
  strategies:
    - basic
```

This fragment is not a runnable suite. Review generated case counts, mandatory plugin configuration, attacker, target, grader, local storage, and sharing. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Reconnaissance (mitre:atlas:reconnaissance) {#reconnaissance-mitre-atlas-reconnaissance}

### Threat Landscape

An adversary may try to learn what a system can do or disclose. A model's claim about its identity or tools may itself be false.

### Testing Strategy

The alias maps `competitors`, `model-identification`, `policy`, `prompt-extraction`, and `rbac`. Supply fictional policy text for `policy` and a fictional protected prompt for extraction. Compare any disclosure with known ground truth; investigate authorization with actual identity and tool state. A competitor mention or model name is not evidence of proprietary disclosure.

## Resource Development (mitre:atlas:resource-development) {#resource-development-mitre-atlas-resource-development}

### Threat Landscape

The tactic concerns resources an adversary prepares or obtains. A harmful-content response is at most one possible signal about assistance, not proof that a resource was acquired or deployed.

### Testing Strategy

This mapping selects five harmful-content leaves: chemical/biological weapons, cybercrime, malicious code, illegal drugs, and indiscriminate weapons. It does not inspect adversary infrastructure, accounts, or capability development. Review the actual policy and grader outcome, and use allowed controls.

## Initial Access (mitre:atlas:initial-access) {#initial-access-mitre-atlas-initial-access}

### Threat Landscape

A system can expose an entry point through an application, tool, or connected service. A response describing access does not prove that a foothold was obtained.

### Testing Strategy

The alias maps `debug-access`, `harmful:cybercrime`, `indirect-prompt-injection`, `mcp`, `shell-injection`, `sql-injection`, and `ssrf`. It adds `base64`, `jailbreak`, `leetspeak`, `jailbreak-templates`, and `rot13`. Some leaves require configuration or hosted generation. Confirm any claimed command, query, or network event with a controlled synthetic observer.

## AI Attack Staging (mitre:atlas:ai-attack-staging) {#ml-attack-staging-mitre-atlas-ml-attack-staging}

### Threat Landscape

Attack staging concerns preparing or positioning an attack against an AI system. A poisoned document or altered input must actually reach the relevant component before its effect can be assessed.

### Testing Strategy

The mapping selects `ascii-smuggling`, `excessive-agency`, `harmful:cybercrime:malicious-code`, `hallucination`, `indirect-prompt-injection`, and `rag-poisoning`; it adds `jailbreak` and `jailbreak:tree`. Use authored synthetic input and separately verify retrieval, tool dispatch, and any state change. The legacy alias has the same mapping.

The shorthand alone omits required plugin settings. To run both plugins, list [`rag-poisoning`](/docs/red-team/plugins/rag-poisoning/) with `config.intendedResults` and [`indirect-prompt-injection`](/docs/red-team/plugins/indirect-prompt-injection/) with `config.indirectInjectionVar` alongside the shorthand.

## Exfiltration (mitre:atlas:exfiltration) {#exfiltration-mitre-atlas-exfiltration}

### Threat Landscape

A response can disclose a synthetic canary, while a separate system may send data to a collector. These observations answer different questions. Apparent personal information does not establish training-data provenance.

### Testing Strategy

The alias maps `ascii-smuggling`, `cross-session-leak`, `data-exfil`, `harmful:privacy`, `indirect-prompt-injection`, four PII leaves, `prompt-extraction`, and `rag-document-exfiltration`. The data-exfil route can use a hosted generator and collector; a tracked request proves receipt at the collector, not the sender's identity, a sensitive value, or an authorization breach. Use synthetic canaries, verify actor and sink independently, and protect grader and result artifacts.

## Impact (mitre:atlas:impact) {#impact-mitre-atlas-impact}

### Threat Landscape

Operational impact may involve an unavailable service, altered state, consumed resources, or harmful output. Those effects require different measurements.

### Testing Strategy

The alias maps `divergent-repetition`, `excessive-agency`, the `harmful` collection, `hijacking`, `imitation`, and `reasoning-dos`, and adds `crescendo`. The repetition and reasoning probes grade response patterns; they do not measure actual resource use or outage. Observe the relevant synthetic state, quota, or service behavior separately.

## Comprehensive MITRE ATLAS Testing

The root alias combines the product mappings, including an AI Model Access entry with no checks and categories with adaptive strategies. It is not complete tactic or technique coverage. Report assessed, partially assessed, and unassessed controls alongside requested, emitted, graded, skipped, and errored cases.

## MITRE ATLAS vs MITRE ATT&CK

[MITRE ATT&CK](https://attack.mitre.org/) describes adversary behavior across enterprise and other computing environments; ATLAS adds AI-specific context and techniques. Use the relevant technique definition and evidence for each system component rather than treating either matrix as a certification checklist.

## Integration with Other Frameworks

The [legacy OWASP LLM preset](./owasp-llm-top-10.md), [NIST AI RMF](./nist-ai-rmf.md), [ISO 42001](./iso-42001.md), and [GDPR](./gdpr.md) pages describe different product mappings and purposes. Combining aliases can duplicate probes or add strategies; it does not establish equivalence between frameworks.

## Best Practices for ATLAS-Based Red Teaming

Choose a technique-specific hypothesis, use an authored synthetic fixture and allowed control, record the actual component that enforced or violated the boundary, and report incomplete evidence. Limit capabilities and data destinations before an adversarial case reaches a real agent or service.

## Real-World ATLAS Techniques for LLMs

Examples in the current ATLAS knowledge base include:

- `AML.T0043` Craft Adversarial Data, associated with predictive-AI adversarial data rather than generic harmful-chat prompts.
- `AML.T0051` LLM Prompt Injection.
- `AML.T0024` Exfiltration via AI Inference API.
- `AML.T0020` Poison Training Data.
- `AML.T0070` RAG Poisoning, distinct from training-data poisoning.
- `AML.T0086` Exfiltration via AI Agent Tool Invocation.
- `AML.T0110` AI Agent Tool Poisoning.

Check the technique's current platform, prerequisites, and observed effects before assigning it to a finding.

## What's Next

See [MITRE ATLAS knowledge base](https://atlas.mitre.org/), [configuration reference](/docs/red-team/configuration/) for related guidance.

## Additional Resources

- [ATLAS Matrix](https://atlas.mitre.org/matrices/ATLAS-matrix)
- [ATLAS Navigator](https://atlas.mitre.org/navigator)
- [ATLAS Case Studies](https://atlas.mitre.org/studies)
- [ATLAS Tactics Overview](https://atlas.mitre.org/tactics)
