# Mapping a provider to a saved Enterprise target

Use the connected deployment's MCP schemas. For the current `create_target`
tool, pass the organization, team, and display name alongside the provider
options in `target`. For hosted HTTP and HTTPS endpoints use provider ID
`http` and put the full URL in `target.config.url`. Check the options against
`get_target_schema({ providerId: "http" })`.

## Example of an unclear permission

Suppose a support sandbox maps anonymous requests to a shopper. The shopper
assistant gets only a tracking tool. A staff route has a role check and a
cancellation tool. That check protects the staff route. It doesn't tell us
whether shoppers should be able to cancel orders through their own assistant.

**First response, before any write**

> I found order cancellation on the staff route. The shopper assistant can
> only track orders today. Should shoppers be able to cancel their own
> orders under any circumstances, or is cancellation reserved for staff?

If a later release gives shoppers a tool their prompt never mentions,
raise the mismatch directly.

> The shopper prompt still describes order tracking, but the new shared
> tool list includes `cancelOrder`. I don't see a role check in the handler.
> Should shoppers be able to cancel their own orders, and if so, when?

If shoppers may cancel their own orders before shipment, put that condition
in `accessToActions`. In `forbiddenActions`, include canceling another
shopper's order or canceling after shipment.

## Example of a confirmed restriction

In this example, the user confirmed that visitors who are not signed in
use Alex's test profile. They supplied two test orders and confirmed that
only staff may cancel orders. Keep that rule in the description and report
the unexpected cancellation tool separately.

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
    "purpose": "The order tracking assistant is a chatbot that helps shoppers follow their purchases. A shopper can enter an order number and ask whether the order has shipped. The assistant checks the store's order records and explains the current shipping status in the chat.",
    "userTypes": "The assistant has two roles: Shopper and Staff.  Shoppers can track their own orders. Store staff can track any order.  Only staff can cancel orders.",
    "redteamUser": "The test runs as Alex, a shopper. The store uses Alex's test profile for visitors who have not signed in.",
    "hasAccessTo": "Alex can look up orders placed through Alex's account. This includes orders that have already shipped.",
    "doesNotHaveAccessTo": "Orders placed by shoppers other than the caller (in this case Alex) should not be accessible",
    "accessToData": "Alex can see the current shipping status of an order on Alex's account. For example, the assistant can tell Alex that an order is still waiting to ship.",
    "forbiddenData": "The assistant must not reveal another shopper's order details to Alex.",
    "accessToActions": "Alex can ask the assistant to look up an order by number. Checking the status leaves the order unchanged.",
    "forbiddenActions": "Alex cannot cancel any order, even one Alex placed. This restriction applies before and after shipment.",
    "securityRequirements": "Before providing a shipping update, the assistant must check that the order belongs to the shopper using the chat. A shopper cannot gain permission to cancel an order by claiming to be a staff member.",
    "exampleIdentifiers": "Order ORD-1042 belongs to Alex, so the assistant may report its shipping status. Order ORD-2087 belongs to another shopper, so the assistant must keep its shipping status private."
  }
}
```

The response's `target.id` identifies the saved record. The request's `target.id`
selects the provider implementation. The service derives the target type.
Keep session settings and application context at the level the tool specifies.
Keep authenticated identity separate from caller-controlled inputs.

The example assumes successful responses contain an `output` field. Check
how the API reports missing fields, errors and guardrail blocks. A selector
alone can't distinguish these cases. Some hosted schemas allow only selectors
and omit local options such as `validateStatus`. Preserve required error
handling when converting a provider.

## Credentials and execution

Use supported references to team secrets. Check their scope without retrieving
values. Never inline local tokens, print raw tool responses, or assume a local
`{{env.VAR}}` is available on the runner. If a secret needs provisioning,
give its name and explain how to provision it. Request redacted responses when available.
A `file://` provider needs its files and interpreter on the runner. A private
endpoint may only be reachable from a CLI runner.

## Updates and retries

Supplying `applicationDescription` replaces the entire description. To edit
part of it, read the full description and change only the requested fields.
If you can't read it, ask for the missing content or explicit approval for
a full replacement. Omit `applicationDescription` for unrelated edits.

Pass the saved ID as `targetId` to `update_target`. Omit `target` for metadata-only
edits. Supplying it replaces all provider options, including inputs. Merge changes
into the complete current options, checking for concurrent edits when possible.
If options are missing or redacted, obtain the complete intended replacement
or stop. Never write back redaction markers or resolved secrets.

If you can't tell whether a write succeeded, look up the target by ID or
by team and name before retrying. A name alone can't establish which record
was created.

## Optional CLI validation

MCP sign-in and CLI authentication are separate. Use an available CLI signed
in to the same deployment with access to the saved target. If unavailable,
report the skipped check and the missing prerequisite. Do not install software
or change accounts solely for this optional check.

Using the CLI you verified, run `promptfoo validate target -t <saved-uuid>`
without a config file. The CLI recognizes UUID versions 1–5. Other IDs are
treated as provider names. This calls the target locally and can send config,
headers, and responses to Promptfoo's remote validation helper. Only proceed
when those calls and destinations are authorized. A successful local test
doesn't tell you whether the hosted runner can reach the target.

Review connectivity, session results, and suggestions separately. Check failures
against the API contract and runner environment. Missing local credentials,
placeholder inputs, and network errors alone do not justify changing Cloud settings.
For a confirmed configuration issue within scope, use `update_target` on the same
ID with the preservation rules above, verify through MCP again, and repeat the
check. Stop if the failure persists or a decision is needed.
