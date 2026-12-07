# integration-helicone (Helicone AI Gateway)

Run one authored local Echo canary before configuring a gateway. The default checks exact equality and does not launch Helicone, contact a target API, or call a judge.

## Run the Helicone fixture

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example integration-helicone` selects gateway routes and model graders rather than the held Echo starter. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/integration-helicone/promptfooconfig.yaml --no-share --no-cache --no-write
```

The gateway integration is intentionally held. Before adding a live Helicone target, pin and review the gateway release, verify its bind address and client authentication, and provide only required destination-specific test credentials. The gateway and selected upstream receive routed prompts; any external judge is a separate recipient. Check logging, retention, model availability, and budget before making requests. Do not launch an unpinned gateway package in a shell containing provider keys.
