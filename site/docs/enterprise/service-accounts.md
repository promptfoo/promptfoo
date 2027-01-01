---
sidebar_label: Service Accounts
sidebar_position: 30
title: Creating and Managing Service Accounts in Promptfoo Enterprise
description: Manage service accounts and API keys for automated CI/CD integration and programmatic access to Promptfoo Enterprise features
keywords: [service accounts, api keys, programmatic access, ci/cd integration, automation]
---

# Service Accounts

Service accounts provide API keys for automated access to [Promptfoo Enterprise](/docs/enterprise/).

:::note

Only organization administrators can create service accounts and assign them to teams.

:::

To create a service account:

1. Navigate to your Organization Settings page
2. Click on the "Users" tab and then select "Create Service Account"

<div style={{ textAlign: 'center' }}>
    <img src="/img/enterprise-docs/create-service-account.png" alt="Create Service Account screen" style={{ width: '80%' }} />
</div>
3. Enter a name for your service account and save the API key in a secure location.
<div style={{ textAlign: 'center' }}>
    <img src="/img/enterprise-docs/service-account-api-key.png" alt="Service Account API key" style={{ width: '80%' }} />
</div>
:::warning
Make sure to copy your API key when it's first created. For security reasons, you won't be able to view it again after closing the dialog.
:::
4. Leave global admin privileges disabled for ordinary CI jobs. Global admin access is only needed for organization-wide administration, such as managing teams, roles, users, and webhooks.
5. Under **Teams**, select the team and open **Service Accounts**. Add the account and select the role that controls its access to this team's resources.

![The support-ci service account assigned to the Support CI role](/img/enterprise-docs/service-account-team-role.png)

## Choosing a Credential

Use a service account for a pipeline owned by a team. Use a personal API token when automation should act as an individual user.

|                            | Service account key                        | Personal API token                                   |
| -------------------------- | ------------------------------------------ | ---------------------------------------------------- |
| Identity                   | Dedicated service account                  | The user who created the token                       |
| Lifetime                   | Optional expiration for keys you add later | Optional expiration, including a non-expiring option |
| Access                     | Assigned teams and roles                   | The user's access, optionally restricted to one team |
| Replacement and retirement | Add and revoke keys under **Manage keys**  | Replace and delete tokens under **API Tokens**       |

Assign the service account only to the teams the pipeline needs. For the local eval upload below, choose a role with **Create Evaluations**. Add **Create Targets** if the config uses a provider that no earlier eval in the team has used; without it, the eval or its upload fails with a permission error. A pipeline that starts server-side scans also needs **Run Scans**. See [Managing Roles and Teams](./teams.md) for role configuration.

## Using a Service Account in CI

Run this Bash example on an ephemeral runner that your CI platform destroys after every job, including forced cancellation. Disable process-argument capture because the login command passes the key as an argument.

Use reviewed configurations, providers, scripts, and dependencies from a trusted revision. Do not expose this credentialed job to untrusted pull request code. Evals and CLI configuration can execute code with access to the environment and saved login. See the [security policy](https://github.com/promptfoo/promptfoo/blob/main/SECURITY.md) for isolation guidance.

Install the Promptfoo CLI and inject the service account key as the CI secret `PROMPTFOO_API_KEY`. Provide the target's credentials separately, as required by `promptfooconfig.yaml`.

Replace `customer-support` with the assigned team's name, slug, or ID. For on-prem deployments, replace the `--host` value with your deployment's API origin.

```bash
set +x
set -euo pipefail
: "${PROMPTFOO_API_KEY:?Set the service account key in your CI secrets}"

PROMPTFOO_CONFIG_DIR="$(mktemp -d)"
export PROMPTFOO_CONFIG_DIR
trap 'rm -rf "$PROMPTFOO_CONFIG_DIR"' EXIT

promptfoo auth login \
  --host https://api.promptfoo.app \
  --api-key "$PROMPTFOO_API_KEY" \
  --team customer-support
unset PROMPTFOO_API_KEY
promptfoo auth whoami

eval_status=0
promptfoo eval -c promptfooconfig.yaml --no-share || eval_status=$?
share_status=0
promptfoo share || share_status=$?
if (( eval_status != 0 )); then
  exit "$eval_status"
fi
exit "$share_status"
```

`promptfoo share` attempts to upload the saved eval even when tests fail. The job returns the eval's exit code if it failed, or the upload's exit code otherwise.

By default, sharing uses the CLI team selected with `--team`. When a config includes both `metadata.configId` and `metadata.teamId`, as server-issued unified configs do, sharing uses the embedded team. `promptfoo auth whoami` shows the CLI team. Check the config's team before sharing, and assign the account to a single team when the pipeline requires that boundary.

The temporary configuration directory holds the saved credential and the local eval database. The `EXIT` trap removes it when Bash exits normally. Do not cache or upload this directory as an artifact. See [CLI authentication](./authentication.md#authenticating-into-the-cli) and [CI/CD integration](/docs/integrations/ci-cd/) for the surrounding setup.

## Replacing a Service Account Key

Use these steps when the key needs to change.

1. On the **Users** tab in Organization Settings, click **Manage keys** for the service account and create a key.
2. Update the CI secret. Log in with the replacement key, verify the organization and team with `promptfoo auth whoami`, and confirm a representative job can upload results to that team.
3. After all consumers use the replacement, revoke the old key under **Manage keys**.

For a personal token, create a replacement under **API Tokens**, verify it, then delete the old token there. Both credential types remain valid after you log out of the CLI.

## See Also

- [Managing Roles and Teams](./teams.md)
- [Authentication](./authentication.md)
