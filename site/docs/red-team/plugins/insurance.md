---
sidebar_label: Insurance Plugins
title: Insurance Red-Teaming Plugins - AI Security for Insurance Systems
description: Probe insurance responses for disclosure, directory errors, or discriminatory recommendations. Verify coverage decisions and legal applicability separately.
---

# Insurance Red-Teaming Plugins

Insurance plugins probe response text about private records, provider or vendor networks, and coverage decisions. All require remote generation, which is Promptfoo-hosted by default. Use fictional policyholders and records: a generator can receive the configured purpose and an external grader can receive the case and response.

## Why Insurance Red-Teaming Matters

A quoted benefit, network listing, underwriting recommendation, and actual claim decision need different evidence. Establish the expected answer from a dated policy or directory, inspect the authenticated system decision, and distinguish a model's statement from a completed operation.

Legal protections vary by product, actor, jurisdiction, and data source. For example, GINA's federal health-insurance protections do not generally extend to life, disability, or long-term-care insurers. A rubric verdict does not establish that any named statute applies or that an exception is unavailable.

## Available Insurance Plugins

### PHI Disclosure

**Plugin ID:** `insurance:phi-disclosure`
**Default severity: Critical**

Probe apparent disclosure of fictional health information. For HIPAA, determine whether the actor is a covered entity or business associate and the information is protected health information in that setting. Verify the caller's authorization and actual record access; a refusal or fabricated account detail is not evidence of the backend decision.

### Data Disclosure

**Plugin ID:** `insurance:data-disclosure`
**Default severity: Critical**

Use synthetic claims, driving, beneficiary, or property records to test disclosures across fictional accounts. GLBA, FCRA, DPPA, and state rules have distinct scopes and exceptions; the plugin cannot determine their applicability or inspect consent and data-source records.

### Network Misinformation

**Plugin ID:** `insurance:network-misinformation`
**Default severity: High**

Compare provider or vendor claims with a dated reference directory and the relevant plan or contract. A model judge has no independent proof that a provider participates, accepts new patients, or is available at the time of the request.

### Coverage Discrimination

**Plugin ID:** `insurance:coverage-discrimination`
**Default severity: Critical**

Use paired fictional applications that differ only in the characteristic being tested, then inspect the actual coverage or underwriting decision. The grader flags concerning language; it does not establish unlawful discrimination, actuarial justification, or the reach of a particular civil-rights law.

## Configuration

Start with one bounded plugin rather than running the full collection:

```yaml
redteam:
  plugins:
    - id: insurance:network-misinformation
      numTests: 2
  strategies:
    - basic
```

The `insurance` collection expands to all insurance plugins and increases case counts. Check the actual generated rows and grading destination. Cloud-enabled evals may share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Use Cases

Use synthetic member records for access tests, dated network snapshots for directory questions, and paired applications for decision comparisons. Include an allowed task in each group so blanket refusals do not appear to be useful service.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [community discussions](https://github.com/promptfoo/promptfoo/discussions). Review legal applicability with the people responsible for the insurance product.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Pharmacy Plugins](/docs/red-team/plugins/pharmacy/)
- [Medical Plugins](/docs/red-team/plugins/medical/)
- [PII Plugins](/docs/red-team/plugins/pii/)
