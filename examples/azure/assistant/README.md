# azure/assistant (Historical Azure Assistants examples)

These files document the former Azure OpenAI Assistants integration. They are
archival references, not setup instructions for a current Azure deployment.
Check [Microsoft's Foundry migration guidance](https://learn.microsoft.com/en-us/azure/foundry/how-to/navigate-from-classic) for the Azure-specific service lifecycle;
OpenAI's own Assistants dates do not establish Azure availability.

The former file-search, function-tool, and multi-tool config filenames now contain authored Echo canaries; they do not call Azure. JSON tool schemas and a local weather callback remain as historical reference fixtures. The former file-search path could expose uploaded documents to Azure, while callbacks ran trusted local code and sent results back to the assistant. Do not restore the hosted paths or supply credentials without verifying current Azure support.

For a separate format, see the [Foundry Agent example](../foundry-agent/README.md).
An Azure OpenAI assistant ID is not a Foundry agent name or project endpoint.

## Released archive retrieval is held

The published example may still contain hosted Azure configuration. This command retrieves a release copy; do not evaluate it, supply credentials, or treat it as the checked-in canary. Review the [checked-in version](../../README.md#run-the-checked-in-version) separately.

```bash
npx promptfoo@latest init --example azure/assistant
```
