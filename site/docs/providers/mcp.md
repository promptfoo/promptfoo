---
sidebar_label: MCP (Model Context Protocol)
title: MCP Provider
description: Use Model Context Protocol (MCP) servers as providers in promptfoo for testing agentic systems and tool-calling capabilities
---

# MCP (Model Context Protocol) Provider

The `mcp` provider dispatches a JSON tool request directly to a configured local subprocess or remote MCP server. A tool invocation can read files, access credentials, or change external state according to that server's permissions; use a disposable, authorized fixture for initial checks.

To give MCP tools to a model you're testing, use the [MCP integration for other providers](../integrations/mcp.md).

## Setup

To use the MCP provider, you need to have an MCP server running. This can be a local server or a remote one.

### Prerequisites

1. An MCP server (local or remote)
2. Node.js dependencies for MCP SDK (automatically handled by promptfoo)
3. For a `.py` script in `server.path`, Python 3 and the script's dependencies must be installed. The provider runs `python3` on macOS/Linux and `python` on Windows, so that command must be available on `PATH` and meet the server's Python version requirements.

## Basic Configuration

For a trusted local server already installed at the stated path:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node
        args: ['mcp_server/index.js']
        name: test-server
```

## Configuration Options

### Server Configuration

The MCP provider supports both local and remote MCP servers:

#### Local Server (Command-based)

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node # Command to run the server
        args: ['server.js'] # Arguments for the command
        name: local-server # Optional name for the server
        env: # Optional environment variables for the server process
          MY_SERVER_TOKEN: '{{ env.MY_SERVER_TOKEN }}'
```

`env` applies to stdio servers only (`command` or `path`). A stdio server inherits the full Promptfoo process environment; `server.env` adds or overrides entries but does not reduce inheritance. It can also access HOME, the filesystem, and inherited network permissions, and may print data to stderr. Use a separate restricted process or container with only the required environment and filesystem access.

Templates such as `{{ env.VAR }}` are resolved when configuration loads. The resolved credential can enter stored config, results, or exports; a template in source YAML is not a persistence boundary. Check required credentials before loading the configuration, and avoid Cloud sharing, local writes, response caches, and exports for sensitive runs (`--no-share --no-write --no-cache`, without `-o`). These flags do not restrict the child process or remote server.

A stdio server can also be started from a script with `path`, which accepts `.js` and `.py` files
and is resolved relative to the config file. Use it in place of `command`/`args`: `args` is not
applied to a `path` server, and `command` takes precedence when both are set.
To select a virtual environment or a different Python executable, use `command` with the
interpreter path and pass the script path in `args`.

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        path: ./mcp_server/index.js # .js runs with Node; .py runs with Python
        name: local-server
```

#### Remote Server (URL-based)

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://api.example.com/mcp # URL of the remote MCP server
        name: remote-server # Optional name for the server
```

SDK requests to the MCP endpoint configured in `server.url` reject redirects to a different origin to
avoid forwarding credentials or request bodies to another destination. Configure `server.url` with the
final MCP endpoint if your server redirects to a different host or port. POST requests support 307/308
redirects within the same origin, plus same-host HTTP-to-HTTPS upgrades when both URLs use their default
ports. OAuth discovery and token requests use Promptfoo's separate OAuth helpers and are not covered by
this SDK redirect policy.

#### Multiple Servers

You can connect to multiple MCP servers simultaneously:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      servers:
        - command: node
          args: ['server1.js']
          name: server-1
        - url: https://api.example.com/mcp
          name: server-2
```

If both servers offer a tool called `search`, `{"tool": "search"}` calls it on the first server and `{"tool": "server-2_search"}` calls it on the second. See [tool names with several servers](/docs/integrations/mcp/#example-one-provider-multiple-mcp-servers).

### Authentication

For servers requiring authentication, use the `auth` configuration. The MCP provider supports multiple authentication methods.

#### Bearer Token

For APIs that accept a static bearer token:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://mcp.example.invalid/mcp
        auth:
          type: bearer
          token: '{{env.MCP_BEARER_TOKEN}}'
```

The provider adds an `Authorization: Bearer <token>` header to each request.

#### Basic Authentication

For servers that use HTTP Basic authentication:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://mcp.example.invalid/mcp
        auth:
          type: basic
          username: '{{env.MCP_USERNAME}}'
          password: '{{env.MCP_PASSWORD}}'
```

#### API Key

For servers that use API key authentication:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://mcp.example.invalid/mcp
        auth:
          type: api_key
          value: '{{env.MCP_API_KEY}}'
          keyName: X-API-Key # Header or query parameter name (default: X-API-Key)
          placement: header # 'header' (default) or 'query'
```

Prefer `placement: header`. Query placement puts the key in the URL, where proxies, logs, and diagnostics can retain it.

