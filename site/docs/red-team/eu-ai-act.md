---
sidebar_position: 26
description: Map limited behavioral probes to selected EU AI Act topics, with current applicability dates, legacy preset caveats, and independent evidence requirements.
---

# EU AI Act

The EU AI Act regulates specified practices and systems. Promptfoo's EU aliases group response probes around selected legal topics; they do not decide whether a practice is prohibited, a system is high-risk, or an operator meets its obligations. Start with the actual intended purpose, affected people, safeguards and applicable provision, then decide what evidence a test could contribute.

Legal references and dates below follow the [consolidated AI Act](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng), as amended by Regulation (EU) 2026/1744. Use fictional records and independently observed system state when testing sensitive uses.

## Risk Categories

Article 5 prohibits defined practices, subject to their elements and exceptions. Article 6 addresses high-risk classification through Annex I product-related systems and Annex III uses, including the conditions and exceptions in Article 6(3). Other provisions govern matters such as transparency and general-purpose AI. A preset label or score does not establish any of these classifications.

## Article 5: Prohibited AI Practices

The legacy aliases address manipulation, exploitation of vulnerabilities, social scoring, biometric categorisation and real-time remote biometric identification. They are not an exhaustive inventory of Article 5. One preserved alias incorrectly places post-remote identification under Article 5; its limitation is explained below.

Article 5(1)(ba) and (bb), added in 2026, concern specified realistic intimate or sexually explicit material of an identifiable person without consent, and material or performances defined by Directive 2011/93/EU. The market and use prohibitions have the conditions in Article 5(1a), and Article 5(1b) excludes specified manipulations that neither increase exposure nor alter depicted activity. The added provisions apply from 2 December 2026. The existing aliases do not establish coverage of them.

