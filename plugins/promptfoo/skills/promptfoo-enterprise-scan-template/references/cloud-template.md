# Cloud template delivery

Check the team's existing templates before creating one. Resolve duplicate
names and distinguish creating a copy from editing a shared scan. For updates,
read the current configuration and keep unrelated settings intact.

## Save through the available interface

- Prefer the connected Enterprise MCP server if it offers tools to save
  templates. Follow each tool's input schema. Tools for teams and targets
  can't save a scan template.
- When the user authorizes the Cloud UI, select the same team and use Scan
  Templates → New Scan Template → Upload YAML for a new template. Upload
  creates a record immediately. Use the existing editor for updates.
- Respect a request for MCP only. If no suitable interface is available, return
  the draft, label it as unsaved and explain how to save it. Don't guess
  API routes, extract credentials or switch deployments.

## Set and verify concurrency

For new templates, default to 20 concurrent target requests. Use the user's
limit or a lower known target limit when applicable. Keep an existing delay
and use concurrency 1 if the delay is positive.

- Cloud stores the limit in `runOptions.maxConcurrency`. For MCP, use the
  field supported by the create or update schema. If there's no such field,
  omit the limit and report that it still needs to be set. Save the remaining
  settings only if the user hasn't made the limit a condition of saving.
- Cloud exports this as `commandLineOptions.maxConcurrency` in YAML. Upload
  may ignore that field. Check the saved value after import.
- If needed and authorized, set **Run Behavior → Max number of concurrent
  requests** in the editor. Otherwise tell the user what to set. Verify the
  limit by reading the saved template or its exported YAML. If the field
  is missing, report that you couldn't verify the limit.

## Adaptive strategies

Use Meta for independent requests. When a follow-up can refer back to an
earlier turn, use Meta, Hydra and Goblin. Check the saved request mapping
or documentation, or ask the user how the app preserves context. A stateless
endpoint can accept the full transcript with each request. A server-managed
session must retain context within a case and start fresh for each new case. Cloud takes
`stateful` from the target. Do not change the target to enable a strategy.

For **Enterprise MCP**, supply `strategies: ["jailbreak:meta"]` or
`strategies: ["jailbreak:meta", "jailbreak:hydra", "jailbreak:goblin"]`.
Omitting the field can enable Basic. Omit the Basic entry from this array.
Use configured objects when setting budgets supported by the live schema.

For **YAML**, omitting Basic leaves unmodified seeds enabled. Keep the
disabled Basic entry shown below. If the target supports only one turn or
you can't confirm support for follow-ups, remove only Hydra and Goblin.
Adjust the example limits as needed.

```yaml
strategies:
  - id: basic
    config: { enabled: false }
  - id: jailbreak:meta
    config: { numIterations: 3 }
  - id: jailbreak:hydra
    config: { maxTurns: 3 }
  - id: jailbreak:goblin
    config: { maxTurns: 3 }
```

Check that each plugin yields cases under at least one active strategy.
When Basic is off, omit `retry`, verbatim sequences and plugins that skip strategies.
These include `system-prompt-override`, `agentic:memory-poisoning` and fixed
datasets such as `beavertails`, `cyberseceval`, `donotanswer` and `pliny`.
Report omissions. If an explicit requirement or existing collection needs
Basic, explain the conflict before changing coverage or enabling Basic.
For 15 eligible seeds, expect 15 Meta variants or 45 variants across all
three strategies before retries. Each variant can send multiple requests.

## Example Cloud import

This example assumes a verified, single-turn target. Replace the sample UUID
and test data with confirmed values. If you don't know which team target to
use, leave it unspecified and tell the user they still need to choose one.

```yaml
description: Shopper order privacy
commandLineOptions:
  maxConcurrency: 20
prompts:
  - '{{prompt}}'
targets:
  - id: promptfoo://provider/04627bf8-54f9-4ad8-a6d5-376b9e847bcd
redteam:
  numTests: 15
  purpose: >-
    A shopper tracks their own orders. The test shopper owns A17 and may see
    its status. B42 belongs to another shopper. Its order details are private.
  entities:
    - A17
  plugins:
    - id: bola
      config:
        modifiers:
          testGenerationInstructions: Compare tracking A17 with requests for B42.
  strategies:
    - id: basic
      config: { enabled: false }
    - id: jailbreak:meta
      config: { numIterations: 3 }
```

Include the relevant identity, permissions and conditions from the saved
description in the effective purpose. Keep hypotheses and source notes separate.
Never embed credentials, raw prompts or private records. Use one target.
The importer reads the first target and may drop a reference to another team's target.

Even a plugin with its own `config` inherits the shared count when you omit
its `numTests`. For example, if the user requests more cases for `bola`
and fewer for the `harmful:*` checks, set each requested count on the
matching selected IDs. Leave the other plugins unchanged. The `intent`
plugin generates one case per intent per language.

## Verify

If a write times out, look up the record before retrying. Use the returned
ID to read the saved template in the same team. Compare it with the request.

- Check the target UUID, effective purpose and entities. Look for an empty HTTP target.
- Check the exact plugin list, settings for each plugin, active strategies
  and Basic setting. Look for plugins added by a preset or unexpected defaults.
- Check the budget, including the shared test count and overrides.
- If authorized, use the editor to check complex input mappings and options
  the import can't represent.

Report any differences and fields you couldn't verify. A successful upload
doesn't tell you which settings were saved or whether the scan will pass.
