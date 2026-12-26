---
title: QuiverAI Provider
sidebar_label: QuiverAI
description: "Understand the limits of Promptfoo's legacy QuiverAI SVG adapter, verify current service availability, and use reviewed inputs and trusted result destinations."
sidebar_position: 42
keywords: [quiverai, svg, vector graphics, arrow, image generation, vectorization]
---

# QuiverAI

Promptfoo's native QuiverAI adapter implements the legacy Arrow SVG generation and vectorization endpoints. It defaults to `arrow-1.1`; it does **not** implement Arrow 2's current API protocol. Do not infer that changing the model name makes an Arrow 2 request compatible. Check [QuiverAI's current API documentation](https://docs.quiver.ai) before supplying a key or sending data. No current Arrow 1 service availability, retirement date, or Arrow 2 account-access terms are established here.

## Setup

Use trusted inputs and independently review the provider configuration before running a live request.

## Models

`arrow-1.1` is the adapter's default, not evidence of a currently served model. Verify the model, endpoint, schema, billing, and account access together against the vendor's current documentation. Arrow 2 requires a separately compatible integration.

## Provider format

These are historical adapter identifiers, not runnable current-service recommendations:

```text
quiverai:<model-name>
quiverai:vectorize:<model-name>
quiverai:generate:<model-name>
```

`quiverai:chat:<model-name>` is a legacy generation alias.

## Text → SVG

The adapter sends text to `POST /v1/svgs/generations` and returns SVG markup when the legacy response contains it. An `is-xml` assertion checks XML syntax only: it does not establish that the document is an SVG, is safe to render, depicts the prompt, or contains no scripts or external references.

### Generation parameters

The legacy request can include `instructions`, `references`, sampling settings, `max_output_tokens`, `n`, and `stream`. Their presence in Promptfoo configuration does not establish support by a current model or endpoint. Reference images are additional data sent to the service.

## Image → SVG

The legacy vectorization path is `POST /v1/svgs/vectorizations`. The adapter accepts an image URL, a data URL, base64 input, or an image object. A supplied URL may identify a separate host that the service fetches; inline image bytes are sent to QuiverAI. Review the source, rights, and recipient before sending an image.

### Vectorize parameters

The historical options include `image`, `auto_crop`, `target_size`, sampling settings, `max_output_tokens`, and `stream`. Confirm any current replacement's schema separately.

## Streaming

The adapter requests streaming by default and assembles legacy SVG events. This does not validate a current Arrow 2 stream or guarantee that partial/error events are handled as a completed response. Nonstreaming legacy requests can use Promptfoo's response cache; cached data and eval results are separate storage surfaces.

## Billing and metadata

Legacy responses may expose `metadata.responseId` and `metadata.credits`. These fields describe only what that response supplied and are not a current rate, a spending cap, or proof of the billed amount. The adapter can report zero token counters when usage is missing; treat that as unmeasured rather than free usage. Consult current vendor billing information.

## Pipeline: GPT Image → QuiverAI vectorize

Retrieve media only from trusted sources. Review the destination, authentication, access controls, and retained data before enabling retrieval.

## Example

No runnable native Arrow 2 configuration is provided because the adapter does not implement its protocol. Build and review a compatible integration against the current official API before offering an executable example; use a synthetic input and inspect the actual returned SVG before expanding the run.

## Troubleshooting

Confirm the endpoint and model are compatible before debugging credentials. Do not retry an ambiguous paid operation automatically: the first request may already have been processed. Never paste a key, image, or raw provider error into a public issue.

## Environment Variables

The historical native adapter reads `QUIVERAI_API_KEY`. Do not set that variable for an unverified legacy or custom endpoint.

## See Also

- [QuiverAI API docs](https://docs.quiver.ai)
- [Custom JS providers](/docs/providers/custom-api)
