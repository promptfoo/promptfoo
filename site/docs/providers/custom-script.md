---
sidebar_label: Custom Scripts
description: 'Run a trusted local executable as a Promptfoo provider, pass its prompt and JSON context as arguments, and use stdout as the target response for grading.'
---

# Custom Scripts

An `exec:` provider launches a trusted executable locally with the permissions and environment of the Promptfoo process. It passes the rendered prompt and configuration as command-line arguments, which may be visible to other local processes. It does not run in a sandbox.

:::warning

Custom scripts are trusted local code. Review the executable, its inputs, permissions, logs, and stored results before running it. Disable caching when results should not be reused.

:::

Create a local fixture:

```python title="echo_provider.py"
import sys

print(sys.argv[1])
```

```yaml title="promptfooconfig.yaml"
prompts:
  - hello
providers:
  - 'exec:python3 echo_provider.py'
tests:
  - assert:
      - type: equals
        value: hello
```

From the directory containing both files, run:

```bash
npx promptfoo@latest eval --no-cache --no-share
```

The executable receives three arguments after its configured command arguments:

1. The rendered prompt.
2. JSON-encoded provider options.
3. JSON-encoded evaluation context, including test variables and metadata.

`exec:` uses the executable's stdout as `output`, even if stdout contains JSON. It cannot populate structured response fields such as `guardrails` or measured usage. Use a [Python](/docs/providers/python), [Ruby](/docs/providers/ruby), [JavaScript](/docs/providers/custom-api), or [HTTP](/docs/providers/http) provider when the assertion needs a structured `ProviderResponse`.
