---
title: Using MCP (Model Context Protocol) in Promptfoo
description: Supply approved MCP tools to Promptfoo model providers. Review inherited stdio credentials, remote server destinations, hosted tool approvals, and server state.
sidebar_label: Model Context Protocol (MCP)
sidebar_position: 20
---

# Using MCP (Model Context Protocol) in Promptfoo

Add `config.mcp` to a supported model provider to supply tools from an MCP server. Review the server code, tool descriptions, destinations, and permissions first. A stdio server is a child process that inherits the full Promptfoo process environment; `server.env` adds or overrides values but does not remove inherited secrets. Run with a restricted process environment and only the credentials the approved server needs. Remote servers receive the tool calls and any configured authentication headers.

:::note MCP SDK dependency

Promptfoo's general MCP integration uses the optional `@modelcontextprotocol/sdk` runtime package. Standard npm installs include optional dependencies, but installs that omit them need:

```bash
npm install --save-exact @modelcontextprotocol/sdk@VERSION
```

Replace `VERSION` with a reviewed compatible version and commit the lockfile. Install and pin any server package separately.

:::

## Basic Configuration

For OpenAI, use an explicit `openai:chat:<model>` provider with `config.mcp` so Promptfoo connects to the MCP server. GPT-6 Sol and Luna require `reasoning_effort: none` for these Chat Completions tool calls. Responses providers use OpenAI's [hosted MCP tools](#openai-responses-api-mcp-integration) instead.

Nested `config.mcp` settings configure the connection, timeouts, and tool filters. `defaultArgs`, `transformResponse`, and `responseParser` belong to the [standalone MCP provider](../providers/mcp.md); they do not apply to tools supplied to a model through `config.mcp`.

Set `OPENAI_API_KEY` for the OpenAI examples below.

After installing a reviewed, pinned `@modelcontextprotocol/server-memory` package locally, add the `mcp` block to your provider's `config` in your `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
description: Testing MCP memory server integration with Google AI Studio
providers:
  - id: google:gemini-3.5-flash-lite
    config:
      mcp:
        enabled: true
        server:
          command: npx
          args: ['--no-install', 'mcp-server-memory']
          name: memory
```

For Google Gemini (AI Studio and Vertex), MCP integration adds the server’s tool definitions to model requests but does not invoke those tools automatically. Execute returned calls in your application or implement local `functionToolCallbacks`.

### MCP Config Options

- `enabled`: Set to `true` to enable MCP for this provider.
- `timeout`: (Optional) Request timeout in milliseconds for MCP tool calls. Defaults to 60000 (60 seconds). Set higher for long-running tools.
- `resetTimeoutOnProgress`: (Optional) Reset timeout when progress notifications are received. Useful for long-running operations. Default: false.
- `maxTotalTimeout`: (Optional) Absolute maximum timeout in milliseconds regardless of progress notifications.
- `pingOnConnect`: (Optional) Ping the server after connecting to verify it's responsive. Default: false.
- `tools`: (Optional) Names of the only tools to offer the model.
- `exclude_tools`: (Optional) Names of tools to leave out.
- `server`: (Optional) Configuration for launching or connecting to an MCP server.
  - `command`: The command to launch the MCP server (e.g., `npx`).
  - `args`: Arguments to pass to the command. Use `--no-install` with a locally pinned executable instead of downloading and running a package during an eval.
  - `name`: (Optional) A name for the server instance.
  - `url`: URL for connecting to a remote MCP server.
  - `headers`: (Optional) Custom HTTP headers to send when connecting to a remote MCP server (only applies to `url`-based connections).
  - `auth`: Authentication for URL-based connections. Supported types include `bearer`, `basic`, `api_key`, and `oauth`. Prefer header placement for API keys; query parameters can be retained in URLs and logs. Do not assume an auth block restricts the environment of a stdio child process.
- You can also connect to a remote MCP server by specifying a `url` instead of `command`/`args`.

Verify the identity of the server before connecting. A URL or a `localhost` label does not establish trust, and the model may request tools with side effects. Require independent approval for actions that write data, spend money, or publish content.

#### Example: Connecting to a Remote MCP Server

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        server:
          url: '{{ env.MCP_SERVER_URL }}'
```

#### Example: Using Custom Headers with a Remote MCP Server

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        server:
          url: '{{ env.MCP_SERVER_URL }}'
          headers:
            Authorization: 'Bearer {{ env.MCP_SERVER_TOKEN }}'
```

Set `MCP_SERVER_URL` to a verified HTTPS endpoint and use a token scoped to that server. Do not forward another provider's credential or place a real token in the config file.

#### Example: Persistent Cross-Session Memory (Claude-Mem)

For persistent cross-session recall using progressive disclosure (`search`, `timeline`, `get_observations`), add [Claude-Mem](https://github.com/thedotmack/claude-mem) to a provider's `config.mcp` in your `promptfooconfig.yaml` (local SQLite/FTS5 MCP reads over stdio require no API key):

```yaml
providers:
  - id: anthropic:claude-sonnet-5
    config:
      mcp:
        enabled: true
        server:
          command: npx
          args: ['-y', 'claude-mem@17.18.1', 'mcp']
          name: claude-mem
