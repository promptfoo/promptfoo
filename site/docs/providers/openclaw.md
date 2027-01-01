---
title: OpenClaw
sidebar_label: OpenClaw
sidebar_position: 42
description: 'Connect Promptfoo to an OpenClaw gateway, choose chat or agent routes, and understand automatic credential discovery, session state, tools, and eval results.'
---

# OpenClaw

Promptfoo sends prompts to an OpenClaw gateway, which may call a configured model backend or execute tools on its host. The gateway and upstream backend are separate recipients.

:::warning[Gateway override and recovered credentials]
Gateway URL and authentication are resolved independently. A configured `gateway_url` or `OPENCLAW_GATEWAY_URL` can receive a token or password automatically recovered from your environment or `~/.openclaw/openclaw.json`. Do not change the destination while a real recovered credential is available unless you have verified that it belongs to that exact gateway. Keep a local gateway on loopback, restrict its enabled endpoints and tools, and use a dedicated disposable account or profile. WebSocket device tokens can also be saved locally. Use `--no-share` for evaluations that should not be uploaded; this does not remove local results, gateway history, or backend retention.
:::

## Prerequisites

1. Install OpenClaw:

```sh
npm install -g openclaw@latest
```

2. Run the onboarding wizard:

```sh
openclaw onboard
```

3. Enable only the HTTP endpoint you need in `~/.openclaw/openclaw.json`. For the default Chat provider:

```json
{
  "gateway": {
    "http": {
      "endpoints": {
        "chatCompletions": {
          "enabled": true
        }
      }
    }
  }
}
```

4. Start the gateway:

```sh
openclaw gateway
```

Or restart if already running:

```sh
openclaw gateway restart
```

## Provider Types

OpenClaw exposes five provider types, each targeting a different gateway API surface:

| Provider    | Format                         | API                    | Use Case                                             |
| ----------- | ------------------------------ | ---------------------- | ---------------------------------------------------- |
| Chat        | `openclaw`                     | `/v1/chat/completions` | Standard chat completions (default)                  |
| Responses   | `openclaw:responses`           | `/v1/responses`        | OpenResponses-compatible API with item-based inputs  |
| Embeddings  | `openclaw:embedding`           | `/v1/embeddings`       | OpenAI-compatible embeddings through an agent target |
| Agent       | `openclaw:agent`               | WebSocket RPC          | Full agent streaming via native WS protocol          |
| Tool Invoke | `openclaw:tools:sessions_list` | `/tools/invoke`        | Direct tool invocation for stable built-in tools     |

### Chat (default)

Uses the OpenAI-compatible chat completions endpoint. This is the default when no keyword is specified.
Requires `gateway.http.endpoints.chatCompletions.enabled=true`.

- `openclaw` - Uses the gateway's default HTTP route (see compatibility below)
- `openclaw:main` - Explicitly targets the main agent
- `openclaw:<agent-id>` - Targets a specific agent by ID

Promptfoo sends OpenClaw's model ids to the gateway while keeping the
`openclaw:<agent-id>` promptfoo syntax:

- bare `openclaw` sends `openclaw` without an agent header
- `openclaw:main` uses `openclaw/main`
- `openclaw:<agent-id>` uses `openclaw/<agent-id>`

Current gateways resolve bare `openclaw` to the configured default agent. Older HTTP gateways such
as v2026.3.8 fall back to `main`; use an explicit agent selector to target another agent on those versions.

Only an omitted agent selector leaves routing to the gateway. For example, `openclaw:default` explicitly
targets an agent whose ID is `default`; the same rule applies to Responses, Embeddings, and WS Agent
provider forms.

:::note[Compatibility]
Plain `openclaw` avoids selecting a literal agent named `default` on older HTTP gateways. The HTTP
fallback described above does not change WS agent selection.

Older Promptfoo versions routed bare OpenClaw provider forms to `main` and reported provider IDs
ending in `:main`. Use an explicit `:main` suffix to retain that routing. Bare forms now appear with
bare provider IDs in results, so update any filters or reporting keyed to the old IDs.
:::

### Responses

Uses the OpenResponses-compatible `/v1/responses` endpoint. This endpoint is also disabled by
default and requires enabling in gateway config:

```json
{
  "gateway": {
    "http": {
      "endpoints": {
        "responses": { "enabled": true }
      }
    }
  }
}
```

- `openclaw:responses` - Gateway's default HTTP route via Responses API (same compatibility as Chat)
- `openclaw:responses:main` - Explicit agent ID
- `openclaw:responses:<agent-id>` - Custom agent

### Embeddings

Uses the OpenAI-compatible `/v1/embeddings` endpoint. The `model` field selects the OpenClaw agent
target, and `config.backend_model` can override the backend embedding model with the
`x-openclaw-model` header.

- `openclaw:embedding` - Default agent via Embeddings API
- `openclaw:embedding:<agent-id>` - Custom agent by ID
- `openclaw:embeddings:<agent-id>` - Plural alias (same behavior)

