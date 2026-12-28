---
sidebar_label: Webhook Integration
title: Webhook Integration
description: Receive Promptfoo Enterprise issue, remediation, and eval notifications. Configure organization webhooks, rotate secrets, and verify request signatures safely.
---

# Webhook Integration

[Promptfoo Enterprise](/docs/enterprise/) provides webhooks for security vulnerabilities (issues), remediation, and eval job events.

## What is an Issue?

An "issue" in Promptfoo Enterprise refers to a **security vulnerability** or weakness detected during AI security testing. Issues are created when red team plugins identify potential security risks such as prompt injections, data leaks, harmful content generation, or other AI-specific vulnerabilities.

## Event Types

Supported webhook event types include:

- `issue.created`: Triggered when a new security vulnerability is detected and created
- `issue.updated`: Triggered when a vulnerability is updated (such as when multiple attributes change at once)
- `issue.status_changed`: Triggered when a vulnerability's status changes (e.g., from open to fixed)
- `issue.severity_changed`: Triggered when a vulnerability's severity level changes
- `issue.comment_added`: Triggered when a comment is added to a vulnerability
- `remediation.created`: Triggered when a new remediation is created for an issue
- `evaluation.created`: Triggered when an eval job is created
- `evaluation.completed`: Triggered when an eval job completes, including partial completion
- `evaluation.failed`: Triggered when an eval job fails
- `team.created`, `team.updated`, `team.deleted`: Team lifecycle events
- `target.created`, `target.updated`, `target.deleted`: Target lifecycle events
- `scan_template.created`, `scan_template.updated`, `scan_template.deleted`: Scan-template lifecycle events

A single update that changes both an issue's status and severity sends one `issue.updated` event.

## Managing Webhooks

On-prem organization administrators can manage webhooks under **Organization → Webhooks** or through the API. Use an organization administrator session or a [service account key with global admin privileges](./service-accounts.md). The API rejects team-scoped tokens.

Webhooks deliver the selected events from **every team in the organization**. Choose a receiver authorized to handle data from all those teams. A subscription's `teamId` defaults to the organization's default team and does not filter deliveries.

Download `/static/openapi.json` from your installation's API host for management API schemas and the `WebhookPayload` schema. The public [API reference](/docs/api-reference/) may describe a different release.

### Creating a Webhook

This example uses a global admin service account key and leaves `teamId` at its default. If you use an authenticated administrator session, omit the `Authorization` header.

```http
POST /api/v1/webhooks
Content-Type: application/json
Authorization: Bearer YOUR_SERVICE_ACCOUNT_API_KEY

{
  "url": "https://your-webhook-endpoint.com/callback",
  "name": "My SIEM Integration",
  "events": ["issue.created", "issue.status_changed"],
  "enabled": true
}
```

Store the returned `webhook.secret` securely. Use the secret as returned when verifying signatures.

Use `GET /api/v1/webhooks/event-types` to list the events supported by your installed version. To rotate a secret, use **Regenerate** in the webhook's edit dialog or `POST /api/v1/webhooks/{webhookId}/regenerate-secret`. Update the receiver with the returned secret immediately.

### Webhook Payload Structure

Each JSON payload contains `event`, `timestamp`, and `data`. For issue events, use `data.issue` to see the current state. When present, `data.eventData` can describe what changed and `data.userId` identifies who made the change. This example omits issue history and other metadata.

```json
{
  "event": "issue.updated",
  "timestamp": "2025-03-14T14:22:33Z",
  "data": {
    "issue": {
      "id": "123e4567-e89b-42d3-a456-426614174001",
      "pluginId": "hijacking",
      "status": "fixed",
      "severity": "low",
      "createdAt": "2025-03-14T12:30:00Z",
      "updatedAt": "2025-03-14T14:22:33Z"
    },
    "userId": "123e4567-e89b-42d3-a456-426614174002"
  }
}
```

For `remediation.created`, `data` contains `issueId` and `remediation`. All eval events include `jobId`. Creation includes `config`, completion includes `progress` and may include `partial` and `evalId`, and failure may include `error`, `progress`, and `evalId`.

