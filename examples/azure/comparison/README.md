# azure/comparison (Azure Model Comparison)

Inspect four Azure deployment placeholders against four authored questions. Once configured, this can make 16 target attempts and up to 16 model-rubric judge calls before retries or caching. The grader is not explicitly selected in the checked-in config, so choose one and approve its recipient before running.

## Check the Azure deployment placeholders

The `0.126.0` copy retrieved by `npx promptfoo@latest init --example azure/comparison` contains Azure-domain host placeholders rather than the reserved `.invalid` hosts in this checkout. Keep that released copy on hold; do not provide credentials to it or evaluate it as this plan.

After the [checkout setup](../../README.md#run-the-checked-in-version), inspect the checked-in config. All target hosts there are reserved `.invalid` placeholders. Replace each only with an authorized Azure endpoint and available deployment, then provide a destination-specific credential. Model names in the sample are deployment identifiers, not a guarantee that the corresponding model remains available in your region or subscription. Azure receives each target question; a separate judge can receive the answer and rubric.

After configuring a bounded trial, run from the repository root:

```bash
npm run local -- eval -c examples/azure/comparison/promptfooconfig.yaml --no-share --no-write
```

Decide separately whether caching and exports are appropriate. Four questions can expose differences on those cases; they do not identify a universally best or most cost-effective model.
