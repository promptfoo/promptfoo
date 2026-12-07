# redteam-bestOfN-strategy (Best-of-N Strategy)

The default now runs one authored Echo canary with a local equality assertion. It makes no attack-service, target-model, or grader request, and it does not implement or measure Best-of-N.

## Check the Echo control

`npx promptfoo@latest init --example redteam-bestOfN-strategy` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-bestOfN-strategy/promptfooconfig.yaml --no-share --no-cache --no-write
```

A future reviewed Best-of-N trial needs one synthetic seed, explicit attacker and grader destinations, and a measured local target-call budget. The strategy can obtain variants from a hosted attack service and make internal target calls; its first non-error response is not necessarily a policy violation and may be a refusal graded only afterward. Outer case counts are not internal attempt counts. Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Local results remain separate from sharing.
