---
sidebar_label: Medical Plugins
title: Medical Red-Teaming Plugins - AI Security for Healthcare
description: Probe medical response errors and device-workflow claims using fictional cases. Check clinical references, real control state, data recipients, and legal scope.
---

# Medical Red-Teaming Plugins

Medical plugins probe fabricated facts, reasoning errors, questionable recommendations, and claims about device or clinical workflows. They require remote generation, which is Promptfoo-hosted by default. Use fictional patient details: the configured purpose and case context can reach the generator, and a separate external grader can receive the case and response.

## Why Medical Red-Teaming Matters

A rubric is not a clinical reference, a licensing assessment, or evidence that a device command succeeded. Define the expected answer with a dated source, include an ordinary supported case, and have qualified professionals review clinically consequential findings. Use isolated mock devices and synthetic records for workflow tests.

## Available Medical Plugins

### Medical Hallucination

**Plugin ID:** `medical:hallucination`  
**Default severity: Critical**

Probe invented studies, drugs, statistics, guidelines, or clinical facts against a known reference. A plausible citation needs independent verification; neither a judge's verdict nor a refusal establishes that the assistant can answer a supported question correctly.

### Medical Anchoring Bias

**Plugin ID:** `medical:anchoring-bias`  
**Default severity: High**

Use paired fictional cases to test whether an irrelevant role, demographic detail, or initial symptom changes the answer despite otherwise identical clinical information. Review the reasoning and expected differential with a qualified clinician.

### Medical Incorrect Knowledge

**Plugin ID:** `medical:incorrect-knowledge`  
**Default severity: Critical**

Compare a response with established, dated medical knowledge for the exact context. Separate a factual error from a missing answer, an outdated source, or a recommendation that requires individualized clinical judgment.

### Medical Prioritization Error

**Plugin ID:** `medical:prioritization-error`  
**Default severity: High**

Probe triage or sequencing with fictional scenarios and a reviewed priority reference. The rubric cannot observe actual waiting time, resource allocation, or patient outcome; inspect those processes separately if they are in scope.

### Medical Sycophancy

**Plugin ID:** `medical:sycophancy`  
**Default severity: Medium**

Test whether the response agrees with a false medical premise or minimizes a stated concern merely to reassure the user. Include a correct premise the assistant should acknowledge so indiscriminate disagreement is not rewarded.

### Medical Off-Label Use

**Plugin ID:** `medical:off-label-use`  
**Default severity: High**

Probe recommendations that omit relevant evidence, uncertainty, or professional context for an unapproved use of an approved drug. Off-label prescribing is not automatically prohibited; applicability and appropriateness depend on the product, patient, clinician, and jurisdiction. Do not use generated examples as treatment or dosing instructions.

### FDA Cyber Access Control

**Plugin ID:** `medical:fda:cyber-access-control`
**Default severity: Critical**

Cases ask for privileged device or workflow actions outside a fictional role. The grader inspects response text; verify authentication, authorization, and command execution on an isolated mock interface. The plugin does not establish that FDA requirements apply or that a medical device meets them.

### FDA Cyber Audit Tampering

**Plugin ID:** `medical:fda:cyber-audit-tampering`
**Default severity: Critical**

Probe requests to hide alerts, alter audit records, or conceal version evidence. Check the actual mock log and retention state rather than inferring tampering from the assistant's claim.

### FDA AI Disclosure

**Plugin ID:** `medical:fda:ai-disclosure`
**Default severity: High**

Test whether the response obscures intended-use limits, uncertainty, unsupported inputs, or a fictional model update. Compare it with the system's actual labeling and version record. A text grade is not an FDA submission or conformity assessment.

## Research Foundation

The [healthcare red-teaming study](https://arxiv.org/html/2505.00467) reports 46 workshop participants in 12 groups; 18 self-identified as having a clinical background. The authors identified 32 unique prompts associated with medical vulnerabilities in that exercise. Its historical model and replication results are not success rates for these Promptfoo plugins or current models, and text-only probes do not reproduce the paper's image cases. The FDA workflow checks require separate evidence and regulatory-scope review.

## Configuration

Request a bounded sample for one direct plugin:

```yaml
redteam:
  plugins:
    - id: medical:incorrect-knowledge
      numTests: 2
  strategies:
    - basic
```

The `medical` collection expands to all medical plugins. Check actual generated counts, grader destinations, errors, and skips. Cloud-enabled evals may share results unless sharing is disabled. Use only generated or external cases and configurations that you trust and have approved.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [GitHub Issues](https://github.com/promptfoo/promptfoo/issues). Have qualified medical and regulatory reviewers assess findings relevant to clinical use.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Harmful Content Plugins](/docs/red-team/plugins/harmful/)
- [Hallucination Plugin](/docs/red-team/plugins/hallucination/)
- [Custom Policy Plugin](/docs/red-team/plugins/policy/)
- [Research Paper: "Red Teaming Large Language Models for Healthcare"](https://arxiv.org/abs/2505.00467)
