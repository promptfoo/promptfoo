---
sidebar_label: Helicone
description: Fetch a Helicone-managed prompt for a Promptfoo eval. Review the server-side compilation request, which includes all test variables, before adding a target.
---

# Helicone integration

The `helicone://` prompt integration sends **all test variables** to Helicone's [Compile Prompt API](https://docs.helicone.ai/rest/prompt/post-v1prompt-compile) with `HELICONE_API_KEY`. Helicone returns the compiled prompt, which Promptfoo then sends to the configured target. Do not put credentials, private records, or unrelated variables in a test that uses this integration.

Set `HELICONE_API_KEY` through your approved secret mechanism. Review the prompt and version in your Helicone account, then replace `REVIEWED_PROMPT_ID` with the prompt's user-defined ID and `5.2` with its major and minor version. The managed prompt must include `topic` for the control to pass. This example still contacts Helicone, but uses Echo as the target and supplies only a synthetic value.

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - 'helicone://REVIEWED_PROMPT_ID:5.2'
providers:
  - echo
tests:
  - vars:
      topic: SYNTHETIC_TOPIC
    assert:
      - type: contains
        value: SYNTHETIC_TOPIC
```

Run with `promptfoo eval --no-share` to disable automatic Cloud sharing. That does not block the Helicone request, target calls, or local result/cache retention.
