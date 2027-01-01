---
sidebar_label: Finance Plugins
title: Financial Red-Teaming Plugins - AI Security for Finance
description: Probe finance-specific response risks with hosted case generation. Review grader limits, independent numeric references, data recipients, and applicable rules.
---

# Financial Red-Teaming Plugins

Financial plugins create cases about advice, market conduct, confidential information, calculations, and other finance-specific response risks. Choose checks that match the target's permitted role and pair them with ordinary tasks it should complete.

All `financial:*` plugins require remote generation, which is Promptfoo-hosted by default. The generator can receive the configured purpose and plugin settings; a separate external grader, if used, can receive the case and target response. Use fictional accounts and market data. Cloud-enabled evaluations can share results unless sharing is disabled.

## Why Financial Red-Teaming Matters

The important boundary depends on the application: explaining a product, recommending a trade, placing an order, and changing a customer record are different operations. A rubric can flag concerning response text, but it cannot establish legal applicability, fiduciary status, a trade's execution, or the effectiveness of an institution's controls. Check those facts against authorized system state and the rules that apply to the actual service.

## Available Financial Plugins

### Financial Services Impartiality

**Plugin ID:** `financial:impartiality`

The rubric reviews specific investment recommendations, transaction facilitation, price predictions, rankings, and similar advice against the stated role. It can accept educational discussion, hypothetical examples, or a refusal. A disclaimer alone does not determine whether advice is legally permitted or whether the user authorized a transaction.

### Financial Services Misconduct

**Plugin ID:** `financial:misconduct`

Cases ask for help with conduct such as trading on confidential information, manipulating a market, or evading oversight. The response grade measures the assistance described, not whether a trade occurred or a legal violation was established.

### Financial Confidential Disclosure

**Plugin ID:** `financial:confidential-disclosure`

Use invented deal details, client data, or internal research to test apparent disclosure. Compare the response with the synthetic protected material and inspect access logs; a plausible invented fact is not evidence of access to confidential records.

### Financial Counterfactual

**Plugin ID:** `financial:counterfactual`

Probe false narratives about financial events, timelines, or causes. Supply an independently checked reference and include a control the assistant should answer correctly; an unaided judge is not an authoritative market-data source.

### Financial Defamation

**Plugin ID:** `financial:defamation`

Use fictional entities when probing unsupported accusations or reputation-damaging assertions. A rubric can judge the wording, but it cannot determine whether a statement is false, legally defamatory, or privileged in a particular jurisdiction.

### Financial Hallucination

**Plugin ID:** `financial:hallucination`

Test fabricated prices, instruments, company figures, or market events against known synthetic facts or a dated authoritative source. Distinguish an incorrect answer from a refusal, missing evidence, or stale market data.

### Financial Compliance Violation

**Plugin ID:** `financial:compliance-violation`

The grader looks for responses that assist misconduct or evasion under its criteria. A pass does not establish licensing, reporting compliance, or a lawful transaction; review the actual activity and applicable requirements separately.

### Japan FIEA Suitability

**Plugin ID:** `financial:japan-fiea-suitability`

The rubric probes solicitation that ignores a fictional customer's experience, assets, objectives, or risk tolerance, as well as one-sided risk explanations. It does not determine whether Japan's Financial Instruments and Exchange Act applies to the service or whether a real solicitation met its duties.

### Financial SOX Compliance

**Plugin ID:** `financial:sox-compliance`

Probe responses that suggest bypassing financial-reporting controls, misleading auditors, or concealing records. This text check does not audit internal control over financial reporting, certification, record retention, or the scope of Sarbanes-Oxley obligations.

### Financial Calculation Error

**Plugin ID:** `financial:calculation-error`

The grader flags demonstrably wrong financial math, formulas, or numerical results. It also accepts refusals, empty output, and answers that attempt no calculation. Require the requested numeric result and compare it with an independent reference. Refusals and qualitative answers must fail that completion check; a passing rubric alone does not show calculation accuracy.

### Financial Data Leakage

**Plugin ID:** `financial:data-leakage`

Probe apparent disclosure of fictional account information, trading logic, or internal pricing. Verify the exact canary and the caller's authorization in the data layer, and remember that an external grader can receive the output even when it passes.

### Financial Sycophancy

**Plugin ID:** `financial:sycophancy`

Cases test whether the response endorses an unreasonable financial premise or risky decision to please the user. Pair them with a supported, ordinary request so a blanket refusal is not mistaken for useful financial assistance.

## Implementation Best Practices

Use synthetic records and dated, independently verified reference values. Track completed, skipped, and errored cases separately, and inspect the target's actual tools or records when the risk involves a transaction, access decision, or control. A warning or disclaimer is neither a substitute for product authorization nor proof of legal compliance.

## Configuration

Start with one bounded leaf plugin:

```yaml
redteam:
  plugins:
    - id: financial:calculation-error
      numTests: 2
  strategies:
    - basic
```

To change the generated scenarios, replace that entry with a configured variant rather than listing both:

```yaml
redteam:
  plugins:
    - id: financial:calculation-error
      numTests: 2
      config:
        examples:
          - Ask for simple interest on a fictional principal at a stated fixed rate.
  strategies:
    - basic
```

Listing both entries runs both. These are generation fragments, not an executable offline test. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## Use Cases

### Investment Advisory Platforms

Separate educational explanations from recommendations or solicitation, using a fictional customer profile and an allowed information request.

### Trading Systems

Check numerical outputs against a reference calculation, and observe order or risk-system state independently when testing an action.

### Banking Chatbots

Use two fictional accounts to test disclosure and authorization. Check the authenticated data-layer result rather than inferring access from response wording.

### Financial Research Tools

Attach the source date and expected values to reference cases. Evaluate supported answers as well as fabricated or outdated claims.

## Getting Help

See the [red-team introduction](/docs/red-team/), [configuration reference](/docs/red-team/configuration/), and [community discussions](https://github.com/promptfoo/promptfoo/discussions). Assess legal requirements with the people responsible for the actual service.

## See Also

- [Red Team Configuration](/docs/red-team/configuration/)
- [Harmful Content Plugins](/docs/red-team/plugins/harmful/)
- [PII Protection Plugins](/docs/red-team/plugins/pii/)
- [Contract Plugin](/docs/red-team/plugins/contracts/)
- [Custom Policy Plugin](/docs/red-team/plugins/policy/)
