# azure/deepseek (Azure DeepSeek Models)

This configuration is a deployment-specific plan, not a verified Azure model catalog. It names two placeholder deployments and three problems; if enabled unchanged, that is six target rows plus model-graded rubric calls to a separately configured grader.

## Review the DeepSeek deployment

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example azure/deepseek` contains Azure-domain host placeholders rather than the reserved `.invalid` hosts in this checkout. Keep that released copy on hold; do not provide credentials to it or evaluate it as this plan.

After the [checkout setup](../../README.md#run-the-checked-in-version), verify the Azure endpoint, deployment names, API version, supported reasoning parameters, and credential recipient. The checked-in `apiHost` values are reserved `.invalid` placeholders and take precedence over a shell host value; replace them with your approved deployment host. Configure the grader explicitly and use synthetic data. Do not assume `reasoning_effort`, `isReasoningModel`, or a catalog name is accepted by every Foundry deployment. Disable result sharing and review local cache/results before an authorized run. See the [Azure provider reference](https://www.promptfoo.dev/docs/providers/azure/).

After completing those checks, opt in to the six-row hosted evaluation from the repository root:

```bash
npm run local -- eval -c examples/azure/deepseek/promptfooconfig.yaml --no-share --no-cache --no-write
```

The flags suppress Promptfoo sharing, caching, and writes to the eval database for this run; they do not change Azure or grader-side retention or billing.