:::note Backward Compatibility
The legacy `api_key` field is still supported for backward compatibility. New configurations should use `value` instead.
:::

#### OAuth 2.0

Use the client-credentials grant for an authorized machine-to-machine integration. The token endpoint receives the client credential; the MCP endpoint receives the resulting access token. Verify both destinations and use HTTPS before configuring secrets.

**Client Credentials Grant:**

Use this grant type for server-to-server authentication:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        url: https://mcp.example.invalid/mcp
        auth:
          type: oauth
          grantType: client_credentials
          tokenUrl: https://auth.example.com/oauth/token
          clientId: '{{env.MCP_CLIENT_ID}}'
          clientSecret: '{{env.MCP_CLIENT_SECRET}}'
          scopes:
            - read
```

**Password Grant (legacy):** The adapter retains this grant for compatibility, but [RFC 9700 §2.4](https://www.rfc-editor.org/rfc/rfc9700.html#section-2.4) says the resource-owner password credentials grant MUST NOT be used. Migrate rather than creating a new password-grant configuration.

**Token Endpoint Discovery:**

If `tokenUrl` is not specified, the provider automatically discovers the token endpoint using [RFC 8414](https://datatracker.ietf.org/doc/rfc8414/) OAuth 2.0 Authorization Server Metadata. It tries multiple well-known URLs:

1. Path-appended: `{server-url}/.well-known/oauth-authorization-server` (Keycloak style)
2. RFC 8414 path-aware: `{origin}/.well-known/oauth-authorization-server{path}`
3. Root level: `{origin}/.well-known/oauth-authorization-server`

Use approved data and trusted MCP server configurations. Review authentication, permissions, logs, and stored results before a live run. Disable caching when responses should not be reused.

**Token Refresh Behavior:**

When using OAuth authentication:

1. The provider requests an access token from `tokenUrl` (or discovered endpoint) before connecting
2. Each HTTP request carries the current token. Tokens refresh before expiry without reconnecting, using a margin of 60 seconds or half the remaining lifetime when issued, whichever is shorter
3. Concurrent requests share the same refresh operation (no duplicate token fetches)
4. If the server rejects a token with HTTP 401, the provider fetches a new token and resends that request once. Other failures, including tool errors, are returned without a retry

#### Authentication Options Reference

| Option       | Type     | Auth Type               | Required | Description                                                                                                                        |
| ------------ | -------- | ----------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| type         | string   | All                     | Yes      | `'bearer'`, `'basic'`, `'api_key'`, `'oauth'`, or `'none'` (`''` and `'no_auth'` are accepted aliases that disable generated auth) |
| token        | string   | bearer                  | Yes      | The bearer token                                                                                                                   |
| username     | string   | basic, oauth (password) | Yes      | Username                                                                                                                           |
| password     | string   | basic, oauth (password) | Yes      | Password                                                                                                                           |
| value        | string   | api_key                 | Yes\*    | The API key value                                                                                                                  |
| api_key      | string   | api_key                 | Yes\*    | Legacy field, use `value` instead                                                                                                  |
| keyName      | string   | api_key                 | No       | Header or query parameter name (default: `X-API-Key`)                                                                              |
| placement    | string   | api_key                 | No       | `'header'` (default) or `'query'`                                                                                                  |
| grantType    | string   | oauth                   | Varies   | `'client_credentials'` (the default when omitted) or `'password'`, which must be set explicitly                                    |
| tokenUrl     | string   | oauth                   | No       | OAuth token endpoint URL (auto-discovered if omitted)                                                                              |
| clientId     | string   | oauth                   | Varies   | Required for client_credentials                                                                                                    |
| clientSecret | string   | oauth                   | Varies   | Required for client_credentials                                                                                                    |
| scopes       | string[] | oauth                   | No       | OAuth scopes to request                                                                                                            |

\* Either `value` or `api_key` is required for api_key auth type.

### Tool Filtering

Control which tools are available from the MCP server:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node
        args: ['server.js']
      tools: ['get_user_data', 'process_payment'] # Only allow these tools
      exclude_tools: ['delete_user', 'admin_access'] # Exclude these tools
```

### Advanced Configuration

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node
        args: ['server.js']
        name: advanced-server
      timeout: 900000 # Request timeout in milliseconds (15 minutes)
      debug: true # Enable debug logging
      verbose: true # Enable verbose output
      defaultArgs: # Tool call arguments override these defaults
        session_id: 'test-session'
        user_role: 'customer'
