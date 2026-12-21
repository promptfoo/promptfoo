# Custom code providers

Use `CustomCodeProviderOptionsInputSchema` from `promptfoo/contracts` to validate
a serializable provider object, or use `CustomCodeProviderOptionsInputJsonSchema`
for Draft-07 consumers. Each family also exports its own config and provider
options schemas, JSON Schema documents, and input types.

| Export prefix | Example IDs                                  | Promptfoo settings                                            |
| ------------- | -------------------------------------------- | ------------------------------------------------------------- |
| JavaScript    | `./agent.ts`, `file://agent.mjs`             | JavaScript and TypeScript modules, including CommonJS and ESM |
| Python        | `python:agent.py`, `file://agent.py:ask`     | `pythonExecutable`, `workers`, `timeout` (ms)                 |
| Golang        | `golang:agent.go`, `file://agent.go:CallApi` | `goExecutable`                                                |
| Ruby          | `ruby:agent.rb`, `file://agent.rb:ask`       | `rubyExecutable`                                              |
| Exec          | `exec: bash ./ask.sh`                        | Command and arguments go in the ID                            |

Python and Ruby can select a function or class method. Use the explicit language
prefix if a method name could change how the CLI reads a `file://` ID. For
example, use `python:agent.py:Agent.go` or `python:agent.py:Agent.json`: the
`file://` versions select Go or a provider config file instead. The contracts
reject those literal conflicts, but cannot predict a templated name such as
`python:agent.py:{{ env.FUNCTION }}`.

Go always calls the exported `CallApi` function: omit the suffix or use
`:CallApi` or `:call_api`.

For example, `PythonProviderOptionsInputSchema` checks both the ID and the
options below. Use `PythonConfigInputSchema` for the contents of `config` alone.

```yaml
id: file://agent.py:ask
label: Support assistant
config:
  workers: file://workers.json
  timeout: '{{ env.TIMEOUT_MS }}'
  linkedTargetId: 'promptfoo://provider/{{ env.TARGET_ID }}'
  settings: file://settings.json
  deployment: '{{ env.DEPLOYMENT }}'
```

Python `workers` and `timeout` accept positive integers, file references, or
environment expressions. Supply values that resolve to positive integers.
For example, `workers.json` can contain the number `2`.

The outer options use the shared provider fields. Inside `config`, scripts can
define arbitrary JSON settings alongside Promptfoo options such as `basePath`
and the optional Cloud target reference `linkedTargetId`.
Use an explicit file extension so the family is identifiable before rendering.
These opt-in contracts do not change CLI loading or validate in-memory functions.

Validation does not open files, resolve templates, import modules, or run commands.
A valid configuration can still execute arbitrary code when loaded by a runner.
Only execute trusted configurations; do not use schema validation as authorization.
