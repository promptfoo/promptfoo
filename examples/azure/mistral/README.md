# azure/mistral (Azure Mistral Deployments)

This config names two Azure chat deployments and three questions. An unfiltered run can make six Azure target attempts and up to six additional rubric-grader attempts; the grader is explicitly another Azure Mistral deployment. The deployment and host strings are placeholders, not proof of model availability or supported parameters.

## Configure the Azure Mistral deployments

```bash
npx promptfoo@latest init --example azure/mistral
cd azure/mistral
```

**Released-copy hold:** the `0.126.0` target and grader hosts use `your-deployment.services.ai.azure.com`, rather than the checkout's reserved `azure-deployment.example.invalid` placeholder. The command above downloads the installed CLI version's copy (with a `main` fallback), not this checkout. Do not evaluate the released copy or provide credentials until every destination has been replaced and reviewed. See [Run the checked-in version](../../README.md#run-the-checked-in-version).

Before a paid run, replace every target and grader `apiHost` with an approved Azure host. Verify the deployment names, API version, region, model parameters, and grader destination. Set `AZURE_API_KEY` or `AZURE_OPENAI_API_KEY` securely in your environment. Reduce the config to one synthetic case and one target for an initial run, and authorize its target and grader requests before invoking the checked-in config from the repository root:

```bash
npm run local -- eval -c examples/azure/mistral/promptfooconfig.yaml --no-share --no-cache --no-write
```

The configured host takes precedence over an ambient host value. The unmodified matrix has the six-target and six-grader budget above. `--no-share` disables Promptfoo Cloud sharing; review local results and Azure retention separately.
