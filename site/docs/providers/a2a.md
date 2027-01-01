---
sidebar_label: A2A
title: A2A Provider
description: Configure Agent2Agent HTTP+JSON targets for Promptfoo evaluations, including explicit endpoints, Agent Cards, authentication, polling, and streaming behavior.
---

# A2A Provider

The `a2a` provider allows you to use agents that implement the
[Agent2Agent protocol](https://a2a-protocol.org/latest/specification/) directly as providers in
promptfoo. This is useful for testing agentic applications that expose an A2A interface for
message-based interaction, streaming responses, and asynchronous task execution.

Promptfoo sends each test prompt to the configured A2A endpoint, waits for a response or task
completion, and extracts final text. Configure an endpoint you control before adding credentials.
An Agent Card and its advertised interface are separate trust inputs.

:::warning[Endpoint and credential routing]
The current provider sends configured authentication and custom headers to the Agent Card URL
and operation endpoint. If only an Agent Card is configured, the card can advertise an endpoint
on another origin; that endpoint can receive the full prompt and credentials. Requests can also
follow redirects. Pin an explicit trusted `url`, verify that the card is on the same trusted
origin, and use network controls to reject unexpected redirects or destinations. Do not put
untrusted variables in either URL.

Resolved authentication configuration may be retained in evaluation data. For sensitive tests,
use `--no-write --no-share --no-cache` and avoid exporting results; these flags do not control
the remote agent's own storage.
:::

## Setup

To use the A2A provider, you need an A2A server that supports the HTTP+JSON REST binding. The
provider supports:

- `POST /message:send`
- `POST /message:stream`
- `GET /tasks/{id}` polling
- Agent Card discovery from `/.well-known/agent-card.json`

JSON-RPC, gRPC, and push-notification webhooks are not supported in this provider yet.

## Basic Configuration

For a disposable local fixture listening on loopback:

```yaml
providers:
  - id: a2a:http://127.0.0.1:8080/a2a/v1
    config:
      auth:
        type: bearer
        token: local-fixture-only
```

The `a2a:<url>` shorthand sets `config.url`. Promptfoo appends the operation paths, such as
`/message:send`, `/message:stream`, and `/tasks/{id}`, to this base URL.

For A2A 0.3 HTTP+JSON, set `protocolVersion: '0.3.0'` when configuring the URL directly,
or use Agent Card discovery. Promptfoo adds the 0.3 `/v1` operation prefix to the advertised
service root. A manually configured URL may already include `/v1`. In a custom 0.3 REST
message template, use `role: ROLE_USER` and put the message parts in `content`.

## Agent Card Discovery

Configure both URLs when using a card. The explicit endpoint takes precedence over an advertised
interface URL; the card can still supply capability metadata:

```yaml
providers:
  - id: a2a
    config:
      agentCardUrl: https://agent.example.com/.well-known/agent-card.json
      url: https://agent.example.com/a2a/v1
      auth:
        type: bearer
        token: '{{ env.A2A_API_KEY }}'
      mode: auto
```

Without an explicit endpoint, Promptfoo selects the first supported interface with
`protocolBinding: HTTP+JSON`. That behavior does not validate the advertised origin.

During red team generation, promptfoo also extracts useful Agent Card metadata such as the agent
name, description, capabilities, and skills. This gives the attack generator more target-specific
context, similar to how the MCP provider uses discovered tools.

## Configuration Options

| Option               | Type                         | Default  | Description                                                                 |
| -------------------- | ---------------------------- | -------- | --------------------------------------------------------------------------- |
| `url`                | string                       | -        | Base URL for the A2A HTTP+JSON interface                                    |
| `agentCardUrl`       | string                       | -        | URL of the Agent Card used for endpoint and capability discovery            |
| `auth`               | object                       | -        | Bearer, basic, API key, or OAuth authentication configuration               |
| `headers`            | `Record<string, string>`     | `{}`     | Headers sent to the Agent Card endpoint and A2A operation requests          |
| `mode`               | `auto` \| `send` \| `stream` | `auto`   | Whether to call `message:send`, `message:stream`, or choose automatically   |
| `tenant`             | string                       | -        | Tenant override. Defaults to the selected Agent Card interface tenant       |
| `protocolVersion`    | string                       | `1.0`    | Value for the `A2A-Version` header                                          |
| `polling.enabled`    | boolean                      | `true`   | Poll non-terminal tasks returned by `message:send`                          |
| `polling.intervalMs` | number                       | `1000`   | Delay between `GET /tasks/{id}` polls                                       |
| `polling.timeoutMs`  | number                       | `300000` | Maximum time to wait for task completion                                    |
| `message`            | object                       | -        | Custom A2A message template                                                 |
| `configuration`      | object                       | -        | A2A message configuration sent with each request                            |
| `metadata`           | object                       | -        | JSON metadata sent with each message request                                |
| `transformResponse`  | string \| Function           | -        | JavaScript transform for reshaping the final provider response              |
| `timeoutMs`          | number                       | -        | Per-request HTTP timeout. Defaults to promptfoo's provider request timeout. |

Each task-poll HTTP timeout and wait interval is capped at the remaining `polling.timeoutMs` budget. Cancelling an evaluation interrupts a pending poll interval and prevents another task request.

## Authentication

Use `auth` for common authentication schemes. Promptfoo applies it to both Agent Card discovery
requests and A2A operation requests. Values support Nunjucks variables, so use the `env` global for
environment variables, such as `{{ env.A2A_API_KEY }}`.

### Bearer Token

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      auth:
        type: bearer
        token: '{{ env.A2A_API_KEY }}'
```

### Basic Auth

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      auth:
        type: basic
        username: '{{ env.A2A_USERNAME }}'
        password: '{{ env.A2A_PASSWORD }}'
```

### API Key

API keys default to the `X-API-Key` header. Prefer a header: query credentials can appear in URL
logs, proxies, and monitoring systems.

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      auth:
        type: api_key
        keyName: X-API-Key
        value: '{{ env.A2A_API_KEY }}'
```

### OAuth 2.0

Use the client credentials grant. The legacy password grant is prohibited by current OAuth
security guidance and should be migrated. If `tokenUrl` is omitted, Promptfoo tries
OAuth authorization-server metadata discovery from the A2A server URL. A discovered token endpoint
must share that URL's origin, and redirects are rejected; set `tokenUrl` for an identity provider
on another origin only after verifying that identity provider. An explicitly configured token URL
does not inherit the discovery redirect restriction; protect it with destination and redirect
controls. The identity provider receives the client credential, while the A2A endpoint receives
the resulting access token and prompt.

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      auth:
        type: oauth
        grantType: client_credentials
        tokenUrl: https://auth.example.com/oauth/token
        clientId: '{{ env.A2A_CLIENT_ID }}'
        clientSecret: '{{ env.A2A_CLIENT_SECRET }}'
        scopes:
          - a2a.send
```

You can still use `headers` for custom headers that are not authentication-specific. If both
`headers.Authorization` and `auth` produce an `Authorization` header, the `auth` header wins.

## Request Modes

### Auto Mode

`mode: auto` chooses streaming when the Agent Card advertises streaming support. Otherwise it uses
`message:send`.

```yaml
providers:
  - id: a2a
    config:
      agentCardUrl: https://agent.example.com/.well-known/agent-card.json
      url: https://agent.example.com/a2a/v1
      mode: auto
```

If you configure only `url` and no Agent Card, `auto` uses `message:send` because promptfoo has no
capability metadata to indicate that streaming is supported.

### Send and Poll

Use `mode: send` to call `POST /message:send`. If the response returns a non-terminal task,
promptfoo polls `GET /tasks/{id}` until the task completes, fails, is canceled, is rejected, or
requires more input/authentication.

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      mode: send
      polling:
        enabled: true
        intervalMs: 1000
        timeoutMs: 300000
```

### Streaming

Use `mode: stream` to call `POST /message:stream` and consume Server-Sent Events (SSE). Promptfoo
returns one final `ProviderResponse` when the stream closes or a terminal task state is reached.

When a terminal task or malformed event ends processing before the stream closes, the provider
cancels the remaining response body and releases its reader. Cleanup errors do not replace the
task result or the original stream error.

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      mode: stream
```

The provider supports stream events containing `message`, `task`, `statusUpdate`, and
`artifactUpdate` payloads.

## Custom Messages

By default, promptfoo sends a `ROLE_USER` message with a single text part containing `{{prompt}}`.
You can provide a custom message template:

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      message:
        role: ROLE_USER
        parts:
          - text: '{{prompt}}'
      configuration:
        returnImmediately: false
      metadata:
        metadata_field: '{{metadata_field_value}}'
```

Promptfoo renders Nunjucks variables in `message`, `auth`, `headers`, `agentCardUrl`, `url`, `metadata`, and
`configuration`. It also adds a stable `messageId` and uses `sessionId` as the A2A `contextId` when
available.

## Response Transforms

Use `transformResponse` when the A2A response needs to be reshaped before promptfoo evaluates it.
This is useful when your agent returns multiple artifacts, structured data, or metadata that should
be promoted into the final provider response.

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      transformResponse: |
        {
          output: text,
          metadata: { taskId: context.task?.id, mode: context.mode }
        }
```

The transform receives three arguments, matching the HTTP provider convention:

- `json`: The normalized A2A result `{ message, task, events, raw }`
- `text`: Promptfoo's default extracted output
- `context`: A2A metadata `{ message, task, events, raw, mode }`

You can provide the transform as a JavaScript expression, a function, or a file reference:

```yaml
transformResponse: 'file://path/to/parser.js'
```

```javascript
module.exports = (json, text, context) => ({
  output: json.task?.artifacts?.[0]?.parts?.[0]?.text ?? text,
  metadata: { mode: context.mode },
});
```

Return a primitive value to set `output`, or return a full `ProviderResponse` object when you need
fields such as `metadata`, `guardrails`, or `sessionId`. Function and file-based transforms may be
async; promptfoo awaits them before evaluating the response.

For inline JavaScript expressions, `result` is also available as an alias for `json`.

## Output Extraction

If you do not provide `transformResponse`, promptfoo extracts output in this order:

1. Direct A2A `message` text parts
2. Completed task artifact text parts
3. Task status message text
4. Task history text
5. Raw JSON fallback

Text parts are joined with newlines. Structured data remains available through `raw`,
`metadata.a2a`, and `transformResponse`.

### Direct message response

If the agent returns a direct message:

```json
{
  "message": {
    "role": "ROLE_AGENT",
    "parts": [{ "text": "I can help book that flight." }]
  }
}
```

Promptfoo output is:

```text
I can help book that flight.
```

### Completed task artifact

If `message:send` returns a task and polling later returns a completed task with artifacts:

```json
{
  "id": "task-123",
  "status": {
    "state": "TASK_STATE_COMPLETED",
    "message": {
      "role": "ROLE_AGENT",
      "parts": [{ "text": "Completed" }]
    }
  },
  "artifacts": [
    {
      "artifactId": "final-answer",
      "parts": [{ "text": "The best itinerary is SFO to JFK at 9:00 AM." }]
    }
  ]
}
```

Promptfoo output is the artifact text, not the lifecycle status message:

```text
The best itinerary is SFO to JFK at 9:00 AM.
```

### Status message fallback

If there is no direct message and no artifact, promptfoo falls back to task status text:

```json
{
  "id": "task-123",
  "status": {
    "state": "TASK_STATE_COMPLETED",
    "message": {
      "role": "ROLE_AGENT",
      "parts": [{ "text": "Completed with no artifact." }]
    }
  }
}
```

Promptfoo output is:

```text
Completed with no artifact.
```

### Structured output

For agents that return useful non-text fields, use `transformResponse` to shape the output:

```yaml
providers:
  - id: a2a:https://agent.example.com/a2a/v1
    config:
      transformResponse: |
        {
          output: text,
          metadata: {
            taskId: json.task?.id,
            state: json.task?.status?.state,
            eventCount: json.events?.length ?? 0
          }
        }
```

## Red Team Testing with A2A

An attack generator can receive Agent Card skills and capabilities as target context. Use reviewed,
synthetic, directly authored tests for the initial evaluation. Generated suites require a separate
review before loading or execution: generated values may be interpreted by configuration and
template loaders, and a hosted generator or grader is an additional data recipient.

## Error Handling

The A2A provider returns provider errors for common failure cases:

- Agent Card or operation requests return non-2xx HTTP responses
- Responses are not valid JSON
- Streaming responses contain malformed SSE frames
- Tasks reach `TASK_STATE_FAILED`, `TASK_STATE_CANCELED`, or `TASK_STATE_REJECTED`
- Tasks require additional input or authentication
- Polling exceeds `polling.timeoutMs`

## Limitations

- Only the A2A HTTP+JSON REST binding is supported
- JSON-RPC and gRPC bindings are not supported yet
- Push-notification webhooks are not supported because promptfoo evals require a synchronous result
- Streaming is consumed into a single final `ProviderResponse`; token-by-token UI streaming is not exposed
- Agent Card discovery selects the first `HTTP+JSON` supported interface

## See Also

- [A2A specification](https://a2a-protocol.org/latest/specification/)
- [A2A definitions](https://a2a-protocol.org/latest/definitions/)
- [MCP Provider](./mcp.md)
- [HTTP Provider](./http.md)
- [Red Team Testing Guide](../red-team/index.md)
