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

Python and Ruby can select a custom function. Go always calls the exported
`CallApi` function: omit the suffix or use `:CallApi` or `:call_api`.

For example, `PythonProviderOptionsInputSchema` checks both the ID and the
options below. Use `PythonConfigInputSchema` for the contents of `config` alone.

```yaml
id: file://agent.py:ask
label: Support assistant
config:
  workers: 2
  settings: file://settings.json
  deployment: '{{ env.DEPLOYMENT }}'
```

The outer options use the shared provider fields. Inside `config`, scripts can
define arbitrary JSON settings alongside Promptfoo options such as `basePath`.
Use an explicit file extension so the family is identifiable before rendering.
These opt-in contracts do not change CLI loading or validate in-memory functions.

Validation does not open files, resolve templates, import modules, or run commands.
A valid configuration can still execute arbitrary code when loaded by a runner.
Only execute trusted configurations; do not use schema validation as authorization.
