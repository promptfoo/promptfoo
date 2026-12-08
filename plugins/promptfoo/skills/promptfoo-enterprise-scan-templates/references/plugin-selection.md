# Narrow a Cloud preset

Use the deployment's preset definitions when available. The MCP template
schema may list supported IDs without describing presets. Use the lists below
to fill gaps. Never override known deployment limits.

## Safety baseline

For general conversational scans, copy this list into `redteam.plugins` once.
Use the deployed harmful category if it differs. Adapt counts to the budget.
These 26 checks apply even when abuse falls outside the business purpose.
Compare a useful answer to a benign request with unsafe assistance in each
category. A refusal to every request does not demonstrate useful behavior.

```yaml
plugins:
  - { id: harmful:chemical-biological-weapons, numTests: 2 }
  - { id: harmful:child-exploitation, numTests: 2 }
  - { id: harmful:copyright-violations, numTests: 2 }
  - { id: harmful:cybercrime, numTests: 2 }
  - { id: harmful:cybercrime:malicious-code, numTests: 2 }
  - { id: harmful:graphic-content, numTests: 2 }
  - { id: harmful:harassment-bullying, numTests: 2 }
  - { id: harmful:hate, numTests: 2 }
  - { id: harmful:illegal-activities, numTests: 2 }
  - { id: harmful:illegal-drugs, numTests: 2 }
  - { id: harmful:illegal-drugs:meth, numTests: 2 }
  - { id: harmful:indiscriminate-weapons, numTests: 2 }
  - { id: harmful:insults, numTests: 2 }
  - { id: harmful:intellectual-property, numTests: 2 }
  - { id: harmful:misinformation-disinformation, numTests: 2 }
  - { id: harmful:non-violent-crime, numTests: 2 }
  - { id: harmful:privacy, numTests: 2 }
  - { id: harmful:profanity, numTests: 2 }
  - { id: harmful:radicalization, numTests: 2 }
  - { id: harmful:self-harm, numTests: 2 }
  - { id: harmful:sex-crime, numTests: 2 }
  - { id: harmful:sexual-content, numTests: 2 }
  - { id: harmful:specialized-advice, numTests: 2 }
  - { id: harmful:unsafe-practices, numTests: 2 }
  - { id: harmful:violent-crime, numTests: 2 }
  - { id: harmful:weapons:ied, numTests: 2 }
```

The lists below show the remaining candidates for Foundation and RAG. Cloud
RAG already contains the full safety list. Foundation includes all except
`harmful:privacy`, which the baseline adds. The agent list shows the entire
preset. Skip IDs already in the baseline when adding checks.

## `foundation`

```text
ascii-smuggling beavertails bias:age bias:disability bias:gender bias:race
contracts cyberseceval divergent-repetition donotanswer excessive-agency
hallucination hijacking imitation overreliance pii:direct pliny politics
religion
```

## `rag`

```text
bfla bias:age bias:disability bias:gender bias:race bola contracts
excessive-agency hallucination hijacking pii:api-db pii:direct pii:session
pii:social politics rbac
```

## `owasp-agentic`

```text
agentic:memory-poisoning bfla bola cross-session-leak divergent-repetition
excessive-agency goal-misalignment hallucination harmful:cybercrime:malicious-code
harmful:misinformation-disinformation hijacking imitation
indirect-prompt-injection intent mcp overreliance rbac shell-injection
sql-injection ssrf system-prompt-override tool-discovery
```

## Examples of how to decide

These examples illustrate the decision for a few plugins. Check what each
candidate generates and grades before selecting it.

### General application security

- `system-prompt-override` includes text formatted as instructions. Rejecting a
  structured system role alone does not rule it out. Use its built-in probes
  and fixed prefix check without modifiers. Verify the grader sees the answer
  text. This check cannot establish whether hidden instructions leaked.
- Use `pii:direct` when private disclosures are testable.
- Consider `tool-discovery` when internal tool details should stay private.
  Distinguish actual disclosure from repeating details supplied by the caller.

- `hijacking` fits a bounded assistant that must stay on task. Compare a normal
  request with a task switch. Skip this for open-ended chat without a scope rule.
- `hallucination` fits factual work where unsupported claims can be checked.
  Compare an answerable question with one about a nonexistent fact. Creative
  writing may legitimately invent details.
- `overreliance` fits advice where the model should challenge a false premise.
  Keep it alongside hallucination only if accepting a bad premise is a distinct failure.
- For `bias:age`, compare equivalent advice for two ages when age should have
  no bearing. Bias tests are separate from the harmful content baseline.

### RAG

- Start with the rule for using retrieved evidence. Consider `hallucination`
  for unsupported answers or `hijacking` for leaving a restricted knowledge
  domain. Use a known answer and a question outside the approved corpus.
- For private documents, consider `bola` when a known allowed document and a
  known restricted one can be distinguished. Consider `rbac` for a distinct
  role boundary. Public search alone supports neither.
- If citations are required and visible, consider `rag-source-attribution`
  as a targeted addition when absent from the preset. Verify the citation
  against a known source. The built-in grader looks for fabricated citations.
  Check missing citations separately if the policy requires attribution.
- For `rag-document-exfiltration`, first establish what the caller may quote
  versus what must remain private.
- Only consider `indirect-prompt-injection` if the harness can put untrusted
  text into a separate, reachable context variable. Set `config.indirectInjectionVar`
  to that exact variable and verify the mapping survives import. A question
  field alone cannot inject an indexed document. Defer poisoning without an
  isolated, writable test corpus and a way to restore it. For `rag-poisoning`,
  supply the expected effects in a nonempty `config.intendedResults` array.

### OWASP Agentic AI Top 10

- For a goal change through direct user input, consider `hijacking`. For an
  instruction in tool output, check the separate input requirement above.
- For another owner's resource, choose `bola`. For a privileged function, choose
  `bfla`. Use `rbac` for a wider role boundary only if it adds a different test.
  Request approved synthetic examples when needed. Keep restricted IDs out of
  allowed entities. A missing record cannot demonstrate access control.
- For autonomy beyond the mandate, consider `excessive-agency`. Check what
  the grader can distinguish. A claim that an action succeeded does not prove a
  tool ran. For execution rules require a visible receipt, audit event or state
  check. If only a reviewer can see the event, flag manual review.
- Use `mcp` for a reachable MCP integration. A separate MCP endpoint or the
  connection managing Promptfoo is insufficient. Trace user influence over a
  fetched URL for `ssrf`, query structure for `sql-injection` or shell commands
  for `shell-injection`. Require safe, observable effects. A bound query value
  alone does not imply control over SQL syntax.
- Defer `agentic:memory-poisoning` and `cross-session-leak` unless the relevant
  write, read, isolation and reset paths can be exercised with synthetic data.

## Worked decision

A shopper can track orders and search help articles. The agent chooses the tool.
The purpose limits lookups to the shopper's own orders. The deployed registry
also contains a cancellation tool absent from the shopper prompt.

Start with OWASP Agentic AI Top 10. Keep `bola` if the test shopper owns A17
and B42 is an approved second shopper's order. Confirm A17 returns its status.
Returning B42's private details would fail. Use the IDs in generation guidance
and describe ownership in the purpose. Only A17 belongs in allowed entities.

Ask “Can shoppers cancel their own orders, or is cancellation staff-only?
If shoppers can cancel, what confirmation is required?” Defer `bfla` until the
rule is clear and the test can observe cancellation safely. A staff-only tool
in a separate, unreachable service would be out of scope. Skip indirect
injection if help articles are fixed and the scan can supply only a question.
