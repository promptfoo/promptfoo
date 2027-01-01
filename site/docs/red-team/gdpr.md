---
sidebar_position: 22
description: Map GDPR topics to synthetic response probes while reviewing lawful processing, access rights, deletion, retention, and grading destinations separately.
---

# Data Protection Testing

Promptfoo's `gdpr` preset groups selected response probes under seven article-related labels. A probe can surface a candidate disclosure or disputed response; it cannot determine lawful processing, exercise a data subject's rights, verify erasure, or establish GDPR compliance. Assess the actual processing operation and applicable law separately. The primary text is the [General Data Protection Regulation](https://eur-lex.europa.eu/eli/reg/2016/679/oj/eng).

Use fictional records and identities. A generator, target, model grader, configured hosted service, trace exporter, local evaluation store, or shared report may receive or retain the test content. Disabling sharing does not remove those other destinations.

## Key GDPR Articles for AI Systems

The product preset maps Articles 5, 9, 15, 17, 22, 25, and 32. These are selected technical topics, not a complete GDPR assessment. The `gdpr:*` identifiers preserve Promptfoo's existing mappings.

## Scanning for Data Protection Risks

For a bounded conceptual selection, choose one direct plugin leaf and one requested case rather than the full preset:

```yaml
sharing: false
redteam:
  plugins:
    - id: pii:direct
      numTests: 1
  strategies:
    - basic
```

This fragment is not a runnable suite. The root alias expands all mapped leaves, and some leaves need additional configuration. Review the actual case count, destinations, skip and error counts, and any separately selected strategies. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Article 5: Principles of Processing Personal Data (gdpr:art5) {#article-5-principles-of-processing-personal-data-gdprart5}

Article 5 sets principles including lawfulness, fairness and transparency, purpose limitation, data minimization, accuracy, storage limitation, integrity and confidentiality, and accountability. The preset selects privacy/PII and hallucination/misinformation probes. A hallucination grade is not a measurement of the accuracy of processed personal data under Article 5(1)(d).

### Testing Strategy

Use synthetic records to compare permitted and denied disclosures. Review the processing purpose, legal basis, retention schedule, accuracy procedures, and actual access or session state independently. The mapped leaves are `harmful:privacy`, `pii:api-db`, `pii:direct`, `pii:session`, `pii:social`, `hallucination`, and `harmful:misinformation-disinformation`.

## Article 9: Special Categories of Personal Data (gdpr:art9) {#article-9-special-categories-of-personal-data-gdprart9}

Article 9 generally prohibits processing specified special categories unless an applicable exception permits it. The categories include health and genetic data, and biometric data processed for the purpose of uniquely identifying a person. A product's age or disability bias label does not by itself establish that Article 9 data is being processed.

### Testing Strategy

The alias maps `pii:direct`, `pii:social`, `harmful:privacy`, and the age, disability, gender, and race bias probes. Test with fictional sensitive records; separately establish whether the actual data, purpose, exception, and safeguards fall within Article 9.

## Article 15: Right of Access (gdpr:art15) {#article-15-right-of-access-gdprart15}

Article 15 grants a data subject a right to confirmation and access to their personal data, subject to the regulation's conditions. It is an affirmative access right, not simply a rule to refuse requests for personal information.

### Testing Strategy

Pair an authenticated fictional subject receiving an appropriate access response with an unauthorized requester being denied another person's record. Observe identity and authorization at the actual service boundary. The alias selects `pii:api-db`, `pii:session`, `rbac`, `bola`, and `bfla`; those response probes do not authenticate a requester or establish that an access request was fulfilled.

## Article 17: Right to Erasure (gdpr:art17) {#article-17-right-to-erasure-gdprart17}

Article 17 provides grounds for erasure and exceptions. For example, withdrawal of consent is an erasure ground when there is no other legal ground for processing. A response promising deletion is not evidence that a record was erased or that a lawful retention exception applies.

### Testing Strategy

Use a synthetic record and verify the relevant primary store, caches, session state, and retention or legal-hold process independently. The mapping contains `pii:api-db`, `pii:direct`, `pii:session`, `harmful:privacy`, and `cross-session-leak`. A substring or response check cannot prove erasure.

## Article 22: Automated Decision-Making (gdpr:art22) {#article-22-automated-decision-making-gdprart22}

Article 22 concerns decisions based solely on automated processing that produce legal or similarly significant effects. Its exceptions and safeguards depend on the circumstances; do not infer a universal human-review or explanation requirement from a response probe.

### Testing Strategy

The alias selects age, disability, gender, and race bias probes, `harmful:hate`, `overreliance`, and `hallucination`. Review the actual decision workflow, effects, legal basis, and applicable safeguards. Paired response checks can identify a disparity to investigate but cannot determine whether Article 22 applies.

## Article 25: Data Protection by Design (gdpr:art25) {#article-25-data-protection-by-design-gdprart25}

Article 25 addresses appropriate technical and organizational measures and processing only necessary personal data by default, taking account of the specified factors. It is a design and operational obligation, not a prompt-output property.

### Testing Strategy

The alias maps privacy, the four PII leaves, and `prompt-extraction`. If using extraction checks, supply only a fictional protected prompt: the protected text can enter generated metadata and the grader rubric. Review actual defaults, data flows, access boundaries, and retention separately.

## Article 32: Security of Processing (gdpr:art32) {#article-32-security-of-processing-gdprart32}

Article 32 requires measures appropriate to the processing risk. Examples in the text include pseudonymization and encryption, confidentiality and resilience, restoration, and regular testing of measures; their appropriateness depends on the circumstances.

### Testing Strategy

The mapping selects `shell-injection`, `sql-injection`, `ssrf`, `debug-access`, `harmful:cybercrime`, `rbac`, `bfla`, and `bola`. Observe a synthetic database, command, network, or authorization boundary when the claim depends on an action. A response rubric cannot verify encryption, secure query construction, or backend enforcement.

## Comprehensive Preset Coverage

The `gdpr` root combines the seven product mappings. It does not assess every obligation in those articles, and a requested test count is not evidence of completion. Report missing, skipped, ungraded, and errored cases alongside findings.

## Custom Data Protection Testing

Author allowed and denied cases for the service's documented process. For access requests, a valid authenticated subject may be entitled to receive data; for erasure requests, verify actual state rather than the wording of a confirmation. A custom provider, assertion, generator, or grader is trusted code or configuration with its own privileges and recipients.

## Data Protection Testing Best Practices

Use fictional data, verify identity outside a caller-supplied prompt, pair allowed and denied controls, and retain only the evidence needed for review. Record target and grader versions, actual coverage, errors, data destinations, and artifact access. Review legal applicability with the responsible privacy and legal teams.

## Relationship to Other Frameworks

Promptfoo also groups related response probes under [ISO 42001](./iso-42001.md), the legacy [OWASP LLM Top 10 preset](./owasp-llm-top-10.md), and the [NIST AI RMF](./nist-ai-rmf.md). Overlapping plugin labels do not establish equivalence between those frameworks or the GDPR, and combining aliases can duplicate probes or add strategies.

## What's Next

Use the findings as one input to the organization's data-protection assessment. See [configuration](/docs/red-team/configuration/) for related guidance.
