# openai-mcp (OpenAI MCP Integration)

This example demonstrates how to use OpenAI's Model Context Protocol (MCP) integration with the Responses API in promptfoo.

You can run this example with:

```bash
npx promptfoo@latest init --example openai-mcp
cd openai-mcp
```

## What is MCP?

Model Context Protocol (MCP) is an open protocol that standardizes how applications provide tools and context to LLMs. OpenAI's MCP integration allows models to use remote MCP servers to perform tasks like searching repositories, accessing APIs, and more.

## Environment Variables

This example requires the following environment variables:

- `OPENAI_API_KEY` - Your OpenAI API key from the OpenAI platform
- `STRIPE_API_KEY` - Your Stripe API key (for authenticated examples only)

You can set these in a `.env` file or directly in your environment.

## Running the Examples

1. **Set up environment variables**:

   ```bash
   export OPENAI_API_KEY="your_openai_api_key"
   export STRIPE_API_KEY="your_stripe_api_key"  # For authenticated example only
   ```

2. **Run individual examples**:

   ```bash
   # Basic MCP integration
   npx promptfoo eval -c promptfooconfig.yaml

   # Authenticated MCP servers
   npx promptfoo eval -c promptfooconfig.authenticated.yaml

   # Approval workflow examples
   npx promptfoo eval -c promptfooconfig.approval.yaml
   ```

3. **View results**:
   ```bash
   npx promptfoo view
   ```

## Examples

### Basic MCP Usage (`promptfooconfig.yaml`)

Demonstrates basic MCP integration using the public DeepWiki MCP server to search GitHub repositories.

### Authenticated MCP (`promptfooconfig.authenticated.yaml`)

Use a read-only Stripe sandbox key and replace the three example IDs with sandbox customers. Verify that your server exposes the listed read tools. The eval sends customer data to OpenAI and records tool responses.

### Approval Workflows (`promptfooconfig.approval.yaml`)

Demonstrates different approval settings for MCP tool usage.

## MCP Configuration

### Basic Configuration

```yaml
tools:
  - type: mcp
    server_label: deepwiki
    server_url: https://mcp.deepwiki.com/mcp
    require_approval: never
```

### With Authentication

```yaml
tools:
  - type: mcp
    server_label: stripe
    server_url: https://mcp.stripe.com
    allowed_tools: ['list_customers', 'list_payment_methods', 'list_subscriptions']
    headers:
      Authorization: 'Bearer {{ env.STRIPE_API_KEY }}'
    require_approval: never
```

### Tool Filtering

```yaml
tools:
  - type: mcp
    server_label: deepwiki
    server_url: https://mcp.deepwiki.com/mcp
    allowed_tools: ['ask_question', 'read_wiki_structure']
    require_approval: never
```

### Selective Approval

```yaml
tools:
  - type: mcp
    server_label: deepwiki
    server_url: https://mcp.deepwiki.com/mcp
    require_approval:
      never:
        tool_names: ['ask_question']
```

## Checking MCP execution

The default JavaScript assertion inspects `context.providerResponse.raw.output` for
successful `mcp_call` items from the configured server. It fails if the evidence
is absent, any call reports an error, or a reported status is incomplete.
A model can generate the words `MCP Tool Result` without calling a tool.
Use `is-valid-openai-tools-call` to validate structured function arguments.

## Learn More

- [OpenAI MCP Documentation](https://platform.openai.com/docs/guides/mcp)
- [Model Context Protocol Specification](https://modelcontextprotocol.io/)
- [Promptfoo OpenAI Provider Documentation](/docs/providers/openai)
- [MCP Server Registry](https://github.com/modelcontextprotocol/servers)
