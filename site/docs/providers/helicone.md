---
title: Helicone AI Gateway
description: Route a bounded chat request through a trusted Helicone gateway, with separate gateway and upstream credentials and explicit logging and cache limits.
---

# Helicone AI Gateway

The Helicone adapter sends OpenAI-compatible chat requests to a gateway, which selects and calls its configured upstream model. The gateway receives the prompt and response; any configured Helicone observability service and upstream provider are additional recipients.

## Benefits

Routing, caching, logging, and rate limits are gateway features that an operator must configure. The Promptfoo adapter does not enable them or guarantee a particular retention policy.

## Setup

### Start Helicone AI Gateway

Install a reviewed, pinned gateway release using [Helicone's instructions](https://github.com/Helicone/ai-gateway), and run it with its upstream credentials in a separate process. For a local test, bind the gateway to loopback and configure an authorized route. Do not expose an unauthenticated gateway on a public interface.

### Installation

The Promptfoo adapter is built in. Its default base is `http://localhost:8080`; set `baseUrl: http://127.0.0.1:8080` to pin an IPv4 loopback destination explicitly.

## Usage

### Basic Usage

This illustrative config assumes your loopback gateway accepts the nonsecret demo bearer value and has an `openai/gpt-6-luna` route. Confirm the actual route in your gateway first. An uncached run normally makes one gateway request and an upstream model request; retries may add calls.

```yaml title="promptfooconfig.yaml"
prompts:
  - 'Name one primary color.'
providers:
  - id: helicone:openai/gpt-6-luna
    config:
      baseUrl: http://127.0.0.1:8080
      apiKey: local-demo-only
      headers:
        OpenAI-Organization: ''
tests:
  - assert:
      - type: javascript
        value: typeof output === 'string' && output.trim().length > 0
```

```sh
promptfoo eval --no-share
```

The explicit demo key prevents an ambient `HELICONE_API_KEY` from being sent to the local demo, and the empty organization header suppresses an ambient OpenAI organization ID. The local assertion checks only nonblank output.

### Custom Configuration

A different `baseUrl` changes the recipient of requests and the gateway bearer key. The adapter reads `config.apiKey`, then `HELICONE_API_KEY`, then a placeholder. It does **not** honor `apiKeyEnvar` as an exclusive selector. Do not point a process carrying an ambient Helicone key at an unrelated custom gateway, and do not put resolved real keys in a configuration that will be stored, exported, or shared. The compatible transport may follow redirects; enforce origin and redirect policy outside the adapter when required.

### Using Custom Router

`router` appends `/router/<router>` to the configured gateway base instead of `/ai`. Confirm the route and its upstream destination with the gateway operator.

## Configuration Options

### Provider Format

Use `helicone:<provider>/<model>` for a model route actually configured on your gateway.

### Supported Models

The gateway's current route catalog determines what is available. A model ID in Promptfoo or an old example is not proof that the gateway or upstream still serves it.

### Configuration Parameters

#### Gateway Options

- `baseUrl`: gateway base; defaults to `http://localhost:8080`.
- `router`: optional gateway router name.
- `model`: override the route model name.
- `apiKey`: explicit gateway bearer key; otherwise `HELICONE_API_KEY` or a placeholder is used.

#### OpenAI-Compatible Options

Use only chat options emitted by Promptfoo's compatible adapter and accepted by the selected route. A configured `Authorization` header can override the adapter's bearer header; do not set competing gateway and upstream bearer values. Keep upstream credentials on the gateway rather than passing them from Promptfoo unless the gateway's documented protocol explicitly requires that handoff.

## Examples

### Basic OpenAI Integration

The basic config above uses an OpenAI route on the gateway. It does not send the request directly to OpenAI.

### Multi-Provider Comparison with Observability

Adding a second route doubles the normal target attempts for one prompt. If observability is enabled, review where request and response bodies are logged before testing private content.

### Custom Provider with Full Configuration

Configure a remote gateway only after verifying its HTTPS origin, gateway authentication, upstream routing, and retention. No credential-bearing custom-host recipe is provided because the adapter lacks a verified exclusive selector and redirect boundary.

### Caching and Performance Optimization

Gateway caching requires an operator-configured cache store and layer. Promptfoo's response cache is separate. A cache hit can change request counts; bypassing caches can trigger additional paid upstream calls.

## Features

### Request Monitoring

Monitoring depends on the gateway's optional Helicone integration and payload settings.

### Cost Analytics

Analytics depend on the gateway integration and reported usage; missing usage is not a zero bill.

### Caching

Configure gateway storage and middleware before relying on cache headers.

### Rate Limiting

Gateway rate limits are configured by the operator, not by the Promptfoo provider.

## Best Practices

Use a dedicated gateway credential, separate upstream credentials, and synthetic prompts while validating a route. `--no-share` disables automatic Promptfoo Cloud sharing; local records, caches, explicit exports, gateway logs, and upstream retention require separate controls.

## Troubleshooting

### Common Issues

Check the configured route and gateway authentication scheme. An absent `HELICONE_API_KEY` does not fail closed: the adapter sends a placeholder key instead.

### Debug Mode

Debug logs can include request or response data. Use synthetic inputs, protect logs, and avoid printing credentials.

## Related Links

- [Helicone Documentation](https://docs.helicone.ai/)
- [Helicone AI Gateway](https://github.com/Helicone/ai-gateway)
- [Promptfoo provider guide](/docs/providers/)
