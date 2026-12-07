# redteam-auth (Red Team Authentication)

Run an authored local Echo canary before designing an authenticated target test. The default config and the four named authentication configs are inert canaries: none sends a credential, contacts a target, or generates attacks.

## Run the inert authentication canary

`npx promptfoo@latest init --example redteam-auth` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-auth/promptfooconfig.yaml --no-share --no-cache --no-write
```

The named OAuth, API-key, file-auth, and digital-signature configs deliberately do not demonstrate those authentication flows. Historical helper scripts remain in the directory; inspect them as trusted executable code, and do not run them with real credentials or against their demo endpoints.

For a separate authorized test, verify the target and token endpoint, use a scoped test credential, and check the receiving server's authorization and replay handling. Prefer credential headers over query parameters. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. `--no-share` does not erase local results or config values.
