---
sidebar_label: Authentication
sidebar_position: 10
title: Authenticating into Promptfoo Enterprise
description: Configure enterprise authentication with SSO providers, API keys, service accounts, and CLI access for secure team collaboration
keywords: [authentication, login, logout, promptfoo enterprise, promptfoo app, sso, saml, oidc]
---

# Authentication

## Setting Up SSO

[Promptfoo Enterprise](/docs/enterprise/) supports SAML 2.0 and OIDC. For hosted deployments, contact support with your identity provider information.

For on-prem deployments, sign in at your organization's Promptfoo URL. Administrators can manage team assignments in Promptfoo or synchronize teams, with optional role synchronization, from the identity provider. Test identity-provider assignments before enabling synchronization because it can remove team memberships at login. See [On-Prem SSO](./sso.md).

## Basic Authentication

Hosted deployments using `auth.promptfoo.app` support password login. The organization's first administrator receives a login email and can manage users, [teams and roles](./teams.md) in Organization Settings.

If enabled, **Login with a magic link** sends you a sign-in link by email. On-prem users can choose from the sign-in methods enabled on their deployment's login page.

## Authenticating Into the CLI

1. Install the Promptfoo CLI. Read [getting started](/docs/getting-started/) for help installing the CLI.

2. In the Promptfoo Enterprise app, open your profile menu and select **CLI Login Information**.

3. Select **Generate CLI Token**, then copy and run the `promptfoo auth login` command in your terminal.

For API key login on-prem, set `PROMPTFOO_API_KEY` to a Promptfoo key from your deployment. Pass its API base URL without `/api/v1` to `--host`. Use a trusted terminal because the key appears in the process arguments.

```sh
promptfoo auth login --host https://promptfoo.example.com --api-key "$PROMPTFOO_API_KEY"
promptfoo auth whoami
```

For on-prem CI, point `PROMPTFOO_CONFIG_DIR` to a fresh directory and inject `PROMPTFOO_API_KEY` from your secret manager. Set `PROMPTFOO_CLOUD_API_URL` to the deployment's API base URL without `/api/v1` and `PROMPTFOO_REMOTE_APP_BASE_URL` to its browser-facing app URL. A saved login overrides the environment's API key and host. The app URL environment variable controls the generated report links even with a saved login. If your gateway uses a separate authentication header, see [Enterprise sharing](/docs/usage/sharing#enterprise-sharing).

:::tip
CLI runs can upload results automatically after Enterprise login. Use `promptfoo eval --share` to request sharing for a new eval or `promptfoo share` to upload an existing local eval. To keep a CLI run local, see [disabling sharing](/docs/usage/sharing#disabling-sharing).
:::

## Working with Multiple Teams

If your organization has multiple teams, you can manage which team context you're operating in:

### Viewing Your Teams

```sh
# List all teams you have access to
promptfoo auth teams list
```

This shows the teams accessible to your API key in its organization, with a marker (●) next to your current team.

### Switching Teams

```sh
# Switch to a different team
promptfoo auth teams set "Data Science"
```

You can use the team name, slug, or ID. Your selection persists across CLI sessions.

To switch organizations, log in with a key from the organization you want to use. If it is on a different deployment, pass its API base URL explicitly with `--host`.

### Checking Current Team

```sh
# View your active team
promptfoo auth teams current
```

The selected team is the default when sharing local results. When you run a saved cloud scan by configuration ID, the shared results use the team assigned by the server. Team-scoped scans use the configuration's team. An organization-wide template run against a saved target uses the target's team. See [Running a Scan](./red-teams.md#running-a-scan) for how the target affects team assignment.
