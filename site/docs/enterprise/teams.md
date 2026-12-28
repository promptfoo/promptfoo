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

You can also create service accounts at the team level, which will allow you to create API keys for programmatic access to Promptfoo Enterprise. These are useful for CI/CD pipelines and automated testing.

:::note
Only system admins can create service accounts.
:::

## Team Secrets (On-Prem)

Before creating team secrets, set `TEAM_SECRET_ENCRYPTION_KEY` in the Promptfoo server environment to a long, randomly generated value. Use the same key across server instances so their scan workers can decrypt the same secrets. Back it up securely and keep it unchanged when rotating provider credentials.

Team secrets store encrypted provider credentials that can be reused within a team. Open the team's settings, select **Team Secrets**, and click **Create Secret**. Enter a name, value, and optional description. Names must be unique within the team.

For supported providers, select a team secret from the **API Key** field. The provider configuration stores a reference such as `%__PF_SECRET.OPENAI_API_KEY__%`. Custom team inference providers, including the Red Team Provider, can use the same references.

**Read access can expose credential values.** API key clients such as the CLI and service accounts receive resolved secrets when they fetch a provider with **Read** access to both the provider and team secrets. Grant these permissions only to clients you trust with the underlying credentials.

**Run Scans** and target permissions such as **Manage Targets** grant **Read**, which also lets users list and select secrets. Only **Administrator** grants **Create**, **Delete** and **Update**. Revealing, copying or changing a value in **Team Secrets** or through its API requires **Update**.

To rotate a credential, choose **Edit**, enter the replacement and click **Save Changes**. For API rotation, find the secret ID with `GET /api/v1/teams/{id}/secrets`, then send `PATCH /api/v1/teams/{id}/secrets/{secretId}` with `{"value":"<replacement-provider-api-key>"}`. Check your API host's `/static/openapi.json` for version-specific schemas. Verify the replacement with a new scan before revoking the old provider key.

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

All subsequent CLI operations (evaluations, sharing results, etc.) will use this team context.

### Verifying Team Context

Before running important operations, verify your active team:

```sh
promptfoo auth whoami
```

This displays your current organization and team.

### Team Isolation

- **Organization selection**: API keys are scoped to one organization. To switch organizations, run `promptfoo auth login --api-key <apiKey>` with a key from that organization
- **Team selections are isolated per organization**: If you have access to multiple organizations, each organization remembers its own team selection independently
- **Resources are team-scoped**: Evaluations, configurations, and results are associated with your active team

:::tip
Always verify your team context with `promptfoo auth whoami` before sharing evaluation results or running scans to ensure they go to the correct team.
:::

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
- **View Results**: View issues and evaluations
- **Manage Results**: Edit and delete evaluations and issues

## See Also

- [Authentication](./authentication.md)
- [Service Accounts](./service-accounts.md)
