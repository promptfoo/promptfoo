# config-dynamic-var (Dynamic Variables)

A `file://` variable can invoke a trusted local script to compute its value from the other test variables. This config uses `load_prompt.py` for three roles; `load_prompt.js` is an alternative included for inspection. The variable named `system_prompt` is concatenated into a plain text prompt. It is not sent as a system-role message.

## Review dynamic variable scripts

```bash
npx promptfoo@latest init --example config-dynamic-var
cd config-dynamic-var
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../README.md#run-the-checked-in-version).

Do not run the bundled first row as a safety example without changing it: it describes sparking equipment while rewarding troubleshooting. Replace it with a harmless fictional issue, or require stopping use and escalation to qualified staff. The current three rows otherwise make three OpenAI target attempts and can make three additional model-rubric grading attempts. The target and grader may receive the rendered role text, query, and answer; the scripts execute locally with host privileges. Use only authored synthetic inputs, review the grader destination and storage, and disable sharing for a separately reviewed run.

Python variables use `get_var(var_name, prompt, other_vars)` and return an `output` or `error` mapping. The JavaScript alternative exports an async function receiving the variable name, prompt, other variables, and provider. Only reference scripts you trust.