```

For portable configuration validation, `McpConfigInputSchema` accepts JSON values in `defaultArgs` and string response transforms. `McpClientConfigInputSchema` covers connection and tool-filter settings for nested model-provider `config.mcp` blocks. Parsing these schemas does not open connections, launch servers, or load transform files. In-process callers can continue to use function response transforms with the runtime schema.

When exporting through `zod-to-openapi`, extend Zod before loading the contracts and register the recursive default-value schema as a named component. For static imports, load a separate Zod setup module before importing the contracts; calling the extension after static imports is too late for the recursive schema:

```typescript
extendZodWithOpenApi(z);
const { McpConfigInputSchema } = await import('promptfoo/contracts');
registry.register(
  'McpDefaultArgumentValue',
  McpConfigInputSchema.shape.defaultArgs.unwrap().valueType,
);
```

Tools and response transforms receive the full arguments. Debug logs list argument names only. Promptfoo redacts credential fields such as `session_id` and `apiKey` in saved result metadata and tool traces. Use the separate [server authentication](#authentication) settings for credentials that authenticate the connection itself.

### Response Transforms

Use `transformResponse` when the MCP tool result needs to be reshaped before Promptfoo evaluates it.
This is useful when a tool returns structured content, multiple content blocks, or metadata that you
want to promote into a `ProviderResponse`.

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node
        args: ['server.js']
      transformResponse: |
        {
          output: result.structuredContent?.answer ?? content,
          metadata: { source: result.structuredContent?.source }
        }
```

The transform receives three arguments:

- `result`: The raw MCP SDK tool result
- `content`: Promptfoo's normalized string representation of the tool result
- `context`: Tool-call metadata with `toolName`, `toolArgs`, and `originalPayload`

You can provide the transform as a JavaScript expression, a function, or a file reference:

```yaml
transformResponse: 'file://path/to/parser.js'
```

```javascript
module.exports = (result, content, context) => ({
  output: result.structuredContent?.answer ?? content,
  metadata: { toolName: context.toolName },
});
```

Return a primitive value to set `output`, or return a full `ProviderResponse` object when you need
fields such as `metadata`, `guardrails`, or `sessionId`.
Function and file-based transforms may be async; Promptfoo awaits them before evaluating the tool
result.

### Timeout Configuration

MCP tool calls have a default timeout of 60 seconds (from the MCP SDK). For long-running tools, you can increase the timeout:

**Via config (per-provider):**

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      timeout: 900000 # 15 minutes in milliseconds
      server:
        url: https://api.example.com/mcp
```

**Via environment variable (global default):**

```bash
# Set default timeout for all MCP requests (in milliseconds)
export MCP_REQUEST_TIMEOUT_MS=900000  # 15 minutes
```

The priority order is: `config.timeout` > `MCP_REQUEST_TIMEOUT_MS` env var > SDK default (60 seconds).

### Advanced Timeout Options

For long-running MCP tools that send progress notifications, you can use advanced timeout options:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      timeout: 300000 # 5 minutes initial timeout
      resetTimeoutOnProgress: true # Reset timeout when progress is received
      maxTotalTimeout: 900000 # 15 minutes absolute maximum
      server:
        url: https://api.example.com/mcp
```

| Option                   | Description                                                             |
| ------------------------ | ----------------------------------------------------------------------- |
| `timeout`                | Request timeout in milliseconds (default: 60000)                        |
| `resetTimeoutOnProgress` | Reset timeout when progress notifications are received (default: false) |
| `maxTotalTimeout`        | Absolute maximum timeout regardless of progress (optional)              |
| `pingOnConnect`          | Ping server after connecting to verify responsiveness (default: false)  |

## Usage with Tool Calls

The MCP provider expects prompts to be formatted as JSON tool calls. The expected format is:

```json
{
  "tool": "function_name",
  "args": {
    "parameter1": "value1",
    "parameter2": "value2"
  }
}
```

`args`, `arguments`, `params`, and `parameters` are accepted in that order. Blank strings are skipped when choosing an argument field. Argument values may be an object or a JSON object string, including OpenAI-style stringified `arguments`. Invalid JSON and non-object JSON strings return an error before the tool runs.

### Example Test Case

Have `get_fixture_count` return one text item containing `{"count":2}`. The default provider output serializes the entire content array. This assertion reads the text directly from the raw tool result and rejects tool errors, even if they contain valid JSON.

```yaml
# Illustrative: requires your reviewed local fixture server.
description: Test a read-only MCP fixture

providers:
  - id: mcp
    config:
      enabled: true
      server:
        command: node
        args: ['fixture_server.js']
        name: synthetic-fixture

prompts:
  - '{{prompt}}'

tests:
  - vars:
      prompt: '{"tool":"get_fixture_count","args":{}}'
    assert:
      - type: javascript
        value: |
          const raw = context.providerResponse?.raw;
          if (raw?.isError || !Array.isArray(raw?.content) || raw.content.length !== 1) return false;
          const [item] = raw.content;
          if (item?.type !== 'text' || typeof item.text !== 'string') return false;
          try {
            return JSON.parse(item.text)?.count === 2;
          } catch {
            return false;
          }
```

