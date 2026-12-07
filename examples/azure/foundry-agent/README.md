# azure/foundry-agent (Azure AI Foundry Agent)

The example addresses an existing Foundry agent by project endpoint and name. Its three authored questions can start three agent runs; an agent may make further model or tool calls under its own permissions.

## Connect an approved Foundry agent

```bash
npx promptfoo@latest init --example azure/foundry-agent
cd azure/foundry-agent
npm install promptfoo
```

A standard Promptfoo installation includes the Azure dependencies. If optional packages were omitted, install the Azure client and identity dependencies required by your Promptfoo version.

Use an approved non-production agent with side-effect-free tools. Verify `config.projectUrl` and the agent name before authenticating with the intended `DefaultAzureCredential` identity. The project service receives the questions and can access whatever the agent is authorized to use. With a reviewed local Promptfoo installation, run `npx --no-install promptfoo eval --no-share --no-cache` only after that review. Check three graded rows and all agent errors; result sharing, local storage, Azure traces, and agent-side retention are separate controls.
