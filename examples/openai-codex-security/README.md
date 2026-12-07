# openai-codex-security (Codex Security Scan Comparison)

Compare three managed Codex Security scan configurations on an intentionally vulnerable repository fixture. Two use `security-scan`; one uses `deep-security-scan` with two workers. The scan service receives repository content and may launch multiple internal discovery/validation operations, so three configured cases do not bound model calls or total cost.

## Scan fixture setup

```bash
npx promptfoo@latest init --example openai-codex-security
```

The command retrieves the installed CLI version's tagged example, with a fallback to `main`; inspect it separately. Complete the [checkout setup](../README.md#run-the-checked-in-version) for the checked-in config. Use a [supported Node.js version](https://www.promptfoo.dev/docs/installation/#nodejs-runtime-support). Install compatible Promptfoo and Codex Security SDK packages together, authenticate with a scoped approved credential, and verify Trusted Access and repository authorization before invoking managed scans. Do not deploy or start the vulnerable fixture server. The local assertion looks for authorization-related words in reported findings; it does not independently validate an exploit. SDK cost estimates and configured `max_cost_usd` settings are not a substitute for checking actual billing and service limits.

For an authorized fixture-only run, execute the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/openai-codex-security/promptfooconfig.yaml --no-share --no-cache --no-write
```

The flags do not control managed scan retention or SDK logs. Never point the `repository` option at a private checkout without explicit authorization for that remote recipient.
