---
sidebar_label: Custom Scripts
description: 'Run a trusted local executable as a Promptfoo provider, pass its prompt and JSON context as arguments, and use stdout as the target response for grading.'
---

# Custom Scripts

Use the `exec:` provider to run an executable with arguments. Promptfoo launches it directly, so shell syntax such as pipes, redirection, and variable expansion is passed as literal arguments. If you need shell syntax, put it in a script and invoke the script, for example `exec:bash chain.sh`.

Enclose arguments in single or double quotes to preserve spaces. Adjacent segments form one argument, so `--name="John Smith"` passes `--name=John Smith`. Empty quotes pass an empty argument. Backslashes are literal.

Promptfoo skips caching for joined segments, attached option values, and provider environment overrides.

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
