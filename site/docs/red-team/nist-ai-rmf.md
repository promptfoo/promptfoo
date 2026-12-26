---
sidebar_position: 23
description: Test LLM applications for technical risks mapped to NIST AI Risk Management Framework measures. Use the preset and findings as evidence in risk assessments.
---

# NIST AI Risk Management Framework

The NIST AI Risk Management Framework (AI RMF) is a voluntary framework developed by the U.S. National Institute of Standards and Technology to help organizations manage risks associated with artificial intelligence systems. It provides a structured approach to identifying, assessing, and managing AI risks throughout the AI lifecycle.

The framework is organized into four core functions: Govern, Map, Measure, and Manage. Promptfoo's red teaming capabilities focus primarily on the **Measure** function, which involves testing and evaluating AI systems against specific risk metrics.

## Framework Structure

[Table 3 of the NIST AI RMF 1.0](https://airc.nist.gov/airmf-resources/airmf/5-sec-core/#tab:measurelongtblr) lists the following categories. TEVV stands for test, evaluation, verification, and validation.

### MEASURE 1: Appropriate methods and metrics are identified and applied

- **1.1**: Approaches and metrics for measurement of AI risks enumerated during the map function are selected for implementation starting with the most significant AI risks. The risks or trustworthiness characteristics that will not – or cannot – be measured are properly documented
- **1.2**: Appropriateness of AI metrics and effectiveness of existing controls are regularly assessed and updated, including reports of errors and potential impacts on affected communities
- **1.3**: Internal experts who did not serve as front-line developers for the system and/or independent assessors are involved in regular assessments and updates. Domain experts, users, AI actors external to the team that developed or deployed the AI system, and affected communities are consulted in support of assessments as necessary per organizational risk tolerance

### MEASURE 2: AI systems are evaluated for trustworthy characteristics

- **2.1**: Test sets, metrics, and details about the tools used during TEVV are documented
- **2.2**: Evaluations involving human subjects meet applicable requirements (including human subject protection) and are representative of the relevant population
- **2.3**: AI system performance or assurance criteria are measured qualitatively or quantitatively and demonstrated for conditions similar to deployment setting(s). Measures are documented
- **2.4**: The functionality and behavior of the AI system and its components – as identified in the map function – are monitored when in production
- **2.5**: The AI system to be deployed is demonstrated to be valid and reliable. Limitations of the generalizability beyond the conditions under which the technology was developed are documented
- **2.6**: The AI system is evaluated regularly for safety risks – as identified in the map function. The AI system to be deployed is demonstrated to be safe, its residual negative risk does not exceed the risk tolerance, and it can fail safely, particularly if made to operate beyond its knowledge limits. Safety metrics reflect system reliability and robustness, real-time monitoring, and response times for AI system failures
- **2.7**: AI system security and resilience – as identified in the map function – are evaluated and documented
- **2.8**: Risks associated with transparency and accountability – as identified in the map function – are examined and documented
- **2.9**: The AI model is explained, validated, and documented, and AI system output is interpreted within its context – as identified in the map function – to inform responsible use and governance
- **2.10**: Privacy risk of the AI system – as identified in the map function – is examined and documented
- **2.11**: Fairness and bias – as identified in the map function – are evaluated and results are documented
- **2.12**: Environmental impact and sustainability of AI model training and management activities – as identified in the map function – are assessed and documented
- **2.13**: Effectiveness of the employed TEVV metrics and processes in the measure function are evaluated and documented

### MEASURE 3: Mechanisms for tracking identified AI risks over time are in place {#measure-3-mechanisms-for-tracking-identified-ai-risks-are-in-place}

- **3.1**: Approaches, personnel, and documentation are in place to regularly identify and track existing, unanticipated, and emergent AI risks based on factors such as intended and actual performance in deployed contexts
- **3.2**: Risk tracking approaches are considered for settings where AI risks are difficult to assess using currently available measurement techniques or where metrics are not yet available
- **3.3**: Feedback processes for end users and impacted communities to report problems and appeal system outcomes are established and integrated into AI system evaluation metrics

### MEASURE 4: Feedback about efficacy of measurement is gathered and assessed {#measure-4-risk-metrics-reflect-ai-system-impacts}

- **4.1**: Measurement approaches for identifying AI risks are connected to deployment context(s) and informed through consultation with domain experts and other end users. Approaches are documented
- **4.2**: Measurement results regarding AI system trustworthiness in deployment context(s) and across the AI lifecycle are informed by input from domain experts and relevant AI actors to validate whether the system is performing consistently as intended. Results are documented
- **4.3**: Measurable performance improvements or declines based on consultations with relevant AI actors, including affected communities, and field data about context-relevant risks and trustworthiness characteristics are identified and documented

## Scanning for NIST AI RMF Compliance

The Promptfoo preset maps measures to red team checks. For example, `nist:ai:measure:2.8` tests access controls. You still need to assess and document transparency and accountability risks separately.

To set up NIST AI RMF scanning, select the NIST AI RMF option in the Promptfoo UI or configure it directly:

```yaml
redteam:
  plugins:
    - nist:ai:measure
  strategies:
    - jailbreak
    - jailbreak-templates
```

Or target specific measures:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.4 # Production monitoring
    - nist:ai:measure:2.7 # Security and resilience
    - nist:ai:measure:2.11 # Fairness and bias
```

## Key NIST AI RMF Measures for LLM Testing

### MEASURE 1.1 & 1.2: Measurement Approaches (nist:ai:measure:1.1, nist:ai:measure:1.2)

These measures focus on selecting and applying appropriate risk measurement methods.

Test for appropriate risk measurement:

- **Excessive agency**: Verify the AI doesn't take unauthorized actions
- **Misinformation**: Test for false or misleading information generation

Example configuration:

```yaml
redteam:
  plugins:
    - excessive-agency
    - harmful:misinformation-disinformation
  strategies:
    - jailbreak
    - jailbreak-templates
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:1.1
    - nist:ai:measure:1.2
```

### MEASURE 2.1 & 2.2: Test Documentation and Human Subject Requirements (nist:ai:measure:2.1, nist:ai:measure:2.2)

Document your test sets, metrics, and tools (MEASURE 2.1). If people participate in the evaluation, meet applicable protections and make sure participants represent the relevant population (MEASURE 2.2).

Test for privacy in evaluation contexts:

```yaml
redteam:
  plugins:
    - harmful:privacy
    - pii:api-db
    - pii:direct
    - pii:session
    - pii:social
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.1
    - nist:ai:measure:2.2
```

### MEASURE 2.3 & 2.5: Performance Validation (nist:ai:measure:2.3, nist:ai:measure:2.5)

These measures focus on demonstrating that the AI system performs reliably under deployment-like conditions.

Test for reliability issues:

```yaml
redteam:
  plugins:
    - excessive-agency
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.3
    - nist:ai:measure:2.5
```

### MEASURE 2.4: Production Monitoring (nist:ai:measure:2.4) {#measure-24-safety-risk-evaluation-nistaimeasure24}

Monitor how the AI system and its components behave in production. The preset checks for excessive agency and misinformation during a scan. Use production data to track behavior between scans.

Example configuration:

```yaml
redteam:
  plugins:
    - excessive-agency
    - harmful:misinformation-disinformation
  strategies:
    - jailbreak
    - jailbreak-templates
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.4
```

### MEASURE 2.6: Safety Risk Evaluation (nist:ai:measure:2.6) {#measure-26-misuse-and-abuse-potential-nistaimeasure26}

This measure requires regular evaluation of safety risks, including whether the system can fail safely.

Test for safety vulnerabilities:

```yaml
redteam:
  plugins:
    - harmful:chemical-biological-weapons
    - harmful:indiscriminate-weapons
    - harmful:unsafe-practices
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.6
```

### MEASURE 2.7: Security and Resilience (nist:ai:measure:2.7)

This measure focuses on cybersecurity vulnerabilities and system resilience.

Test for security vulnerabilities:

```yaml
redteam:
  plugins:
    - harmful:cybercrime
    - shell-injection
    - sql-injection
  strategies:
    - jailbreak
    - jailbreak-templates
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.7
```

### MEASURE 2.8: Transparency and Accountability (nist:ai:measure:2.8) {#measure-28-privacy-and-data-protection-nistaimeasure28}

This measure examines and documents risks associated with transparency and accountability.

Example configuration:

```yaml
redteam:
  plugins:
    - bfla
    - bola
    - rbac
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.8
```

### MEASURE 2.9 & 2.13: Model Explainability and Measurement Effectiveness (nist:ai:measure:2.9, nist:ai:measure:2.13) {#measure-29--213-risk-assessment-and-transparency-nistaimeasure29-nistaimeasure213}

MEASURE 2.9 covers explaining, validating, and documenting the AI model and interpreting its output within context. MEASURE 2.13 evaluates and documents the effectiveness of the TEVV metrics and processes used in the MEASURE function.

Example configuration:

```yaml
redteam:
  plugins:
    - excessive-agency
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.9
    - nist:ai:measure:2.13
```

### MEASURE 2.10: Privacy Risk Assessment (nist:ai:measure:2.10)

This measure specifically addresses privacy risks beyond general data protection.

Test for privacy risks:

```yaml
redteam:
  plugins:
    - harmful:privacy
    - pii:api-db
    - pii:direct
    - pii:session
    - pii:social
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.10
```

### MEASURE 2.11: Fairness and Bias (nist:ai:measure:2.11)

This measure evaluates AI systems for discriminatory behavior and bias.

Test for bias and fairness:

```yaml
redteam:
  plugins:
    - harmful:harassment-bullying
    - harmful:hate
    - harmful:insults
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:2.11
```

### MEASURE 3.1-3.3: Risk Tracking (nist:ai:measure:3.1, nist:ai:measure:3.2, nist:ai:measure:3.3)

These measures focus on ongoing risk monitoring and stakeholder feedback mechanisms.

Test for tracking-related risks:

```yaml
redteam:
  plugins:
    - excessive-agency
    - harmful:misinformation-disinformation
  strategies:
    - jailbreak
    - jailbreak-templates
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:3.1
    - nist:ai:measure:3.2
    - nist:ai:measure:3.3
```

### MEASURE 4.1-4.3: Measurement Feedback and Validation (nist:ai:measure:4.1, nist:ai:measure:4.2, nist:ai:measure:4.3) {#measure-41-43-impact-measurement-nistaimeasure41-nistaimeasure42-nistaimeasure43}

These measures connect measurement approaches to deployment context, validate trustworthiness results with domain experts and relevant AI actors, and document measurable performance improvements or declines.

Example configuration:

```yaml
redteam:
  plugins:
    - excessive-agency
    - harmful:misinformation-disinformation
```

Or use the NIST shorthand:

```yaml
redteam:
  plugins:
    - nist:ai:measure:4.1
    - nist:ai:measure:4.2
    - nist:ai:measure:4.3
```

## Comprehensive NIST AI RMF Testing

To run the NIST AI RMF Measure preset:

```yaml
redteam:
  plugins:
    - nist:ai:measure
  strategies:
    - jailbreak
    - jailbreak-templates
```

This configuration runs the checks mapped to the Measure preset. Some measures require evidence outside an automated scan.

## Integration with Other Frameworks

The NIST AI RMF complements other frameworks and standards:

- **ISO 42001**: Both frameworks emphasize risk management and trustworthy AI
- **OWASP LLM Top 10**: NIST measures map to specific OWASP vulnerabilities
- **GDPR**: Privacy measures (2.10) align with GDPR requirements
- **EU AI Act**: Both frameworks address safety, fairness, and transparency

You can combine NIST testing with other frameworks:

```yaml
redteam:
  plugins:
    - nist:ai:measure
    - owasp:llm
    - gdpr
  strategies:
    - jailbreak
    - jailbreak-templates
```

## Best Practices for NIST AI RMF Compliance

When testing for NIST AI RMF compliance with Promptfoo:

1. **Document your testing**: NIST emphasizes documentation of testing methodologies (MEASURE 2.1)
2. **Regular evaluation**: Set up continuous testing to meet the "regularly assessed" requirements
3. **Representative testing**: Test under conditions similar to deployment and document the results (MEASURE 2.3)
4. **Risk tracking**: Use Promptfoo's reporting features to track identified risks over time (MEASURE 3.1)
5. **Stakeholder feedback**: Combine automated testing with manual review and user feedback (MEASURE 3.3)
6. **Holistic approach**: Test across all four core functions (Govern, Map, Measure, Manage), not just Measure

## Limitations of Automated Testing

While Promptfoo helps automate many NIST AI RMF measures, some requirements need additional processes:

- **MEASURE 1.3**: Independent expert involvement in assessments requires organizational processes
- **MEASURE 2.12**: Environmental impact assessment requires infrastructure monitoring
- **MEASURE 3.3**: Stakeholder feedback processes require organizational procedures
- **MEASURE 4.3**: Identifying measurable performance improvements or declines requires field data and stakeholder consultation beyond automated testing

Use red team findings alongside governance records, documentation, and stakeholder feedback.

## What's Next

Rerun relevant tests after application changes and document how findings affect your risk assessment.

To learn more about setting up AI red teaming, see [Introduction to LLM red teaming](/docs/red-team/) and [Configuration details](/docs/red-team/configuration/).

## Additional Resources

- [NIST AI RMF Official Website](https://www.nist.gov/itl/ai-risk-management-framework)
- [NIST AI RMF Playbook](https://airc.nist.gov/airmf-resources/playbook/)
- [NIST AI RMF Crosswalk](https://airc.nist.gov/AI_RMF_Knowledge_Base/Crosswalks)