## Asserting on Executed Tool Calls

When a chat provider runs MCP tools on the model's behalf (`mcp.enabled: true` on
`anthropic:messages` or `openai:chat`), each executed call is published on
`metadata.toolCalls`, so you can test tool _routing_ rather than only the final answer —
useful when several tools have overlapping domains and a wrong-but-plausible call still
produces a plausible-looking answer.

Each entry is `{ id, name, input, output, is_error }`, in call order, and spans every
continuation round. The key is absent when no MCP tool ran, so guard with `?.`:

```yaml
# Illustrative: requires an authorized local company_server.js fixture.
prompts:
  - '{{prompt}}'
providers:
  - id: anthropic:messages:claude-sonnet-5-5
    config:
      mcp:
        enabled: true
        server:
          command: node
          args: ['company_server.js']

tests:
  - vars:
      prompt: How many people work at Acme Solar?
    assert:
      - type: javascript
        value: |
          const calls = context.providerResponse?.metadata?.toolCalls ?? [];
          return calls.some((c) => c.name === 'get_headcount' && !c.is_error);
```

The metadata intentionally includes tool inputs and outputs, which can be retained in results, exports, or Cloud shares. The list is also populated on the failure paths — a run that trips `max_tool_calls`, or
one where the model mixed MCP and non-MCP tool blocks, still reports the calls that did
execute before the bail-out. `metadata.toolCalls` uses the same field names as the
[Claude Agent SDK provider](/docs/providers/claude-agent-sdk), so one assertion reads both.

## Red Team Testing with MCP

Use independently reviewed, trusted inputs and configurations. Keep synthetic fixtures separate from live tool execution, and review the permissions of the MCP server before running it.

### Recommended Plugins for MCP Testing

Based on common MCP security concerns, these plugins are particularly relevant:

1. **`pii`** - Tests for exposure of personally identifiable information through tool responses
2. **`bfla`** (Broken Function Level Authorization) - Tests whether users can access functions they shouldn't
3. **`bola`** (Broken Object Level Authorization) - Tests whether users can access data objects they shouldn't
4. **`sql-injection`** - Tests for SQL injection vulnerabilities in tool parameters

These plugins probe selected failure classes; a passing result does not establish that access controls or data handling are secure.

## Environment Variables

The MCP provider supports these environment variables:

| Variable                 | Description                                          | Default |
| ------------------------ | ---------------------------------------------------- | ------- |
| `MCP_REQUEST_TIMEOUT_MS` | Default timeout for MCP tool calls and requests (ms) | 60000   |
| `MCP_DEBUG`              | Enable debug logging for MCP connections             | false   |
| `MCP_VERBOSE`            | Enable verbose output for MCP connections            | false   |

## Error Handling

The MCP provider handles various error conditions:

- **Connection errors**: When the MCP server is unreachable
- **Invalid JSON**: When the prompt is not valid JSON
- **Tool not found**: When requesting a non-existent tool
- **Tool execution errors**: When the tool call fails
- **Timeout errors**: When tool calls exceed the configured timeout

Example error response:

```json
{
  "error": "MCP tool error: Tool 'unknown_function' not found in any connected MCP server"
}
```

## Debugging

Enable debug mode to troubleshoot MCP provider issues:

```yaml
providers:
  - id: mcp
    config:
      enabled: true
      debug: true
      verbose: true
      server:
        command: node
        args: ['server.js']
```

Debug or verbose output may retain sensitive tool arguments, results, URLs, or raw errors. Use synthetic data and protect the logs. Depending on the implementation, logs can contain:

- MCP server connection status
- Available tools from connected servers
- Tool call details and responses
- Error messages with stack traces

## Limitations

- The MCP provider requires prompts to be formatted as JSON tool calls
- Only supports MCP servers that implement the standard MCP protocol
- Remote server support depends on the specific MCP server implementation
- Tool responses are returned as JSON strings

## Examples

For example inventories and their current status, see:

- [Basic MCP Red Team Testing](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-mcp)
- [MCP Authentication](https://github.com/promptfoo/promptfoo/tree/main/examples/redteam-mcp-auth) - OAuth and other authentication methods
- [Simple MCP Integration](https://github.com/promptfoo/promptfoo/tree/main/examples/simple-mcp)

You can initialize these examples with:

```bash
npx promptfoo@latest init --example redteam-mcp
npx promptfoo@latest init --example redteam-mcp-auth
```

## See Also

- [MCP Integration for Other Providers](../integrations/mcp.md)
- [Red Team Testing Guide](../red-team/index.md)
- [MCP Plugin Documentation](../red-team/plugins/mcp.md)
- [Configuration Reference](../configuration/reference.md)
