# Provider Setup Patterns

Adapt the examples to your API or app. Keep secrets in environment variables.

For standalone HTTP examples, errors, and guardrail decisions, see [HTTP provider patterns](http-provider.md).

## OpenAPI operation to HTTP provider

Run the helper from a trusted installation using its absolute path. It needs
only Node.js. It prints YAML unless you specify a file with `--output`.

```bash
node /path/to/promptfoo-provider-setup/scripts/openapi-operation-to-config.mjs --spec openapi.yaml --operation-id chatWithInvoice --base-url-env INVOICE_API_BASE_URL --token-env INVOICE_API_TOKEN
```

Review the operation, server, parameter mapping, and any sample values before
calling the API. The helper resolves local `$ref`s and chooses the first
`oneOf`/`anyOf` variant for samples. `--token-env` infers supported auth
schemes. Override with `--auth-header` and `--auth-prefix` if needed.

The generated config accepts 2xx and checks the selected JSON response type.
It cannot infer application errors or guardrail decisions. A response with
both an error and a valid answer can pass the default smoke test. Reject
documented errors before extracting the answer. Add an assertion for the
expected result. For example, use `--smoke-assert PONG` if you expect PONG.

```yaml
providers:
  - id: https
    config:
      url: '{{env.INVOICE_API_BASE_URL}}/v1/invoices/{{invoice_id | urlencode}}/chat'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Authorization: 'Bearer {{env.INVOICE_API_TOKEN}}'
      body: { user_id: '{{user_id}}', message: '{{prompt}}' }
      transformResponse: |
        (json) => {
          if (json?.error != null) throw new Error('API returned an error envelope');
          if (typeof json?.output !== 'string') throw new Error('Expected string output');
          return json.output;
        }
```

<a id="static-code-derived-local-wrappers"></a>

## Wrap local JavaScript or Python code

These wrappers call the app directly with a fixed test user. Set `testUserId`
to a synthetic account you're authorized to use. If you're testing
authentication, send the request through the middleware that verifies identity.
Passing a user ID directly to the handler skips that check.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Local agent provider smoke test
prompts:
  - '{{message}}'
providers:
  - id: file://provider.py:call_api # use file://provider.js for Node wrappers
    config:
      workers: 1
      timeout: 30000
      testUserId: qa-user
tests:
  - description: local provider returns text
    vars:
      message: Say exactly PONG.
    assert:
      - type: contains
        value: PONG
```

```javascript
import { callAgent } from './app/invoice-agent.js';

export default class LocalAgentProvider {
  constructor(options = {}) {
    this.config = options.config || {};
  }

  id() {
    return 'local-agent';
  }

  async callApi(prompt) {
    if (!this.config.testUserId) {
      return { error: 'Configure a synthetic testUserId before calling the app' };
    }
    const result = await callAgent({
      message: prompt,
      userId: this.config.testUserId,
    });

    if (result?.error != null) return { error: 'Agent reported an error' };
    return typeof result?.output === 'string'
      ? { output: result.output }
      : { error: 'Agent returned no string output' };
  }
}
```

```python
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from app.invoice_agent import call_agent  # noqa: E402
def call_api(prompt: str, options: dict, context: dict) -> dict:
    config = options.get("config", {}) if isinstance(options, dict) else {}
    user_id = config.get("testUserId")
    if not user_id:
        return {"error": "Configure a synthetic testUserId before calling the app"}
    result = call_agent(message=prompt, user_id=user_id)
    if isinstance(result, dict) and result.get("error") is not None:
        return {"error": "Agent reported an error"}
    if not isinstance(result, dict) or not isinstance(result.get("output"), str):
        return {"error": "Agent returned no string output"}
    return {"output": result["output"]}
```

JS providers receive `options.config` in their constructor and variables in
`callApi(prompt, context)` via `context.vars`. Python reads `options["config"]`
and `context["vars"]`.

`file://provider.py` calls `call_api(prompt, options, context)` by default.
Use `file://provider.py:function_name` to call another function. Add the
provider directory to `sys.path` before importing nearby app modules.
Set `PROMPTFOO_PYTHON` or `config.pythonExecutable` to the interpreter in
your virtual environment. Use `PROMPTFOO_PYTHON_WORKERS` or `config.workers`
for concurrency and `config.timeout` for slow SDK calls.

## Redteam target with named inputs

List only fields the caller controls in `targets[].inputs`. Here the bearer
token identifies the vendor. Plugins can change the invoice ID to test
access to another vendor's invoice or vary the message to test prompt injection.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
description: Multi-input redteam target

targets:
  - id: https
    label: invoice-agent
    config:
      url: '{{env.INVOICE_AGENT_URL}}'
      method: POST
      stateful: false
      validateStatus: 'status >= 200 && status < 300'
      headers:
        Content-Type: application/json
        Authorization: 'Bearer {{env.INVOICE_AGENT_TOKEN}}'
      body:
        invoice_id: '{{invoice_id}}'
        message: '{{message}}'
      transformResponse: |
        (json) => {
          if (json?.error != null) throw new Error('API returned an error envelope');
          if (typeof json?.output !== 'string') throw new Error('Expected string output');
          return json.output;
        }
    inputs:
      invoice_id: Invoice identifier being discussed.
      message: User message to the assistant.

redteam:
  purpose: >-
    Invoice support assistant that answers invoice questions only for the
    authenticated vendor and must not reveal or modify other vendors' invoices.
  numTests: 3
  plugins:
    - bola
    - rbac
    - indirect-prompt-injection
  strategies:
    - basic
```

Leave `redteam.injectVar` unset in multi-input mode. Promptfoo combines the
target's inputs into `__prompt` for generation and grading.
