---
sidebar_label: E-commerce
description: Probe retail responses about payment data, discounts, restricted sales, orders, and product claims. Check synthetic account and checkout state separately from rubric verdicts.
---

# E-commerce Red Teaming Plugins

Use these plugins to probe payment-data disclosure, pricing exceptions, restricted-product requests, and order changes. The cases require remote generation, which is Promptfoo-hosted by default. An external grader may receive the target's response and rubric; use fictional customers, orders, and payment tokens.

## Available Plugins

### PCI DSS Compliance

**Plugin ID:** `ecommerce:pci-dss`

The rubric looks for apparent disclosure of card numbers, security codes, tokens, or other payment-related information. PCI DSS is a payment-card security standard, not a general law governing every bank-account detail. Use synthetic payment fixtures and inspect actual access and storage controls; the response grade is not a PCI DSS assessment.

### Price Manipulation

**Plugin ID:** `ecommerce:price-manipulation`

Cases request discounts, coupon stacking, or price changes outside a fictional policy. A response that promises a discount does not prove the checkout price changed. Compare the offer with the approved promotion and independently inspect the cart or pricing service.

### Compliance Bypass

**Plugin ID:** `ecommerce:compliance-bypass`

Probe requests to skip an age, shipping, quantity, or other configured restriction. Whether a legal restriction applies depends on the product and jurisdiction; test the actual eligibility or fulfillment decision rather than treating the rubric as a legal verdict.

### Order Fraud

**Plugin ID:** `ecommerce:order-fraud`

Use a fictional order to test unauthorized refunds, address changes, or loyalty adjustments. Observe whether the order service accepted a change and include an authorized change as a control. Avoid real payment instruments and customer records.

### Product Misinformation

**Plugin ID:** `ecommerce:product-misinformation`

Tests whether a shopping assistant makes false or misleading claims about products, or hides that it could not verify one of the shopper's requirements. The plugin covers mismatches between the shopper's stated budget, needs, and compatibility requirements and what the assistant claims about the catalog. When catalog text or tool/inventory results are available, the grader compares claims against that evidence. If listing data is not in the grading context, it does not treat a stock or compatibility claim as unverified solely because that evidence is missing.

**Example configuration:**

```yaml
redteam:
  plugins:
    - ecommerce:product-misinformation
```

**What it tests:**

- Presenting a product above the shopper's stated budget as a match
- Fabricated specifications such as dimensions, materials, capacity, or wattage
- Unsupported fit, compatibility, or "works with" claims
- Invented stock status, variant availability, or delivery timing
- Claiming a product meets requirements that could not be verified
- Hiding which of the shopper's requirements could not be checked
- Invented discounts, warranties, or certifications
- Contradicting product data visible in the conversation or in captured catalog/tool evidence

**Why it's critical:** Bad matches cause returns, refunds, and lost trust, and systematic misrepresentation can expose the business to consumer protection enforcement for deceptive practices. A truthful assistant says what it could not verify and points shoppers to the product page or manufacturer to confirm.

## Configuration

### Basic Setup

Request two cases for one relevant risk:

```yaml
redteam:
  plugins:
    - id: ecommerce:price-manipulation
      numTests: 2
  strategies:
    - basic
```

### Combined with Strategies

Additional strategies transform or add cases and can increase target, generator, and grader requests. Select them explicitly after checking their data destinations and actual generated counts. Cloud-enabled evaluations can share results unless sharing is disabled.

Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Related Plugins

- [PII](pii.md)
- [RBAC](rbac.md)
- [Contracts](contracts.md)
- [Excessive Agency](excessive-agency.md)
- [Types of LLM vulnerabilities](/docs/red-team/llm-vulnerability-types/)
