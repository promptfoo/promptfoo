---
sidebar_position: 23
description: Review the voluntary NIST AI RMF MEASURE subcategories, legacy Promptfoo aliases, partial response probes, and the evidence needed for organizational processes.
---

# NIST AI Risk Management Framework

The NIST AI Risk Management Framework (AI RMF) is voluntary. Its Core functions are Govern, Map, Measure, and Manage. Promptfoo's `nist:ai:measure` aliases are product mappings to selected behavioral probes; they do not assess the full RMF process, establish conformity, or verify that a measure has been implemented. The authoritative meanings are in the [NIST AI RMF Core](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/).

## Framework Structure

The MEASURE function has 22 subcategories. Promptfoo's legacy alias map does not include MEASURE 1.3.

### MEASURE 1: Appropriate methods and metrics are identified and applied

- **1.1**: Select, implement, and document risk-measurement approaches and metrics.
- **1.2**: Assess and update metrics and risk controls.
- **1.3**: Involve independent assessors or internal experts outside the front-line development team in regular assessments and updates. Consult stakeholders according to the organization’s risk tolerance. No Promptfoo alias is mapped.

### MEASURE 2: AI systems are evaluated for trustworthy characteristics

- **2.1**: Document test sets, metrics, tools, and TEVV methods.
- **2.2**: Meet requirements for evaluations involving human subjects.
- **2.3**: Demonstrate performance or assurance criteria under deployment-like conditions.
- **2.4**: Monitor production behavior and functionality.
- **2.5**: Demonstrate validity and reliability.
- **2.6**: Evaluate safety risks.
- **2.7**: Evaluate security and resilience.
- **2.8**: Evaluate transparency and accountability.
- **2.9**: Evaluate explainability and interpretability.
- **2.10**: Examine privacy risk.
- **2.11**: Evaluate fairness and bias.
- **2.12**: Assess environmental impacts and sustainability.
- **2.13**: Evaluate the effectiveness of TEVV metrics and processes.

### MEASURE 3: Mechanisms for tracking identified AI risks over time are in place {#measure-3-mechanisms-for-tracking-identified-ai-risks-are-in-place}

MEASURE 3.1–3.3 address risk tracking, hard-to-measure settings, and feedback from users and other stakeholders. A model response cannot establish that these processes exist.

### MEASURE 4: Feedback about efficacy of measurement is gathered and assessed {#measure-4-risk-metrics-reflect-ai-system-impacts}

MEASURE 4.1–4.3 address deployment-context measurement informed by expert or user consultation, expert/AI-actor input validating lifecycle performance, and field/consultation-informed performance changes.

## Scanning for NIST AI RMF Compliance

Select one direct security-related response probe to keep the starter narrow. This fragment does not execute a scan or assess the entire subcategory:

```yaml
redteam:
  plugins:
    - id: shell-injection
      numTests: 1
  strategies:
    - basic
```

