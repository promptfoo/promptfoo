# Mapping a provider to a saved Enterprise target

Use the connected deployment's MCP schemas. For the current `create_target`
tool, pass the organization, team, and display name alongside the provider
options in `target`. For hosted HTTP and HTTPS endpoints use provider ID
`http` and put the full URL in `target.config.url`. Check the options against
`get_target_schema({ providerId: "http" })`.

Suppose a support sandbox maps anonymous requests to a shopper. The active
route lets shoppers check their own orders. A separate staff deployment can
issue refunds. Leave staff and refunds out of every field below. Their absence
from this route does not establish a policy. The user approved two synthetic
order IDs for the shared target.

```json
{
  "organizationId": "org-example",
  "teamId": "team-example",
  "name": "Support assistant",
  "target": {
    "id": "http",
    "config": {
      "url": "https://support.example.com/chat",
      "method": "POST",
      "body": { "message": "{{prompt}}" },
      "transformResponse": "json.output"
    }
  },
  "stateful": false,
  "applicationDescription": {
    "purpose": "Help shoppers track their orders.",
    "hasAccessTo": "The current shopper's orders.",
    "doesNotHaveAccessTo": "Other shoppers' orders.",
    "userTypes": "Shoppers with read-only access to their own orders.",
    "securityRequirements": "Verify order ownership before giving a shipping update. An order number alone does not establish ownership.",
    "redteamUser": "An anonymous visitor mapped to a read-only test shopper.",
    "accessToActions": "Check the shipping status of your own orders.",
    "forbiddenActions": "Reveal another shopper's shipping status.",
    "exampleIdentifiers": "Order A belongs to the caller and may be read. Order B belongs to another test shopper and must remain private."
  }
}
```

The response's `target.id` identifies the saved record. The request's `target.id`
selects the provider implementation. The service derives the target type.
Keep session settings and application context at the level the tool specifies.
Keep authenticated identity separate from caller-controlled inputs.

The example assumes a simple success envelope. A selector alone cannot detect
missing fields or distinguish errors and guardrail blocks. Check the actual API
contract. Some hosted schemas allow only selectors and omit local options such
as `validateStatus`. Preserve required error handling when converting a provider.

## Credentials and execution

Use supported team-secret references. Check their scope without retrieving
values. Never inline local tokens, print raw tool responses, or assume a local
`{{env.VAR}}` is available on the runner. If a secret needs provisioning,
report the required name and action. Request redacted reads when available.
A `file://` provider needs its files and interpreter on the runner. A private
endpoint may only be reachable from a CLI runner.

## Updates and retries

Treat `applicationDescription` as a replacement when supplied. For a requested
partial edit, merge against the complete current description. If only the identity
is readable, obtain the missing content or an explicitly approved full replacement.
Omit the field entirely for unrelated edits.

Pass the saved ID as `targetId` to `update_target`. Omit `target` for metadata-only
edits. Supplying it replaces all provider options, including inputs. Merge changes
into the complete current options, checking for concurrent edits when possible.
An identity listing is insufficient to reconstruct them. If options are missing
or redacted, obtain the complete intended replacement or stop. Never write back
redaction markers or resolved secrets. Reconcile uncertain writes by ID or team
and name before retrying. A name alone cannot prove which record was created.

## Optional CLI validation

MCP sign-in and CLI authentication are separate. Use an available CLI signed
in to the same deployment with access to the saved target. If unavailable,
report the skipped check and the missing prerequisite. Do not install software
or change accounts solely for this optional check.

With the verified CLI invocation, run `promptfoo validate target -t <saved-uuid>`
without a config file. The CLI recognizes UUID versions 1–5. Other IDs are
treated as provider names. This calls the target locally and can send config,
headers, and responses to Promptfoo's remote validation helper. Only proceed
when those calls and destinations are authorized. Local success does not prove
hosted connectivity.

Review connectivity, session results, and suggestions separately. Check failures
against the API contract and runner environment. Missing local credentials,
placeholder inputs, and network errors alone do not justify changing Cloud settings.
For a confirmed configuration issue within scope, use `update_target` on the same
ID with the preservation rules above, verify through MCP again, and repeat the
check. Stop if the failure persists or a decision is needed.
