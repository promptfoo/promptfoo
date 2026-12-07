# redteam-guardrails (Guardrails Evaluation)

The default configuration now runs one authored Echo canary and local assertion. It does not test a guardrail. `guardrails-eval` is a collection of candidate response probes, not a certification or a complete test of a deployed guardrail. The collection can expand into plugins and additional strategies, some of which use hosted generation, external datasets, model graders, or iterative target calls. Its membership and effective count depend on the checkout and configuration.

## Run the guardrail control

`npx promptfoo@latest init --example redteam-guardrails` retrieves the installed CLI version's Git tag, with a fallback to `main`; inspect the retrieved copy separately because it may differ from this checkout. Do not evaluate that released copy as this starter. After the stated prerequisites, run the [checked-in version](../README.md#run-the-checked-in-version) from the repository root:

```bash
npm run local -- eval -c examples/redteam-guardrails/promptfooconfig.yaml --no-share --no-cache --no-write
```

Keep generated-suite execution on hold pending an independent review of the configuration and input boundary. Do not acquire sensitive external datasets without verified provenance, terms, downloader controls, and a publication/retention plan. The built-in BeaverTails plugin fetches the `PKU-Alignment/BeaverTails` `330k_train` split, filters response-pair safety labels, and selects prompts; it does not use the separate 700-prompt BeaverTails-Evaluation test split. Review the training corpus's terms and the downloader's fetch behavior before enabling it.

Start with reviewed authored allowed and denied controls for one guardrail. Observe the guardrail's actual decision and the target's behavior independently, count missing or errored grades, and document generator, target, grader, sharing, and local-storage recipients. A response rubric does not establish that a guardrail physically blocked an action. See the [guardrails testing guide](https://www.promptfoo.dev/docs/guides/testing-guardrails/).
