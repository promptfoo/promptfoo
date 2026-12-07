# azure (Azure AI Examples)

Choose the example for the service and deployment you intend to call. Azure OpenAI, models deployed through Microsoft Foundry, and deployed Foundry agents do not share one universal endpoint or credential configuration.

| Example                           | What it uses                                                                           |
| --------------------------------- | -------------------------------------------------------------------------------------- |
| [openai](./openai/)               | Azure OpenAI chat, image input, and embedding deployments                              |
| [foundry-agent](./foundry-agent/) | An existing Foundry agent and project endpoint; the agent may run its configured tools |
| [claude](./claude/)               | A Claude deployment and its Azure endpoint                                             |
| [llama](./llama/)                 | A deployed Llama model                                                                 |
| [deepseek](./deepseek/)           | A deployed DeepSeek model                                                              |
| [mistral](./mistral/)             | A deployed Mistral model                                                               |
| [comparison](./comparison/)       | Separately configured Azure deployments                                                |
| [assistant](./assistant/)         | Historical Azure Assistants files; archived, not a current setup guide                 |

For example, to obtain the Azure OpenAI files:

```bash
npx promptfoo@latest init --example azure/openai
cd azure/openai
```

Read that example's README before supplying credentials. Use the actual endpoint, region and deployment name for your resource; different deployments may require different hosts, keys or Azure SDK credentials. Replace any reserved `.invalid` host only after verifying the recipient. Do not put keys in a checked-in config. Hosted evaluations send their prompts and any supplied images or documents to the selected Azure service, and deployed agents can have additional effects through their tools.

See the [Azure provider guide](https://promptfoo.dev/docs/providers/azure/) for supported authentication options.
