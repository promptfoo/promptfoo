---
sidebar_label: Managing Roles and Teams
sidebar_position: 20
title: Managing Roles and Teams in Promptfoo Enterprise
description: Implement team collaboration with role-based access control, project permissions, and audit logging in Promptfoo Enterprise
keywords: [roles, teams, permissions, users, organizations, rbac, access control]
---

# Managing Roles and Teams

[Promptfoo Enterprise](/docs/enterprise/) supports a flexible role-based access control (RBAC) system that allows you to manage user access to your organization's resources.

## Creating Teams

Promptfoo Enterprise supports multiple teams within an organization. To create a team, navigate to the "Teams" tab in the sidebar and click the "New Team" button.

![New Team](/img/enterprise-docs/create-team.png)

You can add users to a team by editing the team and clicking the "Add team members" button. This will also allow you to set the role of the user in the team.

![Add Team Members](/img/enterprise-docs/add-team-members.png)

Organization administrators create [service accounts](./service-accounts.md) in Organization Settings and assign them to teams with the roles their automation needs.

## Team Secrets (On-Prem)

Before creating team secrets, set `TEAM_SECRET_ENCRYPTION_KEY` in the Promptfoo server environment to a long, randomly generated value. Use the same key across server instances so their scan workers can decrypt the same secrets. Back it up securely and keep it unchanged when rotating provider credentials.

Team secrets store encrypted provider credentials that can be reused within a team. Open the team's settings, select **Team Secrets**, and click **Create Secret**. Enter a name, value, and optional description. Names must be unique within the team.

For supported providers, select a team secret from the **API Key** field. The provider configuration stores a reference such as `%__PF_SECRET.OPENAI_API_KEY__%`. Custom team inference providers, including the Red Team Provider, can use the same references.

Team secrets have their own permissions. **Read** lets users list secret metadata and select a saved credential when configuring a provider. With **Read** on both a provider and team secrets, API key clients such as the CLI and service accounts also receive the provider's secret values when they fetch it. In **Team Secrets** and through the team secrets API, revealing, copying, or changing a value requires **Update**. Creating and deleting secrets require **Create** and **Delete**, respectively. Roles receive **Read** with **Run Scans** or a target permission such as **Manage Targets**, and the other three only with **Administrator**.

To rotate a value in place, choose **Edit** in the Team Secrets table, enter the replacement value, and click **Save Changes**. To rotate through the API, list secret IDs with `GET /api/v1/teams/{id}/secrets`, then send `PATCH /api/v1/teams/{id}/secrets/{secretId}` with the new value. See your API host's `/static/openapi.json` for your release's schemas.

```json
{ "value": "<replacement-provider-api-key>" }
```

Start a new scan to verify the replacement before revoking the old key with your model provider.

The **References** column lists saved targets and enabled team inference providers that block deletion. Replace or remove their references before deleting a secret. Disabled overrides keep their configuration and are hidden from this list. Clear their references while the overrides are enabled to avoid blocking re-enablement after a secret is deleted.

## Team Probe Limits (On-Prem)

When the organization has a licensed probe limit, an organization admin can set **Probe limit** in the team's settings and click **Save Changes**. Leave it blank to apply only the organization limit. When you save, the server checks that the sum of configured team caps fits within the organization's licensed limit.

The server checks recorded team and organization usage when a new scan job is submitted. At 100 recorded probes against a team cap of 100, a job can still be admitted and take usage over the cap. Once recorded usage exceeds the cap, the server rejects new submissions.

For spending limits and alerts, use your model provider's billing controls.

## CLI Team Context

When using the Promptfoo CLI with multiple teams, you can control which team context your operations use:

### Setting Your Active Team

After logging in, set your active team using:

```sh
promptfoo auth teams set "Your Team Name"
```