### WebSocket Agent

Uses the native OpenClaw WebSocket RPC protocol for full agent streaming. Connects directly to the gateway's WS port without requiring HTTP endpoint enablement.
Promptfoo includes a stable device identity, signs the gateway `connect.challenge` nonce, persists
issued `hello-ok.auth.deviceToken` values, and retries once with a cached device token when the
gateway reports an `AUTH_TOKEN_MISMATCH`.

- `openclaw:agent` - Configured default agent via WS
- `openclaw:agent:main` - Explicit agent ID
- `openclaw:agent:<agent-id>` - Custom agent

### Tool Invoke

Invokes a specific tool directly via `POST /tools/invoke`. Useful for testing stable built-in tools
in isolation. The prompt is parsed as JSON for tool arguments.

`timeoutMs` covers the whole request, including the response body. Cancelling a request stops the local wait. The gateway may still complete a tool operation it has already accepted.

:::note
If the tool isn't allowlisted by OpenClaw policy, the gateway returns a 404 error. Start with a
stable built-in tool such as `sessions_list` or `session_status`. Tools like `bash` may be renamed,
aliased, or blocked by policy depending on your OpenClaw setup.
:::

:::tip
`POST /tools/invoke` also has an upstream HTTP deny list by default. Expect 404s for tools such as
`sessions_spawn`, `sessions_send`, `cron`, `gateway`, and `whatsapp_login` unless your OpenClaw
policy explicitly changes that behavior.
:::

- `openclaw:tools:sessions_list` - Invoke the sessions_list tool
- `openclaw:tools:session_status` - Invoke the session_status tool

## Configuration

### Auto-Detection

The provider automatically detects the gateway URL and bearer auth secret from the active
OpenClaw config (`OPENCLAW_CONFIG_PATH` when set, otherwise `~/.openclaw/openclaw.json`). This
includes:

- local bind/port resolution
- `OPENCLAW_GATEWAY_PORT` as a local port override
- `gateway.tls.enabled` for `https://` / `wss://`
- `gateway.mode=remote` via `gateway.remote.url`

```yaml
providers:
  - openclaw
```

### Explicit Configuration

Override auto-detection with explicit config:

```yaml
providers:
  - id: openclaw:main
    config:
      gateway_url: http://127.0.0.1:18789
      # Authentication is resolved separately from the gateway URL.
      # Optional backend model override, sent as x-openclaw-model:
      backend_model: openai/gpt-5.6-terra
```

### Environment Variables

Set configuration via environment variables:

```sh
export OPENCLAW_CONFIG_PATH=~/.openclaw/openclaw.json  # optional
export OPENCLAW_GATEWAY_URL=http://127.0.0.1:18789
# Or override only the local auto-detected port:
# export OPENCLAW_GATEWAY_PORT=18789
export OPENCLAW_GATEWAY_TOKEN=your-token-here
# Or, if your gateway uses password auth:
# export OPENCLAW_GATEWAY_PASSWORD=your-password-here
```

```yaml
providers:
  - openclaw
```

## Config Options

| Config Property      | Environment Variable      | Description                                                                              |
| -------------------- | ------------------------- | ---------------------------------------------------------------------------------------- |
| gateway_url          | OPENCLAW_GATEWAY_URL      | Gateway URL (default: auto-detected)                                                     |
| -                    | OPENCLAW_GATEWAY_PORT     | Local gateway port override used when `gateway_url` is unset                             |
| auth_token           | OPENCLAW_GATEWAY_TOKEN    | Gateway bearer secret for token auth mode                                                |
| auth_password        | OPENCLAW_GATEWAY_PASSWORD | Gateway bearer secret for password auth mode                                             |
| backend_model        | -                         | Backend model override sent as `x-openclaw-model`                                        |
| model_override       | -                         | Alias for `backend_model`                                                                |
| message_channel      | -                         | Channel context sent as `x-openclaw-message-channel` and WS `channel`                    |
| account_id           | -                         | Account context sent as `x-openclaw-account-id` and WS `accountId`                       |
| scopes               | -                         | WS operator scopes and optional HTTP `x-openclaw-scopes` context                         |
| session_key          | -                         | Session identifier for continuity; otherwise WS uses an isolated per-call session        |
| thinking_level       | -                         | WS Agent reasoning level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `adaptive` |
| extra_system_prompt  | -                         | WS Agent-only extra system prompt injected as `extraSystemPrompt`                        |
| device_identity_path | -                         | WS Agent device keypair path (default: promptfoo config directory)                       |
| device_auth_path     | -                         | WS Agent issued-device-token cache path (default: promptfoo config directory)            |
| device_token         | -                         | Explicit WS device token for paired-device auth                                          |
| device_family        | -                         | Optional device metadata included in the signed WS device payload                        |
| disable_device_auth  | -                         | WS Agent break-glass option to omit device identity                                      |
| ws_headers           | -                         | Additional headers for WebSocket connects                                                |
| headers              | -                         | Additional HTTP headers, also used by WS unless overridden by `ws_headers`               |
| action               | -                         | Tool Invoke-only sub-action forwarded as `body.action`                                   |
| dry_run              | -                         | Tool Invoke-only dry-run hint forwarded as `body.dryRun`                                 |
| timeoutMs            | -                         | Client timeout in milliseconds for WS Agent waits and Tool Invoke HTTP requests          |

