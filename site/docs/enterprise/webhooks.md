---
sidebar_label: Webhook Integration
description: Integrate real-time issue notifications with external systems using Promptfoo's webhook API. Configure event types, manage endpoints, and verify signatures securely.
---

# Webhook Integration

[Promptfoo Enterprise](/docs/enterprise/) can send issue events to a webhook endpoint you control. Payloads include issue details and can contain sensitive findings; verify the destination and restrict access and retention before enabling delivery.

## What is an Issue?

An issue records a potential weakness found during testing. Its status and severity support triage; they do not by themselves verify exploitability or impact.

## Event Types

The following webhook event types are available:

- `issue.created`: Triggered when a new security vulnerability is detected and created
- `issue.updated`: Triggered when a vulnerability is updated (such as when multiple attributes change at once)
- `issue.status_changed`: Triggered when a vulnerability's status changes (e.g., from open to fixed)
- `issue.severity_changed`: Triggered when a vulnerability's severity level changes
- `issue.comment_added`: Triggered when a comment is added to a vulnerability

> Note: When multiple properties of a vulnerability are updated simultaneously (for example, both status and severity), a single issue.updated event will be sent rather than separate issue.status_changed and issue.severity_changed events. This helps prevent webhook consumers from receiving multiple notifications for what is logically a single update operation.

## Managing Webhooks

Webhooks can be managed via the API. Each webhook is associated with an organization and can be configured to listen for specific event types.

### Creating a Webhook

```
POST /api/webhooks
Content-Type: application/json
Authorization: Bearer YOUR_API_TOKEN

{
  "url": "https://webhook.example.invalid/callback",
  "name": "My SIEM Integration",
  "events": ["issue.created", "issue.status_changed"],
  "teamId": "optional-team-id",
  "enabled": true
}

```

Upon creation, a secret is generated for the webhook. This secret is used to sign webhook payloads and should be stored securely.

### Webhook Payload Structure

Webhook payloads are sent as JSON and have the following structure:

```json
{
  "event": "issue.created",
  "timestamp": "2025-03-14T12:34:56Z",
  "data": {
    "issue": {
      "id": "issue-uuid",
      "pluginId": "plugin-id",
      "status": "open",
      "severity": "high",
      "organizationId": "org-id",
      "targetId": "target-id",
      "providerId": "provider-id",
      "createdAt": "2025-03-14T12:30:00Z",
      "updatedAt": "2025-03-14T12:30:00Z",
      "weakness": "display-name-of-plugin",
      "history": []
    },
    "eventData": {}
  }
}
```

For `issue.updated` events, the `eventData` field includes information about what changed:

```json
{
  "event": "issue.updated",
  "timestamp": "2025-03-14T14:22:33Z",
  "data": {
    "issue": {},
    "eventData": {
      "changes": ["status changed to fixed", "severity changed to low"]
    },
    "userId": "user-123"
  }
}
```

The empty `issue` object above stands in for the current issue data. `userId` is present when the update is attributed to a user. Event data lets a receiver:

1. See the complete current state of the issue
2. Understand what specific attributes changed
3. Track who made the change (if applicable)

## Verifying Webhook Signatures

Promptfoo signs the payload with HMAC SHA-256 and sends its hex signature in `X-Promptfoo-Signature`. Verify the exact request bytes before parsing JSON. Re-serializing a parsed object can change whitespace or key order and invalidate the signature.

Here's an example of how to verify signatures in Node.js:

```javascript
const crypto = require('crypto');
const express = require('express');
const app = express();

function verifyWebhookSignature(rawBody, signature, secret) {
  if (
    !Buffer.isBuffer(rawBody) ||
    typeof signature !== 'string' ||
    !/^[0-9a-f]{64}$/i.test(signature) ||
    !secret
  )
    return false;
  const supplied = Buffer.from(signature, 'hex');
  const expected = crypto.createHmac('sha256', secret).update(rawBody).digest();
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

// Register this route before any app.use(express.json()) middleware.
app.post(
  '/webhook-endpoint',
  express.raw({ type: 'application/json', limit: '1mb' }),
  (req, res) => {
    if (
      !verifyWebhookSignature(
        req.body,
        req.get('X-Promptfoo-Signature'),
        process.env.PROMPTFOO_WEBHOOK_SECRET,
      )
    ) {
      return res.status(401).send('Invalid signature');
    }
    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).send('Invalid JSON');
    }
    // Process payload without logging private issue contents.
    return res.sendStatus(204);
  },
);
```

Signature validation authenticates the body; it does not prevent replay. Apply your own event deduplication and delivery-time checks if your integration requires them.

## Example Integration Scenarios

### SIEM Integration

When integrating with a SIEM system, you might want to listen for `issue.created` and `issue.updated` events. This allows your security team to be notified of new security vulnerabilities detected by Promptfoo Enterprise and track their resolution. The complete vulnerability state provided with each webhook makes it easy to keep your SIEM system synchronized.

### Task Tracking Integration

For task tracking systems like JIRA, you can:

- Listen for `issue.created` to create new tickets for vulnerabilities
- Listen for `issue.updated` to update tickets when any vulnerability properties change
- Listen for `issue.status_changed` if you only care about vulnerability status transitions
- Listen for `issue.comment_added` to sync comments between systems

The `changes` array included with `issue.updated` events makes it easy to add appropriate comments to your task tracking system (e.g., "Vulnerability status changed from open to fixed").

### Custom Notification System

You could build a custom notification system that:

1. Creates different notification channels based on event types
2. Routes notifications to different teams based on severity levels
3. Uses the `changes` information in `issue.updated` events to craft appropriately detailed messages
4. Filters out specific types of changes that aren't relevant to particular teams
