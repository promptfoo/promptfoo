---
sidebar_position: 40
description: Share your promptfoo eval results with teams via cloud platform, enterprise deployment, or self-hosted infrastructure
keywords: [eval sharing, model testing, promptfoo sharing, collaboration, team sharing]
---

# Sharing

Share your eval results with others using the `share` command or the web interface.

Sharing uploads the eval/report snapshot needed to view the result. This can include prompts, vars, outputs, traces, metadata, provider configuration fields, media/blob references, scan artifacts, and derived artifacts. Do not put secrets in prompts, datasets, provider config fields, metadata, or other shareable inputs unless that field is documented as redacted. See the [security policy](https://github.com/promptfoo/promptfoo/blob/main/SECURITY.md) for what counts as a configured sharing destination.

## Quick Start (Cloud)

For OpenAI-hosted Promptfoo, open the [welcome page](https://promptfoo.openai.com/welcome), select your project, and use **Generate CLI Token**. Run the login command from the page, then run `promptfoo share`. Keep the command private because it contains a secret.

`promptfoo share --browser-login` opts into automatic sign-in for evals and model audits. This option requires an interactive terminal on the same computer as your browser and a welcome page that offers **Connect and share**. It always opens `https://promptfoo.openai.com` when sign-in is needed. Other deployments require manual login. If you only see **Generate CLI Token**, press Ctrl+C, follow the manual steps above, and rerun `promptfoo share` with the same eval or scan ID.

When **Connect and share** is available, match the request ID to your terminal, check the account and project, and confirm the project ID in your terminal. The CLI saves your login and resumes the upload. New browser sign-ins leave automatic uploads off by default. Use `promptfoo eval --share` to share a future run or `promptfoo auth logout` to disconnect.

Even with `--no-share`, hosted permission checks use provider or target names and config and project IDs. For a command, URL, file path or other complex provider ID, set a plain, non-sensitive `label` (for example, `label: My Agent`) or link a Cloud target. This protects the permission request. Explicitly sharing a report can still upload the underlying provider settings.

For promptfoo.app or a remote terminal, use the login command from your deployment's welcome page. For example, on promptfoo.app you can run the following commands.

```sh
# Login (one-time setup)
# First, get your API key from https://promptfoo.app/welcome
promptfoo auth login -k YOUR_API_KEY

# Run an eval and share it
promptfoo eval
promptfoo share
```

:::note

Cloud sharing creates private links only visible to you and your organization. If you don't have an account, visit https://promptfoo.app/welcome to create one and get your API key.

:::

## Web Interface Sharing

Share evals directly from the web interface with a single click. The **Share** button appears in the "Eval actions" dropdown menu for all evals.

![Share button location in web interface](/img/docs/usage/sharing-webui.png)

### Share an Eval via Web Interface

1. Open your eval results in the web interface
2. Click **"Eval actions"** in the top toolbar
3. Select **"Share"** from the dropdown menu
4. Follow the prompts to generate your shareable URL

:::tip

The share button is visible by default for all evals. If sharing isn't configured, you'll see helpful setup instructions instead of errors.

:::

### Sharing Behavior by Setup Type

- **Cloud users**: Generates private sharing URLs automatically
- **Enterprise users**: Creates team-accessible links with role-based permissions
- **Self-hosted users**: Uses your configured sharing endpoints
- **Unconfigured setups**: `promptfoo share` displays manual login instructions. Noninteractive runs require a configured destination.

## Sharing Specific Evals

```sh
# List available evals
promptfoo list evals

# Share by ID
promptfoo share my-eval-id
```

## Enterprise Sharing

If you have a Promptfoo Enterprise account:

```sh
# Login to your enterprise instance
# Get your API key from the "CLI Login Information" section in your profile
promptfoo auth login --host https://your-company.promptfoo.app -k YOUR_API_KEY

# Share your eval
promptfoo share
```

If your gateway reserves `Authorization` for its own authentication, add `--auth-header-name X-Promptfoo-Api-Key` to the API-key login command. Configure the gateway to copy that header into `Authorization` before forwarding to Promptfoo; its value remains `Bearer <token>`. Supply the gateway's own credential separately—this option only moves the Promptfoo credential.

The saved header name takes precedence over `PROMPTFOO_CLOUD_AUTH_HEADER` and persists when you change hosts. Use `promptfoo auth whoami` to inspect the effective API URL and header, or log in with `--auth-header-name Authorization` to reset it. Web login uses the saved setting or the server's environment variable; it cannot select a header in the form.

Custom-header Cloud requests follow same-origin redirects, but reject redirects that change the scheme, host, or port. Use the final gateway API URL with `--host` if a redirect is rejected.

Enterprise sharing includes additional features:

- Team-based access controls
- Role-based permissions for shared evals
- SSO integration (SAML 2.0 and OIDC)

For more details on authentication and team management, see the [Enterprise documentation](/docs/enterprise/authentication.md).

## CI/CD Integration

### Using API Tokens (Cloud/Enterprise)

```sh
# Authenticate with API token
export PROMPTFOO_API_KEY=your_api_token

# Run and share
promptfoo eval --share
```

Get your API token from the "CLI Login Information" section in your account settings. For Enterprise users, you can also use [Service Accounts](/docs/enterprise/service-accounts.md) for CI/CD integration.

## Advanced: Self-Hosted Sharing

For users with self-hosted instances:

```sh
# Configure sharing to your server
export PROMPTFOO_REMOTE_API_BASE_URL=http://your-server:3000
export PROMPTFOO_REMOTE_APP_BASE_URL=http://your-server:3000

# Share your eval (no login required)
promptfoo share
```

If you need to use HTTP Basic Authentication with your self-hosted server:

```sh
# Configure sharing with basic auth credentials in URL
export PROMPTFOO_REMOTE_API_BASE_URL=http://username:password@your-server:3000
export PROMPTFOO_REMOTE_APP_BASE_URL=http://username:password@your-server:3000
```

You can also add these settings to your `promptfooconfig.yaml`:

```yaml title="promptfooconfig.yaml"
sharing:
  apiBaseUrl: http://your-server:3000
  appBaseUrl: http://your-server:3000
```

Config-supplied sharing endpoints are trusted. Only accept or run configs with `sharing.apiBaseUrl` / `sharing.appBaseUrl` from sources you trust, because sharing sends the eval snapshot to the configured endpoint.

:::tip

Self-hosted sharing doesn't require `promptfoo auth login` when these environment variables or config settings are present.

:::

### Troubleshooting Upload Issues

#### Handling "413 Request Entity Too Large" Errors

When sharing large eval results, you may encounter "413 Request Entity Too Large" errors from NGINX or other proxies. This happens when the request payload exceeds the server's configured limit.

You can solve this in two ways:

1. **Reduce chunk size** (client-side):

   ```sh
   # Reduce the number of results per upload chunk (default is calculated automatically)
   # Start with a small value like 10-20 for very large evals
   export PROMPTFOO_SHARE_CHUNK_SIZE=10
   ```

2. **Increase NGINX max body size** (server-side):
   ```nginx
   # In your nginx.conf or site config
   client_max_body_size 20M; # Adjust as needed
   ```

For multi-tenant environments, reducing the chunk size on the client is usually safer than increasing server limits.

## Disabling Sharing

To disable sharing completely, use any of the controls below. These controls prevent both the
eval snapshot and referenced media/blob data from being uploaded to a sharing destination. Media
blobs are still stored locally, so they remain available in the local viewer and are included if
you later run an explicit `promptfoo share` command.

### Disable for One Eval

```sh
promptfoo eval --no-share
```

### Disable via Configuration

```yaml title="promptfooconfig.yaml"
sharing: false
```

### Disable via Environment Variable

```sh
export PROMPTFOO_DISABLE_SHARING=true
```

## See Also

- [Self-hosting](/docs/usage/self-hosting.md)
- [Command Line Usage](/docs/usage/command-line.md)
- [Enterprise Authentication](/docs/enterprise/authentication.md)
- [Managing Roles and Teams](/docs/enterprise/teams.md)