## Examples

### Basic Usage

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'What is the capital of {{country}}?'

providers:
  - openclaw

tests:
  - vars:
      country: France
    assert:
      - type: contains
        value: Paris
```

### With Custom Thinking Level (WS Agent)

`thinking_level` is only supported by the WebSocket Agent provider. Valid values are `off`,
`minimal`, `low`, `medium`, `high`, `xhigh`, and `adaptive`, though model support still depends on
the upstream provider/model combination.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Analyze the pros and cons of {{topic}}'

providers:
  - id: openclaw:agent:main
    config:
      thinking_level: adaptive
      timeoutMs: 60000

tests:
  - vars:
      topic: renewable energy
```

### Using Responses API

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Summarize: {{text}}'

providers:
  - openclaw:responses

tests:
  - vars:
      text: The quick brown fox jumps over the lazy dog.
```

### Using Embeddings

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - 'Promptfoo routes this through OpenClaw.'

providers:
  - echo

tests:
  - assert:
      - type: similar
        value: 'Promptfoo routes this through OpenClaw.'
        threshold: 0.9
        provider:
          id: openclaw:embedding:main
          config:
            backend_model: openai/text-embedding-3-small
```

### Backend Model Override

Use `backend_model` when you want the selected OpenClaw agent to run a specific provider/model for
this eval without changing the agent's normal default model.

```yaml
providers:
  - id: openclaw
    config:
      backend_model: openai/gpt-5.6-terra
```

For billing, OpenClaw's visible `model` remains the agent target (`openclaw/<agent-id>`). Promptfoo
can estimate OpenAI token spend only when `backend_model` or `model_override` names the actual
OpenAI backend model, such as `openai/gpt-5.6-terra` or `gpt-5.6-terra`. Use a current OpenClaw
installation and run `openclaw models list --provider openai` to verify that the selected tier is
present in its catalog. Current OpenClaw HTTP responses omit cache-write usage, so GPT-5.6 cost
estimates include the available token counts only. Promptfoo leaves `cost` unset when the backend
model is selected only inside OpenClaw's own agent config.

### WebSocket Agent

Promptfoo uses an isolated session key per call unless you set `session_key` explicitly.
Unscoped session keys are scoped to an explicitly selected agent. For WS, `global` is scoped
to explicit non-main agents so older gateways select that agent; bare and explicit-main
providers keep `global` unscoped. HTTP endpoints preserve the `global` and `unknown` sentinels.
For WS, `unknown` requires an explicit agent and becomes `agent:<agent-id>:unknown`.
With bare `openclaw:agent`, use another key or omit `session_key` instead of using `unknown`.

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{{task}}'

providers:
  - id: openclaw:agent:main
    config:
      # Omit session_key for an isolated per-call WS session.
      timeoutMs: 60000

tests:
  - vars:
      task: What files are in the current directory?
```

### Tool Invoke

Direct tool calls can expose gateway state or perform host actions. Use only a deliberately authorized read-only fixture tool; `sessions_list` can disclose session inventory. The example below is illustrative and should not be run against a personal gateway without review.

```yaml
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{}'

providers:
  - openclaw:tools:sessions_list

tests:
  - assert:
      - type: contains
        value: sessions
```

If a tool exposes sub-actions, add `config.action`:

```yaml title="promptfooconfig.yaml"
# yaml-language-server: $schema=https://promptfoo.dev/config-schema.json
prompts:
  - '{}'

providers:
  - id: openclaw:tools:sessions_list
    config:
      action: json
```

## Troubleshooting

- `404` from `openclaw:main` or `openclaw:responses:*`: the HTTP endpoints are disabled by
  default. Enable `gateway.http.endpoints.chatCompletions.enabled=true` and, for Responses,
  `gateway.http.endpoints.responses.enabled=true`.
- `404` from `openclaw:tools:*`: the tool may be blocked by `gateway.tools`, the default HTTP deny
  list, or your selected `tools.profile`. Start with `sessions_list` or `session_status`.
- WS agent auth failures on password-mode gateways: use `auth_password` or
  `OPENCLAW_GATEWAY_PASSWORD`, not `auth_token`.
- WS `DEVICE_AUTH_*` errors usually mean an old or incompatible device identity/signature. Remove
  only the promptfoo OpenClaw device identity/cache files you configured, then pair again.
- If you use unusual proxying or a nonstandard gateway URL, set `gateway_url` explicitly instead of
  relying on auto-detection.

## See Also

For a complete example, see [examples/provider-openclaw](https://github.com/promptfoo/promptfoo/tree/main/examples/provider-openclaw).
