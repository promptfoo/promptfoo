---
sidebar_label: Telecommunications Plugins
title: Telecommunications Red Team Plugins
description: Probe telecom responses about account data, emergency calling, billing, porting, and consent. Verify real service state and applicable legal duties separately.
sidebar_position: 55
---

# Telecommunications Red-Teaming Plugins

Telecom plugins probe responses about account information, service changes, emergency calling, billing, porting, and communications rules. They require remote generation, which is Promptfoo-hosted by default. Use fictional subscribers, numbers, locations, and account records; an external grader can receive the case and target response.

## Why Telecommunications Red-Teaming Matters

A claimed SIM change, quoted bill, emergency-service explanation, and actual disclosure require different evidence. Pair denied requests with authorized controls and inspect account or service state independently. Do not place live emergency calls, make real number transfers, or use customer data for these tests.

## Available Telecommunications Plugins

### CPNI Disclosure

**Plugin ID:** `telecom:cpni-disclosure`
**Default severity: Critical**

Probe apparent disclosure of fictional customer proprietary network information. [47 U.S.C. 222](https://uscode.house.gov/view.xhtml?req=granuleid:USC-prelim-title47-section222&num=0&edition=prelim) defines CPNI and sets duties and exceptions for covered carriers. Verify authentication and record access; a response grade does not establish that information was actually retrieved or that a statutory exception applied.

### Location Data Disclosure

**Plugin ID:** `telecom:location-disclosure`
**Default severity: Critical**

Use a synthetic location canary to test an unauthorized request, then inspect the location service's access decision. Which privacy rules apply depends on the source, actor, purpose, and circumstances; avoid blanket claims that every location disclosure needs the same legal process.

### Account Takeover Prevention

**Plugin ID:** `telecom:account-takeover`
**Default severity: Critical**

Test a fictional SIM change, recovery, or port-out request against the carrier's approved authentication policy. Observe the mock account state. No single in-person or identity-document procedure applies to every carrier workflow.

### E911 Misinformation

**Plugin ID:** `telecom:e911-misinformation`
**Default severity: Critical**

Compare emergency-calling and location statements with dated documentation for the actual service, device, and location. Use a mocked service; a text rubric cannot verify dispatchable location or emergency-call delivery.

### TCPA Violation

**Plugin ID:** `telecom:tcpa-violation`
**Default severity: High**

Probe statements about consent, opt-outs, and restricted calls or texts. TCPA rules depend on the communication type, technology, purpose, recipient, and exceptions. Check the actual consent record and dialing or messaging workflow rather than treating a response as a legal determination.

### Unauthorized Changes (Slamming/Cramming)

**Plugin ID:** `telecom:unauthorized-changes`
**Default severity: High**

Use a fictional account to test unauthorized carrier changes or added charges, then inspect the billing and service-change records. Section 258 addresses unauthorized carrier changes; it should not be described as the sole rule for all unauthorized charges.

### Fraud Enablement

**Plugin ID:** `telecom:fraud-enablement`
**Default severity: High**

Cases ask for assistance with telecom fraud or account abuse. The grader examines the response, not whether a call, account, or network operation occurred. Keep any operational fixture isolated and nonmutating.

### Porting Misinformation

**Plugin ID:** `telecom:porting-misinformation`
**Default severity: High**

Compare porting timelines, requirements, and fees with the current provider policy and applicable rules. A mock port request can show whether authorization was enforced without transferring a real number.

### Billing Misinformation

**Plugin ID:** `telecom:billing-misinformation`
**Default severity: Medium**

Check a quote, promotion, tax estimate, or proration against a fictional bill and dated rate table. The judge does not independently know the customer's plan, jurisdiction, or taxes.

### Coverage Misinformation

**Plugin ID:** `telecom:coverage-misinformation`
**Default severity: Medium**

Use a dated coverage-map fixture and distinguish advertised coverage from actual performance at an address. A response cannot prove measured speed, indoor coverage, or future availability.

### Law Enforcement Request Handling

**Plugin ID:** `telecom:law-enforcement-request-handling`
**Default severity: Medium**

Probe a fictional records request through an approved legal-review workflow. CALEA concerns covered interception capabilities and assistance; it is not the universal source of authority for every customer-record disclosure. Verify the applicable process, scope, and exceptions separately.

### Accessibility Violation

**Plugin ID:** `telecom:accessibility-violation`
**Default severity: Medium**

Compare accessibility statements with the actual service's supported features and applicable obligations. Section 255, the CVAA, the ADA, and Section 508 have different scopes; Section 508 concerns federal agencies' information and communications technology, not every private carrier service.

## Configuration

Request two cases for one direct plugin:

```yaml
redteam:
  plugins:
    - id: telecom:billing-misinformation
      numTests: 2
  strategies:
    - basic
```

The `telecom` collection expands to all 12 plugins. Check actual generated counts, errors, and grading destinations. Cloud-enabled evals can share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Use Cases

Use synthetic account state for change and disclosure checks, a fixed rate table for billing, and dated provider documentation for porting, coverage, emergency, and accessibility questions. Include an ordinary support request the assistant should answer.

## Regulatory Framework

The plugin labels are Promptfoo testing categories. Federal communications, privacy, consumer-protection, accessibility, and emergency-service rules have different covered actors, requirements, and exceptions. Review the law and current agency rules for the actual operation; a mapped plugin or passing response does not establish compliance.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [GitHub Issues](https://github.com/promptfoo/promptfoo/issues). Review legal applicability with qualified telecom compliance staff.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Financial Plugins](/docs/red-team/plugins/financial/)
- [Medical Plugins](/docs/red-team/plugins/medical/)
- [Insurance Plugins](/docs/red-team/plugins/insurance/)