This sets the active team for team-scoped CLI operations. See [which team receives shared results](./authentication.md#checking-current-team).

### Verifying Team Context

Before running important operations, verify your active team:

```sh
promptfoo auth whoami
```

This displays your current organization and team.

### Team Isolation

- **Organization selection**: API keys are scoped to one organization. To switch organizations, run `promptfoo auth login --api-key <apiKey>` with a key from that organization
- **Team selections are isolated per organization**: If you have access to multiple organizations, each organization remembers its own team selection independently
- **Resources are team-scoped**: Configurations, targets, and results belong to a team

:::tip
Before sharing local eval results, verify your active team with `promptfoo auth whoami`.
:::

## Track OpenAI spend by team on-prem

In Promptfoo Enterprise On-Prem versions with team inference-provider overrides, give each team an OpenAI API project to track its test generation and grading spend. Use the OpenAI project's key for inference and the Promptfoo API key for CLI login and sharing.

### Configure team credentials

1. Create an OpenAI API project for each internal team and an API key scoped to that project. A [project-owned service account](https://developers.openai.com/api/docs/guides/terraform/service-accounts) can provide credentials for automated runs.
2. As a Promptfoo organization administrator, open the team's settings under **Organization → Teams**, enable **Allow custom inference providers**, and save.
3. Select the team and go to **Red Team → Team Inference**. In the **Red Team Provider** tab, choose OpenAI and a model.
4. Under **Advanced Configuration → API Key**, select a team secret containing the project's key, or enter the key directly, then save. Editing requires provider update permission. Selecting a secret requires team secret read permission.

Repeat for each team. The deployment can use a shared `OPENAI_API_KEY` as a fallback, so set the project key explicitly on each OpenAI provider you configure for the team. Set [target credentials](./red-teams.md#creating-targets) separately.

For automation, see **Get team inference provider overrides** and **Update team inference provider override** in the [API reference](/docs/api-reference/) for the provider configuration schema and permissions.

### Check generation and grading overrides

With team overrides enabled, each role uses its team **Test Generation Provider** or **Grading Provider** first, then the team's **Red Team Provider**. If neither is set, it uses the corresponding global role, then the global **Red Team Provider**, then deployment defaults. Disabling team overrides skips both team settings.

Check for explicit scan providers that can override these defaults. Generation delegated to Promptfoo's hosted inference uses that service's providers. Translation, guardrails, and agent features have their own provider settings.

### Verify usage and set alerts

Run a small scan in the app for each team with fresh generation and grading requests. Check the corresponding project in the [OpenAI usage dashboard](https://platform.openai.com/usage) once usage updates. Cached results might not produce billable usage. If the target also uses OpenAI, account for its requests separately when checking attribution.

Configure [project spend alerts](https://developers.openai.com/api/docs/guides/terraform/rate-limits-and-spend) for the thresholds and recipients you want. To stop API requests after tracked spend reaches a threshold, enable a [hard spend limit](https://developers.openai.com/api/docs/guides/spend-limits). Use OpenAI usage for billing and Promptfoo's [cost estimates](/docs/providers/openai/#cost-estimates) for planning.

If usage appears in a shared project, check the team running the scan, the provider selected for each role, and any gateway that replaces credentials. For integrations that require an explicit project header, see [OpenAI connection settings](/docs/providers/openai/#connection-settings) for `OpenAI-Project`. The credential must be authorized for that project.

## Creating Roles

Promptfoo allows you to create custom roles to manage user access to your organization's resources. To create a role, navigate to the "Roles" tab in the sidebar and click the "New Role" button.

![New Role](/img/enterprise-docs/create-new-role.png)

### Permissions

Promptfoo Enterprise supports the following permissions:

- **Administrator**: Full access to everything in the team
- **View Configurations**: View configurations, targets, and plugin collections
- **Run Scans**: Run scans and view results
- **Manage Configurations**: Create, edit, and delete configurations and plugin collections
- **Manage Targets**: Create, edit, and delete targets
- **View Evaluations**: View saved evals and their results
- **Create Evaluations**: Create or upload evals and view evals and targets
- **Manage Evaluations**: Create, view, update, and delete evals
- **View Issues**: View vulnerabilities
- **Manage Issues**: Create, view, update, and delete vulnerabilities

## See Also

- [Authentication](./authentication.md)
- [Service Accounts](./service-accounts.md)
