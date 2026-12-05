---
sidebar_label: Custom Scripts
description: Configure executables and scripts as LLM providers to test chains, Python frameworks, and unsupported APIs with promptfoo's testing framework
---

# Custom Scripts

Use `exec:` to run an executable directly. Enclose arguments in single or double quotes to preserve spaces. Adjacent segments form one argument, so `--name="John Smith"` passes `--name=John Smith`. Empty quotes pass an empty argument. Backslashes are literal.

Promptfoo skips caching for joined segments, attached option values, and provider environment overrides.

:::tip
**Python users**: there is a dedicated [`python` provider](/docs/providers/python) that you may find easier to use.

**Javascript users**: see how to implement [`ApiProvider`](/docs/providers/custom-api).
:::

:::note Structured provider responses

An `exec:` provider treats standard output as the response `output`, even when the script prints JSON. It cannot populate top-level fields such as `guardrails`. Use the [Python](/docs/providers/python#implementing-guardrails), [Ruby](/docs/providers/ruby#implementing-guardrails), [JavaScript](/docs/providers/custom-api#guardrail-responses), or [HTTP](/docs/providers/http#guardrails-support) provider when an assertion needs a normalized guardrail response.

:::

Promptfoo appends three arguments after any you specify.

1. **prompt** - The rendered prompt string
2. **options** - JSON string with provider configuration
3. **context** - JSON string with test case variables, metadata, and evaluation info (see [Python provider context](/docs/providers/python#the-context-parameter) for the full structure)

Here is an example of how to use a script provider:

```yaml
providers:
  - 'exec: python chain.py'
```

Or in the CLI:

```
promptfoo eval -p prompt1.txt prompt2.txt -o results.csv  -v vars.csv -r 'exec: python chain.py'
```

In the above example, `chain.py` is a Python script that takes a prompt as an argument, executes an LLM chain, and outputs the result.

For a more in-depth example of a script provider, see the [LLM Chain](/docs/configuration/testing-llm-chains#using-a-script-provider) example.
