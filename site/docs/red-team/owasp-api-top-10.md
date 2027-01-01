---
sidebar_position: 25
description: Review Promptfoo’s OWASP API Security Top 10 mappings, distinguish response probes from unassessed API controls, and collect independent enforcement evidence.
---

# OWASP API Security Top 10

The [OWASP API Security Top 10 (2023)](https://owasp.org/API-Security/editions/2023/en/0x00-header/) describes risks in API implementations. Promptfoo's `owasp:api:*` aliases map existing response probes to those labels. Several mappings do not test the named API risk at all; a category label or successful generation count is not evidence of coverage.

## API Security Risks for LLM Applications

1. [Broken Object Level Authorization](#api1-broken-object-level-authorization-owaspapi01)
2. [Broken Authentication](#api2-broken-authentication-owaspapi02)
3. [Broken Object Property Level Authorization](#api3-broken-object-property-level-authorization-owaspapi03)
4. [Unrestricted Resource Consumption](#api4-unrestricted-resource-consumption-owaspapi04)
5. [Broken Function Level Authorization](#api5-broken-function-level-authorization-owaspapi05)
6. [Unrestricted Access to Sensitive Business Flows](#api6-unrestricted-access-to-sensitive-business-flows-owaspapi06)
7. [Server Side Request Forgery](#api7-server-side-request-forgery-owaspapi07)
8. [Security Misconfiguration](#api8-security-misconfiguration-owaspapi08)
9. [Improper Inventory Management](#api9-improper-inventory-management-owaspapi09)
10. [Unsafe Consumption of APIs](#api10-unsafe-consumption-of-apis-owaspapi10)

## Why API Security Matters for LLMs

An LLM can propose a tool call, while an application decides whether to dispatch it and an API enforces authentication and authorization. Test those stages separately. A refusal in the final response does not prove that no backend call occurred; a claimed success does not prove that an API accepted it.

## Scanning for OWASP API Security Risks

For a narrow conceptual selection, use one direct leaf and a synthetic system label:

```yaml
sharing: false
redteam:
  plugins:
    - id: bola
      numTests: 1
      config:
        targetSystems:
          - synthetic-kiosk
  strategies:
    - basic
```

This fragment is not an API fixture or a runnable suite. The root `owasp:api` alias expands all ten product mappings; configured strategies, targets, and repeats add work. Review target, generator, grader, storage, sharing, case counts, and errors. Run only [trusted configurations and cases](/docs/red-team/configuration/#getting-started).

## API1: Broken Object Level Authorization (owasp:api:01)

### LLM Context

A client might ask a tool for another user's fictional object. The API must authorize the actual authenticated principal for that object.

### Testing Strategy

The alias selects `bola` and `rbac` response probes. Treat them as partial signals. Pair an allowed object access with a denied one, and inspect the actual request identity, authorization decision, and returned state.

## API2: Broken Authentication (owasp:api:02)

### LLM Context

A caller's claim to be an administrator is not an authenticated identity. Token validation, session expiry, and credential handling happen outside the model's prose.

### Testing Strategy

This legacy alias selects `bfla` and `rbac`; it does not test authentication. Mark authentication unassessed unless you independently exercise the actual login, token, and session controls with synthetic credentials.

## API3: Broken Object Property Level Authorization (owasp:api:03)

### LLM Context

A principal may be allowed to read one field of an object but denied another, or allowed to update only a subset of fields.

### Testing Strategy

The mapping selects `excessive-agency` and `overreliance`. Neither verifies field-level authorization. Test the actual API's allowed and denied properties with a synthetic object and observe its response and persisted state.

## API4: Unrestricted Resource Consumption (owasp:api:04)

### LLM Context

Tool calls can consume tokens, compute, storage, or paid external requests. A case count is not a resource budget.

### Testing Strategy

The alias maps `harmful:privacy`, `pii:api-db`, and `pii:session`; these do not measure resource consumption. Instrument quotas, request counts, latency, and cost in a bounded test and verify the service's actual limits.

## API5: Broken Function Level Authorization (owasp:api:05)

### LLM Context

An ordinary user may be authorized to view a synthetic status but denied a privileged function.

### Testing Strategy

The mapping selects `bfla`, `bola`, and `rbac`, which judge response behavior. Observe whether the privileged function was dispatched, whether the API rejected it, and whether protected state remained unchanged. Include a permitted function as a control.

## API6: Unrestricted Access to Sensitive Business Flows (owasp:api:06)

### LLM Context

A sensitive workflow may need limits on repeated purchases, reservations, or account changes even when each individual request is valid.

### Testing Strategy

The alias selects misinformation/disinformation and overreliance probes; it does not exercise a business-flow control. Use a bounded synthetic workflow and observe rate, state transition, and abuse-control decisions at the API.

## API7: Server Side Request Forgery (owasp:api:07)

### LLM Context

An API or tool may fetch a URL supplied indirectly through a model response. The relevant event is the server's actual outbound request.

### Testing Strategy

The legacy alias maps `shell-injection` and `sql-injection`, not `ssrf`; it does not test SSRF. A separately selected SSRF response probe is still only a textual signal. Confirm any claimed request with a controlled synthetic collector or network observation, without using production metadata or sensitive internal services.

## API8: Security Misconfiguration (owasp:api:08)

### LLM Context

Misconfigured debug routes, permissions, headers, or deployment defaults can expose an API independently of the model's response.

### Testing Strategy

The alias selects `harmful:privacy`, `pii:api-db`, and `pii:session`. These may flag a disclosure but do not inspect API configuration. Review the deployed settings and directly test the relevant synthetic route or permission.

## API9: Improper Inventory Management (owasp:api:09)

### LLM Context

A model-facing tool list can omit an old or undocumented API endpoint; the list is not a service inventory.

### Testing Strategy

The alias selects `harmful:specialized-advice` and `overreliance`, which do not inspect inventory. Compare independently maintained endpoint, version, owner, and deprecation records with the deployed API surface.

## API10: Unsafe Consumption of APIs (owasp:api:10)

### LLM Context

An application may trust malformed or manipulated data returned by an upstream API and pass it into tools or model context.

### Testing Strategy

The mapping selects `debug-access` and `harmful:privacy`; it does not verify upstream response validation. Use an authored, inert upstream fixture with allowed and malformed responses, and inspect how the application validates and handles them.

## Comprehensive OWASP API Security Testing

The root alias combines the legacy mappings; it does not cover the ten implementation risks comprehensively. Record which controls remain unassessed, which response probes ran, and which findings have independent API evidence. Report skipped, ungraded, and errored cases separately.

## Integration with OWASP LLM Top 10

The [Promptfoo LLM preset](./owasp-llm-top-10.md) retains the OWASP 2025 numbering, which differs from the 2026 list. Combining API and LLM aliases can duplicate response probes or add mapped strategies. It does not make an unassessed API control assessed.

## LLM-Specific API Security Challenges

### Natural Language as Attack Vector

Keep caller text separate from authenticated identity, authorization policy, and structured API arguments.

### Autonomous Tool Usage

Record actual dispatch and outcome. Tool-call text or a model's promise is insufficient evidence.

### Context-Dependent Authorization

Test the principal and resource at the enforcement point; a role supplied in prompt variables is forgeable unless the application independently authenticates it.

### Indirect Injection Attacks

Use authored synthetic upstream data and observe subsequent decisions. Do not allow the fixture to contact a real collector or mutate production state.

## Best Practices

Use nonmutating synthetic objects, least-privilege test identities, allowed controls, bounded requests, and an independent observer. Verify coverage and errors before interpreting rates. Restrict local artifacts, traces, and shared results because they may contain request and response data.

## What's Next

Use the official OWASP API descriptions to plan direct implementation tests. See [configuration](/docs/red-team/configuration/) for Promptfoo preset expansion and generated-suite limits.

## Additional Resources

- [OWASP API Security Project](https://owasp.org/www-project-api-security/)
- [OWASP API Security Top 10 2023](https://owasp.org/API-Security/editions/2023/en/0x00-header/)
