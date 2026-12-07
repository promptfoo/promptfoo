# redteam-azure-assistant (Historical Azure Assistants red team)

This archive describes an Azure OpenAI Assistants test with fictional HR tool
fixtures. The former default targeted a specific assistant resource and could
invoke local callbacks during hosted generation, target, and grading requests.
The current config is an authored Echo canary and does not invoke Azure or the callbacks. Do not supply credentials or run a generated suite.

`callbacks/hr-database.js` and `tools/hr-functions.json` preserve the
historical callback and schema fixtures. A model's system instructions did not
establish role-based access control at the callback or database boundary.
Review [Microsoft's Foundry migration guidance](https://learn.microsoft.com/en-us/azure/foundry/how-to/navigate-from-classic) for
Azure-specific lifecycle information. OpenAI's separate Assistants dates are
not evidence of Azure service availability.

The [Foundry Agent example](../azure/foundry-agent/README.md) uses a different
resource and authentication contract; it is not a drop-in replacement.

## Released archive retrieval is held

The published example may still contain hosted Azure configuration. This command retrieves a release copy; do not evaluate it, supply credentials, or treat it as the checked-in canary. Review the [checked-in version](../README.md#run-the-checked-in-version) separately.

```bash
npx promptfoo@latest init --example redteam-azure-assistant
```