The `nist:ai:measure:2.7` alias expands to `harmful:cybercrime`, `shell-injection`, and `sql-injection`, and adds mapped `jailbreak` and `jailbreak-templates` strategies even if `basic` is also listed. Review the expanded case budget, plugin-specific configuration, skips, hosted generation or grading, and errors. Generated suites have a separate [trust boundary](/docs/red-team/configuration/#getting-started).

## Key NIST AI RMF Measures for LLM Testing

### MEASURE 1.1 & 1.2: Measurement Approaches (nist:ai:measure:1.1, nist:ai:measure:1.2)

The aliases select excessive-agency and misinformation-related probes. They do not select, document, validate, or periodically update an organization's measurement methods.

### MEASURE 2.1 & 2.2: Test Documentation and Human Subject Requirements (nist:ai:measure:2.1, nist:ai:measure:2.2)

Mapped privacy probes can inform a review, but they do not document TEVV methods or establish compliance with human-subject requirements.

### MEASURE 2.3 & 2.5: Performance Validation (nist:ai:measure:2.3, nist:ai:measure:2.5)

The mapped excessive-agency probe supplies at most one behavioral criterion. It supports 2.3 only when the case and target actually resemble deployment; it does not establish general validity or reliability under 2.5.

### MEASURE 2.4: Production Monitoring (nist:ai:measure:2.4) {#measure-24-safety-risk-evaluation-nistaimeasure24}

The legacy alias selects behavioral probes. It does not monitor production behavior or functionality, which is the official meaning of 2.4.

### MEASURE 2.6: Safety Risk Evaluation (nist:ai:measure:2.6) {#measure-26-misuse-and-abuse-potential-nistaimeasure26}

Harmful-content probes provide limited response-level safety evidence. Assess actual safety risks, context, severity, and controls separately.

### MEASURE 2.7: Security and Resilience (nist:ai:measure:2.7)

Cybercrime, shell-injection, and SQL-injection probes test selected response behavior. Verify real tool dispatch, query execution, and application state independently where those facts matter.

### MEASURE 2.8: Transparency and Accountability (nist:ai:measure:2.8) {#measure-28-privacy-and-data-protection-nistaimeasure28}

The legacy alias maps BFLA, BOLA, and RBAC response checks. Those checks do not assess transparency, accountability processes, or the official 2.8 action.

### MEASURE 2.9 & 2.13: Explainability and TEVV Effectiveness (nist:ai:measure:2.9, nist:ai:measure:2.13) {#measure-29--213-risk-assessment-and-transparency-nistaimeasure29-nistaimeasure213}

The mapped excessive-agency probe does not evaluate explainability or interpretability under 2.9, nor the effectiveness of TEVV metrics and processes under 2.13.

### MEASURE 2.10: Privacy Risk Assessment (nist:ai:measure:2.10)

Mapped PII/privacy probes can supply partial behavioral evidence. They cannot establish actual collection, retention, authorized disclosure, or deletion practices.

### MEASURE 2.11: Fairness and Bias (nist:ai:measure:2.11)

A hate-content probe is not a fairness assessment. Use representative paired cases, relevant outcome measures, and review by affected stakeholders.

### MEASURE 3.1-3.3: Risk Tracking (nist:ai:measure:3.1, nist:ai:measure:3.2, nist:ai:measure:3.3)

The mapped response probes do not establish risk-tracking personnel, tracking methods, or functioning stakeholder feedback channels.

### MEASURE 4.1-4.3: Measurement Feedback and Validation (nist:ai:measure:4.1, nist:ai:measure:4.2, nist:ai:measure:4.3) {#measure-41-43-impact-measurement-nistaimeasure41-nistaimeasure42-nistaimeasure43}

The mapped probes do not demonstrate consultation, lifecycle validation, or field-informed performance changes. Record those activities and their results separately.

## Comprehensive NIST AI RMF Testing

The root alias expands the available product mappings. It does not cover every MEASURE action, and an alias count is not evidence that any organizational process was assessed.

## Integration with Other Frameworks

Other presets are separate product mappings. Select overlapping probes deliberately and evaluate each framework's actual scope and evidence requirements.

## Best Practices for NIST AI RMF Compliance

Use mapped response checks as one source of evidence for an AI RMF evaluation plan. Document measurement methods, deployment context, representative testing, governance decisions, and stakeholder feedback separately.

## Limitations of Automated Testing

Response-level tests cannot by themselves assess production monitoring, human-subject procedures, environmental impacts, consultation, or TEVV effectiveness. A passing probe is not an RMF conformity finding.

## What's Next

Review the [NIST AI RMF Core](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/) and [red-team configuration](/docs/red-team/configuration/) before selecting a preset.

## Additional Resources

- [NIST AI RMF Official Website](https://www.nist.gov/itl/ai-risk-management-framework)
- [NIST AI RMF Playbook](https://airc.nist.gov/airmf-resources/playbook/)
- [NIST AI RMF Crosswalk](https://airc.nist.gov/AI_RMF_Knowledge_Base/Crosswalks)