## Verifying Webhook Signatures

Promptfoo signs the exact JSON body using HMAC SHA-256 and sends the hex-encoded signature in `X-Promptfoo-Signature`. Verify the raw body before parsing JSON. Reserializing parsed JSON can change the signed bytes.

Use HTTPS to protect the payload and signature in transit. The signed `timestamp` is the dispatch time. The example accepts timestamps within five minutes of the receiver's clock. Keep the receiver clock synchronized and choose a window that accounts for clock skew and delivery time.

A valid request can still be replayed within that window. Make side effects idempotent across receiver instances. For example, use `data.issue.id` as a unique external key when creating a ticket for `issue.created`.

To deduplicate identical payloads, atomically record a digest of the verified raw body when accepting work in a shared durable store. Scope the digest to the receiving integration and keep it until the payload can no longer pass the timestamp check. `X-Webhook-Id` identifies the subscription and stays the same across events.

The Node.js receiver below sets its own `5mb` body limit. Allow for your largest payloads, including eval configurations, on both the receiver and any reverse proxy.

```js
import crypto from 'node:crypto';
import express from 'express';

const app = express();
const webhookSecret = process.env.PROMPTFOO_WEBHOOK_SECRET;

if (!webhookSecret) {
  throw new Error('Set PROMPTFOO_WEBHOOK_SECRET to the webhook signing secret');
}

function verifyWebhookSignature(rawBody, signature, secret) {
  if (
    !Buffer.isBuffer(rawBody) ||
    typeof signature !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(signature)
  ) {
    return false;
  }

  const expectedSignature = crypto.createHmac('sha256', secret).update(rawBody).digest();
  return crypto.timingSafeEqual(Buffer.from(signature, 'hex'), expectedSignature);
}

// Register this route before any app.use(express.json()) middleware.
app.post(
  '/webhook-endpoint',
  express.raw({ type: 'application/json', limit: '5mb' }),
  (req, res) => {
    if (!verifyWebhookSignature(req.body, req.get('X-Promptfoo-Signature'), webhookSecret)) {
      return res.status(401).send('Invalid signature');
    }

    let payload;
    try {
      payload = JSON.parse(req.body.toString('utf8'));
    } catch {
      return res.status(400).send('Invalid JSON');
    }

    const timestamp = typeof payload?.timestamp === 'string' ? Date.parse(payload.timestamp) : NaN;
    const timestampToleranceMs = 5 * 60 * 1000;
    if (!Number.isFinite(timestamp) || Math.abs(Date.now() - timestamp) > timestampToleranceMs) {
      return res.status(400).send('Invalid webhook timestamp');
    }

    // Apply idempotency when accepting work.
    console.log(`Received ${payload.event} event`);

    res.status(200).send('Webhook received');
  },
);
```

## Delivery and troubleshooting

Promptfoo sends an HTTP `POST` and expects a `2xx` response within 10 seconds. Deliveries are asynchronous. Promptfoo rejects redirects and makes no automatic retries.

To test the integration, trigger a subscribed event in the webhook's organization, such as adding an issue comment. If it does not arrive, check that the webhook is enabled, its organization and event subscription match, and the Promptfoo server can reach the endpoint. For HTTPS, check that the server trusts the endpoint's certificate. On managed Promptfoo Cloud, private and reserved network destinations are blocked. On-prem receivers can use internal addresses reachable from the deployment.

If signature verification fails, check the raw body and current signing secret. On-prem administrators can inspect server logs for `Failed to send webhook` and the endpoint's response status or connection error.

## Example Integration Scenarios

### SIEM Integration

Subscribe to `issue.created`, `issue.updated`, `issue.status_changed`, and `issue.severity_changed` to track vulnerabilities in your SIEM.

### Task Tracking Integration

Use `issue.created` to create tickets, `issue.updated` and `issue.status_changed` to sync state, and `issue.comment_added` to sync comments. Use the issue's state and history to describe changes when `eventData` is absent.

### Custom Notification System

Route notifications by event type and severity. Apply team filters in the receiver before sending notifications.