```

## Connecting a Single Provider to Multiple MCP Servers

Use `servers` to connect one provider to several approved MCP servers. Review the combined tool set; connecting several servers does not establish isolation between their data or permissions.

### Example: One Provider, Multiple MCP Servers

```yaml title="promptfooconfig.yaml"
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        servers:
          - command: npx
            args: ['--no-install', 'mcp-server-memory']
            name: server_a
          - url: '{{ env.MCP_SERVER_B_URL }}'
            name: server_b
            headers:
              X-API-Key: '{{ env.MCP_SERVER_B_TOKEN }}'
```

- Use the `servers:` array (not just `server:`) to specify multiple MCP servers.
- Each entry can be a local launch or a remote URL (if supported).
- If several servers offer a tool with the same name, the first server in the list keeps it and the others are prefixed with their server's `name`: `search` on `server_b` becomes `server_b_search`. A server without a `name` counts by position, as in `server2_search`.
- Each remote server can have its own headers.

The Claude Messages API and Bedrock Converse accept only letters, digits, `_`, and `-` in a tool name, up to 128 characters for Messages and 64 for Converse. A name they would refuse is changed for them: `admin.tools.list` becomes `admin_tools_list`.

In every changed name, other characters become `_`. If the result is over 64 characters or already in use, it is shortened where needed and ends in a short code. Set `verbose: true` in the MCP settings to print the names the model sees.

Use the changed name in `tool_choice`, in assertions, and in `functionToolCallbacks` for Gemini. In `tools` and `exclude_tools`, the original name matches the tool on every server and the changed name matches only that one: `exclude_tools: [server_b_search]` leaves `search` available.

## Using Multiple MCP Servers

You can configure multiple MCP servers by assigning different MCP server configurations to different providers in your `promptfooconfig.yaml`. Each provider can have its own `mcp.server` block, allowing you to run separate memory/tool servers for different models or use cases.

```yaml title="promptfooconfig.yaml"
description: Using multiple MCP servers
providers:
  - id: google:gemini-3.5-flash-lite
    config:
      mcp:
        enabled: true
        server:
          command: npx
          args: ['--no-install', 'mcp-server-memory']
          name: gemini-memory

  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        server:
          url: '{{ env.OPENAI_MCP_SERVER_URL }}'
          name: openai-memory
          headers:
            X-API-Key: '{{ env.OPENAI_MCP_SERVER_TOKEN }}'

  - id: anthropic:claude-sonnet-5
    config:
      mcp:
        enabled: true
        server:
          url: '{{ env.ANTHROPIC_MCP_SERVER_URL }}'
          name: anthropic-memory
          headers:
            Authorization: 'Bearer {{ env.ANTHROPIC_MCP_SERVER_TOKEN }}'
```

In this example:

- The Gemini provider launches a local MCP server using `npx`.
- The OpenAI and Anthropic providers connect to different remote MCP servers running on different ports.
- Each provider has a separate connection configuration; verify server-side storage, permissions, and state isolation separately.
- Custom headers are specified for the remote servers to handle authentication or other requirements.

## Supported Providers

MCP is supported by most major providers in Promptfoo, including:

- Google Gemini (AI Studio, Vertex)
- OpenAI Chat Completions (and compatible providers like Groq, Together, etc.)
- Anthropic

## OpenAI Responses API MCP Integration

OpenAI Responses can connect to a remote MCP server through OpenAI's hosted tool integration. This sends the server configuration, including configured authorization headers, to OpenAI. Review that disclosure, the server, tool filters, and approval settings before use. Do not set approval to `never` for tools with real side effects.

For detailed information about using MCP with OpenAI's Responses API, see the [OpenAI Provider MCP documentation](../providers/openai.md#mcp-model-context-protocol-support).

## Tool Schema Compatibility

Promptfoo automatically handles JSON Schema compatibility between MCP servers and LLM providers by removing provider-incompatible metadata fields (like `$schema`) while preserving supported features. Tools with no input parameters work without modification.

## Timeout Configuration

MCP tool calls have a default timeout of 60 seconds. For long-running tools, increase the timeout:

```yaml
providers:
  - id: openai:chat:gpt-6-luna
    config:
      reasoning_effort: none
      mcp:
        enabled: true
        timeout: 900000 # 15 minutes in milliseconds
        server:
          url: https://mcp.example.invalid/mcp
```

You can also set a global default via environment variable:

```bash
export MCP_REQUEST_TIMEOUT_MS=900000  # 15 minutes
```

Priority: `config.timeout` > `MCP_REQUEST_TIMEOUT_MS` env var > SDK default (60s).

## Troubleshooting

- Ensure your MCP server is running and accessible.
- Check your provider logs for MCP connection errors.
- Verify that your custom headers are correctly formatted if you're having authentication issues.
- If tool calls timeout, increase the `timeout` config option or set `MCP_REQUEST_TIMEOUT_MS`.

## See Also

- [Configuration Reference](../configuration/reference.md)
- [Provider Configuration](../providers/index.md)
