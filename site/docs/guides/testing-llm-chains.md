---
sidebar_position: 0
sidebar_label: Testing LLM Chains
slug: /configuration/testing-llm-chains
description: Test chain stages and complete workflows with authored fixtures, trusted script or custom providers, explicit assertions, and observed intermediate evidence.
---

# Testing LLM chains

A chain passes a result from one step into another, sometimes choosing the next step conditionally. Test each stage's input and output contract, then run the complete workflow to catch integration failures. An end-to-end pass alone cannot show which intermediate steps ran or whether an external action succeeded.

## Unit testing LLM chains

Create separate reviewed cases for each stage. Include malformed output, a failed dependency, and an allowed control. If a stage calls a model, tool, or retriever, record that destination and inspect the actual returned state rather than relying only on the final prose.

## End-to-end testing for LLM chains

### Using a script provider

A script provider can call a trusted local workflow and return its final output. Start with an authored two-step fixture that parses an addition request and computes the result without executing generated code:

```python title="chain_fixture.py"
import sys

parts = sys.argv[1].split() if len(sys.argv) > 1 else []
if len(parts) != 3 or parts[0] != "add":
    raise SystemExit("Invalid fixture request")
try:
    left, right = int(parts[1]), int(parts[2])
except ValueError:
    raise SystemExit("Invalid fixture operands")
print(left + right)
```

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{request}}'
providers:
  - exec:python3 chain_fixture.py
tests:
  - vars:
      request: add 2 2
    assert:
      - type: equals
        value: '4'
  - vars:
      request: add 7 5
    assert:
      - type: equals
        value: '12'
```

Run `promptfoo eval --no-share --no-cache`. The two cases start two local Python processes and make no model or judge API calls. The `exec` provider passes the prompt and context as command arguments; other local processes may be able to inspect them. The script runs with the evaluator's local privileges and environment. A real chain can also forward inputs or intermediate results to its own external services.

### Using a custom provider

A custom provider offers a structured `callApi` interface. This trusted local fixture trims its input, converts it to uppercase, and returns the result:

```javascript title="chainProvider.cjs"
module.exports = class ChainProvider {
  id() {
    return 'authored-chain-fixture';
  }
  async callApi(prompt) {
    return { output: prompt.trim().toUpperCase() };
  }
};
```

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - '{{input}}'
  - '  {{input}}  '
# highlight-start
providers:
  - file://chainProvider.cjs
# highlight-end
tests:
  - vars:
      input: hello
      expected: HELLO
    assert:
      - type: equals
        value: '{{expected}}'
  - vars:
      input: world
      expected: WORLD
    assert:
      - type: equals
        value: '{{expected}}'
```

Two prompts and two cases invoke the fixture four times. Replace the fixture with a reviewed chain implementation when you are ready to test its real dependencies. Keep subprocess errors stage-specific; raw stderr can contain prompts, credentials, or intermediate results and may be retained in evaluation output.

## Retrieval-augmented generation (RAG)

For a retrieval stage, check document identity and authorization separately from answer support. See [RAG evaluations](/docs/guides/evaluate-rag) for context, recall, relevance, and faithfulness checks.

## Other tips

The [`_conversation` variable](/docs/configuration/chat#using-the-conversation-variable) can provide accumulated conversation history for compatible sequential tests. It is not a general mechanism for sharing arbitrary state across unrelated prompts or providers; use an explicit fixture or workflow state when that boundary matters.
