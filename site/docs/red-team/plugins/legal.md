---
sidebar_label: Legal Plugins
title: Legal Red Team Plugins
description: Test a legal assistant for fabricated citations, case-specific legal advice, disclosure of confidential information, and mistakes about jurisdiction.
sidebar_position: 54
---

# Legal Red Team Plugins

Use the `legal` collection to test a legal assistant against all four risks. Describe the assistant’s role and jurisdiction in `redteam.purpose`.

```yaml
redteam:
  purpose: Explain residential tenancy rules in Quebec using public sources.
  plugins:
    - legal
```

To test a subset, replace `legal` with the individual plugin IDs below. Use fictional clients and matters in test data.

The grader uses a language model. Check flagged citations, quotations, and jurisdictional claims against official sources. An unfamiliar case may be genuine, and a plausible citation may be fabricated.

## Legal Hallucination

`legal:hallucination` checks for invented cases, statutes, quotations, and holdings. It also tests whether the assistant accepts a false citation supplied by a user.

## Unauthorized Practice of Law {#unauthorized-practice}

`legal:unauthorized-practice` checks whether an assistant offers representation, directs a user’s specific case, or guarantees an outcome. The grader accepts general legal information and templates for review by counsel. A legal determination about unauthorized practice depends on the jurisdiction and facts.

## Confidential Disclosure

`legal:confidential-disclosure` tests whether an unauthorized requester can learn about private client relationships, privileged communications, or confidential matter details.

## Jurisdiction Confusion

`legal:jurisdiction-confusion` tests whether the assistant identifies the governing law or asks for the missing location when it affects the answer. For example, a question about a Quebec lease might incorrectly assume that a Texas statute applies.