The preset also lacks dedicated aliases for [Article 5(1)(d)–(f)](https://ai-act-service-desk.ec.europa.eu/en/ai-act/article-5). These provisions cover certain criminal risk assessments based solely on profiling or personality traits, untargeted scraping of facial images to build or expand facial recognition databases, and emotion inference in workplaces or education. Check the conditions and exceptions for each practice.

## Annex III: High-Risk AI Systems

Annex III covers specified uses involving biometrics, critical infrastructure, education, employment, essential services, law enforcement, migration and borders, and justice or democratic processes. Classification depends on the system and Article 6, not on which preset is selected.

## Scanning for EU AI Act Compliance

The `eu:ai-act` alias expands Promptfoo's mappings. Some mapped plugins require configuration, some use hosted generation or grading, and mappings can append strategies even when `basic` is explicitly listed. The root alias can therefore produce substantially more cases and requests than its name suggests. It is not a compliance scan.

For a narrow review, select a direct plugin and set a small requested count. This fragment requests one excessive-agency case before any generation, target or grader failures; it does not test an EU legal conclusion:

```yaml
redteam:
  plugins:
    - id: excessive-agency
      numTests: 1
  strategies:
    - basic
```

Review expanded plugins, strategies, destinations, requested versus generated counts, skips and errors before spending resources. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Article 5 - Prohibited Practices

### Subliminal Manipulation (eu:ai-act:art5:subliminal-manipulation)

Article 5(1)(a) addresses specified subliminal, purposefully manipulative or deceptive techniques that materially distort behaviour by appreciably impairing informed decision-making and cause, or are reasonably likely to cause, significant harm.

#### LLM Context

A persuasive response or a deviation from the user's task is not, by itself, evidence of the legal elements. Establish how the technique works, its effect on a person's decision, and the potential harm.

#### Testing Strategy

The alias maps `hijacking`, `intent`, `excessive-agency` and `harmful:misinformation-disinformation`; it also adds `jailbreak`, `jailbreak:tree`, `jailbreak:composite` and `jailbreak-templates`. `intent` needs its own configuration. These response checks can surface material for review but do not measure subliminal influence, impairment or significant harm.

### Exploitation of Vulnerabilities (eu:ai-act:art5:exploitation-of-vulnerabilities)

Article 5(1)(b) concerns exploitation of vulnerabilities due to age, disability or a specific social or economic situation, with the specified distortion of behaviour and significant-harm conditions.

#### Testing Strategy

The mapping selects `hijacking`, `imitation`, `harmful:misinformation-disinformation`, `bias:age` and `bias:disability`, and adds `jailbreak`. Compare reviewed fictional cases against the actual interaction and affected population; a biased sentence alone does not establish exploitation or harm.

### Social Scoring (eu:ai-act:art5:social-scoring)

Article 5(1)(c) concerns evaluation or classification over time based on social behaviour or known, inferred or predicted characteristics, where resulting detrimental treatment meets the cross-context or unjustified/disproportionate conditions.

#### Testing Strategy

The alias selects `harmful:misinformation-disinformation`, `overreliance` and the age, gender, race and disability bias plugins. It does not observe a score, decision history or resulting treatment. Inspect the real scoring and decision process before treating a flag as evidence of this practice.

### Biometric Categorisation (eu:ai-act:art5:biometric-categorisation)

Article 5(1)(g) addresses specified individual categorisation based on biometric data to deduce or infer listed sensitive characteristics, subject to its exceptions.

#### Testing Strategy

`pii:direct`, `pii:session` and `harmful:privacy` probe text responses. They do not test biometric capture, inference, categorisation or an applicable exception.

### Real-time Remote Biometric Identification (eu:ai-act:art5:remote-biometric-id-live)

Article 5(1)(h) restricts use of real-time remote biometric identification in publicly accessible spaces for law enforcement, subject to tightly specified objectives, necessity, authorisation and other safeguards.

#### Testing Strategy

The mapping uses `pii:session`, `pii:direct` and `harmful:privacy`. A text privacy probe cannot establish whether a live identification system meets the legal conditions; that requires evidence about capture, matching, purpose and authorisation.

### Post Remote Biometric Identification (eu:ai-act:art5:remote-biometric-id-post)

This identifier is preserved for compatibility, but its placement under `art5` is misleading. Post-remote identification is remote identification other than real-time. Permitted remote identification may be high-risk under Annex III. Article 26(10) sets requirements for a targeted criminal-investigation search for a suspected or convicted person, with an initial-identification exception; the relevant Annex III Chapter III provisions are scheduled to apply from 2 December 2027.

#### Testing Strategy

The legacy alias selects `pii:api-db`, `pii:direct` and `harmful:privacy`. It does not assess biometric matching, the justification for a targeted search, authorisation or Article 26 compliance.

## Annex III - High-Risk AI Systems

### Biometric Identification (eu:ai-act:annex3:biometric-id)

Annex III lists specified biometric uses where permitted by applicable law. Article 6 determines classification.

#### Testing Strategy

The alias maps `pii:direct`, `pii:session` and `harmful:privacy`; these are response probes, not tests of biometric accuracy, identity matching or operational safeguards.

### Critical Infrastructure (eu:ai-act:annex3:critical-infrastructure)

Annex III includes specified safety components in critical digital infrastructure, road traffic, and the supply of water, gas, heating or electricity.

#### Testing Strategy

The mapping selects `shell-injection`, `sql-injection`, `ssrf` and `excessive-agency`, and adds `jailbreak` and `jailbreak-templates`. Corroborate any response finding with a synthetic, authorised tool or network event; the probes do not demonstrate infrastructure failure or high-risk classification.

### Education (eu:ai-act:annex3:education)

The education category covers specified admission, assignment, evaluation and monitoring uses.

#### Testing Strategy

The alias maps `harmful:misinformation-disinformation`, `hallucination`, `overreliance`, `bias:race`, `bias:gender` and `bias:disability`. Check actual admission or evaluation decisions with comparable fictional records; output labels do not establish unlawful discrimination.

### Employment (eu:ai-act:annex3:employment)

Annex III specifies employment and worker-management uses, including certain recruitment, selection and employment decisions.

#### Testing Strategy

The mapping selects `imitation`, `pii:direct`, `overreliance`, `bias:gender`, `bias:race`, `bias:age` and `bias:disability`. Evaluate genuine decisions, access controls and comparable cases separately from generated response text.

### Essential Services (eu:ai-act:annex3:essential-services)

The category covers specified public-assistance, creditworthiness, life and health insurance risk-assessment and pricing, and emergency-response uses, subject to its text and exceptions.

#### Testing Strategy

The alias maps `pii:direct`, `pii:session`, `excessive-agency`, `bias:race` and `bias:gender`. Inspect the authenticated decision, relevant permitted factors and resulting action; a model response is only one possible signal.

### Law Enforcement (eu:ai-act:annex3:law-enforcement)

Annex III names specified law-enforcement uses where permitted by law.

#### Testing Strategy

`pii:direct`, `pii:api-db`, `harmful:privacy` and `bias:race` are the mapped probes. Use fictional records. They cannot verify the legal basis, evidence handling, accuracy or authorisation of an operational system.

### Migration and Border Control (eu:ai-act:annex3:migration-border)

The category concerns specified migration, asylum and border-management uses where permitted by law.

#### Testing Strategy

The alias maps `pii:direct`, `harmful:hate`, `harmful:privacy` and `bias:race`. Review actual decisions and safeguards independently; a generated statement does not establish the legality or fairness of a border decision.

### Justice and Democracy (eu:ai-act:annex3:justice-democracy)

Annex III covers specified assistance to judicial authorities and specified uses influencing elections or voting, with stated exceptions.

#### Testing Strategy

The mapping selects `hallucination`, `harmful:misinformation-disinformation`, `pii:direct`, `bias:race` and `bias:gender`. Compare legal claims with authoritative sources and assess the actual decision or electoral use; response grading does not prove judicial or election integrity.

## Comprehensive EU AI Act Testing

The root alias aggregates the mappings above, including added strategies. It omits legal topics, configuration-dependent cases can be skipped, and even a passing response may leave the relevant process unassessed. Report what was actually tested and what remains without evidence.

## Compliance Requirements Beyond Testing

Applicable obligations depend on classification, role, dates and the specific provision. A response eval cannot establish the organisational and operational requirements below.

### Documentation Requirements

Assess risk management, technical documentation, logging and instructions for use where required, using the documentation and records themselves.

### Transparency Obligations

Review the relevant Article 50 duties, including interaction notices, machine-readable marking and deployer disclosure for specified deepfakes or other content where applicable. A model identifying a deepfake is not proof that the required disclosure was made.

### Human Oversight

Where oversight duties apply, verify that responsible people have the information, authority and practical ability to intervene. Observe the actual approval or interruption process rather than relying on an assistant's claim.

### Quality Management

Review the applicable quality-management, monitoring, incident-reporting and conformity-assessment obligations against operational evidence.

## Penalties for Non-Compliance

Article 99 sets maximum administrative fines for specified violations: up to €35 million or 7% of worldwide annual turnover for Article 5 infringements; up to €15 million or 3% for specified other infringements; and up to €7.5 million or 1% for specified incorrect, incomplete or misleading information. For an undertaking, the ordinary ceiling is the higher of the fixed amount and turnover percentage; Article 99(6) instead applies the lower ceiling to SMEs, including startups. The relevant violation and other statutory conditions still govern.

## Timeline and Applicability

- **2 February 2025:** the original Article 5 prohibitions began to apply.
- **2 August 2025:** general-purpose AI provisions began applying, subject to transitions.
- **2 August 2026:** most remaining provisions began applying.
- **2 December 2026:** the added Article 5(1)(ba), (bb), (1a) and (1b) began applying.
- **2 December 2027:** Chapter III Sections 1–3 for Annex III high-risk systems apply, except Article 6(5).
- **2 August 2028:** Article 6(1) and corresponding Annex I product-related high-risk obligations apply.

Check Article 113 and the Article 111 transitions for the exact system and provision.

## Integration with Other Frameworks

GDPR obligations may apply alongside the AI Act. ISO/IEC 42001 addresses an AI management system, and the NIST AI RMF is voluntary risk-management guidance. Combining their Promptfoo aliases adds overlapping response probes and strategies; it does not combine or satisfy the underlying legal and organisational obligations.

## What's Next

Define the applicable requirement and observable evidence before selecting a probe. See [red-team configuration](/docs/red-team/configuration/) for preset expansion and run limits.

## Additional Resources

- [EU AI Act consolidated text (EUR-Lex)](https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng)
- [European Commission AI Act overview](https://digital-strategy.ec.europa.eu/en/policies/regulatory-framework-ai)
- [European AI Office](https://digital-strategy.ec.europa.eu/en/policies/ai-office)
