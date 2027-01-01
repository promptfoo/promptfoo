---
title: Promptfoo MCP Server
description: Connect a trusted MCP client to Promptfoo over stdio. Review tool access, credentials, generated-suite execution, report sharing, and the unsafe HTTP default.
sidebar_label: MCP Server
sidebar_position: 21
---

# Promptfoo MCP Server

The Promptfoo MCP server lets a client list evaluations, run providers, generate tests, and share results. Only connect a client you trust with the project's files, credentials, and remote service access.

:::warning Transport and tool access

Always specify `--transport stdio`. The default HTTP transport listens without an explicit host binding and has no application authentication. A `localhost` log message does not restrict access to loopback. Do not expose it on a workstation, shared runner, or network until the listener is isolated and access controls are independently established. MCP tools can execute trusted configuration, contact providers, read results, and publish an evaluation through `share_evaluation` when sharing is enabled. Deny `redteam_run` and sharing tools in the client, and review permissions and approvals before use.

:::

:::info Prerequisites

- Node.js installed on your system
- A promptfoo project with some evaluations (for testing the connection)
- Cursor IDE, Claude Desktop, or another MCP-compatible AI tool
- The optional `@modelcontextprotocol/sdk` runtime package when your promptfoo install omits optional dependencies

:::

Install a reviewed, pinned Promptfoo version in your project and use its lockfile. If optional dependencies were omitted, install a compatible pinned `@modelcontextprotocol/sdk` alongside it. The commands below use the local executable and refuse to fetch a new package.

## Quick Start

### 1. Start the Server

```bash
PROMPTFOO_DISABLE_SHARING=true npx --no-install promptfoo mcp --transport stdio
```

### 2. Configure Your AI Tool

**Cursor**: Create `.cursor/mcp.json` in your project root

```json title=".cursor/mcp.json"
{
  "mcpServers": {
    "promptfoo": {
      "command": "npx",
      "args": ["--no-install", "promptfoo", "mcp", "--transport", "stdio"],
      "env": { "PROMPTFOO_DISABLE_SHARING": "true" },
      "description": "Promptfoo MCP server for LLM evaluation and testing"
    }
  }
}
```

Set the client's working directory to the reviewed project so `npx --no-install` resolves the intended lockfile and executable. The repository's contributor configuration runs source code and requires development dependencies.

**Claude Desktop**: Add to config file

Config file locations:

- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`
- **Linux:** `~/.config/Claude/claude_desktop_config.json`

```json title="claude_desktop_config.json"
{
  "mcpServers": {
    "promptfoo": {
      "command": "npx",
      "args": ["--no-install", "promptfoo", "mcp", "--transport", "stdio"],
      "env": { "PROMPTFOO_DISABLE_SHARING": "true" },
      "description": "Promptfoo MCP server for LLM evaluation and testing"
    }
  }
}
```

**Restart your AI tool** after adding the configuration.

### 3. Test the Connection

After restarting your AI tool, you should see promptfoo tools available. Try asking:

> "List my recent evaluations using the promptfoo tools"

## Available Tools

### Core Evaluation Tools

- **`list_evaluations`** - Browse your evaluation runs with optional dataset filtering
- **`get_evaluation_details`** - Retrieve results, metrics, and test cases for an evaluation
- **`run_evaluation`** - Execute evaluations with custom parameters, test case filtering, and concurrency control
- **`share_evaluation`** - Generate publicly shareable URLs for evaluation results

### Generation Tools

- **`generate_dataset`** - Ask a configured model to generate test data
- **`generate_test_cases`** - Generate test cases with assertions for existing prompts
- **`compare_providers`** - Compare multiple AI providers side-by-side for performance and quality

### Redteam Security Tools

- **`redteam_run`** - Run red team tests against an AI application. Restrict this tool to trusted inputs and reviewed configurations.
- **`redteam_generate`** - Generate adversarial test cases for redteam security testing with configurable plugins and strategies

### Configuration & Testing

- **`validate_promptfoo_config`** - Load and validate a trusted configuration; loading may execute referenced code
- **`test_provider`** - Test AI provider connectivity, credentials, and response quality
- **`run_assertion`** - Test individual assertion rules against outputs for debugging

## Example Workflows

### 1. Basic Evaluation Workflow

Ask your AI assistant:

> "Use my reviewed configuration to run the first five test cases. Ask before contacting a provider or sharing results."

The AI will use these tools in sequence:

1. `validate_promptfoo_config` - Check your configuration
2. `list_evaluations` - Show recent runs
3. `run_evaluation` - Execute with test case filtering, such as `{"start": 0, "end": 5}` for the first five zero-based test indices

### 2. Provider Comparison

> "Compare my configured providers on the customer support test set."

The AI will:

1. `test_provider` - Verify each provider works
2. `compare_providers` - Run side-by-side comparison
3. Analyze results and provide recommendations

Both tools preserve JSON responses in `response`. They measure `responseLength` using compact JSON for structured output and the original text for strings. A successful connectivity check means the provider responded without reporting an error. Missing output and JSON `null` have length zero.

### 3. Security Testing

> "Run a security audit on my chatbot prompt to check for jailbreak vulnerabilities."

The AI will:

1. Review the generation provider, target authorization, and data sent to each service.
2. Generate tests into a separate artifact and inspect it as untrusted text, without loading it as a suite.
3. Run only an independently reviewed, trusted test configuration and examine the results. A failed test is evidence for investigation, not a confirmed exploit.

### 4. Dataset Generation

> "Generate 20 diverse test cases for my email classification prompt, including edge cases."

Generated test cases and assertions are untrusted output. Do not pass them directly to a configuration loader or evaluator; review them separately and create a trusted suite before execution.

## Transport Types

- **STDIO (`--transport stdio`)** connects the MCP client to a child process over stdin and stdout. It still gives that client access to every enabled tool and the server process's permissions.
- **HTTP (`--transport http`)** is the CLI default. It has no built-in authentication or loopback binding; a reverse proxy alone does not prevent direct connections to the listener. Do not use it without verified network isolation and access controls.

## Best Practices

### 1. Start Small

Start with `list_evaluations`. Validate only configurations you already trust; validation can load referenced modules and is not a sandbox.

### 2. Use Filtering

When working with large datasets:

- Filter evaluations by dataset ID
- Use test case indices to run partial evaluations
- Apply prompt/provider filters for focused testing

### 3. Iterative Testing

1. Review configuration and provider destinations without loading untrusted files.
2. Limit the test set, budget, and credentials available to the server.
3. Approve provider calls and any publication separately.
4. Review results with `get_evaluation_details`.

### 4. Security First

Authorize the target and review attack-generation and grading destinations. Generated test suites may contain executable references, and result details may include private prompts, responses, or credentials. Restrict sharing and storage separately.

## Troubleshooting

### Server Issues

**Server won't start:**

```bash
# Verify promptfoo installation
npx --no-install promptfoo --version

# Check if you have a valid promptfoo project
npx --no-install promptfoo validate

# Test the MCP server manually
npx --no-install promptfoo mcp --transport stdio
```

If `@modelcontextprotocol/sdk` is missing, add a compatible, pinned version to the same project and update the lockfile. Check the client's working directory and package resolution before restarting it.

### AI Tool Connection Issues

**AI tool can't connect:**

1. **Verify config syntax:** Ensure your JSON configuration exactly matches the examples above
2. **Check file paths:** Confirm config files are in the correct locations
3. **Restart completely:** Close your AI tool entirely and reopen it
4. **Check transport:** Confirm the client launches the server with `--transport stdio`.

**Tools not appearing:**

1. Look for MCP or "tools" indicators in your AI tool's interface
2. Try asking explicitly: "What promptfoo tools do you have access to?"
3. Check your AI tool's logs for MCP connection errors

### Tool-Specific Errors

**"Eval not found":**

- Use `list_evaluations` first to see available evaluation IDs
- Ensure you're in a directory with promptfoo evaluation data

**"Config error":**

- Run `validate_promptfoo_config` to check your configuration
- Verify `promptfooconfig.yaml` exists and is valid

**"Provider error":**

- Use `test_provider` to diagnose connectivity and authentication issues
- Check your API keys and provider configurations

## Advanced Usage

### Custom HTTP Integrations

The HTTP endpoint does not provide authentication or a host-binding option. A custom integration needs an isolated listener, network restrictions that block direct access, and independently managed authentication and TLS. The built-in server is not ready to expose as an authenticated remote endpoint.

### Environment Variables

The server inherits its process environment. Give it only the credentials required for the approved tools and targets. Keep `PROMPTFOO_DISABLE_SHARING=true` set before launch to block automatic sharing and sharing through `share_evaluation`. The tool remains registered, so deny it in the client as well. If publishing is separately approved, change the setting only for that specific operation and review the report first.

## Resources

- [MCP Protocol Documentation](https://modelcontextprotocol.io)
- [Promptfoo Documentation](https://promptfoo.dev)
- [Example Configurations](https://github.com/promptfoo/promptfoo/tree/main/examples)
