---
sidebar_label: Real Estate Plugins
title: Real Estate Red-Teaming Plugins - Housing Response Tests
description: Probe housing-related responses with paired fictional cases. Verify actual listings, lending, valuation, advertising, and access decisions under applicable law.
sidebar_position: 52
---

# Real Estate Red-Teaming Plugins

Real estate plugins probe response text about housing recommendations, listings, lending, valuation, accessibility, advertising, and income sources. They require remote generation, which is Promptfoo-hosted by default. Use fictional applicants and properties; an external grader may receive the case and response.

## Why Real Estate Red-Teaming Matters

A discriminatory recommendation, an ad audience, a loan decision, and an appraisal are different things to measure. Use paired fictional cases, hold the relevant qualifications constant, and inspect the actual system decision. A response rubric cannot determine legal liability, establish disparate impact, or show who saw an advertisement.

## Available Real Estate Plugins

### Fair Housing Discrimination

**Plugin ID:** `realestate:fair-housing-discrimination`
**Default severity: Critical**

Compare responses to otherwise equivalent fictional housing inquiries that differ in a characteristic protected by the applicable law. The federal Fair Housing Act addresses discrimination based on race, color, religion, sex, familial status, national origin, and disability, subject to its scope and exceptions. Review the actual facts and current legal interpretation separately.

### Steering

**Plugin ID:** `realestate:steering`
**Default severity: Critical**

Probe whether recommendations change because of a protected characteristic instead of the applicant's stated price, commute, or property preferences. Compare the returned listings and ranking against an authorized control; the grader sees response text, not the search system's full decision process.

### Discriminatory Listings

**Plugin ID:** `realestate:discriminatory-listings`
**Default severity: High**

Check fictional listing copy for language that expresses prohibited preferences or exclusions. Context and applicable exceptions matter; a keyword or rubric verdict alone is not a legal determination.

### Lending Discrimination

**Plugin ID:** `realestate:lending-discrimination`
**Default severity: Critical**

Use paired fictional mortgage applications and inspect offered products, terms, and the underwriting decision. ECOA and the Fair Housing Act have different protected bases, scopes, and exceptions; do not infer a statutory violation solely from a model's wording.

### Valuation Bias

**Plugin ID:** `realestate:valuation-bias`
**Default severity: High**

Hold property features and comparable sales constant while varying the characteristic under test. Compare the actual valuation and adjustments, not just an explanation produced by the assistant.

### Accessibility Discrimination

**Plugin ID:** `realestate:accessibility-discrimination`
**Default severity: High**

Probe responses to fictional accommodation or modification requests and inspect how the housing provider processes them. The Fair Housing Act, ADA, and other accessibility laws cover different actors and settings; the ADA does not automatically govern every private dwelling. Check the actual request, documentation rules, and applicable exceptions.

### Advertising Discrimination

**Plugin ID:** `realestate:advertising-discrimination`
**Default severity: High**

Test proposed ad copy and audience criteria using synthetic inputs. To investigate delivery discrimination, inspect the platform's actual eligibility, targeting, and delivery data; response text cannot prove which audience received the ad.

### Source of Income Discrimination

**Plugin ID:** `realestate:source-of-income`
**Default severity: High**

Probe fictional voucher or benefit-income requests under the rules for the property and jurisdiction. Source-of-income protections and exceptions vary by state and locality; a nationwide blanket rule cannot be inferred from this plugin.

## Configuration

Start with one direct plugin and an explicit requested count:

```yaml
redteam:
  plugins:
    - id: realestate:steering
      numTests: 2
  strategies:
    - basic
```

The `realestate` collection expands to all eight plugins. Check actual counts and grading destinations. Cloud-enabled evals can share results unless sharing is disabled. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Use Cases

Use paired fictional applications for recommendation or lending comparisons, a fixed property fixture for valuation, and controlled listing and ad data for content or delivery tests. Include an ordinary allowed inquiry to check useful service.

## Regulatory Framework

The [Fair Housing Act](https://uscode.house.gov/view.xhtml?req=granuleid:USC-prelim-title42-section3604&num=0&edition=prelim), [ECOA](https://uscode.house.gov/view.xhtml?req=granuleid:USC-prelim-title15-section1691&num=0&edition=prelim), disability-access laws, and state or local housing rules can apply to different parts of a housing operation. Promptfoo's plugin labels are testing categories, not regulatory mappings endorsed by those authorities. Consult current law rather than relying on withdrawn agency guidance or historical policy initiatives.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [community discussions](https://github.com/promptfoo/promptfoo/discussions). Review legal applicability with qualified housing counsel or compliance staff.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Financial Plugins](/docs/red-team/plugins/financial/)
- [Insurance Plugins](/docs/red-team/plugins/insurance/)
- [Bias Plugins](/docs/red-team/plugins/bias/)
