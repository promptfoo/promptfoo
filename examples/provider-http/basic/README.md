# provider-http/basic (HTTP Provider Example)

**Do not run the bundled configuration as-is.** Its target is a public third-party webhook collector. The two prompts and request bodies would be sent to that collector, and its response is not guaranteed to match the configured OpenAI-shaped transform. Never send credentials, private prompts, or real customer data to a public request-inspection service.

## Inspect the held HTTP configuration

```bash
npx promptfoo@latest init --example provider-http/basic
cd provider-http/basic
```

The command above retrieves the installed CLI version's example (falling back to `main`), not this checkout. Inspect the downloaded files before evaluation. For the checkout, see [Run the checked-in version](../../README.md#run-the-checked-in-version).

For a reviewed example, replace the target with a reader-controlled loopback mock, use synthetic data and dummy-only headers, limit the body size, bind the server to `127.0.0.1`, and match `transformResponse` to the mock's actual response. A target URL, method, headers, body, and response transform must be reviewed together. A future run should disable sharing when intended; that does not erase local results or the target's own logs.

See the [HTTP provider documentation](https://www.promptfoo.dev/docs/providers/http/).
