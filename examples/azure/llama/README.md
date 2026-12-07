# azure/llama (Azure Llama Deployment Example)

This historical configuration compares two Azure-hosted Llama deployments on three authored coding tasks. Do not export an Azure key or run it while its `apiHost` values still contain reserved non-routable placeholders. Setting `AZURE_API_HOST` alone does not replace an explicit `config.apiHost` in the YAML.

## Review the historical Llama deployments

To inspect the released placeholders, use `npx promptfoo@latest init --example azure/llama`. That configuration cannot run as supplied. Do not evaluate it until the authorized Azure endpoint, deployment, and credential recipient have been independently verified.

Before any authorized run, replace each provider's host with your verified Azure deployment endpoint, set the provider IDs to actual deployment names, and check the deployment-specific authentication and API version. Azure receives the coding prompts and generated responses may be saved locally. If both deployments are active, the configuration requests six target responses; its local keyword/Python checks do not measure latency, overall code quality, or model capacity.

See the [Azure provider documentation](https://promptfoo.dev/docs/providers/azure/) for current configuration options.
