---
sidebar_label: Langfuse
description: Fetch Langfuse prompt versions or labels, compile test variables in the client, and review SDK credentials, mutable labels, target calls, and trace retrieval.
---

# Langfuse integration

The `langfuse://` integration fetches a managed prompt through the Langfuse SDK, then compiles test variables in the client and sends the resulting prompt to the configured target. Verify the Langfuse host before supplying its public and secret keys. Trace retrieval is a separate integration and data flow.

## Setup

1. Install promptfoo and the optional Langfuse client SDK together in your project:

   ```bash
   npm install promptfoo @langfuse/client@^6.0.0
   ```

   The SDK is not installed by default. Run `npx --no-install promptfoo eval --no-share` from this project so promptfoo can resolve it. For a global installation, use `npm install -g promptfoo @langfuse/client@^6.0.0`.

   SDK v6 requires Langfuse Cloud or self-hosted Langfuse v4.59.0 or later. For older self-hosted servers, install `@langfuse/client@^5.11.1`, which remains supported. See the [Langfuse migration guide](https://langfuse.com/docs/observability/sdk/upgrade-path/js-v5-to-v6).

2. Set the required environment variables:

   ```bash
   export LANGFUSE_PUBLIC_KEY="your-public-key"
   export LANGFUSE_SECRET_KEY="your-secret-key"
   export LANGFUSE_HOST="https://cloud.langfuse.com"  # or your self-hosted URL
   ```

   You can also set them in a file passed with `--env-file` or in your config's top-level `env` block. Both take precedence over variables exported in your shell.

   `LANGFUSE_BASE_URL`, the name the Langfuse SDK uses for the host, works in place of `LANGFUSE_HOST`. If both are set, `LANGFUSE_HOST` is used.

## Using Langfuse prompts

Use the `langfuse://` prefix in your promptfoo configuration to reference prompts managed in Langfuse.

To retrieve application traces from Langfuse during evals, configure the [`langfuse` external trace provider](/docs/tracing/#langfuse). Trace retrieval uses Langfuse's public API directly and does not require installing the Langfuse client SDK.

### Prompt formats

You can reference prompts by version or label using two different syntaxes:

#### 1. Explicit @ syntax (recommended for clarity)

```yaml
# By label
langfuse://prompt-name@label:type

# Examples
langfuse://my-prompt@production        # Text prompt with production label
langfuse://chat-prompt@staging:chat    # Chat prompt with staging label
```

#### 2. Auto-detection with : syntax

```yaml
# By version or label (auto-detected)
langfuse://prompt-name:version-or-label:type
```

The parser automatically detects:

- **Numeric values** → treated as versions (e.g., `1`, `2`, `3`)
- **String values** → treated as labels (e.g., `production`, `staging`, `latest`)

Where:

- `prompt-name`: The name of your prompt in Langfuse
- `version`: Specific version number (e.g., `1`, `2`, `3`)
- `label`: Label assigned to a prompt version (e.g., `production`, `staging`, `latest`)
- `type`: Either `text` or `chat` (defaults to `text` if omitted)

### Examples

```yaml title="promptfooconfig.yaml"
sharing: false
prompts:
  - 'langfuse://my-prompt:3:text'
providers:
  - echo
tests:
  - vars:
      user_query: 'FIXTURE_OK'
    assert:
      - type: contains
        value: 'FIXTURE_OK'
```

This one-case check fetches version 3 from Langfuse and renders the synthetic variable locally. It requires an existing prompt containing `{{user_query}}`; Echo does not call a target model. Syntax alternatives include `langfuse://my-prompt@production`, `langfuse://chat-prompt@staging:chat`, and `langfuse://chat-prompt:2:chat`. Test each alternative separately rather than adding all of them to a single run.

### Variable substitution

The integration passes test variables to the fetched prompt's client-side `compile()` method. If your Langfuse prompt contains variables like `{{user_query}}` or `{{context}}`, they will be replaced with the corresponding values from your test cases.

### Label-based deployment

Labels are movable references. They can help with deployments, but a label can change without a Promptfoo config diff. For reproducible comparisons, record or pin the resolved numeric version. Labels can:

- Deploy new prompt versions without changing your promptfoo configuration
- Use different prompts for different environments (production, staging, development)
- A/B test different prompt versions
- Roll back to previous versions quickly in Langfuse

Common label patterns:

- `production` - Current production version
- `staging` - Testing before production
- `latest` - A literal label named `latest`; it is not guaranteed to select the newest version unless your Langfuse project maintains that label
- `experiment-a`, `experiment-b` - A/B testing
- `tenant-xyz` - Multi-tenant scenarios

### Best practices

1. **Record the resolved numeric version** for an eval you need to reproduce; use a movable label only when that behavior is intentional
2. **Use descriptive prompt names** that clearly indicate their purpose
3. **Test prompts in staging** before promoting them to production
4. **Version control your promptfoo configs** even though prompts are managed in Langfuse

### Limitations

- While prompt IDs containing `@` symbols are supported, we recommend avoiding them for clarity. The parser looks for the last `@` followed by a label pattern to distinguish between the prompt ID and label.
- If you need to use `@` in your label names, consider using a different naming convention.
