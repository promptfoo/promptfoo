---
sidebar_label: Custom Scripts
description: Run executables and scripts as Promptfoo providers to test LLM chains, Python frameworks, and unsupported APIs, and learn how arguments and output are handled
---

# Custom Scripts

Use the `exec:` provider to run an executable with arguments. Promptfoo launches it directly, so shell syntax such as pipes, redirection, and variable expansion is passed as literal arguments. If you need shell syntax, put it in a script and invoke the script, for example `exec:bash chain.sh`.

While Script Providers are particularly useful for evaluating chains, they can generally be used to test your prompts if they are implemented in Python or some other language.

:::tip
**Python users**: there is a dedicated [`python` provider](/docs/providers/python) that you may find easier to use.

**Javascript users**: see how to implement [`ApiProvider`](/docs/providers/custom-api).
:::

To use a script provider, you need to create an executable that takes a prompt as its first argument and returns the result of the API call. The script should be able to be invoked from the command line.

:::warning Local scripts
Keep script providers in a trusted local configuration. Cloud targets and cloud configurations loaded by UUID cannot select local command, Python, Go, Ruby, or JavaScript providers. Use `exec:` through the CLI, the Node.js library, or MCP over standard input and output. The web UI, local HTTP API, and MCP over HTTP block `exec:`, including provider tests and reruns. Other configuration features can still run code with the permissions of the Promptfoo process.
:::

:::note Structured provider responses

An `exec:` provider treats standard output as the response `output`, even when the script prints JSON. It cannot populate top-level fields such as `guardrails`. Use the [Python](/docs/providers/python#implementing-guardrails), [Ruby](/docs/providers/ruby#implementing-guardrails), [JavaScript](/docs/providers/custom-api#guardrail-responses), or [HTTP](/docs/providers/http#guardrails-support) provider when an assertion needs a normalized guardrail response.

:::

Your script receives three arguments:

1. **prompt** - The rendered prompt string
2. **options** - JSON string with provider configuration
3. **context** - JSON string with test case variables, metadata, and evaluation info (see [Python provider context](/docs/providers/python#the-context-parameter) for the full structure)

Ordinary evaluations pass context, so `exec:` runs the script on each call. Options and context can contain credentials, even in custom fields. With caching enabled, only calls with empty options, empty context, and a hashable script or file argument can reuse a response. Keep credentials out of the command and prompt.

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
